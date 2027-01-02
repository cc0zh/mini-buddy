import {
	ArrowUp02Icon,
	Attachment01Icon,
	Cancel01Icon,
	CpuIcon,
	File02Icon,
	Folder01Icon,
	MailReply01Icon,
	StopIcon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Kbd } from "@/components/ui/kbd.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { cn } from "@/lib/utils.ts";
import type {
	ApprovalMode,
	ReferenceFileItem,
	SessionContextUsageView,
	WorkerSummaryView,
} from "../../../shared/contracts.ts";
import type { ComposerQuote } from "../../app/useDraftSlots.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { ContextMeter } from "./ContextMeter.tsx";
import {
	AI_GHOST_DEBOUNCE_MS,
	canShowGhostText,
	matchLocalGhostSuggestion,
	shouldTriggerAiGhostText,
} from "./ghostAutocomplete.ts";

// Shared box-model and typographic metrics to guarantee pixel-exact alignment
// between the pointer-events-none ghost-text mirror layer and the <textarea>.
const COMPOSER_TEXT_METRICS =
	"box-border px-1 py-0.5 font-[inherit] font-normal text-[length:var(--prose-px)] tracking-[inherit] leading-[1.55] [font-kerning:normal] whitespace-pre-wrap break-words [overflow-wrap:break-word]";

interface ComposerProps {
	configured: boolean;
	modelId: string;
	approvalMode?: ApprovalMode;
	onSetApprovalMode?: (mode: ApprovalMode) => Promise<unknown>;
	onRevertCheckpoint?: (
		checkpointId?: string,
		force?: boolean,
	) => Promise<{ ok: boolean; error?: string; text?: string }>;
	authorizedDirCount: number;
	activeWorkers?: readonly WorkerSummaryView[];
	activeWorkerCount: number;
	onStopWorker?: (workerSessionId: string, runId: string) => Promise<void>;
	onPopupOpenChange?: (open: boolean) => void;
	pendingCount: number;
	contextUsage?: SessionContextUsageView;
	onCompactSession?: (sessionId: string) => Promise<{ ok: boolean; error?: string; coveredMessageCount?: number }>;
	composerGhostTextEnabled?: boolean;
	workspacePaths?: readonly string[];
	recentFilePaths?: readonly string[];
	recentUserPrompts?: readonly string[];
	recentTurns?: Array<{ role: "user" | "assistant"; text: string }>;
	draft: string;
	onDraftChange: (value: string, selStart?: number, selEnd?: number) => void;
	quote: ComposerQuote | null;
	onSetQuote: (q: ComposerQuote | null) => void;
	attachments: ReferenceFileItem[];
	onAttachClick: () => void;
	onRemoveAttachment: (fullPath: string) => void;
	onOpenSettings: (page?: "model" | "folders") => void;
	onNewConversation?: () => void;
	onOpenBrowser?: () => void;
	sending: boolean;
	isSecRunning: boolean;
	activeSecRunId?: string;
	activeSessionId: string;
	onSend: () => Promise<void>;
	onStopSecretary: (sessionId: string, runId: string) => Promise<void>;
	composerRef: RefObject<HTMLTextAreaElement | null>;
}

const EMPTY_LIST: readonly string[] = [];

export type SlashCommandId = "new" | "compact" | "mode" | "stop" | "undo" | "settings" | "browser" | "clear";

