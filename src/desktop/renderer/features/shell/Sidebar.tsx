import {
	Add01Icon,
	Calendar03Icon,
	Cancel01Icon,
	Delete02Icon,
	Edit02Icon,
	Folder01Icon,
	LayoutLeftIcon,
	Message01Icon,
	PanelLeftIcon,
	Search01Icon,
	Settings01Icon,
	Tick01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type { ConversationSummaryView } from "../../../shared/contracts.ts";
import { useIsSessionStreaming } from "../../app/streamingStore.ts";
import type { AppRoute, SidebarMode } from "../../app/useWorkbenchState.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface SidebarProps {
	mode: SidebarMode;
	explorerOpen: boolean;
	route: AppRoute;
	settingsOpen: boolean;
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	onNavigate: (route: AppRoute) => void;
	onOpenSettings: () => void;
	onSelectConversation: (sessionId: string) => void;
	onRenameConversation?: (sessionId: string, title: string) => unknown;
	onDeleteConversation?: (sessionId: string) => unknown;
	onNewChat: () => void;
	onToggleMode: () => void;
	onToggleExplorer: () => void;
}

const NAV_ITEMS: Array<{ id: AppRoute; label: string; icon: typeof Message01Icon }> = [
	{ id: "chat", label: "对话", icon: Message01Icon },
	{ id: "schedules", label: "日程", icon: Calendar03Icon },
	{ id: "library", label: "成果库", icon: Folder01Icon },
];

function groupConversations(conversations: ConversationSummaryView[]) {
	const now = new Date();
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const sevenDaysAgo = startOfToday - 6 * 86_400_000;
	const today: ConversationSummaryView[] = [];
	const recent: ConversationSummaryView[] = [];
	const earlier: ConversationSummaryView[] = [];

	for (const c of conversations) {
		if (c.updatedAt >= startOfToday) today.push(c);
		else if (c.updatedAt >= sevenDaysAgo) recent.push(c);
		else earlier.push(c);
	}
	return [
		{ key: "today", label: "今天", items: today },
		{ key: "recent", label: "近 7 天", items: recent },
		{ key: "earlier", label: "更早", items: earlier },
	].filter((g) => g.items.length > 0);
}

