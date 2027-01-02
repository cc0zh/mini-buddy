import {
	Alert02Icon,
	ArrowDown02Icon,
	ArrowUp02Icon,
	Cancel01Icon,
	LeftToRightBlockQuoteIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArtifactRef, ChatItem, DesktopSnapshot, DiffLine, ReferenceFileItem } from "../../../shared/contracts.ts";
import type { ComposerQuote } from "../../app/useDraftSlots.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { useHasBlockingModal } from "../../ui/useOverlayFocus.tsx";
import { Composer } from "./Composer.tsx";
import { extractRecentFilePaths, extractRecentTurns, extractRecentUserPrompts } from "./ghostAutocomplete.ts";
import { ThreadView } from "./ThreadView.tsx";

export type { ComposerQuote };

function formatAsBlockquote(rawText: string): string {
	const cleaned = rawText.replace(/\r\n/g, "\n").trim();
	if (!cleaned) return "";
	return cleaned
		.split("\n")
		.map((line) => (line.trim() ? `> ${line}` : ">"))
		.join("\n");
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
	onOpenDiff?: (title: string, diffLines: DiffLine[], targetPath?: string) => void;
	onOpenSettings: (page?: "model" | "folders") => void;
	onLoadOlderChat?: () => Promise<void>;
	onCompactSession?: (sessionId: string) => Promise<{ ok: boolean; error?: string; coveredMessageCount?: number }>;
	scrollRef: React.RefObject<HTMLDivElement | null>;
	composerRef: React.RefObject<HTMLTextAreaElement | null>;
	stickToBottomRef: React.MutableRefObject<boolean>;
	onAttachError: (msg: string) => void;
	onNavigateToScrollTargetRef: React.MutableRefObject<((sessionId: string, askId: string) => void) | null>;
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
	onOpenDiff,
	onOpenSettings,
	onLoadOlderChat,
	onCompactSession,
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
	const [selectionQuote, setSelectionQuote] = useState<{ text: string; left: number; top: number } | null>(null);
	const [workspacePaths, setWorkspacePaths] = useState<string[]>([]);
	const pageRef = useRef<HTMLDivElement>(null);
	const hasBlockingModal = useHasBlockingModal();
	const olderAnchorRef = useRef<{
		sessionId: string;
		selector: string;
		topOffset: number;
		prevLength: number;
	} | null>(null);
	const prevSessionRef = useRef(snapshot.activeSessionId);
	const prevChatLenRef = useRef(snapshot.chat.length);
	const handledLocateNonceRef = useRef<number | null>(null);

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
	const turnCount = useMemo(
		() => snapshot.chat.filter((i) => i.kind === "user" || i.kind === "assistant").length,
		[snapshot.chat],
	);
	const firstPending = pendingDecisions[0];
	const activeSecRunId = snapshot.secretary.activeRunId;
	const isSecRunning = Boolean(activeSecRunId && snapshot.secretary.status === "running");

	const authorizedDirsKey = useMemo(
		() => `${snapshot.config.writeDirs.join("|")}::${snapshot.config.readDirs.join("|")}`,
		[snapshot.config.writeDirs, snapshot.config.readDirs],
	);
	const authorizedDirCount = snapshot.config.readDirs.length + snapshot.config.writeDirs.length;
	const lastWatchEventAt = snapshot.watcherStatus?.lastEventAt ?? 0;

	useEffect(() => {
		void authorizedDirsKey;
		void lastWatchEventAt;
		if (authorizedDirCount === 0) {
			setWorkspacePaths([]);
			return;
		}
		let cancelled = false;
		void window.miniBuddy
			?.listWorkspacePaths?.(250)
			.then((paths) => {
				if (!cancelled && Array.isArray(paths)) {
					setWorkspacePaths(paths);
				}
			})
			.catch(() => {
				// ignore
			});
		return () => {
			cancelled = true;
		};
	}, [authorizedDirsKey, authorizedDirCount, lastWatchEventAt]);

	const recentUserPrompts = useMemo(() => extractRecentUserPrompts(snapshot.chat), [snapshot.chat]);
	const recentTurns = useMemo(() => extractRecentTurns(snapshot.chat), [snapshot.chat]);
	const recentFilePaths = useMemo(() => {
		const uniqueRootCount = new Set([...snapshot.config.readDirs, ...snapshot.config.writeDirs]).size;
		return extractRecentFilePaths(snapshot.recentFileChanges, attachments, uniqueRootCount > 1);
	}, [snapshot.recentFileChanges, attachments, snapshot.config.readDirs, snapshot.config.writeDirs]);

	const jumpTurn = useCallback(
		(direction: -1 | 1) => {
			const sc = scrollRef.current;
			if (!sc) return;
			const turns = Array.from(sc.querySelectorAll<HTMLElement>("[data-turn-index]"));
			if (turns.length === 0) return;
			const scRect = sc.getBoundingClientRect();
			const anchorY = scRect.top + 28;
			let target: HTMLElement | undefined;

			if (direction === -1) {
				// Find the last turn whose top is meaningfully above the current viewport anchor.
				for (let i = turns.length - 1; i >= 0; i--) {
					const r = turns[i]!.getBoundingClientRect();
					if (r.top < anchorY - 12) {
						target = turns[i];
						break;
					}
				}
				if (!target) target = turns[0];
			} else {
				// Find the first turn whose top is meaningfully below the current viewport anchor.
				for (let i = 0; i < turns.length; i++) {
					const r = turns[i]!.getBoundingClientRect();
					if (r.top > anchorY + 12) {
						target = turns[i];
						break;
					}
				}
				if (!target) target = turns[turns.length - 1];
			}

			if (!target) return;
			stickToBottomRef.current = false;
			const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
			target.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
			target.classList.remove("is-locate-flash");
			void target.offsetWidth;
			target.classList.add("is-locate-flash");
			window.setTimeout(() => target?.classList.remove("is-locate-flash"), 700);
		},
		[scrollRef, stickToBottomRef],
	);

	// Alt+ArrowUp / Alt+ArrowDown turn-by-turn navigation
	useEffect(() => {
		if (turnCount < 2) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (hasBlockingModal) return;
			if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
			if (e.key === "ArrowUp") {
				e.preventDefault();
				jumpTurn(-1);
			} else if (e.key === "ArrowDown") {
				e.preventDefault();
				jumpTurn(1);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [turnCount, hasBlockingModal, jumpTurn]);

	// Quote Selection floating pill when user selects text inside a chat message
	const syncSelectionQuote = useCallback(() => {
		const sc = scrollRef.current;
		const page = pageRef.current;
		if (!sc || !page) {
			setSelectionQuote(null);
			return;
		}
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
			setSelectionQuote(null);
			return;
		}
		const text = sel.toString().trim();
		if (!text) {
			setSelectionQuote(null);
			return;
		}
		const range = sel.getRangeAt(0);
		const commonNode = range.commonAncestorContainer;
		const commonEl = commonNode instanceof HTMLElement ? commonNode : commonNode.parentElement;
		if (!commonEl || !sc.contains(commonEl)) {
			setSelectionQuote(null);
			return;
		}
		if (commonEl.closest("input, textarea, button, .k-composer-card")) {
			setSelectionQuote(null);
			return;
		}
		if (!commonEl.closest(".k-user-text, .k-assistant-body")) {
			setSelectionQuote(null);
			return;
		}
		const rect = range.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) {
			setSelectionQuote(null);
			return;
		}
		const pageRect = page.getBoundingClientRect();
		const rawLeft = rect.left + rect.width / 2 - pageRect.left;
		const clampedLeft = Math.max(52, Math.min(pageRect.width - 52, rawLeft));
		const rawTop = rect.top - pageRect.top - 36;
		const clampedTop = rawTop < 8 ? Math.min(pageRect.height - 96, rect.bottom - pageRect.top + 8) : rawTop;
		setSelectionQuote({ text, left: clampedLeft, top: clampedTop });
	}, [scrollRef]);

	useEffect(() => {
		const onSelChange = () => syncSelectionQuote();
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && selectionQuote) {
				setSelectionQuote(null);
			}
		};
		document.addEventListener("selectionchange", onSelChange);
		document.addEventListener("mouseup", onSelChange);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("selectionchange", onSelChange);
			document.removeEventListener("mouseup", onSelChange);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [syncSelectionQuote, selectionQuote]);

	const handleInsertSelectionQuote = () => {
		if (!selectionQuote) return;
		const quoted = formatAsBlockquote(selectionQuote.text);
		if (!quoted) {
			setSelectionQuote(null);
			return;
		}
		const nextDraft = draft.trim() ? `${draft.replace(/\s+$/, "")}\n\n${quoted}\n\n` : `${quoted}\n\n`;
		onDraftChange(nextDraft, nextDraft.length, nextDraft.length);
		window.getSelection()?.removeAllRanges();
		setSelectionQuote(null);
		window.requestAnimationFrame(() => {
			const el = composerRef.current;
			if (!el) return;
			el.focus();
			try {
				el.setSelectionRange(nextDraft.length, nextDraft.length);
			} catch {
				// ignore
			}
		});
	};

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

	// Auto-expand collapsed TimelineRail and scroll ONCE per locate nonce.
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

	const handleLoadOlder = () => {
		if (!onLoadOlderChat) return;
		const sc = scrollRef.current;
		if (sc) {
			const scRect = sc.getBoundingClientRect();
			const candidates = sc.querySelectorAll<HTMLElement>("[data-message-id], [data-ask-id], [data-worker-card-id]");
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
	};

	return (
		<div className="k-chat-page" ref={pageRef}>
			<div
				className="k-chat-scroll"
				ref={scrollRef}
				onScroll={() => {
					checkScrollHints();
					if (selectionQuote) setSelectionQuote(null);
				}}
			>
				<div className="k-chat-column">
					<ThreadView
						snapshot={snapshot}
						streaming={streaming}
						expandedRecords={expandedRecords}
						onToggleRecord={toggleRecord}
						approvalNotes={approvalNotes}
						onApprovalNoteChange={onApprovalNoteChange}
						recoveryBusy={recoveryBusy}
						loadingOlder={loadingOlder}
						onLoadOlder={onLoadOlderChat ? handleLoadOlder : undefined}
						onStarterPick={(prompt) => {
							onDraftChange(prompt);
							composerRef.current?.focus();
						}}
						onOpenSettings={onOpenSettings}
						onSetQuote={onSetQuote}
						onFocusComposer={() => composerRef.current?.focus()}
						onAnswer={onAnswer}
						onDecide={onDecide}
						onOpenWorker={onOpenWorker}
						onStopWorker={onStopWorker}
						onPreviewArtifact={onPreviewArtifact}
						onRevealArtifact={onRevealArtifact}
						onContinueEditArtifact={triggerContinueEdit}
						onOpenDiff={onOpenDiff}
						onResumeBlocked={onResumeBlocked}
						onSkipBlocked={onSkipBlocked}
					/>
				</div>
			</div>

			{selectionQuote && (
				<button
					type="button"
					className="k-quote-float-pill"
					data-testid="quote-selection-pill"
					style={{ left: `${selectionQuote.left}px`, top: `${selectionQuote.top}px` }}
					onMouseDown={(e) => e.preventDefault()}
					onClick={handleInsertSelectionQuote}
				>
					<AppIcon icon={LeftToRightBlockQuoteIcon} size={12.5} />
					<span>引用</span>
				</button>
			)}

			<div className="k-composer-area">
				<div className="k-composer-column">
					{(pendingOffscreen && firstPending) || showScrollBottom || turnCount >= 2 ? (
						<div className="k-float-bar">
							<div className="k-float-bar-left">
								{pendingOffscreen && firstPending && (
									<button
										type="button"
										className="k-float-pill is-warn"
										onClick={() => jumpToDecision(firstPending.sessionId, firstPending.askId)}
									>
										<span className="k-dot is-attention" aria-hidden="true" />
										<span className="k-tabular">{pendingDecisions.length} 项待确认</span>
									</button>
								)}
							</div>
							<div className="k-chat-nav-cluster" data-testid="chat-nav-cluster">
								{turnCount >= 2 && (
									<div className="k-nav-turn-group">
										<button
											type="button"
											className="k-nav-cluster-btn"
											data-testid="btn-nav-prev-turn"
											title="上一条消息 (Alt+↑)"
											aria-label="上一条消息"
											onClick={() => jumpTurn(-1)}
										>
											<AppIcon icon={ArrowUp02Icon} size={13} />
										</button>
										<button
											type="button"
											className="k-nav-cluster-btn"
											data-testid="btn-nav-next-turn"
											title="下一条消息 (Alt+↓)"
											aria-label="下一条消息"
											onClick={() => jumpTurn(1)}
										>
											<AppIcon icon={ArrowDown02Icon} size={13} />
										</button>
									</div>
								)}
								{showScrollBottom && (
									<button
										type="button"
										className="k-float-pill"
										data-testid="btn-scroll-bottom"
										onClick={handleScrollBottom}
									>
										<AppIcon icon={ArrowDown02Icon} size={13} />
										<span className="k-tabular">
											{unreadNewCount > 0 ? `${unreadNewCount} 条新消息` : "回到底部"}
										</span>
									</button>
								)}
							</div>
						</div>
					) : null}

					{bannerError && (
						<div className="k-banner-error" role="alert">
							<AppIcon icon={Alert02Icon} size={14} className="k-shrink-0" />
							<span>{bannerError}</span>
							<button type="button" className="k-icon-btn" aria-label="关闭提示" onClick={onDismissError}>
								<AppIcon icon={Cancel01Icon} size={13} />
							</button>
						</div>
					)}

					<Composer
						configured={snapshot.configured}
						modelId={snapshot.config.modelId}
						authorizedDirCount={authorizedDirCount}
						activeWorkerCount={
							snapshot.workers.filter((w) => w.status === "running" || w.status === "queued").length
						}
						pendingCount={pendingDecisions.length}
						contextUsage={snapshot.contextUsage}
						onCompactSession={onCompactSession}
						composerGhostTextEnabled={snapshot.config.composerGhostTextEnabled !== false}
						workspacePaths={workspacePaths}
						recentFilePaths={recentFilePaths}
						recentUserPrompts={recentUserPrompts}
						recentTurns={recentTurns}
						draft={draft}
						onDraftChange={onDraftChange}
						quote={quote}
						onSetQuote={onSetQuote}
						attachments={attachments}
						onAttachClick={() => void handleAttachClick()}
						onRemoveAttachment={onRemoveAttachment}
						onOpenSettings={onOpenSettings}
						sending={sending}
						isSecRunning={isSecRunning}
						activeSecRunId={activeSecRunId}
						activeSessionId={snapshot.activeSessionId}
						onSend={() => onSend()}
						onStopSecretary={onStopSecretary}
						composerRef={composerRef}
					/>
				</div>
			</div>
		</div>
	);
}