export interface SlashCommandItem {
	id: SlashCommandId;
	command: `/${SlashCommandId}`;
	label: string;
	description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandItem[] = [
	{ id: "new", command: "/new", label: "新建对话", description: "创建一个新的对话线程" },
	{ id: "compact", command: "/compact", label: "压缩上下文", description: "整理并压缩当前会话上下文" },
	{
		id: "mode",
		command: "/mode",
		label: "切换审批模式",
		description: "在 Ask（逐次确认）与 Auto-Edit（自动改文）间切换",
	},
	{ id: "stop", command: "/stop", label: "停止运行", description: "停止当前回复或正在运行的后台任务" },
	{ id: "undo", command: "/undo", label: "撤销上次修改", description: "恢复最近一次文件检查点修改" },
	{ id: "settings", command: "/settings", label: "打开设置", description: "配置模型、目录与外观偏好" },
	{ id: "browser", command: "/browser", label: "内置浏览器", description: "在侧边栏打开网页预览" },
	{ id: "clear", command: "/clear", label: "清空输入", description: "清除当前输入框草稿" },
];

export function matchSlashCommands(draft: string): SlashCommandItem[] {
	if (!draft.startsWith("/") || /\s/.test(draft)) return [];
	const q = draft.slice(1).toLowerCase();
	if (!q) return [...SLASH_COMMANDS];
	return SLASH_COMMANDS.filter(
		(item) => item.id.includes(q) || item.command.includes(q) || item.label.toLowerCase().includes(q),
	);
}

function fuzzyMatchPath(candidate: string, query: string): boolean {
	if (!query) return true;
	const target = candidate.toLowerCase();
	const q = query.toLowerCase();
	if (target.includes(q)) return true;
	let qi = 0;
	for (let i = 0; i < target.length && qi < q.length; i += 1) {
		if (target[i] === q[qi]) qi += 1;
	}
	return qi === q.length;
}

export interface AtFileMatchResult {
	tokenStart: number;
	query: string;
	items: string[];
	emptyReason?: "no_dirs" | "no_matches";
}

export function matchAtFileCandidates(
	draft: string,
	selectionEnd: number,
	recentFilePaths: readonly string[],
	workspacePaths: readonly string[],
	limit = 8,
): AtFileMatchResult | null {
	const beforeCaret = draft.slice(0, selectionEnd);
	const m = /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret);
	if (!m) return null;
	const query = m[1] ?? "";
	const tokenStart = beforeCaret.length - query.length - 1;
	const seen = new Set<string>();
	const pool: string[] = [];
	for (const p of recentFilePaths) {
		if (p && !seen.has(p)) {
			seen.add(p);
			pool.push(p);
		}
	}
	for (const p of workspacePaths) {
		if (p && !seen.has(p)) {
			seen.add(p);
			pool.push(p);
		}
	}
	if (pool.length === 0) {
		return { tokenStart, query, items: [], emptyReason: "no_dirs" };
	}
	const matched = pool.filter((p) => fuzzyMatchPath(p, query));
	if (matched.length === 0) {
		return { tokenStart, query, items: [], emptyReason: "no_matches" };
	}
	// If the user already completed an exact match and there are no other candidates, hide the popover.
	if (matched.length === 1 && matched[0] === query) return null;
	return { tokenStart, query, items: matched.slice(0, limit) };
}

export function stepPromptHistory(
	state: { index: number; savedDraft: string },
	direction: "up" | "down",
	history: readonly string[],
	currentDraft: string,
): { nextDraft: string; nextIndex: number; nextSavedDraft: string } | null {
	if (direction === "up") {
		if (history.length === 0) return null;
		if (state.index === -1) {
			return { nextDraft: history[0]!, nextIndex: 0, nextSavedDraft: currentDraft };
		}
		if (state.index + 1 < history.length) {
			return {
				nextDraft: history[state.index + 1]!,
				nextIndex: state.index + 1,
				nextSavedDraft: state.savedDraft,
			};
		}
		return null;
	}
	if (state.index === -1) return null;
	if (state.index === 0) {
		return { nextDraft: state.savedDraft, nextIndex: -1, nextSavedDraft: "" };
	}
	return {
		nextDraft: history[state.index - 1]!,
		nextIndex: state.index - 1,
		nextSavedDraft: state.savedDraft,
	};
}

