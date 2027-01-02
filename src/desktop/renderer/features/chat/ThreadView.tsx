import {
	Alert02Icon,
	Calendar03Icon,
	Copy01Icon,
	File02Icon,
	FolderSearchIcon,
	MailReply01Icon,
	Notification01Icon,
	Settings01Icon,
	SlidersHorizontalIcon,
	Tick01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import type {
	ArtifactRef,
	ChatItem,
	DeliveryGroup,
	DesktopSnapshot,
	DiffLine,
	WorkerBadgeStatus,
} from "../../../shared/contracts.ts";
import type { ComposerQuote } from "../../app/useDraftSlots.ts";
import { cleanPlainSummary, formatShortTime, WORKER_STATUS_LABEL } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { DecisionCard, SettledDecisionRow } from "./DecisionCard.tsx";
import { DeliverableRow } from "./DeliverableRow.tsx";
import { TimelineRail } from "./TimelineRail.tsx";

const STARTERS = [
	{
		key: "brief",
		icon: File02Icon,
		title: "整理一份会议简报",
		desc: "提炼关键决定、待确认项与行动负责人",
		prompt: "帮我整理最近会议纪要里的关键结论、风险和行动项，并生成一份简洁的 Markdown 简报草稿。",
	},
	{
		key: "schedule",
		icon: Calendar03Icon,
		title: "安排一条定时提醒",
		desc: "按天、工作日或指定时间安静提醒",
		prompt: "帮我创建一个工作日 18:00 的提醒：核对今天已完成事项与明天优先级。",
	},
	{
		key: "files",
		icon: FolderSearchIcon,
		title: "核对目录里的资料",
		desc: "对比说明差异，列出证据与待核实项",
		prompt: "先看看我授权目录里有哪些文档，总结一下它们各自的内容。",
	},
	{
		key: "prefs",
		icon: SlidersHorizontalIcon,
		title: "记住我的偏好习惯",
		desc: "以后起草文档与汇报自动按你的风格来",
		prompt: "记住我的汇报偏好：结论放最前面，条款简洁，避免空泛套话。",
	},
];

function workerDotClass(status: WorkerBadgeStatus): string {
	if (status === "awaiting_approval" || status === "awaiting_input") return "is-attention";
	if (status === "running" || status === "queued") return "is-live";
	if (status === "completed") return "is-accent";
	if (status === "failed" || status === "interrupted") return "is-danger";
	if (status === "denied") return "is-warn";
	return "";
}

function CopyActionButton({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className="k-msg-action"
			title={copied ? "已复制" : "复制回复"}
			aria-label={copied ? "已复制" : "复制回复"}
			onClick={() => {
				void navigator.clipboard?.writeText(text).then(() => {
					setCopied(true);
					window.setTimeout(() => setCopied(false), 1400);
				});
			}}
		>
			<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={13.5} />
		</button>
	);
}

interface ThreadViewProps {
	snapshot: DesktopSnapshot;
	streaming: { runId: string; text: string } | null;
	expandedRecords: Record<string, boolean>;
	onToggleRecord: (key: string) => void;
	approvalNotes: Record<string, string>;
	onApprovalNoteChange: (key: string, value: string) => void;
	recoveryBusy: boolean;
	loadingOlder: boolean;
	onLoadOlder?: () => void;
	onStarterPick: (prompt: string) => void;
	onOpenSettings: (page?: "model" | "folders") => void;
	onSetQuote: (q: ComposerQuote | null) => void;
	onFocusComposer: () => void;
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
	onContinueEditArtifact: (art: ArtifactRef) => void;
	onOpenDiff?: (title: string, diffLines: DiffLine[], targetPath?: string) => void;
	onResumeBlocked: (sessionId: string, runId: string) => Promise<void>;
	onSkipBlocked: (sessionId: string, runId: string) => Promise<void>;
}

export function ThreadView({
	snapshot,
	streaming,
	expandedRecords,
	onToggleRecord,
	approvalNotes,
	onApprovalNoteChange,
	recoveryBusy,
	loadingOlder,
	onLoadOlder,
	onStarterPick,
	onOpenSettings,
	onSetQuote,
	onFocusComposer,
	onAnswer,
	onDecide,
	onOpenWorker,
	onStopWorker,
	onPreviewArtifact,
	onRevealArtifact,
	onContinueEditArtifact,
	onOpenDiff,
	onResumeBlocked,
	onSkipBlocked,
}: ThreadViewProps) {
	const blockingRun = snapshot.secretary.blockingRun;
	const isEmpty = snapshot.chat.length === 0 && !streaming && !blockingRun;

	const renderDeliveryGroup = (parentId: string, d: DeliveryGroup) => {
		const recordKey = `${parentId}:${d.workerSessionId}:${d.runId ?? ""}`;
		const hasHonestNonOk =
			d.status === "denied" || d.status === "failed" || d.status === "cancelled" || d.status === "interrupted";
		return (
			<div key={recordKey} className="k-delivery-block" data-worker-card-id={d.workerSessionId}>
				{hasHonestNonOk && (
					<div className="k-delivery-status-note">
						<span className={`k-dot ${workerDotClass(d.status)}`} aria-hidden="true" />
						<span>
							{d.workerTitle} · {WORKER_STATUS_LABEL[d.status]}
						</span>
					</div>
				)}
				{d.artifacts.length > 0 && (
					<div className="k-deliverable-list">
						{d.artifacts.map((art) => (
							<DeliverableRow
								key={art.id}
								art={art}
								onPreview={onPreviewArtifact}
								onReveal={onRevealArtifact}
								onContinueEdit={onContinueEditArtifact}
							/>
						))}
					</div>
				)}
				<TimelineRail
					recordKey={recordKey}
					records={d.records}
					workerSessionId={d.workerSessionId}
					toolCount={d.toolCount}
					expanded={Boolean(expandedRecords[recordKey])}
					onToggle={onToggleRecord}
					onOpenWorker={onOpenWorker}
				/>
			</div>
		);
	};

	let turnCounter = 0;
	const renderItem = (item: ChatItem) => {
		if (item.kind === "user") {
			const turnIdx = turnCounter++;
			const hasStatusBadge =
				item.status === "queued" || item.status === "interrupted" || item.status === "cancelled";
			return (
				<div key={item.id} className="k-row is-user" data-message-id={item.id} data-turn-index={turnIdx}>
					<div className="k-user-stack">
						<div className="k-user-bubble">
							<div className="k-user-text">{item.text}</div>
						</div>
						<div className={`k-user-foot${hasStatusBadge ? " is-visible" : ""}`}>
							{item.status === "queued" && <span className="k-badge is-neutral">排队中</span>}
							{item.status === "interrupted" && <span className="k-badge is-danger">已中断</span>}
							{item.status === "cancelled" && <span className="k-badge is-neutral">已停止</span>}
							<span className="k-msg-time">{formatShortTime(item.createdAt)}</span>
						</div>
					</div>
				</div>
			);
		}

		if (item.kind === "assistant") {
			const turnIdx = turnCounter++;
			const snippet = cleanPlainSummary(item.text).slice(0, 140);
			return (
				<div key={item.id} className="k-row is-assistant" data-message-id={item.id} data-turn-index={turnIdx}>
					<div className={`k-assistant-body${item.status === "failed" ? " is-error" : ""}`}>
						<SafeMarkdown text={item.text} />
					</div>
					{item.deliveries && item.deliveries.length > 0 && (
						<div className="k-delivery-stack">{item.deliveries.map((d) => renderDeliveryGroup(item.id, d))}</div>
					)}
					<div className="k-msg-actions">
						<CopyActionButton text={item.text} />
						<button
							type="button"
							className="k-msg-action"
							title="引用并追问"
							aria-label="引用并追问"
							onClick={() => {
								onSetQuote({ kind: "message", messageId: item.id, label: "Mini Buddy", snippet });
								onFocusComposer();
							}}
						>
							<AppIcon icon={MailReply01Icon} size={13.5} />
						</button>
						<span className="k-msg-time">{formatShortTime(item.createdAt)}</span>
					</div>
				</div>
			);
		}

		if (item.kind === "notification") {
			return (
				<div key={item.id} className={`k-note-card is-${item.severity}`}>
					<AppIcon
						icon={Notification01Icon}
						size={14}
						className={item.severity === "error" ? "k-tone-danger k-shrink-0" : "k-tone-secondary k-shrink-0"}
					/>
					<div className="k-note-body">
						<div className="k-note-title">{item.title}</div>
						<div className="k-note-text">{item.text}</div>
					</div>
				</div>
			);
		}

		if (item.kind === "worker_card") {
			if (item.standaloneDelivery) {
				const hasNonOk =
					item.status === "denied" ||
					item.status === "failed" ||
					item.status === "cancelled" ||
					item.status === "interrupted";
				return (
					<div key={item.id} className="k-row is-assistant" data-worker-card-id={item.workerSessionId}>
						<div className="k-assistant-head">
							<span className="k-assistant-name">{item.title}</span>
							{hasNonOk && (
								<span
									className={`k-badge ${item.status === "failed" || item.status === "interrupted" ? "is-danger" : "is-warn"}`}
								>
									{WORKER_STATUS_LABEL[item.status]}
								</span>
							)}
							<span className="k-msg-time">{formatShortTime(item.finishedAt ?? item.createdAt)}</span>
						</div>
						{item.summary && (
							<div className={`k-assistant-body${item.status === "failed" ? " is-error" : ""}`}>
								<SafeMarkdown text={item.summary} />
							</div>
						)}
						{item.artifacts.length > 0 && (
							<div className="k-deliverable-list">
								{item.artifacts.map((art) => (
									<DeliverableRow
										key={art.id}
										art={art}
										onPreview={onPreviewArtifact}
										onReveal={onRevealArtifact}
										onContinueEdit={onContinueEditArtifact}
									/>
								))}
							</div>
						)}
						<TimelineRail
							recordKey={item.id}
							records={item.records ?? []}
							workerSessionId={item.workerSessionId}
							toolCount={item.toolCount}
							expanded={Boolean(expandedRecords[item.id])}
							onToggle={onToggleRecord}
							onOpenWorker={onOpenWorker}
						/>
					</div>
				);
			}

			return (
				<div key={item.id} className="k-progress-line" data-worker-card-id={item.workerSessionId}>
					<span className={`k-dot ${workerDotClass(item.status)}`} aria-hidden="true" />
					<span className="k-progress-title">
						{WORKER_STATUS_LABEL[item.status]} · {item.title}
					</span>
					<button type="button" className="k-link-btn" onClick={() => onOpenWorker(item.workerSessionId)}>
						查看详情
					</button>
					{item.runId && onStopWorker && (item.status === "running" || item.status === "queued") && (
						<button
							type="button"
							className="k-link-btn is-danger"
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
					onOpenDiff={onOpenDiff}
				/>
			);
		}

		if (item.kind === "settled_decision") {
			return <SettledDecisionRow key={item.id} item={item} />;
		}
		return null;
	};

	if (isEmpty) {
		return (
			<div className="k-welcome">
				<div className="k-welcome-hero">
					<span className="k-welcome-eyebrow">
						<span className={`k-dot ${snapshot.configured ? "is-accent" : ""}`} aria-hidden="true" />
						<span>{snapshot.configured ? "本地运行时已就绪" : "首次使用"}</span>
					</span>
					<h1 className="k-welcome-title">
						{snapshot.configured ? "你好，今天有什么想让我先处理的？" : "欢迎使用 Mini Buddy"}
					</h1>
					<p className="k-welcome-copy">
						{snapshot.configured
							? "把资料、提醒或待核对的事情直接交代给我；改动文件前一定会先让你确认。"
							: "先连接你的模型服务与授权目录即可开始使用。对话与记录保存在本机；连接远程服务时，发送内容会提交给该服务。"}
					</p>
				</div>

				{snapshot.configured ? (
					<section className="k-starter-grid" aria-label="起步建议">
						{STARTERS.map((s) => (
							<button
								key={s.key}
								type="button"
								className="k-starter-card"
								onClick={() => onStarterPick(s.prompt)}
							>
								<span className="k-starter-icon" aria-hidden="true">
									<AppIcon icon={s.icon} size={15} />
								</span>
								<span className="k-starter-text">
									<span className="k-starter-title">{s.title}</span>
									<span className="k-starter-desc">{s.desc}</span>
								</span>
							</button>
						))}
					</section>
				) : (
					<div className="k-onboarding-card">
						<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
							<AppIcon icon={Settings01Icon} size={18} className="k-tone-secondary k-shrink-0" />
							<div className="k-onboarding-body">
								<strong>完成模型与目录设置</strong>
								<span>支持本地回环服务（免密钥）或通过环境变量连接远程 OpenAI 兼容网关。</span>
							</div>
						</div>
						<button type="button" className="k-btn is-primary" onClick={() => onOpenSettings("model")}>
							前往设置
						</button>
					</div>
				)}
			</div>
		);
	}

	return (
		<div className="k-feed">
			{snapshot.hasOlderChat && onLoadOlder && (
				<button
					type="button"
					className="k-older-btn"
					data-testid="btn-load-older"
					disabled={loadingOlder}
					onClick={onLoadOlder}
				>
					{loadingOlder ? "正在加载更早记录…" : `查看更早的 ${snapshot.olderChatCount ?? ""} 条记录`}
				</button>
			)}

			{snapshot.chat.map(renderItem)}

			{streaming && (
				<div className="k-row is-assistant is-streaming" data-testid="streaming-preview">
					<div className="k-assistant-body">
						<SafeMarkdown text={streaming.text || "正在思考…"} />
						<span className="k-stream-cursor" aria-hidden="true" />
					</div>
				</div>
			)}

			{blockingRun && (
				<div className="k-blocker-card" role="alert" data-testid="interrupted-banner">
					<div className="k-blocker-head">
						<AppIcon icon={Alert02Icon} size={15} className="k-tone-danger" />
						<strong>上次执行已中断：{blockingRun.summary}</strong>
					</div>
					<p className="k-blocker-copy">
						{blockingRun.canResume
							? `后续还有 ${blockingRun.queuedAfterCount} 条消息在等待。你可以继续执行，或跳过这一项。`
							: `检测到 ${blockingRun.unknownToolCount} 个操作结果待核实，为避免重复执行，请确认后选择「跳过并继续」。`}
					</p>
					<div className="k-blocker-actions">
						<button
							type="button"
							className="k-btn is-sm is-danger-outline"
							disabled={recoveryBusy}
							onClick={() => void onSkipBlocked(snapshot.activeSessionId, blockingRun.runId)}
						>
							跳过并继续
						</button>
						{blockingRun.canResume && (
							<button
								type="button"
								className="k-btn is-sm is-primary"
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
	);
}