function ConversationRow({
	conversation: c,
	active,
	highlighted = false,
	onSelect,
	onRename,
	onDelete,
}: {
	conversation: ConversationSummaryView;
	active: boolean;
	highlighted?: boolean;
	onSelect: () => void;
	onRename?: (title: string) => unknown;
	onDelete?: () => unknown;
}) {
	const liveStreaming = useIsSessionStreaming(c.sessionId);
	const isStreaming = Boolean(c.streaming || liveStreaming);
	const [editing, setEditing] = useState(false);
	const [draftTitle, setDraftTitle] = useState(c.title);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const renameInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (editing) {
			renameInputRef.current?.focus();
			renameInputRef.current?.select();
		}
	}, [editing]);

	const commitRename = () => {
		const trimmed = draftTitle.trim();
		setEditing(false);
		if (trimmed && trimmed !== c.title) {
			void onRename?.(trimmed);
		}
	};

	if (editing) {
		return (
			<div className="flex items-center gap-1 rounded-[var(--radius-sm)] bg-card px-1.5 py-1 shadow-[var(--shadow-sheet)]">
				<input
					ref={renameInputRef}
					type="text"
					value={draftTitle}
					data-testid={`rename-input-${c.sessionId}`}
					aria-label="重命名对话"
					className="min-w-0 flex-1 rounded-[4px] border border-control bg-transparent px-1.5 py-0.5 text-[calc(var(--ui-px)-0.5px)] text-[var(--text-strong)] outline-none"
					onChange={(e) => setDraftTitle(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							commitRename();
						} else if (e.key === "Escape") {
							e.preventDefault();
							setDraftTitle(c.title);
							setEditing(false);
						}
					}}
					onBlur={commitRename}
				/>
				<button
					type="button"
					className="inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] text-success hover:bg-accent"
					aria-label="确认重命名"
					onMouseDown={(e) => e.preventDefault()}
					onClick={commitRename}
				>
					<AppIcon icon={Tick01Icon} size={12} />
				</button>
			</div>
		);
	}

	if (confirmDelete) {
		return (
			<div
				className="flex items-center justify-between gap-1.5 rounded-[var(--radius-sm)] border border-destructive/30 bg-danger-soft px-2 py-[5px] text-[11.5px]"
				data-testid={`confirm-delete-${c.sessionId}`}
			>
				<span className="truncate font-medium text-destructive">删除此对话？</span>
				<div className="inline-flex shrink-0 items-center gap-1">
					<button
						type="button"
						className="rounded-[4px] bg-destructive px-1.5 py-0.5 text-[11px] font-medium text-white hover:opacity-90"
						data-testid={`btn-confirm-delete-${c.sessionId}`}
						onClick={() => {
							setConfirmDelete(false);
							void onDelete?.();
						}}
					>
						删除
					</button>
					<button
						type="button"
						className="rounded-[4px] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-accent"
						onClick={() => setConfirmDelete(false)}
					>
						取消
					</button>
				</div>
			</div>
		);
	}

	return (
		<div
			className={cn(
				"group relative flex w-full items-center gap-[7px] rounded-[var(--radius-sm)] px-2 py-[7px] text-left text-foreground transition-colors hover:bg-accent",
				active && "bg-card font-medium text-[var(--text-strong)] shadow-[var(--shadow-sheet)]",
				highlighted && "bg-accent ring-1 ring-inset ring-border-strong",
			)}
			data-session-row={c.sessionId}
			data-active={active ? "true" : "false"}
		>
			<button
				type="button"
				className="flex min-w-0 flex-1 items-center gap-[7px] text-left"
				title={c.title}
				onClick={onSelect}
			>
				{c.pendingCount > 0 ? (
					<span
						className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--attention-dot)]"
						title={`${c.pendingCount} 项待确认`}
						aria-hidden="true"
					/>
				) : isStreaming ? (
					<span
						className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-control"
						title="正在回复…"
						data-testid="sidebar-streaming-dot"
						aria-hidden="true"
					/>
				) : c.status === "running" ? (
					<span className="inline-block size-1.5 shrink-0 rounded-full bg-control" aria-hidden="true" />
				) : c.status === "interrupted" ? (
					<span className="inline-block size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
				) : null}
				<span className="min-w-0 flex-1 truncate text-[calc(var(--ui-px)-0.5px)]">{c.title}</span>
			</button>
			<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground group-focus-within:hidden group-hover:hidden">
				{formatRelativeTime(c.updatedAt)}
			</span>
			{(onRename || onDelete) && (
				<div className="hidden shrink-0 items-center gap-0.5 group-focus-within:inline-flex group-hover:inline-flex">
					{onRename && (
						<button
							type="button"
							className="inline-flex size-5 items-center justify-center rounded-[4px] text-muted-foreground hover:bg-card hover:text-[var(--text-strong)]"
							title="重命名对话"
							aria-label={`重命名 ${c.title}`}
							data-testid={`btn-rename-conv-${c.sessionId}`}
							onClick={(e) => {
								e.stopPropagation();
								setDraftTitle(c.title);
								setEditing(true);
							}}
						>
							<AppIcon icon={Edit02Icon} size={11.5} />
						</button>
					)}
					{onDelete && (
						<button
							type="button"
							className="inline-flex size-5 items-center justify-center rounded-[4px] text-muted-foreground hover:bg-danger-soft hover:text-destructive"
							title="删除对话"
							aria-label={`删除 ${c.title}`}
							data-testid={`btn-delete-conv-${c.sessionId}`}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDelete(true);
							}}
						>
							<AppIcon icon={Delete02Icon} size={11.5} />
						</button>
					)}
				</div>
			)}
		</div>
	);
}

