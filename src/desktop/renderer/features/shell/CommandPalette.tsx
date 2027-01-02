import {
	Add01Icon,
	ArrowTurnBackwardIcon,
	Calendar03Icon,
	Cancel01Icon,
	Folder01Icon,
	LayoutLeftIcon,
	Message01Icon,
	Moon02Icon,
	Search01Icon,
	Settings01Icon,
	SlidersHorizontalIcon,
	Sun01Icon,
	UnfoldLessIcon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent } from "@/components/ui/dialog.tsx";
import { cn } from "@/lib/utils.ts";
import type {
	ApprovalMode,
	ConversationSummaryView,
	MessageSearchResultView,
	ThemeMode,
} from "../../../shared/contracts.ts";
import type { AppRoute } from "../../app/useWorkbenchState.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface CommandPaletteProps {
	initialMode: "sessions" | "messages";
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	configured: boolean;
	theme: ThemeMode;
	approvalMode?: ApprovalMode;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onSelectConversation: (sessionId: string) => void;
	onLocateMessage?: (sessionId: string, messageId: string) => void;
	onNewConversation: () => void;
	onNavigate: (route: AppRoute) => void;
	onOpenSettings: () => void;
	onToggleSidebarMode: () => void;
	onSetTheme: (theme: ThemeMode) => void;
	onToggleApprovalMode?: () => void;
	onUndoLastEdit?: () => void;
	onCompactSession?: () => void;
}

function scoreFuzzyMatch(text: string, query: string): number {
	if (!query) return 100;
	const target = text.toLowerCase();
	const q = query.toLowerCase();
	const idx = target.indexOf(q);
	if (idx === 0) return 500;
	if (idx > 0) return 300 - Math.min(idx, 100);
	let qi = 0;
	let gaps = 0;
	for (let i = 0; i < target.length && qi < q.length; i += 1) {
		if (target[i] === q[qi]) qi += 1;
		else if (qi > 0) gaps += 1;
	}
	if (qi === q.length) return Math.max(1, 150 - gaps);
	return -1;
}

const CONV_STATUS_TEXT: Record<ConversationSummaryView["status"], string> = {
	idle: "",
	running: "处理中",
	waiting_input: "待回答",
	waiting_approval: "待确认",
	interrupted: "已中断",
};

export function cyclePaletteIndex(current: number, delta: 1 | -1, total: number): number {
	if (total <= 0) return -1;
	if (current < 0 || current >= total) {
		return delta > 0 ? 0 : total - 1;
	}
	return (current + delta + total) % total;
}

