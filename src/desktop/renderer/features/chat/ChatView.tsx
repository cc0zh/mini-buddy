import {
	Alert02Icon,
	ArrowDown02Icon,
	ArrowUp02Icon,
	Cancel01Icon,
	LeftToRightBlockQuoteIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import type { ApprovalMode, ArtifactRef, ChatItem, DesktopSnapshot, DiffLine } from "../../../shared/contracts.ts";
import { getDraftSlot, setDraftSlotText } from "../../app/draftStore.ts";
import { subscribeStreaming } from "../../app/streamingStore.ts";
import type { ComposerQuote } from "../../app/useDraftSlots.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { useHasBlockingModal, useRegisterBlockingModal } from "../../ui/useOverlayFocus.tsx";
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

function SelectionQuoteOverlay({
	scrollRef,
	pageRef,
	composerRef,
	slotKey,
}: {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	pageRef: React.RefObject<HTMLDivElement | null>;
	composerRef: React.RefObject<HTMLTextAreaElement | null>;
	slotKey: string;
}) {
	const [selectionQuote, setSelectionQuote] = useState<{ text: string; left: number; top: number } | null>(null);
	useRegisterBlockingModal(Boolean(selectionQuote));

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
	}, [scrollRef, pageRef]);

	useEffect(() => {
		const sc = scrollRef.current;
		const onSelChange = () => syncSelectionQuote();
		const onScroll = () => setSelectionQuote((prev) => (prev ? null : prev));
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setSelectionQuote((prev) => (prev ? null : prev));
			}
		};
		document.addEventListener("selectionchange", onSelChange);
		document.addEventListener("mouseup", onSelChange);
		sc?.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("selectionchange", onSelChange);
			document.removeEventListener("mouseup", onSelChange);
			sc?.removeEventListener("scroll", onScroll);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [syncSelectionQuote, scrollRef]);

	if (!selectionQuote) return null;

	const handleInsertSelectionQuote = () => {
		const quoted = formatAsBlockquote(selectionQuote.text);
		if (!quoted) {
			setSelectionQuote(null);
			return;
		}
		const curDraft = getDraftSlot(slotKey).text;
		const nextDraft = curDraft.trim() ? `${curDraft.replace(/\s+$/, "")}\n\n${quoted}\n\n` : `${quoted}\n\n`;
		setDraftSlotText(slotKey, nextDraft, nextDraft.length, nextDraft.length);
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

	return (
		<Button
			variant="outline"
			size="xs"
			className="absolute z-[25] h-7 -translate-x-1/2 gap-[5px] rounded-full border border-border-strong bg-popover px-2.5 text-[calc(var(--ui-px)-1px)] font-medium text-[var(--text-strong)] shadow-[var(--shadow-float)] hover:border-control hover:bg-accent hover:text-control"
			data-testid="quote-selection-pill"
			style={{ left: `${selectionQuote.left}px`, top: `${selectionQuote.top}px` }}
			onMouseDown={(e) => e.preventDefault()}
			onClick={handleInsertSelectionQuote}
		>
			<AppIcon icon={LeftToRightBlockQuoteIcon} size={12.5} />
			<span>引用</span>
		</Button>
	);
}