function SessionGroups({
	conversations,
	activeSessionId,
	highlightActive,
	onSelectConversation,
	onRenameConversation,
	onDeleteConversation,
}: {
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	highlightActive: boolean;
	onSelectConversation: (sessionId: string) => void;
	onRenameConversation?: (sessionId: string, title: string) => unknown;
	onDeleteConversation?: (sessionId: string) => unknown;
}) {
	const [filterQuery, setFilterQuery] = useState("");
	const [kbIndex, setKbIndex] = useState(-1);
	const trimmedQuery = filterQuery.trim().toLowerCase();
	const filtered = useMemo(
		() => (trimmedQuery ? conversations.filter((c) => c.title.toLowerCase().includes(trimmedQuery)) : conversations),
		[conversations, trimmedQuery],
	);
	const groups = useMemo(() => groupConversations(filtered), [filtered]);
	const orderedFiltered = useMemo(() => groups.flatMap((g) => g.items), [groups]);

	useEffect(() => {
		setKbIndex(trimmedQuery && orderedFiltered.length > 0 ? 0 : -1);
	}, [trimmedQuery, orderedFiltered.length]);

	const highlightedSessionId =
		kbIndex >= 0 && kbIndex < orderedFiltered.length ? orderedFiltered[kbIndex]?.sessionId : undefined;

	if (conversations.length === 0) {
		return (
			<div className="flex-1 px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
				暂无历史对话
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			{conversations.length > 1 && (
				<div className="shrink-0 px-2 pt-2 pb-1">
					<div className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-border bg-secondary/70 px-2 py-1 focus-within:border-border-strong focus-within:bg-card focus-within:ring-2 focus-within:ring-ring/40">
						<AppIcon icon={Search01Icon} size={12.5} className="shrink-0 text-muted-foreground" />
						<input
							type="text"
							value={filterQuery}
							placeholder="筛选会话…"
							aria-label="筛选会话"
							data-testid="sidebar-filter-input"
							className="min-w-0 flex-1 bg-transparent text-[12px] text-foreground outline-none placeholder:text-muted-foreground"
							onChange={(e) => setFilterQuery(e.target.value)}
							onBlur={() => setKbIndex(-1)}
							onKeyDown={(e) => {
								if (orderedFiltered.length === 0) return;
								if (e.key === "ArrowDown") {
									e.preventDefault();
									setKbIndex((prev) => (prev + 1) % orderedFiltered.length);
								} else if (e.key === "ArrowUp") {
									e.preventDefault();
									setKbIndex((prev) => (prev <= 0 ? orderedFiltered.length - 1 : prev - 1));
								} else if (e.key === "Enter" && kbIndex >= 0 && kbIndex < orderedFiltered.length) {
									e.preventDefault();
									const target = orderedFiltered[kbIndex];
									if (target) onSelectConversation(target.sessionId);
								} else if (e.key === "Escape" && filterQuery) {
									e.preventDefault();
									setFilterQuery("");
									setKbIndex(-1);
								}
							}}
						/>
						{filterQuery && (
							<button
								type="button"
								className="inline-flex size-4 items-center justify-center rounded-[4px] text-muted-foreground hover:text-foreground"
								aria-label="清除筛选"
								onClick={() => {
									setFilterQuery("");
									setKbIndex(-1);
								}}
							>
								<AppIcon icon={Cancel01Icon} size={11} />
							</button>
						)}
					</div>
				</div>
			)}
			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2">
				{groups.length === 0 ? (
					<div className="px-2 py-4 text-center text-[12px] text-muted-foreground">无匹配会话</div>
				) : (
					groups.map((g) => (
						<div key={g.key}>
							<div className="px-2 pt-0.5 pb-1 text-[11px] font-medium tracking-[0.01em] text-muted-foreground">
								{g.label}
							</div>
							<div className="flex flex-col gap-0.5">
								{g.items.map((c) => (
									<ConversationRow
										key={c.sessionId}
										conversation={c}
										active={highlightActive && c.sessionId === activeSessionId}
										highlighted={c.sessionId === highlightedSessionId}
										onSelect={() => onSelectConversation(c.sessionId)}
										onRename={
											onRenameConversation ? (title) => onRenameConversation(c.sessionId, title) : undefined
										}
										onDelete={onDeleteConversation ? () => onDeleteConversation(c.sessionId) : undefined}
									/>
								))}
							</div>
						</div>
					))
				)}
			</div>
		</div>
	);
}

const activityBtnClass = (active = false) =>
	cn(
		"relative inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]",
		active && "bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]",
	);

const navItemClass = (active = false) =>
	cn(
		"flex h-[30px] w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[var(--ui-px)] font-medium transition-colors",
		active
			? "bg-[var(--bg-active)] text-[var(--text-strong)]"
			: "text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]",
	);

export function Sidebar({
	mode,
	explorerOpen,
	route,
	settingsOpen,
	conversations,
	activeSessionId,
	onNavigate,
	onOpenSettings,
	onSelectConversation,
	onRenameConversation,
	onDeleteConversation,
	onNewChat,
	onToggleMode,
	onToggleExplorer,
}: SidebarProps) {
	const highlightActiveConversation = !settingsOpen && route === "chat";

	if (mode === "activity") {
		return (
			<div className="flex h-full overflow-hidden bg-transparent" data-testid="sidebar" data-sidebar-mode="activity">
				<nav
					className="flex w-[var(--activity-bar-w)] min-w-[var(--activity-bar-w)] shrink-0 flex-col items-center justify-between border-r-[length:var(--border-width)] border-border bg-transparent py-1.5"
					aria-label="活动栏"
				>
					<div className="flex flex-col items-center gap-1">
						{NAV_ITEMS.map((item) => {
							const active = !settingsOpen && route === item.id;
							return (
								<button
									key={item.id}
									type="button"
									data-testid={`nav-${item.id}`}
									className={activityBtnClass(active)}
									title={item.label}
									aria-label={item.label}
									aria-current={active ? "page" : undefined}
									onClick={() => onNavigate(item.id)}
								>
									<AppIcon icon={item.icon} size={16} />
								</button>
							);
						})}
						<button
							type="button"
							data-testid="nav-settings"
							className={activityBtnClass(settingsOpen)}
							title="设置"
							aria-label="设置"
							aria-haspopup="dialog"
							onClick={onOpenSettings}
						>
							<AppIcon icon={Settings01Icon} size={16} />
						</button>
					</div>
					<div className="flex flex-col items-center gap-1">
						<button
							type="button"
							className={activityBtnClass(explorerOpen)}
							title={explorerOpen ? "收起会话列表" : "展开会话列表"}
							aria-label={explorerOpen ? "收起会话列表" : "展开会话列表"}
							onClick={onToggleExplorer}
						>
							<AppIcon icon={PanelLeftIcon} size={15} />
						</button>
						<button
							type="button"
							className={activityBtnClass()}
							data-testid="btn-sidebar-mode"
							title="切换为经典侧边栏"
							aria-label="切换为经典侧边栏"
							onClick={onToggleMode}
						>
							<AppIcon icon={LayoutLeftIcon} size={15} />
						</button>
					</div>
				</nav>

				{explorerOpen && (
					<div
						className="flex h-full w-[var(--sidebar-explorer-w)] min-w-0 flex-col"
						data-testid="sidebar-explorer"
					>
						<div className="flex shrink-0 items-center justify-between gap-1.5 py-1.5 pr-2 pl-2.5">
							<span className="text-[calc(var(--ui-px)-0.5px)] font-semibold tracking-[-0.01em] text-[var(--text-strong)]">
								会话
							</span>
							<div className="flex items-center gap-0.5">
								<Button
									variant="ghost"
									size="icon-sm"
									className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
									title="新对话"
									aria-label="新对话"
									onClick={onNewChat}
								>
									<AppIcon icon={Add01Icon} size={14} />
								</Button>
							</div>
						</div>
						<SessionGroups
							conversations={conversations}
							activeSessionId={activeSessionId}
							highlightActive={highlightActiveConversation}
							onSelectConversation={onSelectConversation}
							onRenameConversation={onRenameConversation}
							onDeleteConversation={onDeleteConversation}
						/>
					</div>
				)}
			</div>
		);
	}

	return (
		<div className="flex h-full overflow-hidden bg-transparent" data-testid="sidebar" data-sidebar-mode="classic">
			<div className="flex h-full w-[var(--sidebar-classic-w)] min-w-0 flex-col">
				<nav
					className="flex shrink-0 flex-col gap-0.5 border-b-[length:var(--border-width)] border-border p-2"
					aria-label="主导航"
				>
					{NAV_ITEMS.map((item) => {
						const active = !settingsOpen && route === item.id;
						return (
							<button
								key={item.id}
								type="button"
								data-testid={`nav-${item.id}`}
								className={navItemClass(active)}
								aria-current={active ? "page" : undefined}
								onClick={() => onNavigate(item.id)}
							>
								<AppIcon icon={item.icon} size={15} strokeWidth={1.55} />
								<span className="min-w-0 flex-1 truncate">{item.label}</span>
							</button>
						);
					})}
				</nav>

				<SessionGroups
					conversations={conversations}
					activeSessionId={activeSessionId}
					highlightActive={highlightActiveConversation}
					onSelectConversation={onSelectConversation}
					onRenameConversation={onRenameConversation}
					onDeleteConversation={onDeleteConversation}
				/>

				<div className="flex shrink-0 items-center gap-1 border-t-[length:var(--border-width)] border-border p-2">
					<button
						type="button"
						data-testid="nav-settings"
						className={cn(navItemClass(settingsOpen), "min-w-0 flex-1")}
						aria-haspopup="dialog"
						onClick={onOpenSettings}
					>
						<AppIcon icon={Settings01Icon} size={15} strokeWidth={1.55} />
						<span className="min-w-0 flex-1 truncate">设置</span>
					</button>
					<Button
						variant="ghost"
						size="icon-sm"
						className="size-[26px] rounded-[var(--radius-sm)] text-muted-foreground hover:bg-accent hover:text-[var(--text-strong)]"
						data-testid="btn-sidebar-mode"
						title="切换为活动栏模式"
						aria-label="切换为活动栏模式"
						onClick={onToggleMode}
					>
						<AppIcon icon={LayoutLeftIcon} size={14.5} strokeWidth={1.55} />
					</Button>
				</div>
			</div>
		</div>
	);
}
