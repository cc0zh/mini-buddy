import {
	AlertTriangle,
	ArrowDown,
	ArrowRight,
	ArrowUp,
	Bell,
	CalendarClock,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Eye,
	FileText,
	FolderOpen,
	FolderSearch,
	Paperclip,
	PenLine,
	Reply,
	Settings,
	SlidersHorizontal,
	Square,
	X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
	ArtifactRef,
	ChatItem,
	DeliveryGroup,
	DeliveryHistoryRecord,
	DesktopSnapshot,
	ReferenceFileItem,
	WorkerBadgeStatus,
} from "../../../shared/contracts.ts";
import {
	basenameOf,
	cleanPlainSummary,
	formatActionTitle,
	formatFileSize,
	formatShortTime,
	WORKER_STATUS_LABEL,
} from "../../lib/format.ts";
import { BrandMark } from "../../ui/BrandMark.tsx";
import { FileTypeIcon } from "../../ui/FileTypeIcon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { DecisionCard, SettledDecisionRow } from "./DecisionCard.tsx";

export interface ComposerQuote {
	kind: "message" | "artifact";
	messageId?: string;
	label: string;
	snippet: string;
	workerSessionId?: string;
	targetPath?: string;
	rootLabel?: string;
	rootPath?: string;
	fullPath?: string;
}

interface ChatViewProps {
	snapshot: DesktopSnapshot;
	streaming: { runId: string; text: string } | null;
	draft: string;
	onDraftChange: (value: string, selStart?: number, selEnd?: number) => void;
	quote: ComposerQuote | null;
	onSetQuote: (q: ComposerQuote | null) => void;
	attachments: ReferenceFileItem[];
	onAddAttachments: (files: ReferenceFileItem[]) => void;
	onRemoveAttachment: (fullPath: string) => void;
	approvalNotes: Record<string, string>;
	locateTarget?: { sessionId: string; messageId: string; nonce: number } | null;
	onApprovalNoteChange: (key: string, value: string) => void;
	sending: boolean;
	recoveryBusy: boolean;
	bannerError?: string;
	onDismissError: () => void;
	onSend: (explicitText?: string) => Promise<void>;
	onStopSecretary: (sessionId: string, runId: string) => Promise<void>;
	onResumeBlocked: (sessionId: string, runId: string) => Promise<void>;
	onSkipBlocked: (sessionId: string, runId: string) => Promise<void>;
	onAnswer: (sessionId: string, askId: string, text: string) => Promise<void>;
	onDecide: (
		sessionId: string,
		askId: string,
		approved: boolean,
		note?: string,
	) => Promise<{ ok: boolean; error?: string }>;
	onOpenWorker: (workerSessionId: string) => void;
	onStopWorker?: (workerSessionId: string, runId: string) => Promise<void>;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onOpenSettings: (page?: "model" | "folders") => void;
	onLoadOlderChat?: () => Promise<void>;
	scrollRef: React.RefObject<HTMLDivElement | null>;
	composerRef: React.RefObject<HTMLTextAreaElement | null>;
	stickToBottomRef: React.MutableRefObject<boolean>;
	onAttachError: (msg: string) => void;
	onNavigateToScrollTargetRef: React.MutableRefObject<((sessionId: string, askId: string) => void) | null>;
}

const STARTERS = [
	{
		key: "brief",
		icon: FileText,
		title: "整理一份会议简报",
		desc: "提炼关键决定、待确认项与行动负责人",
		prompt: "帮我整理最近会议纪要里的关键结论、风险和行动项，并生成一份简洁的 Markdown 简报草稿。",
	},
	{
		key: "schedule",
		icon: CalendarClock,
		title: "安排一条定时提醒",
		desc: "按天、工作日或指定时间安静提醒",
		prompt: "帮我创建一个工作日 18:00 的提醒：核对今天已完成事项与明天优先级。",
	},
	{
		key: "files",
		icon: FolderSearch,
		title: "核对目录里的资料",
		desc: "对比说明差异，列出证据与待核实项",
		prompt: "先看看我授权目录里有哪些文档，总结一下它们各自的内容。",
	},
	{
		key: "prefs",
		icon: SlidersHorizontal,
		title: "记住我的偏好习惯",
		desc: "以后起草文档与汇报自动按你的风格来",
		prompt: "记住我的汇报偏好：结论放最前面，条款简洁，避免空泛套话。",
	},
];