interface ChatViewProps {
	snapshot: DesktopSnapshot;
	slotKey: string;
	onDraftChange: (value: string, selStart?: number, selEnd?: number) => void;
	quote: ComposerQuote | null;
	onSetQuote: (q: ComposerQuote | null) => void;
	onAddAttachments: (files: import("../../../shared/contracts.ts").ReferenceFileItem[]) => void;
	onRemoveAttachment: (fullPath: string) => void;
	approvalNotes: Record<string, string>;
	locateTarget?: { sessionId: string; messageId: string; nonce: number } | null;
	onApprovalNoteChange: (key: string, value: string) => void;
	sending: boolean;
	recoveryBusy: boolean;
	bannerError?: string;
	onDismissError: () => void;
	statusToast?: string;
	onDismissStatusToast?: () => void;
	onQuickOpenProjectDir?: () => void;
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
		allowForSession?: boolean,
	) => Promise<{ ok: boolean; error?: string }>;
	onOpenWorker: (workerSessionId: string) => void;
	onStopWorker?: (workerSessionId: string, runId: string) => Promise<void>;
	onSetApprovalMode?: (mode: ApprovalMode) => Promise<unknown>;
	onRevertCheckpoint?: (
		checkpointId?: string,
		force?: boolean,
	) => Promise<{ ok: boolean; error?: string; text?: string }>;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onRevealPath?: (targetPath: string) => void;
	onOpenDiff?: (title: string, diffLines: DiffLine[], targetPath?: string) => void;
	onOpenSettings: (page?: "model" | "folders") => void;
	onNewConversation?: () => void;
	onOpenBrowser?: () => void;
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
	slotKey,
	onDraftChange,
	quote,
	onSetQuote,
	onAddAttachments,
	onRemoveAttachment,
	approvalNotes,
	locateTarget,
	onApprovalNoteChange,
	sending,
	recoveryBusy,
	bannerError,
	onDismissError,
	statusToast,
	onDismissStatusToast,
	onQuickOpenProjectDir,
	onSend,
	onStopSecretary,
	onResumeBlocked,
	onSkipBlocked,
	onAnswer,
	onDecide,
	onOpenWorker,
	onStopWorker,
	onSetApprovalMode,
	onRevertCheckpoint,
	onPreviewArtifact,
	onRevealArtifact,
	onRevealPath,
	onOpenDiff,
	onOpenSettings,
	onNewConversation,
	onOpenBrowser,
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
	const [workspacePaths, setWorkspacePaths] = useState<string[]>([]);
	const [composerPopupOpen, setComposerPopupOpen] = useState(false);
	const pageRef = useRef<HTMLDivElement>(null);
	const hasBlockingModal = useHasBlockingModal();
	const scrollHintRafRef = useRef<number | null>(null);
	const streamScrollRafRef = useRef<number | null>(null);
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

	const prevDirsKeyRef = useRef<string | null>(null);
	useEffect(() => {
		void lastWatchEventAt;
		if (authorizedDirCount === 0) {
			prevDirsKeyRef.current = authorizedDirsKey;
			setWorkspacePaths([]);
			return;
		}
		const dirsChanged = prevDirsKeyRef.current !== authorizedDirsKey;
		prevDirsKeyRef.current = authorizedDirsKey;
		let cancelled = false;
		const fetchPaths = () => {
			void window.miniBuddy
				?.listWorkspacePaths?.(1500)
				.then((paths) => {
					if (!cancelled && Array.isArray(paths)) {
						setWorkspacePaths(paths);
					}
				})
				.catch(() => {
					// ignore
				});
		};
		if (dirsChanged) {
			fetchPaths();
			return () => {
				cancelled = true;
			};
		}
		// Debounce file_watch refreshes so rapid file writes don't trigger repeated workspace scans.
		const timer = window.setTimeout(fetchPaths, 1500);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [authorizedDirsKey, authorizedDirCount, lastWatchEventAt]);

	const activeWorkers = useMemo(
		() => snapshot.workers.filter((w) => w.status === "running" || w.status === "queued"),
		[snapshot.workers],
	);
	const recentUserPrompts = useMemo(() => extractRecentUserPrompts(snapshot.chat), [snapshot.chat]);
	const recentTurns = useMemo(() => extractRecentTurns(snapshot.chat), [snapshot.chat]);
	const recentFilePaths = useMemo(() => {
		const uniqueRootCount = new Set([...snapshot.config.readDirs, ...snapshot.config.writeDirs]).size;
		return extractRecentFilePaths(snapshot.recentFileChanges, [], uniqueRootCount > 1);
	}, [snapshot.recentFileChanges, snapshot.config.readDirs, snapshot.config.writeDirs]);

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

	const checkScrollHintsNow = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
		const nearBottom = dist <= 96;
		stickToBottomRef.current = nearBottom;
		setShowScrollBottom((prev) => (prev === !nearBottom ? prev : !nearBottom));
		if (nearBottom) setUnreadNewCount((prev) => (prev === 0 ? prev : 0));

		if (firstPending) {
			const card = el.querySelector<HTMLElement>(
				`[data-ask-id="${firstPending.askId}"][data-session-id="${firstPending.sessionId}"]`,
			);
			if (card) {
				const cRect = el.getBoundingClientRect();
				const r = card.getBoundingClientRect();
				const offscreen = r.bottom < cRect.top + 12 || r.top > cRect.bottom - 12;
				setPendingOffscreen((prev) => (prev === offscreen ? prev : offscreen));
			} else {
				setPendingOffscreen((prev) => (prev ? false : prev));
			}
		} else {
			setPendingOffscreen((prev) => (prev ? false : prev));
		}
	}, [firstPending, scrollRef, stickToBottomRef]);

	const checkScrollHints = useCallback(() => {
		if (scrollHintRafRef.current !== null) return;
		scrollHintRafRef.current = window.requestAnimationFrame(() => {
			scrollHintRafRef.current = null;
			checkScrollHintsNow();
		});
	}, [checkScrollHintsNow]);

	useEffect(() => {
		return () => {
			if (scrollHintRafRef.current !== null) {
				window.cancelAnimationFrame(scrollHintRafRef.current);
				scrollHintRafRef.current = null;
			}
			if (streamScrollRafRef.current !== null) {
				window.cancelAnimationFrame(streamScrollRafRef.current);
				streamScrollRafRef.current = null;
			}
		};
	}, []);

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
	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickToBottomRef.current && chatCount >= 0) {
			el.scrollTop = el.scrollHeight;
			setUnreadNewCount(0);
		} else if (chatCount > prevChatLenRef.current && !olderAnchorRef.current) {
			setUnreadNewCount((n) => n + (chatCount - prevChatLenRef.current));
		}
		prevChatLenRef.current = chatCount;
		checkScrollHints();
	}, [chatCount, checkScrollHints, scrollRef, stickToBottomRef]);

	// Keep scroll pinned to bottom during isolated streaming updates without re-rendering ChatView.
	useEffect(() => {
		return subscribeStreaming(() => {
			if (!stickToBottomRef.current || streamScrollRafRef.current !== null) return;
			streamScrollRafRef.current = window.requestAnimationFrame(() => {
				streamScrollRafRef.current = null;
				if (scrollRef.current && stickToBottomRef.current) {
					scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
				}
			});
		});
	}, [scrollRef, stickToBottomRef]);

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

	const triggerContinueEdit = useCallback(
		(art: ArtifactRef) => {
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
		},
		[onSetQuote, composerRef],
	);

	const handleStarterPick = useCallback(
		(prompt: string) => {
			onDraftChange(prompt);
			composerRef.current?.focus();
		},
		[onDraftChange, composerRef],
	);

	const handleFocusComposer = useCallback(() => {
		composerRef.current?.focus();
	}, [composerRef]);

	const handleLoadOlder = useCallback(() => {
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
	}, [onLoadOlderChat, scrollRef, snapshot.activeSessionId, snapshot.chat.length]);

	return (
		<div className="k-chat-page relative flex min-h-0 flex-1 flex-col overflow-hidden" ref={pageRef}>
			<div
				className="k-chat-scroll min-h-0 flex-1 overflow-y-auto px-5 pt-[18px] pb-3 max-[760px]:px-3.5 max-[760px]:pt-2.5 max-[760px]:pb-2 [@media(max-height:580px)]:px-3.5 [@media(max-height:580px)]:pt-2.5 [@media(max-height:580px)]:pb-2"
				ref={scrollRef}
				onScroll={checkScrollHints}
			>
				<div className="k-chat-column mx-auto w-full min-w-0 max-w-[var(--chat-max-w)]">
					<ThreadView
						snapshot={snapshot}
						expandedRecords={expandedRecords}
						onToggleRecord={toggleRecord}
						approvalNotes={approvalNotes}
						onApprovalNoteChange={onApprovalNoteChange}
						recoveryBusy={recoveryBusy}
						loadingOlder={loadingOlder}
						onLoadOlder={onLoadOlderChat ? handleLoadOlder : undefined}
						onStarterPick={handleStarterPick}
						onOpenSettings={onOpenSettings}
						onQuickOpenProjectDir={onQuickOpenProjectDir}
						onSetQuote={onSetQuote}
						onFocusComposer={handleFocusComposer}
						onAnswer={onAnswer}
						onDecide={onDecide}
						onOpenWorker={onOpenWorker}
						onStopWorker={onStopWorker}
						onPreviewArtifact={onPreviewArtifact}
						onRevealArtifact={onRevealArtifact}
						onRevealPath={onRevealPath}
						onContinueEditArtifact={triggerContinueEdit}
						onOpenDiff={onOpenDiff}
						onResumeBlocked={onResumeBlocked}
						onSkipBlocked={onSkipBlocked}
					/>
				</div>
			</div>

			<SelectionQuoteOverlay scrollRef={scrollRef} pageRef={pageRef} composerRef={composerRef} slotKey={slotKey} />

			<div className="shrink-0 bg-card px-5 pt-1.5 pb-3.5 max-[760px]:px-3.5 max-[760px]:pt-1 max-[760px]:pb-2.5 [@media(max-height:580px)]:px-3.5 [@media(max-height:580px)]:pt-1 [@media(max-height:580px)]:pb-2.5">
				<div className="relative mx-auto w-full max-w-[var(--chat-max-w)]">
					{!composerPopupOpen && ((pendingOffscreen && firstPending) || showScrollBottom || turnCount >= 2) ? (
						<div className="mb-2 flex min-h-[26px] items-center justify-between gap-2">
							<div className="flex items-center gap-1.5">
								{pendingOffscreen && firstPending && (
									<Button
										variant="outline"
										size="xs"
										className="k-float-pill h-[26px] gap-1.5 rounded-full border border-[rgba(242,88,27,0.4)] bg-popover px-[11px] text-[calc(var(--ui-px)-1px)] font-medium text-foreground shadow-[var(--shadow-sheet)] hover:bg-accent hover:text-[var(--text-strong)]"
										onClick={() => jumpToDecision(firstPending.sessionId, firstPending.askId)}
									>
										<span
											className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--attention-dot)]"
											aria-hidden="true"
										/>
										<span className="tabular-nums">{pendingDecisions.length} 项待确认</span>
									</Button>
								)}
							</div>
							<div className="ml-auto inline-flex items-center gap-1.5" data-testid="chat-nav-cluster">
								{turnCount >= 2 && (
									<div className="inline-flex items-center gap-px rounded-full border border-border bg-popover p-0.5 shadow-[var(--shadow-sheet)]">
										<Button
											variant="ghost"
											size="icon-xs"
											className="size-[22px] rounded-full text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
											data-testid="btn-nav-prev-turn"
											title="上一条消息 (Alt+↑)"
											aria-label="上一条消息"
											onClick={() => jumpTurn(-1)}
										>
											<AppIcon icon={ArrowUp02Icon} size={13} />
										</Button>
										<Button
											variant="ghost"
											size="icon-xs"
											className="size-[22px] rounded-full text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
											data-testid="btn-nav-next-turn"
											title="下一条消息 (Alt+↓)"
											aria-label="下一条消息"
											onClick={() => jumpTurn(1)}
										>
											<AppIcon icon={ArrowDown02Icon} size={13} />
										</Button>
									</div>
								)}
								{showScrollBottom && (
									<Button
										variant="outline"
										size="xs"
										className="k-float-pill h-[26px] gap-1.5 rounded-full border border-border-strong bg-popover px-[11px] text-[calc(var(--ui-px)-1px)] font-medium text-foreground shadow-[var(--shadow-sheet)] hover:bg-accent hover:text-[var(--text-strong)]"
										data-testid="btn-scroll-bottom"
										aria-label="回到底部"
										onClick={handleScrollBottom}
									>
										<AppIcon icon={ArrowDown02Icon} size={13} />
										<span className="tabular-nums">
											{unreadNewCount > 0 ? `${unreadNewCount} 条新消息` : "回到底部"}
										</span>
									</Button>
								)}
							</div>
						</div>
					) : null}

					{bannerError && (
						<div
							className="mb-2 flex items-center gap-2 rounded-[var(--radius-md)] border border-[rgba(209,52,56,0.25)] bg-danger-soft px-2.5 py-[7px] text-[calc(var(--ui-px)-0.5px)] text-destructive"
							role="alert"
						>
							<AppIcon icon={Alert02Icon} size={14} className="shrink-0" />
							<span className="min-w-0 flex-1">{bannerError}</span>
							<Button
								variant="ghost"
								size="icon-sm"
								className="text-destructive hover:bg-danger-soft hover:text-destructive"
								aria-label="关闭提示"
								onClick={onDismissError}
							>
								<AppIcon icon={Cancel01Icon} size={13} />
							</Button>
						</div>
					)}

					{statusToast && (
						<output
							className="mb-2 flex items-center gap-2 rounded-[var(--radius-md)] border border-border-strong bg-secondary px-2.5 py-[7px] text-[calc(var(--ui-px)-0.5px)] text-foreground"
							data-testid="chat-status-toast"
						>
							<span className="min-w-0 flex-1">{statusToast}</span>
							{onDismissStatusToast && (
								<Button
									variant="ghost"
									size="icon-sm"
									className="text-muted-foreground hover:text-foreground"
									aria-label="关闭状态提示"
									onClick={onDismissStatusToast}
								>
									<AppIcon icon={Cancel01Icon} size={13} />
								</Button>
							)}
						</output>
					)}

					<Composer
						configured={snapshot.configured}
						modelId={snapshot.config.modelId}
						approvalMode={snapshot.config.approvalMode ?? "ask"}
						onSetApprovalMode={onSetApprovalMode}
						onRevertCheckpoint={onRevertCheckpoint}
						authorizedDirCount={authorizedDirCount}
						activeWorkers={activeWorkers}
						activeWorkerCount={activeWorkers.length}
						onStopWorker={onStopWorker}
						onPopupOpenChange={setComposerPopupOpen}
						pendingCount={pendingDecisions.length}
						contextUsage={snapshot.contextUsage}
						onCompactSession={onCompactSession}
						composerGhostTextEnabled={snapshot.config.composerGhostTextEnabled !== false}
						workspacePaths={workspacePaths}
						recentFilePaths={recentFilePaths}
						recentUserPrompts={recentUserPrompts}
						recentTurns={recentTurns}
						slotKey={slotKey}
						onDraftChange={onDraftChange}
						quote={quote}
						onSetQuote={onSetQuote}
						onAttachClick={() => void handleAttachClick()}
						onRemoveAttachment={onRemoveAttachment}
						onOpenSettings={onOpenSettings}
						onNewConversation={onNewConversation}
						onOpenBrowser={onOpenBrowser}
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