export function CommandPalette({
	initialMode,
	conversations,
	activeSessionId,
	configured,
	theme,
	approvalMode = "ask",
	fallbackFocusRef,
	onClose,
	onSelectConversation,
	onLocateMessage,
	onNewConversation,
	onNavigate,
	onOpenSettings,
	onToggleSidebarMode,
	onSetTheme,
	onToggleApprovalMode,
	onUndoLastEdit,
	onCompactSession,
}: CommandPaletteProps) {
	const [mode, setMode] = useState<"sessions" | "messages">(initialMode);
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<MessageSearchResultView[]>([]);
	const [loading, setLoading] = useState(false);
	const [activeIndex, setActiveIndex] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

	useEffect(() => {
		void mode;
		inputRef.current?.focus();
	}, [mode]);

	useEffect(() => {
		const trimmed = query.trim();
		if (!trimmed) {
			setResults([]);
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		const timer = window.setTimeout(() => {
			void window.miniBuddy
				.searchMessages(trimmed, { limit: mode === "messages" ? 30 : 12 })
				.then((hits) => {
					if (!cancelled) setResults(hits);
				})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		}, 160);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [mode, query]);

	const filteredConversations = useMemo(() => {
		const q = query.trim();
		if (!q) return conversations;
		return conversations
			.map((c, idx) => ({ c, score: scoreFuzzyMatch(c.title, q), idx }))
			.filter((entry) => entry.score >= 0)
			.sort((a, b) => b.score - a.score || a.idx - b.idx)
			.map((entry) => entry.c);
	}, [conversations, query]);

	const quickActions = useMemo(() => {
		const isDark = theme === "dark";
		const list = [
			...(configured
				? [
						{
							id: "act-new",
							label: "新建对话",
							keywords: "new chat 新对话",
							icon: Add01Icon,
							run: () => onNewConversation(),
						},
					]
				: []),
			...(onToggleApprovalMode
				? [
						{
							id: "act-approval-mode",
							label: `切换审批模式（当前：${approvalMode === "auto-edit" ? "Auto-Edit" : "Ask"}）`,
							keywords: "mode approval ask auto-edit 审批 模式 切换",
							icon: SlidersHorizontalIcon,
							run: () => onToggleApprovalMode(),
						},
					]
				: []),
			...(onUndoLastEdit
				? [
						{
							id: "act-undo-edit",
							label: "撤销上次文件修改",
							keywords: "undo revert checkpoint 撤销 恢复 检查点",
							icon: ArrowTurnBackwardIcon,
							run: () => onUndoLastEdit(),
						},
					]
				: []),
			...(onCompactSession
				? [
						{
							id: "act-compact",
							label: "压缩当前会话上下文",
							keywords: "compact context 压缩 上下文",
							icon: UnfoldLessIcon,
							run: () => onCompactSession(),
						},
					]
				: []),
			{
				id: "nav-chat",
				label: "前往对话",
				keywords: "chat 对话",
				icon: Message01Icon,
				run: () => onNavigate("chat"),
			},
			{
				id: "nav-schedules",
				label: "前往日程",
				keywords: "schedules 日程 提醒",
				icon: Calendar03Icon,
				run: () => onNavigate("schedules"),
			},
			{
				id: "nav-library",
				label: "前往成果库",
				keywords: "library 成果库 文件",
				icon: Folder01Icon,
				run: () => onNavigate("library"),
			},
			{
				id: "nav-settings",
				label: "打开设置",
				keywords: "settings 设置 偏好",
				icon: Settings01Icon,
				run: () => onOpenSettings(),
			},
			{
				id: "act-sidebar",
				label: "切换侧边栏模式（经典 / 活动栏）",
				keywords: "sidebar 侧边栏 活动栏",
				icon: LayoutLeftIcon,
				run: () => onToggleSidebarMode(),
			},
			{
				id: "act-theme",
				label: isDark ? "切换为浅色主题" : "切换为深色主题",
				keywords: "theme 主题 浅色 深色 dark light",
				icon: isDark ? Sun01Icon : Moon02Icon,
				run: () => onSetTheme(isDark ? "light" : "dark"),
			},
		];
		const q = query.trim();
		if (!q) return list;
		return list
			.map((a, idx) => ({ a, score: scoreFuzzyMatch(`${a.label} ${a.keywords}`, q), idx }))
			.filter((entry) => entry.score >= 0)
			.sort((a, b) => b.score - a.score || a.idx - b.idx)
			.map((entry) => entry.a);
	}, [
		configured,
		theme,
		approvalMode,
		query,
		onNewConversation,
		onToggleApprovalMode,
		onUndoLastEdit,
		onCompactSession,
		onNavigate,
		onOpenSettings,
		onToggleSidebarMode,
		onSetTheme,
	]);

	const sessionModeMessageHits = mode === "sessions" && query.trim() ? results : [];

	const flatItems = useMemo(() => {
		if (mode === "sessions") {
			return [
				...filteredConversations.map((c) => ({
					optionId: `cp-opt-conv-${c.sessionId}`,
					execute: () => {
						onClose();
						onSelectConversation(c.sessionId);
					},
				})),
				...quickActions.map((act) => ({
					optionId: `cp-opt-act-${act.id}`,
					execute: () => {
						onClose();
						act.run();
					},
				})),
				...sessionModeMessageHits.map((hit) => ({
					optionId: `cp-opt-msg-${hit.id}`,
					execute: () => {
						onClose();
						if (onLocateMessage) onLocateMessage(hit.sessionId, hit.id);
						else onSelectConversation(hit.sessionId);
					},
				})),
			];
		}
		return results.map((hit) => ({
			optionId: `cp-opt-msg-${hit.id}`,
			execute: () => {
				onClose();
				if (onLocateMessage) onLocateMessage(hit.sessionId, hit.id);
				else onSelectConversation(hit.sessionId);
			},
		}));
	}, [
		mode,
		filteredConversations,
		quickActions,
		sessionModeMessageHits,
		results,
		onClose,
		onSelectConversation,
		onLocateMessage,
	]);

	// Reset active selection when mode, query, or result list changes.
	useEffect(() => {
		void mode;
		void query;
		setActiveIndex(flatItems.length > 0 ? 0 : -1);
	}, [mode, query, flatItems.length]);

	useEffect(() => {
		if (activeIndex < 0) return;
		itemRefs.current.get(activeIndex)?.scrollIntoView?.({ block: "nearest" });
	}, [activeIndex]);

	const safeActiveIndex = activeIndex >= 0 && activeIndex < flatItems.length ? activeIndex : -1;
	const activeOptionId = safeActiveIndex >= 0 ? flatItems[safeActiveIndex]?.optionId : undefined;

	const segBtnClass = (active: boolean) =>
		cn(
			"inline-flex h-6 items-center gap-[5px] whitespace-nowrap rounded-[6px] px-[9px] text-[calc(var(--ui-px)-1px)] font-medium transition-colors",
			active
				? "border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]"
				: "border-[length:var(--border-width)] border-transparent text-[var(--text-secondary)] hover:text-[var(--text-strong)]",
		);

	const bindItemRef = (idx: number) => (el: HTMLButtonElement | null) => {
		if (el) itemRefs.current.set(idx, el);
		else itemRefs.current.delete(idx);
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				showCloseButton={false}
				initialFocus={inputRef}
				finalFocus={fallbackFocusRef}
				aria-label="命令与搜索"
				data-testid="command-palette"
				className="top-16 left-1/2 flex max-h-[min(520px,calc(100vh-108px))] w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2 translate-y-0 flex-col gap-0 overflow-hidden rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border-strong bg-card p-0 shadow-[var(--shadow-popover)] sm:max-w-[560px]"
			>
				<div className="flex items-center gap-2 border-b-[length:var(--border-width)] border-border px-3 py-2.5 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40">
					<AppIcon icon={Search01Icon} size={15} className="shrink-0 text-muted-foreground" />
					<input
						ref={inputRef}
						type="text"
						role="combobox"
						aria-expanded={true}
						aria-controls="command-palette-listbox"
						aria-activedescendant={activeOptionId}
						aria-autocomplete="list"
						className="k-search-input min-w-0 flex-1 border-none bg-transparent text-[calc(var(--ui-px)+0.5px)] text-[var(--text-strong)] outline-none placeholder:text-muted-foreground"
						placeholder={mode === "sessions" ? "切换会话、执行命令或搜索消息…" : "搜索所有对话中的消息内容…"}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing || e.keyCode === 229) return;
							if (e.key === "ArrowDown") {
								e.preventDefault();
								setActiveIndex((prev) => cyclePaletteIndex(prev, 1, flatItems.length));
							} else if (e.key === "ArrowUp") {
								e.preventDefault();
								setActiveIndex((prev) => cyclePaletteIndex(prev, -1, flatItems.length));
							} else if (e.key === "Enter") {
								const target = safeActiveIndex >= 0 ? flatItems[safeActiveIndex] : undefined;
								if (target) {
									e.preventDefault();
									target.execute();
								}
							}
						}}
					/>
					<Button
						variant="ghost"
						size="icon-sm"
						className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
						aria-label="关闭命令面板"
						onClick={onClose}
					>
						<AppIcon icon={Cancel01Icon} size={15} />
					</Button>
				</div>

				<div className="flex items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-secondary px-3 py-[7px]">
					<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary p-0.5">
						<button
							type="button"
							className={segBtnClass(mode === "sessions")}
							onClick={() => setMode("sessions")}
						>
							全部会话
							<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
								{conversations.length}
							</span>
						</button>
						<button
							type="button"
							className={segBtnClass(mode === "messages")}
							onClick={() => setMode("messages")}
						>
							消息搜索
						</button>
					</div>
					{configured && (
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								onClose();
								onNewConversation();
							}}
						>
							<AppIcon icon={Add01Icon} size={13.5} />
							<span>新对话</span>
						</Button>
					)}
				</div>

				<div
					id="command-palette-listbox"
					role="listbox"
					aria-label={mode === "sessions" ? "会话与命令列表" : "消息搜索结果"}
					className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5"
				>
					{mode === "sessions" ? (
						<>
							{filteredConversations.length > 0 && (
								<>
									<div className="px-2 pt-[5px] pb-[3px] text-[11px] font-semibold text-muted-foreground">
										会话
									</div>
									{filteredConversations.map((c, idx) => {
										const active = c.sessionId === activeSessionId;
										const highlighted = safeActiveIndex === idx;
										const stLabel = CONV_STATUS_TEXT[c.status];
										return (
											<button
												key={c.sessionId}
												id={`cp-opt-conv-${c.sessionId}`}
												ref={bindItemRef(idx)}
												type="button"
												role="option"
												aria-selected={highlighted}
												data-highlighted={highlighted ? "true" : undefined}
												className={cn(
													"k-search-row flex w-full items-center gap-[9px] rounded-[var(--radius-sm)] px-[9px] py-[7px] text-left text-foreground transition-colors hover:bg-accent",
													active && "bg-accent/60",
													highlighted && "bg-accent ring-1 ring-inset ring-border-strong",
												)}
												onMouseEnter={() => setActiveIndex(idx)}
												onClick={() => {
													onClose();
													onSelectConversation(c.sessionId);
												}}
											>
												<AppIcon
													icon={Message01Icon}
													size={14.5}
													className={active ? "text-control" : "text-muted-foreground"}
												/>
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 truncate font-medium text-[var(--text-strong)]">
														{c.title}
													</div>
													<div className="truncate text-[11.5px] text-muted-foreground">
														{formatRelativeTime(c.updatedAt)}
														{active ? " · 当前对话" : ""}
													</div>
												</div>
												{c.pendingCount > 0 ? (
													<Badge variant="warning">{c.pendingCount} 项待办</Badge>
												) : stLabel ? (
													<Badge variant={c.status === "interrupted" ? "destructive" : "secondary"}>
														{stLabel}
													</Badge>
												) : null}
											</button>
										);
									})}
								</>
							)}

							{quickActions.length > 0 && (
								<>
									<div className="px-2 pt-[5px] pb-[3px] text-[11px] font-semibold text-muted-foreground">
										快速跳转与操作
									</div>
									{quickActions.map((act, offset) => {
										const idx = filteredConversations.length + offset;
										const highlighted = safeActiveIndex === idx;
										return (
											<button
												key={act.id}
												id={`cp-opt-act-${act.id}`}
												ref={bindItemRef(idx)}
												type="button"
												role="option"
												aria-selected={highlighted}
												data-highlighted={highlighted ? "true" : undefined}
												className={cn(
													"k-search-row flex w-full items-center gap-[9px] rounded-[var(--radius-sm)] px-[9px] py-[7px] text-left text-foreground transition-colors hover:bg-accent",
													highlighted && "bg-accent ring-1 ring-inset ring-border-strong",
												)}
												onMouseEnter={() => setActiveIndex(idx)}
												onClick={() => {
													onClose();
													act.run();
												}}
											>
												<AppIcon icon={act.icon} size={14.5} className="text-muted-foreground" />
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 truncate font-medium text-[var(--text-strong)]">
														{act.label}
													</div>
												</div>
											</button>
										);
									})}
								</>
							)}

							{sessionModeMessageHits.length > 0 && (
								<>
									<div className="px-2 pt-[5px] pb-[3px] text-[11px] font-semibold text-muted-foreground">
										匹配消息
									</div>
									{sessionModeMessageHits.map((hit, offset) => {
										const idx = filteredConversations.length + quickActions.length + offset;
										const highlighted = safeActiveIndex === idx;
										return (
											<button
												key={hit.id}
												id={`cp-opt-msg-${hit.id}`}
												ref={bindItemRef(idx)}
												type="button"
												role="option"
												aria-selected={highlighted}
												data-highlighted={highlighted ? "true" : undefined}
												className={cn(
													"k-search-row flex w-full items-center gap-[9px] rounded-[var(--radius-sm)] px-[9px] py-[7px] text-left text-foreground transition-colors hover:bg-accent",
													highlighted && "bg-accent ring-1 ring-inset ring-border-strong",
												)}
												onMouseEnter={() => setActiveIndex(idx)}
												onClick={() => {
													onClose();
													if (onLocateMessage) onLocateMessage(hit.sessionId, hit.id);
													else onSelectConversation(hit.sessionId);
												}}
											>
												<AppIcon icon={Search01Icon} size={14} className="text-muted-foreground" />
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 truncate font-medium text-[var(--text-strong)]">
														{hit.sessionTitle}
														<span className="text-[11px] font-normal text-muted-foreground">
															{hit.role === "user" ? "我" : "Mini Buddy"}
														</span>
													</div>
													<div className="truncate text-[11.5px] text-muted-foreground">{hit.snippet}</div>
												</div>
												<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
													{formatRelativeTime(hit.createdAt)}
												</span>
											</button>
										);
									})}
								</>
							)}

							{filteredConversations.length === 0 &&
								quickActions.length === 0 &&
								sessionModeMessageHits.length === 0 && (
									<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
										{loading ? "正在搜索…" : "没有匹配的会话、命令或消息。"}
									</div>
								)}
						</>
					) : !query.trim() ? (
						<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
							输入关键词，在本地全部对话记录中查找消息。
						</div>
					) : loading ? (
						<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
							正在搜索…
						</div>
					) : results.length === 0 ? (
						<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
							未找到包含「{query.trim()}」的历史消息。
						</div>
					) : (
						results.map((hit, idx) => {
							const highlighted = safeActiveIndex === idx;
							return (
								<button
									key={hit.id}
									id={`cp-opt-msg-${hit.id}`}
									ref={bindItemRef(idx)}
									type="button"
									role="option"
									aria-selected={highlighted}
									data-highlighted={highlighted ? "true" : undefined}
									className={cn(
										"k-search-row flex w-full items-center gap-[9px] rounded-[var(--radius-sm)] px-[9px] py-[7px] text-left text-foreground transition-colors hover:bg-accent",
										highlighted && "bg-accent ring-1 ring-inset ring-border-strong",
									)}
									onMouseEnter={() => setActiveIndex(idx)}
									onClick={() => {
										onClose();
										if (onLocateMessage) onLocateMessage(hit.sessionId, hit.id);
										else onSelectConversation(hit.sessionId);
									}}
								>
									<AppIcon icon={Search01Icon} size={14} className="text-muted-foreground" />
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-1.5 truncate font-medium text-[var(--text-strong)]">
											{hit.sessionTitle}
											<span className="text-[11px] font-normal text-muted-foreground">
												{hit.role === "user" ? "我" : "Mini Buddy"}
											</span>
										</div>
										<div className="truncate text-[11.5px] text-muted-foreground">{hit.snippet}</div>
									</div>
									<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
										{formatRelativeTime(hit.createdAt)}
									</span>
								</button>
							);
						})
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