function workerDotClass(status: WorkerBadgeStatus): string {
	if (status === "awaiting_approval" || status === "awaiting_input") return "is-warn";
	if (status === "running" || status === "queued") return "is-live";
	if (status === "completed") return "is-accent";
	if (status === "failed" || status === "interrupted") return "is-danger";
	if (status === "denied") return "is-warn";
	return "is-muted";
}

function CopyActionButton({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className="mb-msg-action"
			title={copied ? "已复制" : "复制回复"}
			aria-label={copied ? "已复制" : "复制回复"}
			onClick={() => {
				void navigator.clipboard?.writeText(text).then(() => {
					setCopied(true);
					window.setTimeout(() => setCopied(false), 1400);
				});
			}}
		>
			{copied ? <Check size={13.5} /> : <Copy size={13.5} />}
		</button>
	);
}

function DeliverableRow({
	art,
	onPreview,
	onReveal,
	onContinueEdit,
}: {
	art: ArtifactRef;
	onPreview: (art: ArtifactRef) => void;
	onReveal: (art: ArtifactRef) => void;
	onContinueEdit: (art: ArtifactRef) => void;
}) {
	const dirLabel = art.displayRoot || art.rootLabel || "";
	const metaParts = [dirLabel, art.bytes !== undefined ? formatFileSize(art.bytes) : ""].filter(Boolean);
	return (
		<div className="mb-deliverable-row" data-artifact-id={art.id} data-artifact-worker={art.workerSessionId}>
			<div className="mb-deliverable-main">
				<FileTypeIcon filename={art.label} size={28} />
				<div className="mb-deliverable-info">
					<button
						type="button"
						className="mb-deliverable-name"
						title={`预览 ${art.fullPath ?? art.path}`}
						onClick={() => onPreview(art)}
					>
						{art.label}
					</button>
					{metaParts.length > 0 && (
						<div className="mb-deliverable-meta" title={art.fullPath ?? art.path}>
							{metaParts.join(" · ")}
						</div>
					)}
				</div>
			</div>
			<div className="mb-deliverable-actions">
				<button type="button" className="mb-icon-btn" title="预览" aria-label="预览" onClick={() => onPreview(art)}>
					<Eye size={14.5} strokeWidth={1.75} />
				</button>
				<button
					type="button"
					className="mb-icon-btn"
					title="继续修改"
					aria-label="继续修改"
					onClick={() => onContinueEdit(art)}
				>
					<PenLine size={14} strokeWidth={1.75} />
				</button>
				<button
					type="button"
					className="mb-icon-btn"
					title="在文件夹中显示"
					aria-label={`定位 ${art.label}`}
					onClick={() => onReveal(art)}
				>
					<FolderOpen size={14.5} strokeWidth={1.75} />
				</button>
			</div>
		</div>
	);
}