export function Composer({
	configured,
	modelId,
	approvalMode = "ask",
	onSetApprovalMode,
	onRevertCheckpoint,
	authorizedDirCount,
	activeWorkers,
	activeWorkerCount,
	onStopWorker,
	onPopupOpenChange,
	pendingCount,
	contextUsage,
	onCompactSession,
	composerGhostTextEnabled = true,
	workspacePaths = EMPTY_LIST,
	recentFilePaths = EMPTY_LIST,
	recentUserPrompts = EMPTY_LIST,
	recentTurns,
	draft,
	onDraftChange,
	quote,
	onSetQuote,
	attachments,
	onAttachClick,
	onRemoveAttachment,
	onOpenSettings,
	onNewConversation,
	onOpenBrowser,
	sending,
	isSecRunning,
	activeSecRunId,
	activeSessionId,
	onSend,
	onStopSecretary,
	composerRef,
}: ComposerProps) {
	const ghostLayerRef = useRef<HTMLDivElement | null>(null);
	const menuListRef = useRef<HTMLDivElement | null>(null);
	const isComposingRef = useRef(false);
	const aiReqSeqRef = useRef(0);
	const inFlightReqIdRef = useRef<string | null>(null);
	const debounceTimerRef = useRef<number | null>(null);
	const recentTurnsRef = useRef(recentTurns);
	recentTurnsRef.current = recentTurns;

	const [isComposing, setIsComposing] = useState(false);
	const [focused, setFocused] = useState(false);
	const [selection, setSelection] = useState<{ start: number; end: number }>({
		start: draft.length,
		end: draft.length,
	});
	const [dismissedForDraft, setDismissedForDraft] = useState<string | null>(null);
	const [dismissedMenuDraft, setDismissedMenuDraft] = useState<string | null>(null);
	const [menuIndex, setMenuIndex] = useState(0);
	const [historyState, setHistoryState] = useState<{ index: number; savedDraft: string }>({
		index: -1,
		savedDraft: "",
	});
	const [aiSuggestion, setAiSuggestion] = useState<{ draft: string; suffix: string } | null>(null);

	const cancelPendingAiGhost = useCallback(() => {
		if (debounceTimerRef.current !== null) {
			window.clearTimeout(debounceTimerRef.current);
			debounceTimerRef.current = null;
		}
		if (inFlightReqIdRef.current) {
			const id = inFlightReqIdRef.current;
			inFlightReqIdRef.current = null;
			void window.miniBuddy?.cancelComposerGhostText?.(id);
		}
	}, []);

	// Reset ghost state & cancel in-flight requests on session switch or unmount.
	useEffect(() => {
		void activeSessionId;
		aiReqSeqRef.current++;
		cancelPendingAiGhost();
		setAiSuggestion(null);
		setDismissedForDraft(null);
		setDismissedMenuDraft(null);
		setHistoryState({ index: -1, savedDraft: "" });
		return () => {
			aiReqSeqRef.current++;
			cancelPendingAiGhost();
		};
	}, [activeSessionId, cancelPendingAiGhost]);

	// Keep caret selection synced when draft changes externally (e.g. quote insertion, starter pick, clear after send).
	useEffect(() => {
		const el = composerRef.current;
		if (el && document.activeElement === el) {
			setSelection({ start: el.selectionStart ?? draft.length, end: el.selectionEnd ?? draft.length });
		} else {
			setSelection({ start: draft.length, end: draft.length });
		}
		if (dismissedForDraft !== null && dismissedForDraft !== draft) {
			setDismissedForDraft(null);
		}
		if (dismissedMenuDraft !== null && dismissedMenuDraft !== draft) {
			setDismissedMenuDraft(null);
		}
	}, [draft, composerRef, dismissedForDraft, dismissedMenuDraft]);

	const syncSelectionFromEl = useCallback(() => {
		const el = composerRef.current;
		if (!el) return;
		const start = el.selectionStart ?? el.value.length;
		const end = el.selectionEnd ?? el.value.length;
		setSelection((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
	}, [composerRef]);

	const ghostEligible = canShowGhostText({
		draft,
		selectionStart: selection.start,
		selectionEnd: selection.end,
		isComposing,
		dismissedForDraft,
	});

	// Tier 1: synchronous, zero-latency local completion (`@` file path or recent user prompt prefix).
	const localMatch = useMemo(() => {
		if (!ghostEligible) return null;
		return matchLocalGhostSuggestion({
			draft,
			workspacePaths,
			recentUserPrompts,
			recentFilePaths,
		});
	}, [ghostEligible, draft, workspacePaths, recentUserPrompts, recentFilePaths]);

	// Tier 2: debounced, strictly cancellable pure-text AI inline continuation.
	useEffect(() => {
		aiReqSeqRef.current++;
		cancelPendingAiGhost();
		setAiSuggestion((prev) => (prev && prev.draft === draft ? prev : null));

		const canAi = shouldTriggerAiGhostText({
			draft,
			selectionStart: selection.start,
			selectionEnd: selection.end,
			isComposing,
			dismissedForDraft,
			enabled: composerGhostTextEnabled,
			configured,
			focused,
			isBusy: sending || isSecRunning,
			hasLocalMatch: localMatch !== null,
		});
		if (!canAi) return;

		const seq = aiReqSeqRef.current;
		const targetDraft = draft;
		const targetSessionId = activeSessionId;
		debounceTimerRef.current = window.setTimeout(() => {
			debounceTimerRef.current = null;
			if (aiReqSeqRef.current !== seq) return;
			const requestId = `ghost_${Date.now()}_${seq}`;
			inFlightReqIdRef.current = requestId;
			void window.miniBuddy
				?.completeComposerGhostText?.({
					requestId,
					sessionId: targetSessionId,
					prefix: targetDraft,
					recentTurns: recentTurnsRef.current,
				})
				.then((res) => {
					if (inFlightReqIdRef.current === requestId) {
						inFlightReqIdRef.current = null;
					}
					if (aiReqSeqRef.current !== seq || !res?.ok || res.aborted) return;
					if (res.suggestion) {
						setAiSuggestion({ draft: targetDraft, suffix: res.suggestion });
					}
				})
				.catch(() => {
					if (inFlightReqIdRef.current === requestId) {
						inFlightReqIdRef.current = null;
					}
				});
		}, AI_GHOST_DEBOUNCE_MS);

		return () => {
			aiReqSeqRef.current++;
			cancelPendingAiGhost();
		};
	}, [
		draft,
		selection.start,
		selection.end,
		isComposing,
		dismissedForDraft,
		composerGhostTextEnabled,
		configured,
		focused,
		sending,
		isSecRunning,
		localMatch,
		activeSessionId,
		cancelPendingAiGhost,
	]);

	const activeGhostSuffix = ghostEligible
		? (localMatch?.suffix ?? (aiSuggestion?.draft === draft ? aiSuggestion.suffix : ""))
		: "";
	const activeGhostSource = localMatch
		? localMatch.source
		: aiSuggestion?.draft === draft && aiSuggestion.suffix
			? "ai"
			: null;

	const syncGhostLayerGeometry = useCallback(() => {
		const el = composerRef.current;
		const ghost = ghostLayerRef.current;
		if (!el || !ghost) return;
		ghost.scrollTop = el.scrollTop;
		ghost.scrollLeft = el.scrollLeft;
		ghost.style.width = `${el.clientWidth}px`;
	}, [composerRef]);

	useLayoutEffect(() => {
		void draft;
		void activeGhostSuffix;
		const el = composerRef.current;
		if (!el) return;
		el.style.height = "auto";
		const ghostH = activeGhostSuffix ? (ghostLayerRef.current?.scrollHeight ?? 0) : 0;
		el.style.height = `${Math.min(Math.max(el.scrollHeight, ghostH), 160)}px`;
		syncGhostLayerGeometry();
	}, [draft, activeGhostSuffix, composerRef, syncGhostLayerGeometry]);

	const acceptGhostSuggestion = useCallback(() => {
		if (!activeGhostSuffix) return;
		const next = draft + activeGhostSuffix;
		aiReqSeqRef.current++;
		cancelPendingAiGhost();
		setAiSuggestion(null);
		setDismissedForDraft(null);
		onDraftChange(next, next.length, next.length);
		setSelection({ start: next.length, end: next.length });
		window.requestAnimationFrame(() => {
			const el = composerRef.current;
			if (!el) return;
			try {
				el.setSelectionRange(next.length, next.length);
			} catch {
				// ignore
			}
			syncGhostLayerGeometry();
		});
	}, [activeGhostSuffix, draft, cancelPendingAiGhost, onDraftChange, composerRef, syncGhostLayerGeometry]);

	const dismissGhostSuggestion = useCallback(() => {
		aiReqSeqRef.current++;
		cancelPendingAiGhost();
		setAiSuggestion(null);
		setDismissedForDraft(draft);
	}, [draft, cancelPendingAiGhost]);

	const isSlashQuery = !isComposing && dismissedMenuDraft !== draft && draft.startsWith("/") && !/\s/.test(draft);
	const slashMatches = useMemo(() => {
		if (!isSlashQuery) return [];
		return matchSlashCommands(draft);
	}, [draft, isSlashQuery]);

	const atFileMatch = useMemo(() => {
		if (isComposing || dismissedMenuDraft === draft || isSlashQuery) return null;
		if (selection.start !== selection.end) return null;
		return matchAtFileCandidates(draft, selection.end, recentFilePaths, workspacePaths);
	}, [
		draft,
		selection.start,
		selection.end,
		isComposing,
		dismissedMenuDraft,
		isSlashQuery,
		recentFilePaths,
		workspacePaths,
	]);

	const activeMenuKind: "slash" | "at" | null = isSlashQuery ? "slash" : atFileMatch ? "at" : null;
	const activeMenuLength =
		activeMenuKind === "slash" ? slashMatches.length : activeMenuKind === "at" ? (atFileMatch?.items.length ?? 0) : 0;

	useEffect(() => {
		onPopupOpenChange?.(activeMenuKind !== null);
		return () => {
			onPopupOpenChange?.(false);
		};
	}, [activeMenuKind, onPopupOpenChange]);

	useEffect(() => {
		void activeMenuKind;
		void draft;
		void activeMenuLength;
		setMenuIndex(0);
	}, [activeMenuKind, draft, activeMenuLength]);

	useEffect(() => {
		if (!activeMenuKind || activeMenuLength === 0) return;
		const activeEl = menuListRef.current?.querySelector<HTMLElement>(`#composer-menu-opt-${menuIndex}`);
		activeEl?.scrollIntoView?.({ block: "nearest" });
	}, [activeMenuKind, activeMenuLength, menuIndex]);

	const executeSlashCommand = useCallback(
		(cmd: SlashCommandItem) => {
			onDraftChange("", 0, 0);
			setDismissedMenuDraft(null);
			setHistoryState({ index: -1, savedDraft: "" });
			if (cmd.id === "new") {
				onNewConversation?.();
			} else if (cmd.id === "compact") {
				void onCompactSession?.(activeSessionId);
			} else if (cmd.id === "mode") {
				void onSetApprovalMode?.(approvalMode === "ask" ? "auto-edit" : "ask");
			} else if (cmd.id === "stop") {
				if (isSecRunning && activeSecRunId) {
					void onStopSecretary(activeSessionId, activeSecRunId);
				} else if (activeWorkers && onStopWorker) {
					for (const w of activeWorkers) {
						if (w.status === "running" && w.latestRunId) {
							void onStopWorker(w.sessionId, w.latestRunId);
						}
					}
				}
			} else if (cmd.id === "undo") {
				void onRevertCheckpoint?.();
			} else if (cmd.id === "settings") {
				onOpenSettings();
			} else if (cmd.id === "browser") {
				onOpenBrowser?.();
			}
			window.requestAnimationFrame(() => composerRef.current?.focus());
		},
		[
			onDraftChange,
			onNewConversation,
			onCompactSession,
			onSetApprovalMode,
			approvalMode,
			isSecRunning,
			activeSecRunId,
			onStopSecretary,
			activeWorkers,
			onStopWorker,
			onRevertCheckpoint,
			activeSessionId,
			onOpenSettings,
			onOpenBrowser,
			composerRef,
		],
	);

	const applyAtFileCandidate = useCallback(
		(filePath: string) => {
			if (!atFileMatch) return;
			const before = draft.slice(0, atFileMatch.tokenStart);
			const after = draft.slice(selection.end);
			const inserted = `@${filePath}`;
			const next = `${before}${inserted}${after}`;
			const caret = before.length + inserted.length;
			aiReqSeqRef.current++;
			cancelPendingAiGhost();
			setAiSuggestion(null);
			setDismissedMenuDraft(null);
			onDraftChange(next, caret, caret);
			setSelection({ start: caret, end: caret });
			window.requestAnimationFrame(() => {
				const el = composerRef.current;
				if (!el) return;
				el.focus();
				try {
					el.setSelectionRange(caret, caret);
				} catch {
					// ignore
				}
			});
		},
		[atFileMatch, draft, selection.end, cancelPendingAiGhost, onDraftChange, composerRef],
	);

	const canSubmit = Boolean(draft.trim() || attachments.length > 0);
	const runStateText = isSecRunning
		? "回复中"
		: activeWorkerCount > 0
			? `${activeWorkerCount} 项后台处理中`
			: pendingCount > 0
				? `${pendingCount} 项待确认`
				: attachments.length > 0
					? `${attachments.length} 个引用`
					: "";

	return (
		<div className="k-composer-card relative flex flex-col gap-2 rounded-[var(--composer-radius)] border border-border bg-card px-3.5 pt-3 pb-2.5 shadow-[var(--elevation-card)] transition-[border-color,box-shadow] duration-150 focus-within:border-border-strong focus-within:shadow-[var(--shadow-composer-focus)]">
			{activeMenuKind === "slash" && (
				<div
					ref={menuListRef}
					id="composer-slash-listbox"
					className="k-scroll-visible absolute right-0 bottom-full left-0 z-30 mb-1.5 flex max-h-[min(220px,36vh)] flex-col gap-0.5 overflow-y-auto rounded-[var(--radius-md)] border border-border-strong bg-popover p-1 shadow-[var(--shadow-popover)]"
					role="listbox"
					aria-label="快捷指令"
					data-testid="composer-slash-menu"
				>
					{slashMatches.length === 0 ? (
						<div
							className="px-2.5 py-1.5 text-[calc(var(--ui-px)-1px)] text-muted-foreground"
							data-testid="composer-menu-empty"
						>
							未匹配到指令，输入 / 查看全部快捷指令
						</div>
					) : (
						slashMatches.map((cmd, idx) => {
							const highlighted = idx === menuIndex;
							return (
								<button
									key={cmd.id}
									id={`composer-menu-opt-${idx}`}
									type="button"
									role="option"
									aria-selected={highlighted}
									data-testid={`slash-cmd-${cmd.id}`}
									className={cn(
										"flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] transition-colors hover:bg-accent",
										highlighted && "bg-accent text-[var(--text-strong)]",
									)}
									onMouseDown={(e) => e.preventDefault()}
									onMouseEnter={() => setMenuIndex(idx)}
									onClick={() => executeSlashCommand(cmd)}
								>
									<span className="inline-flex items-center gap-2">
										<code className="font-mono font-semibold text-control">{cmd.command}</code>
										<span className="font-medium text-[var(--text-strong)]">{cmd.label}</span>
									</span>
									<span className="truncate text-[11px] text-muted-foreground">{cmd.description}</span>
								</button>
							);
						})
					)}
				</div>
			)}

			{activeMenuKind === "at" && atFileMatch && (
				<div
					ref={menuListRef}
					id="composer-at-listbox"
					className="k-scroll-visible absolute right-0 bottom-full left-0 z-30 mb-1.5 flex max-h-[min(220px,36vh)] flex-col gap-0.5 overflow-y-auto rounded-[var(--radius-md)] border border-border-strong bg-popover p-1 shadow-[var(--shadow-popover)]"
					role="listbox"
					aria-label="引用文件建议"
					data-testid="composer-at-menu"
				>
					{atFileMatch.items.length === 0 ? (
						<div
							className="px-2.5 py-1.5 text-[calc(var(--ui-px)-1px)] text-muted-foreground"
							data-testid="composer-menu-empty"
						>
							{authorizedDirCount === 0 || atFileMatch.emptyReason === "no_dirs"
								? "尚未授权工作目录，请先在设置中添加目录"
								: `未找到匹配「${atFileMatch.query}」的文件`}
						</div>
					) : (
						atFileMatch.items.map((filePath, idx) => {
							const highlighted = idx === menuIndex;
							return (
								<button
									key={filePath}
									id={`composer-menu-opt-${idx}`}
									type="button"
									role="option"
									aria-selected={highlighted}
									className={cn(
										"flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left font-mono text-[calc(var(--ui-px)-1px)] transition-colors hover:bg-accent",
										highlighted && "bg-accent text-[var(--text-strong)]",
									)}
									onMouseDown={(e) => e.preventDefault()}
									onMouseEnter={() => setMenuIndex(idx)}
									onClick={() => applyAtFileCandidate(filePath)}
								>
									<AppIcon icon={File02Icon} size={13} className="shrink-0 text-muted-foreground" />
									<span className="min-w-0 flex-1 truncate">{filePath}</span>
								</button>
							);
						})
					)}
				</div>
			)}
			{(quote || attachments.length > 0) && (
				<div className="flex flex-wrap gap-1.5">
					{quote && (
						<div className="k-chip is-quote inline-flex h-6 max-w-full items-center gap-[5px] rounded-[6px] border border-control bg-control-soft px-[7px] text-[calc(var(--ui-px)-1px)] text-control">
							<AppIcon icon={quote.kind === "artifact" ? File02Icon : MailReply01Icon} size={12.5} />
							<span className="max-w-[320px] truncate" title={quote.snippet}>
								{quote.kind === "artifact" ? `续改 · ${quote.label}` : `引用 · ${quote.snippet}`}
							</span>
							<button
								type="button"
								className="inline-flex size-4 items-center justify-center rounded-[4px] text-inherit transition-colors hover:bg-black/8 dark:hover:bg-white/10"
								aria-label="取消引用"
								onClick={() => onSetQuote(null)}
							>
								<AppIcon icon={Cancel01Icon} size={12} />
							</button>
						</div>
					)}
					{attachments.map((file) => (
						<div
							key={file.fullPath}
							className="inline-flex h-6 max-w-full items-center gap-[5px] rounded-[6px] border border-border bg-secondary px-[7px] text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)]"
						>
							<AppIcon icon={Attachment01Icon} size={12} />
							<span className="max-w-[320px] truncate" title={file.fullPath}>
								{file.rootLabel}/{file.displayPath}
							</span>
							<button
								type="button"
								className="inline-flex size-4 items-center justify-center rounded-[4px] text-inherit transition-colors hover:bg-black/8 dark:hover:bg-white/10"
								aria-label={`移除附件 ${file.displayPath}`}
								onClick={() => onRemoveAttachment(file.fullPath)}
							>
								<AppIcon icon={Cancel01Icon} size={12} />
							</button>
						</div>
					))}
				</div>
			)}

			<div className="relative w-full min-w-0">
				<div
					ref={ghostLayerRef}
					className={cn(
						"pointer-events-none absolute inset-0 z-0 overflow-hidden select-none",
						COMPOSER_TEXT_METRICS,
					)}
					aria-hidden="true"
					data-testid="composer-ghost-overlay"
					data-ghost-source={activeGhostSource ?? ""}
				>
					{activeGhostSuffix ? (
						<>
							<span className="text-transparent">{draft}</span>
							<span className="text-muted-foreground opacity-[0.72]" data-testid="composer-ghost-suffix">
								{activeGhostSuffix}
							</span>
						</>
					) : null}
				</div>

				<textarea
					ref={composerRef}
					className={cn(
						"relative z-[1] block min-h-[24px] max-h-[160px] w-full resize-none border-0 bg-transparent text-[var(--text-strong)] outline-none placeholder:text-muted-foreground",
						COMPOSER_TEXT_METRICS,
					)}
					rows={1}
					data-testid="composer-input"
					aria-controls={
						activeMenuKind === "slash"
							? "composer-slash-listbox"
							: activeMenuKind === "at"
								? "composer-at-listbox"
								: undefined
					}
					aria-activedescendant={
						activeMenuKind && activeMenuLength > 0 ? `composer-menu-opt-${menuIndex}` : undefined
					}
					placeholder={
						quote?.kind === "artifact"
							? `说明对 ${quote.label} 的修改要求…`
							: quote
								? "输入你的追问…"
								: configured
									? "和 Mini Buddy 说点什么…"
									: "先在设置中连接模型服务后即可开始对话…"
					}
					value={draft}
					onFocus={() => {
						setFocused(true);
						syncSelectionFromEl();
					}}
					onBlur={() => {
						setFocused(false);
						aiReqSeqRef.current++;
						cancelPendingAiGhost();
					}}
					onScroll={syncGhostLayerGeometry}
					onSelect={syncSelectionFromEl}
					onClick={syncSelectionFromEl}
					onKeyUp={syncSelectionFromEl}
					onCompositionStart={() => {
						isComposingRef.current = true;
						setIsComposing(true);
						aiReqSeqRef.current++;
						cancelPendingAiGhost();
					}}
					onCompositionEnd={(e) => {
						isComposingRef.current = false;
						setIsComposing(false);
						const target = e.currentTarget;
						setSelection({
							start: target.selectionStart ?? target.value.length,
							end: target.selectionEnd ?? target.value.length,
						});
					}}
					onChange={(e) => {
						const start = e.target.selectionStart ?? e.target.value.length;
						const end = e.target.selectionEnd ?? e.target.value.length;
						setSelection({ start, end });
						if (historyState.index !== -1) {
							setHistoryState({ index: -1, savedDraft: "" });
						}
						onDraftChange(e.target.value, start, end);
					}}
					onKeyDown={(e) => {
						const composing = isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
						// Priority 1: Explicit `/` or `@file` menu selection on Tab / Enter / Arrow keys.
						if (activeMenuKind && activeMenuLength > 0 && !composing) {
							if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
								e.preventDefault();
								e.stopPropagation();
								if (activeMenuKind === "slash") {
									const cmd = slashMatches[menuIndex] ?? slashMatches[0];
									if (cmd) executeSlashCommand(cmd);
								} else if (activeMenuKind === "at" && atFileMatch) {
									const file = atFileMatch.items[menuIndex] ?? atFileMatch.items[0];
									if (file) applyAtFileCandidate(file);
								}
								return;
							}
							if (e.key === "ArrowDown") {
								e.preventDefault();
								setMenuIndex((prev) => (prev + 1) % activeMenuLength);
								return;
							}
							if (e.key === "ArrowUp") {
								e.preventDefault();
								setMenuIndex((prev) => (prev - 1 + activeMenuLength) % activeMenuLength);
								return;
							}
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								if (activeMenuKind === "slash") {
									const cmd = slashMatches[menuIndex] ?? slashMatches[0];
									if (cmd) executeSlashCommand(cmd);
								} else if (activeMenuKind === "at" && atFileMatch) {
									const file = atFileMatch.items[menuIndex] ?? atFileMatch.items[0];
									if (file) applyAtFileCandidate(file);
								}
								return;
							}
						}
						// Priority 2: Inline ghost-text acceptance on Tab when no explicit menu has a selection.
						if (
							e.key === "Tab" &&
							!e.shiftKey &&
							!e.ctrlKey &&
							!e.altKey &&
							!e.metaKey &&
							!composing &&
							activeGhostSuffix
						) {
							const el = e.currentTarget;
							const atEnd = el.selectionStart === el.selectionEnd && el.selectionStart === draft.length;
							if (atEnd) {
								e.preventDefault();
								e.stopPropagation();
								acceptGhostSuggestion();
								return;
							}
						}
						if (e.key === "Escape" && activeGhostSuffix) {
							e.preventDefault();
							e.stopPropagation();
							dismissGhostSuggestion();
							if (activeMenuKind) setDismissedMenuDraft(draft);
							return;
						}
						if (e.key === "Escape" && activeMenuKind) {
							e.preventDefault();
							e.stopPropagation();
							setDismissedMenuDraft(draft);
							return;
						}
						if (e.key === "Escape" && quote) {
							e.preventDefault();
							e.stopPropagation();
							onSetQuote(null);
							return;
						}
						if (e.key === "Escape" && isSecRunning && activeSecRunId) {
							e.preventDefault();
							e.stopPropagation();
							void onStopSecretary(activeSessionId, activeSecRunId);
							return;
						}
						if (
							e.key === "Escape" &&
							!isSecRunning &&
							activeWorkers &&
							activeWorkers.length > 0 &&
							onStopWorker
						) {
							const runningWorker = activeWorkers.find((w) => w.status === "running" && w.latestRunId);
							if (runningWorker?.latestRunId) {
								e.preventDefault();
								e.stopPropagation();
								void onStopWorker(runningWorker.sessionId, runningWorker.latestRunId);
								return;
							}
						}
						if (
							(e.key === "ArrowUp" || e.key === "ArrowDown") &&
							!e.altKey &&
							!e.ctrlKey &&
							!e.metaKey &&
							!e.shiftKey &&
							!composing
						) {
							const el = e.currentTarget;
							const selStart = el.selectionStart ?? 0;
							const selEnd = el.selectionEnd ?? 0;
							const onFirstLine = selStart === selEnd && !draft.slice(0, selStart).includes("\n");
							const onLastLine = selStart === selEnd && !draft.slice(selEnd).includes("\n");
							if (e.key === "ArrowUp" && onFirstLine && (draft.length === 0 || historyState.index >= 0)) {
								const stepped = stepPromptHistory(historyState, "up", recentUserPrompts, draft);
								if (stepped) {
									e.preventDefault();
									setHistoryState({ index: stepped.nextIndex, savedDraft: stepped.nextSavedDraft });
									onDraftChange(stepped.nextDraft, stepped.nextDraft.length, stepped.nextDraft.length);
									return;
								}
							} else if (e.key === "ArrowDown" && onLastLine && historyState.index >= 0) {
								const stepped = stepPromptHistory(historyState, "down", recentUserPrompts, draft);
								if (stepped) {
									e.preventDefault();
									setHistoryState({ index: stepped.nextIndex, savedDraft: stepped.nextSavedDraft });
									onDraftChange(stepped.nextDraft, stepped.nextDraft.length, stepped.nextDraft.length);
									return;
								}
							}
						}
						if (e.key === "Enter" && !e.shiftKey && !composing) {
							e.preventDefault();
							aiReqSeqRef.current++;
							cancelPendingAiGhost();
							setAiSuggestion(null);
							setHistoryState({ index: -1, savedDraft: "" });
							void onSend();
						}
					}}
				/>
			</div>

			<div className="flex items-center justify-between gap-2 pt-1">
				<div className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-visible">
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						title="附加已授权目录中的文件引用"
						aria-label="附加文件引用"
						onClick={onAttachClick}
					>
						<AppIcon icon={Attachment01Icon} size={15} strokeWidth={1.55} />
					</Button>
					<Separator
						orientation="vertical"
						className="mx-0.5 h-[13px] w-px self-center bg-border"
						aria-hidden="true"
					/>
					<button
						type="button"
						className="inline-flex h-[22px] max-w-[160px] min-w-0 items-center gap-1 rounded-[5px] px-1.5 text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						title={configured ? `当前模型：${modelId || "本地模型"}` : "点击配置模型连接"}
						onClick={() => onOpenSettings("model")}
					>
						<AppIcon icon={CpuIcon} size={12.5} className="shrink-0" />
						<span className="truncate">{configured ? modelId || "本地模型" : "未配置模型"}</span>
					</button>
					<button
						type="button"
						className="inline-flex h-[22px] max-w-[160px] min-w-0 items-center gap-1 rounded-[5px] px-1.5 text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						title={authorizedDirCount > 0 ? `已授权 ${authorizedDirCount} 个目录` : "尚未授权本地目录"}
						onClick={() => onOpenSettings("folders")}
					>
						<AppIcon icon={Folder01Icon} size={12.5} className="shrink-0" />
						<span className="truncate">
							{authorizedDirCount > 0 ? `${authorizedDirCount} 个目录` : "未授权目录"}
						</span>
					</button>
					<ContextMeter usage={contextUsage} activeSessionId={activeSessionId} onCompact={onCompactSession} />
					{onSetApprovalMode && (
						<button
							type="button"
							data-testid="btn-approval-mode"
							data-approval-mode={approvalMode}
							className={cn(
								"inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] border px-1.5 text-[11px] font-medium transition-colors",
								approvalMode === "auto-edit"
									? "border-warning/40 bg-warning-soft text-[var(--text-strong)] hover:bg-warning-soft/80"
									: "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
							)}
							title={
								approvalMode === "auto-edit"
									? "当前：Auto-Edit（文件写入/修改自动放行；Shell 命令仍需确认）。点击切回 Ask"
									: "当前：Ask（所有文件写入与 Shell 命令均需确认）。点击切换为 Auto-Edit"
							}
							onClick={() => void onSetApprovalMode(approvalMode === "ask" ? "auto-edit" : "ask")}
						>
							<span
								className={cn(
									"inline-block size-1.5 rounded-full",
									approvalMode === "auto-edit" ? "bg-warning" : "bg-muted-foreground",
								)}
								aria-hidden="true"
							/>
							<span>{approvalMode === "auto-edit" ? "Auto-Edit" : "Ask"}</span>
						</button>
					)}
					{runStateText && (
						<span className="inline-flex h-[22px] shrink-0 items-center gap-[5px] px-1.5 text-[11px] whitespace-nowrap tabular-nums text-[var(--text-secondary)]">
							<span
								className={cn(
									"inline-block size-1.5 shrink-0 rounded-full",
									isSecRunning || activeWorkerCount > 0
										? "bg-control"
										: pendingCount > 0
											? "bg-warning"
											: "bg-muted-foreground",
								)}
								aria-hidden="true"
							/>
							<span>{runStateText}</span>
						</span>
					)}
				</div>

				<div className="inline-flex shrink-0 items-center gap-1.5">
					{activeGhostSuffix && (
						<Kbd
							className="h-5 min-w-0 rounded-[5px] border border-border bg-secondary px-[5px] font-mono text-[10.5px] font-normal leading-none tracking-[0.01em] text-muted-foreground"
							data-testid="composer-ghost-hint"
							aria-hidden="true"
						>
							Tab
						</Kbd>
					)}
					{isSecRunning && activeSecRunId ? (
						<Button
							data-testid="btn-stop-secretary"
							size="icon"
							className="size-7 shrink-0 rounded-[9px] bg-primary text-primary-foreground hover:bg-primary/90"
							title="停止当前回复（不影响后台任务）"
							aria-label="停止当前回复"
							onClick={() => void onStopSecretary(activeSessionId, activeSecRunId)}
						>
							<AppIcon icon={StopIcon} size={13} />
						</Button>
					) : (
						<Button
							data-testid="btn-send"
							size="icon"
							className="size-7 shrink-0 rounded-[9px] bg-send text-white hover:bg-send-hover disabled:bg-[var(--bg-active)] disabled:text-muted-foreground disabled:opacity-100"
							title="发送（Enter）"
							aria-label="发送"
							disabled={sending || (configured && !canSubmit)}
							onClick={() => void onSend()}
						>
							<AppIcon icon={ArrowUp02Icon} size={15.5} strokeWidth={2} />
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}