function DeliveryRecordsDrawer({
	recordKey,
	records,
	workerSessionId,
	toolCount,
	expanded,
	onToggle,
	onOpenWorker,
}: {
	recordKey: string;
	records: DeliveryHistoryRecord[];
	workerSessionId: string;
	toolCount: number;
	expanded: boolean;
	onToggle: (key: string) => void;
	onOpenWorker: (wid: string) => void;
}) {
	if (records.length === 0 && toolCount === 0) return null;
	return (
		<div className="mb-delivery-records" data-record-key={recordKey}>
			<button
				type="button"
				className="mb-record-toggle"
				aria-expanded={expanded}
				onClick={() => onToggle(recordKey)}
			>
				{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
				<span>查看记录</span>
			</button>
			{expanded && (
				<div className="mb-record-panel">
					{records.map((rec) =>
						rec.kind === "message" ? (
							<div key={rec.id} className="mb-record-entry" data-message-id={rec.id}>
								<span className="mb-record-time">{formatShortTime(rec.createdAt)}</span>
								<span className="mb-record-text">{rec.text}</span>
							</div>
						) : (
							<div key={rec.id} className="mb-record-entry is-approval" data-record-id={rec.id}>
								<span className="mb-record-time">{formatShortTime(rec.createdAt)}</span>
								<span className="mb-record-text" title={rec.targetPath ?? undefined}>
									{rec.status === "approved" && rec.outcome === "succeeded"
										? `已写入 · ${formatActionTitle(rec.toolName)}`
										: rec.status === "answered"
											? "已回答问题"
											: rec.status}
									{rec.targetPath ? `：${basenameOf(rec.targetPath)}` : ""}
									{rec.decisionNote ? `（备注：${rec.decisionNote}）` : ""}
								</span>
							</div>
						),
					)}
					<div className="mb-record-foot">
						<button type="button" className="mb-link-btn" onClick={() => onOpenWorker(workerSessionId)}>
							查看完整执行详情{toolCount > 0 ? `（${toolCount} 步）` : ""}
						</button>
					</div>
				</div>
			)}
		</div>
	);
}

export function ChatView({
	snapshot,
	streaming,
	draft,
	onDraftChange,
	quote,
	onSetQuote,
	attachments,
	onAddAttachments,
	onRemoveAttachment,
	approvalNotes,
	locateTarget,
	onApprovalNoteChange,
	sending,
	recoveryBusy,
	bannerError,
	onDismissError,
	onSend,
	onStopSecretary,
	onResumeBlocked,
	onSkipBlocked,
	onAnswer,
	onDecide,
	onOpenWorker,
	onStopWorker,
	onPreviewArtifact,
	onRevealArtifact,
	onOpenSettings,
	onLoadOlderChat,
	scrollRef,
	composerRef,
	stickToBottomRef,
	onAttachError,
	onNavigateToScrollTargetRef,
}: ChatViewProps) {
	const [showScrollBottom, setShowScrollBottom] = useState(false);
	const [pendingOffscreen, setPendingOffscreen] = useState(false);
	const [unreadNewCount, setUnreadNewCount] = useState(0);
	const [expandedRecords, setExpandedRecords] = useState<Record<string, boolean>>({});
	const [loadingOlder, setLoadingOlder] = useState(false);
	const olderAnchorRef = useRef<{
		sessionId: string;
		selector: string;
		topOffset: number;
		prevLength: number;
	} | null>(null);
	const prevSessionRef = useRef(snapshot.activeSessionId);
	const prevChatLenRef = useRef(snapshot.chat.length);
	const handledLocateNonceRef = useRef<number | null>(null);

	// Reset scroll & unread state strictly on conversation switch.
	useEffect(() => {
		if (prevSessionRef.current !== snapshot.activeSessionId) {
			prevSessionRef.current = snapshot.activeSessionId;
			stickToBottomRef.current = true;
			setUnreadNewCount(0);
			setShowScrollBottom(false);
			prevChatLenRef.current = snapshot.chat.length;
		}
	}, [snapshot.activeSessionId, snapshot.chat.length, stickToBottomRef]);

	const toggleRecord = useCallback((key: string) => {
		setExpandedRecords((prev) => ({ ...prev, [key]: !prev[key] }));
	}, []);

	const pendingDecisions = useMemo(
		() => snapshot.chat.filter((i): i is Extract<ChatItem, { kind: "decision" }> => i.kind === "decision"),
		[snapshot.chat],
	);
	const firstPending = pendingDecisions[0];
	const blockingRun = snapshot.secretary.blockingRun;
	const activeSecRunId = snapshot.secretary.activeRunId;
	const isSecRunning = Boolean(activeSecRunId && snapshot.secretary.status === "running");
	const isEmpty = snapshot.chat.length === 0 && !streaming && !blockingRun;

	const checkScrollHints = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
		const nearBottom = dist <= 96;
		stickToBottomRef.current = nearBottom;
		setShowScrollBottom(!nearBottom);
		if (nearBottom) setUnreadNewCount(0);

		if (firstPending) {
			const card = el.querySelector<HTMLElement>(
				`[data-ask-id="${firstPending.askId}"][data-session-id="${firstPending.sessionId}"]`,
			);
			if (card) {
				const cRect = el.getBoundingClientRect();
				const r = card.getBoundingClientRect();
				setPendingOffscreen(r.bottom < cRect.top + 12 || r.top > cRect.bottom - 12);
			} else {
				setPendingOffscreen(false);
			}
		} else {
			setPendingOffscreen(false);
		}
	}, [firstPending, scrollRef, stickToBottomRef]);

	useLayoutEffect(() => {
		const anchor = olderAnchorRef.current;
		if (!anchor) return;
		if (anchor.sessionId !== snapshot.activeSessionId) {
			// User switched conversation while older history was loading; NEVER hijack scroll!
			olderAnchorRef.current = null;
			return;
		}
		if (snapshot.chat.length <= anchor.prevLength) return;
		const sc = scrollRef.current;
		if (!sc) {
			olderAnchorRef.current = null;
			return;
		}
		const target = sc.querySelector<HTMLElement>(anchor.selector);
		if (target) {
			const curOffset = target.getBoundingClientRect().top - sc.getBoundingClientRect().top;
			sc.scrollTop += curOffset - anchor.topOffset;
		}
		olderAnchorRef.current = null;
		checkScrollHints();
	}, [snapshot.chat, snapshot.activeSessionId, scrollRef, checkScrollHints]);

	const jumpToDecision = (targetSessionId: string, askId: string) => {
		window.requestAnimationFrame(() => {
			const container = scrollRef.current;
			if (!container) return;
			const el = container.querySelector<HTMLElement>(
				`[data-ask-id="${askId}"][data-session-id="${targetSessionId}"]`,
			);
			if (!el) return;
			stickToBottomRef.current = false;
			const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
			el.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "instant" });
			el.classList.add("is-locate-flash");
			el.focus({ preventScroll: true });
			window.setTimeout(() => el.classList.remove("is-locate-flash"), 600);
			checkScrollHints();
		});
	};

	useEffect(() => {
		onNavigateToScrollTargetRef.current = jumpToDecision;
	});

	// Auto-expand collapsed "查看记录" and scroll ONCE per locate nonce.
	useEffect(() => {
		if (!locateTarget || locateTarget.sessionId !== snapshot.activeSessionId) return;
		if (handledLocateNonceRef.current === locateTarget.nonce) return;
		handledLocateNonceRef.current = locateTarget.nonce;
		const targetId = locateTarget.messageId;
		let foundRecordKey: string | undefined;
		for (const item of snapshot.chat) {
			if (item.kind === "assistant" && item.deliveries) {
				for (const d of item.deliveries) {
					if (d.records.some((r) => r.id === targetId)) {
						foundRecordKey = `${item.id}:${d.workerSessionId}:${d.runId ?? ""}`;
						break;
					}
				}
			} else if (item.kind === "worker_card" && item.records?.some((r) => r.id === targetId)) {
				foundRecordKey = item.id;
			}
			if (foundRecordKey) break;
		}
		if (foundRecordKey) {
			setExpandedRecords((prev) => ({ ...prev, [foundRecordKey]: true }));
		}
		const timer = window.requestAnimationFrame(() => {
			window.requestAnimationFrame(() => {
				const sc = scrollRef.current;
				if (!sc) return;
				const el = sc.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
				if (!el) return;
				stickToBottomRef.current = false;
				const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
				el.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "instant" });
				el.classList.add("is-locate-flash");
				window.setTimeout(() => el.classList.remove("is-locate-flash"), 600);
				checkScrollHints();
			});
		});
		return () => window.cancelAnimationFrame(timer);
	}, [locateTarget, snapshot.activeSessionId, snapshot.chat, scrollRef, stickToBottomRef, checkScrollHints]);

	// Keep scroll pinned to bottom ONLY while user is already reading at bottom.
	const chatCount = snapshot.chat.length;
	const streamLen = streaming?.text.length ?? 0;
	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickToBottomRef.current && (chatCount >= 0 || streamLen >= 0)) {
			el.scrollTop = el.scrollHeight;
			setUnreadNewCount(0);
		} else if (chatCount > prevChatLenRef.current && !olderAnchorRef.current) {
			setUnreadNewCount((n) => n + (chatCount - prevChatLenRef.current));
		}
		prevChatLenRef.current = chatCount;
		checkScrollHints();
	}, [chatCount, streamLen, checkScrollHints, scrollRef, stickToBottomRef]);

	// Auto-resize composer textarea cleanly.
	useEffect(() => {
		void draft;
		const el = composerRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
	}, [draft, composerRef]);

	const handleAttachClick = async () => {
		if (!snapshot.configured) {
			onOpenSettings("model");
			return;
		}
		const res = await window.miniBuddy.pickReferenceFiles();
		if (res.ok && res.files.length > 0) {
			onAddAttachments(res.files);
			if (res.rejectedCount > 0) {
				onAttachError(`已跳过 ${res.rejectedCount} 个不在授权目录内的文件。`);
			}
			composerRef.current?.focus();
		} else if (res.error) {
			onAttachError(res.error);
		}
	};

	const handleScrollBottom = () => {
		const el = scrollRef.current;
		if (!el) return;
		stickToBottomRef.current = true;
		el.scrollTop = el.scrollHeight;
		setShowScrollBottom(false);
		setUnreadNewCount(0);
	};

	const triggerContinueEdit = (art: ArtifactRef) => {
		onSetQuote({
			kind: "artifact",
			label: art.displayRoot || art.rootLabel ? `${art.displayRoot ?? art.rootLabel}/${art.label}` : art.label,
			snippet: `目标文件：${art.path}`,
			workerSessionId: art.workerSessionId,
			targetPath: art.path,
			rootLabel: art.rootLabel,
			rootPath: art.rootPath,
			fullPath: art.fullPath,
		});
		composerRef.current?.focus();
	};

	const renderDeliveryGroup = (parentId: string, d: DeliveryGroup) => {
		const recordKey = `${parentId}:${d.workerSessionId}:${d.runId ?? ""}`;
		const hasHonestNonOk =
			d.status === "denied" || d.status === "failed" || d.status === "cancelled" || d.status === "interrupted";
		return (
			<div key={recordKey} className="mb-delivery-block" data-worker-card-id={d.workerSessionId}>
				{hasHonestNonOk && (
					<div className="mb-delivery-status-note">
						<span className={`mb-dot ${workerDotClass(d.status)}`} aria-hidden="true" />
						<span>
							{d.workerTitle} · {WORKER_STATUS_LABEL[d.status]}
						</span>
					</div>
				)}
				{d.artifacts.length > 0 && (
					<div className={`mb-deliverable-list${d.artifacts.length > 1 ? " is-multi" : ""}`}>
						{d.artifacts.map((art) => (
							<DeliverableRow
								key={art.id}
								art={art}
								onPreview={onPreviewArtifact}
								onReveal={onRevealArtifact}
								onContinueEdit={triggerContinueEdit}
							/>
						))}
					</div>
				)}
				<DeliveryRecordsDrawer
					recordKey={recordKey}
					records={d.records}
					workerSessionId={d.workerSessionId}
					toolCount={d.toolCount}
					expanded={Boolean(expandedRecords[recordKey])}
					onToggle={toggleRecord}
					onOpenWorker={onOpenWorker}
				/>
			</div>
		);
	};

	const canSubmit = Boolean(draft.trim() || attachments.length > 0);

	const renderItem = (item: ChatItem) => {
		if (item.kind === "user") {
			const hasStatusBadge =
				item.status === "queued" || item.status === "interrupted" || item.status === "cancelled";
			return (
				<div key={item.id} className="mb-row is-user" data-message-id={item.id}>
					<div className="mb-user-stack">
						<div className="mb-user-bubble">
							<div className="mb-user-text">{item.text}</div>
						</div>
						<div className={`mb-user-foot${hasStatusBadge ? " is-visible" : ""}`}>
							{item.status === "queued" && <span className="mb-badge is-neutral">排队中</span>}
							{item.status === "interrupted" && <span className="mb-badge is-danger">已中断</span>}
							{item.status === "cancelled" && <span className="mb-badge is-neutral">已停止</span>}
							<span className="mb-msg-time">{formatShortTime(item.createdAt)}</span>
						</div>
					</div>
				</div>
			);
		}

		if (item.kind === "assistant") {
			const snippet = cleanPlainSummary(item.text).slice(0, 140);
			return (
				<div key={item.id} className="mb-row is-assistant" data-message-id={item.id}>
					<div className={`mb-assistant-body${item.status === "failed" ? " is-error" : ""}`}>
						<SafeMarkdown text={item.text} />
					</div>
					{item.deliveries && item.deliveries.length > 0 && (
						<div className="mb-delivery-stack">{item.deliveries.map((d) => renderDeliveryGroup(item.id, d))}</div>
					)}
					<div className="mb-msg-actions">
						<CopyActionButton text={item.text} />
						<button
							type="button"
							className="mb-msg-action"
							title="引用并追问"
							aria-label="引用并追问"
							onClick={() => {
								onSetQuote({ kind: "message", messageId: item.id, label: "Mini Buddy", snippet });
								composerRef.current?.focus();
							}}
						>
							<Reply size={13.5} />
						</button>
						<span className="mb-msg-time">{formatShortTime(item.createdAt)}</span>
					</div>
				</div>
			);
		}

		if (item.kind === "notification") {
			return (
				<div key={item.id} className={`mb-note-card is-${item.severity}`}>
					<Bell size={14} className={item.severity === "error" ? "mb-tone-danger" : "mb-tone-accent"} />
					<div className="mb-note-body">
						<div className="mb-note-title">{item.title}</div>
						<div className="mb-note-text">{item.text}</div>
					</div>
				</div>
			);
		}

		if (item.kind === "worker_card") {
			// Standalone completed/failed delivery (when no secretary summary exists):
			// keep analysis prose readable with NO heavy task card wrapper!
			if (item.standaloneDelivery) {
				const hasNonOk =
					item.status === "denied" ||
					item.status === "failed" ||
					item.status === "cancelled" ||
					item.status === "interrupted";
				return (
					<div key={item.id} className="mb-row is-assistant" data-worker-card-id={item.workerSessionId}>
						<div className="mb-assistant-head">
							<span className="mb-assistant-avatar" aria-hidden="true">
								<BrandMark size={20} />
							</span>
							<span className="mb-assistant-name">{item.title}</span>
							{hasNonOk && (
								<span
									className={`mb-badge ${item.status === "failed" || item.status === "interrupted" ? "is-danger" : "is-warn"}`}
								>
									{WORKER_STATUS_LABEL[item.status]}
								</span>
							)}
							<span className="mb-msg-time">{formatShortTime(item.finishedAt ?? item.createdAt)}</span>
						</div>
						{item.summary && (
							<div className={`mb-assistant-body${item.status === "failed" ? " is-error" : ""}`}>
								<SafeMarkdown text={item.summary} />
							</div>
						)}
						{item.artifacts.length > 0 && (
							<div className={`mb-deliverable-list${item.artifacts.length > 1 ? " is-multi" : ""}`}>
								{item.artifacts.map((art) => (
									<DeliverableRow
										key={art.id}
										art={art}
										onPreview={onPreviewArtifact}
										onReveal={onRevealArtifact}
										onContinueEdit={triggerContinueEdit}
									/>
								))}
							</div>
						)}
						<DeliveryRecordsDrawer
							recordKey={item.id}
							records={item.records ?? []}
							workerSessionId={item.workerSessionId}
							toolCount={item.toolCount}
							expanded={Boolean(expandedRecords[item.id])}
							onToggle={toggleRecord}
							onOpenWorker={onOpenWorker}
						/>
					</div>
				);
			}

			// Lightweight single-line in-progress anchor (viewable, stoppable, NO fake completion, NO animation).
			return (
				<div key={item.id} className="mb-progress-line" data-worker-card-id={item.workerSessionId}>
					<span className={`mb-dot ${workerDotClass(item.status)}`} aria-hidden="true" />
					<span className="mb-progress-title">
						{WORKER_STATUS_LABEL[item.status]} · {item.title}
					</span>
					<button type="button" className="mb-link-btn" onClick={() => onOpenWorker(item.workerSessionId)}>
						查看详情
					</button>
					{item.runId && onStopWorker && (item.status === "running" || item.status === "queued") && (
						<button
							type="button"
							className="mb-link-btn is-danger"
							onClick={() => void onStopWorker(item.workerSessionId, item.runId as string)}
						>
							停止
						</button>
					)}
				</div>
			);
		}

		if (item.kind === "decision") {
			const noteKey = `${snapshot.activeSessionId}:${item.sessionId}:${item.askId}`;
			return (
				<DecisionCard
					key={item.id}
					card={item}
					noteValue={approvalNotes[noteKey] ?? ""}
					onNoteChange={(val) => onApprovalNoteChange(noteKey, val)}
					onAnswer={onAnswer}
					onDecide={onDecide}
					onOpenWorker={onOpenWorker}
				/>
			);
		}

		if (item.kind === "settled_decision") {
			return <SettledDecisionRow key={item.id} item={item} />;
		}
		return null;
	};

	return (
		<div className="mb-chat-page">
			<div className="mb-chat-scroll" ref={scrollRef} onScroll={checkScrollHints}>
				<div className="mb-chat-column">
					{isEmpty ? (
						<div className="mb-welcome">
							<div className="mb-welcome-hero">
								<div className="mb-welcome-mark-wrap">
									<span className="mb-welcome-halo" aria-hidden="true" />
									<BrandMark size={48} />
								</div>
								<span className={`mb-welcome-status${snapshot.configured ? " is-online" : ""}`}>
									<span className="mb-dot" aria-hidden="true" />
									{snapshot.configured ? "在线" : "首次使用"}
								</span>
								<h1 className="mb-welcome-title">
									{snapshot.configured ? "你好，今天有什么想让我先处理的？" : "欢迎使用 Mini Buddy"}
								</h1>
								<p className="mb-welcome-copy">
									{snapshot.configured
										? "把资料、提醒或待核对的事情直接交代给我；改动文件前一定会先让你确认。"
										: "先连接你的模型服务与授权目录即可开始使用。对话与记录保存在本机；连接远程服务时，发送内容会提交给该服务。"}
								</p>
							</div>

							{snapshot.configured ? (
								<div className="mb-starter-wrap">
									<div className="mb-starter-eyebrow">试试从这些开始</div>
									<section className="mb-starter-grid" aria-label="起步建议">
										{STARTERS.map((s) => {
											const Icon = s.icon;
											return (
												<button
													key={s.key}
													type="button"
													className="mb-starter-card"
													onClick={() => {
														onDraftChange(s.prompt);
														composerRef.current?.focus();
													}}
												>
													<span className="mb-starter-icon" aria-hidden="true">
														<Icon size={16} strokeWidth={1.75} />
													</span>
													<span className="mb-starter-text">
														<span className="mb-starter-title">{s.title}</span>
														<span className="mb-starter-desc">{s.desc}</span>
													</span>
													<ArrowRight size={14} className="mb-starter-arrow" aria-hidden="true" />
												</button>
											);
										})}
									</section>
								</div>
							) : (
								<div className="mb-onboarding-card">
									<div className="mb-onboarding-row">
										<Settings size={18} className="mb-tone-accent" />
										<div className="mb-onboarding-body">
											<strong>完成模型与目录设置</strong>
											<span>支持本地回环服务（免密钥）或通过环境变量连接远程 OpenAI 兼容网关。</span>
										</div>
										<button
											type="button"
											className="mb-btn is-primary"
											onClick={() => onOpenSettings("model")}
										>
											前往设置
										</button>
									</div>
								</div>
							)}
						</div>
					) : (
						<div className="mb-feed">
							{snapshot.hasOlderChat && onLoadOlderChat && (
								<button
									type="button"
									className="mb-older-btn"
									data-testid="btn-load-older"
									disabled={loadingOlder}
									onClick={() => {
										const sc = scrollRef.current;
										if (sc) {
											const scRect = sc.getBoundingClientRect();
											const candidates = sc.querySelectorAll<HTMLElement>(
												"[data-message-id], [data-ask-id], [data-worker-card-id]",
											);
											for (const el of candidates) {
												const r = el.getBoundingClientRect();
												if (r.bottom > scRect.top + 4) {
													const mid = el.getAttribute("data-message-id");
													const aid = el.getAttribute("data-ask-id");
													const wid = el.getAttribute("data-worker-card-id");
													const selector = mid
														? `[data-message-id="${mid}"]`
														: aid
															? `[data-ask-id="${aid}"]`
															: wid
																? `[data-worker-card-id="${wid}"]`
																: "";
													if (selector) {
														olderAnchorRef.current = {
															sessionId: snapshot.activeSessionId,
															selector,
															topOffset: r.top - scRect.top,
															prevLength: snapshot.chat.length,
														};
														break;
													}
												}
											}
										}
										setLoadingOlder(true);
										void onLoadOlderChat().finally(() => {
											setLoadingOlder(false);
										});
									}}
								>
									{loadingOlder ? "正在加载更早记录…" : `查看更早的 ${snapshot.olderChatCount ?? ""} 条记录`}
								</button>
							)}
							{snapshot.chat.map(renderItem)}

							{streaming && (
								<div className="mb-row is-assistant is-streaming" data-testid="streaming-preview">
									<div className="mb-assistant-body">
										<SafeMarkdown text={streaming.text || "正在思考…"} />
										<span className="mb-stream-cursor" aria-hidden="true" />
									</div>
								</div>
							)}

							{blockingRun && (
								<div className="mb-blocker-card" role="alert" data-testid="interrupted-banner">
									<div className="mb-blocker-head">
										<AlertTriangle size={15} className="mb-tone-danger" />
										<strong>上次执行已中断：{blockingRun.summary}</strong>
									</div>
									<p className="mb-blocker-copy">
										{blockingRun.canResume
											? `后续还有 ${blockingRun.queuedAfterCount} 条消息在等待。你可以继续执行，或跳过这一项。`
											: `检测到 ${blockingRun.unknownToolCount} 个操作结果待核实，为避免重复执行，请确认后选择「跳过并继续」。`}
									</p>
									<div className="mb-blocker-actions">
										<button
											type="button"
											className="mb-btn is-sm is-danger-outline"
											disabled={recoveryBusy}
											onClick={() => void onSkipBlocked(snapshot.activeSessionId, blockingRun.runId)}
										>
											跳过并继续
										</button>
										{blockingRun.canResume && (
											<button
												type="button"
												className="mb-btn is-sm is-primary"
												disabled={recoveryBusy}
												onClick={() => void onResumeBlocked(snapshot.activeSessionId, blockingRun.runId)}
											>
												继续执行
											</button>
										)}
									</div>
								</div>
							)}
						</div>
					)}
				</div>
			</div>

			<div className="mb-composer-area">
				<div className="mb-composer-column">
					{(pendingOffscreen && firstPending) || showScrollBottom ? (
						<div className="mb-float-pills">
							<button
								type="button"
								className={`mb-float-pill${pendingOffscreen && firstPending ? " is-warn" : ""}`}
								onClick={() => {
									if (pendingOffscreen && firstPending) {
										jumpToDecision(firstPending.sessionId, firstPending.askId);
									} else {
										handleScrollBottom();
									}
								}}
							>
								{pendingOffscreen && firstPending ? <AlertTriangle size={13} /> : <ArrowDown size={13} />}
								<span>
									{[
										unreadNewCount > 0 ? `${unreadNewCount} 条新消息` : "",
										pendingOffscreen && firstPending ? `${pendingDecisions.length} 项待确认` : "",
									]
										.filter(Boolean)
										.join(" · ") || "回到底部"}
								</span>
							</button>
						</div>
					) : null}

					{bannerError && (
						<div className="mb-banner-error" role="alert">
							<AlertTriangle size={14} className="mb-shrink-0" />
							<span>{bannerError}</span>
							<button type="button" className="mb-icon-btn" aria-label="关闭提示" onClick={onDismissError}>
								<X size={13} />
							</button>
						</div>
					)}

					<div className="mb-composer-card">
						{(quote || attachments.length > 0) && (
							<div className="mb-composer-tray">
								{quote && (
									<div className="mb-chip is-quote">
										{quote.kind === "artifact" ? <FileText size={12.5} /> : <Reply size={12.5} />}
										<span className="mb-chip-text" title={quote.snippet}>
											{quote.kind === "artifact" ? `续改 · ${quote.label}` : `引用 · ${quote.snippet}`}
										</span>
										<button
											type="button"
											className="mb-chip-close"
											aria-label="取消引用"
											onClick={() => onSetQuote(null)}
										>
											<X size={12} />
										</button>
									</div>
								)}
								{attachments.map((file) => (
									<div key={file.fullPath} className="mb-chip">
										<Paperclip size={12} />
										<span className="mb-chip-text" title={file.fullPath}>
											{file.rootLabel}/{file.displayPath}
										</span>
										<button
											type="button"
											className="mb-chip-close"
											aria-label={`移除附件 ${file.displayPath}`}
											onClick={() => onRemoveAttachment(file.fullPath)}
										>
											<X size={12} />
										</button>
									</div>
								))}
							</div>
						)}

						<textarea
							ref={composerRef}
							className="mb-composer-input"
							rows={1}
							data-testid="composer-input"
							placeholder={
								quote?.kind === "artifact"
									? `说明对 ${quote.label} 的修改要求…`
									: quote
										? "输入你的追问…"
										: snapshot.configured
											? "和 Mini Buddy 说点什么…"
											: "先在设置中连接模型服务后即可开始对话…"
							}
							value={draft}
							onChange={(e) => onDraftChange(e.target.value, e.target.selectionStart, e.target.selectionEnd)}
							onKeyDown={(e) => {
								if (e.key === "Escape" && quote) {
									e.preventDefault();
									e.stopPropagation();
									onSetQuote(null);
									return;
								}
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
									e.preventDefault();
									void onSend();
								}
							}}
						/>

						<div className="mb-composer-toolbar">
							<div className="mb-composer-tools">
								<button
									type="button"
									className="mb-composer-icon"
									title="附加已授权目录中的文件引用"
									aria-label="附加文件引用"
									onClick={() => void handleAttachClick()}
								>
									<Paperclip size={16} strokeWidth={1.8} />
								</button>
							</div>
							<div className="mb-composer-send-group">
								{isSecRunning && activeSecRunId ? (
									<button
										type="button"
										data-testid="btn-stop-secretary"
										className="mb-send-btn is-stop"
										title="停止当前回复（不影响后台任务）"
										aria-label="停止当前回复"
										onClick={() => void onStopSecretary(snapshot.activeSessionId, activeSecRunId)}
									>
										<Square size={12} fill="currentColor" />
									</button>
								) : (
									<button
										type="button"
										data-testid="btn-send"
										className="mb-send-btn"
										title="发送（Enter）"
										aria-label="发送"
										disabled={sending || (snapshot.configured && !canSubmit)}
										onClick={() => void onSend()}
									>
										<ArrowUp size={16} strokeWidth={2.2} />
									</button>
								)}
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
