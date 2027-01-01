import {
	Add01Icon,
	Calendar03Icon,
	Cancel01Icon,
	Folder01Icon,
	LayoutLeftIcon,
	Message01Icon,
	Moon02Icon,
	Search01Icon,
	Settings01Icon,
	Sun01Icon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummaryView, MessageSearchResultView, ThemeMode } from "../../../shared/contracts.ts";
import type { AppRoute } from "../../app/useWorkbenchState.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { useOverlayFocus } from "../../ui/useOverlayFocus.tsx";

interface CommandPaletteProps {
	initialMode: "sessions" | "messages";
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	configured: boolean;
	theme: ThemeMode;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onSelectConversation: (sessionId: string) => void;
	onLocateMessage?: (sessionId: string, messageId: string) => void;
	onNewConversation: () => void;
	onNavigate: (route: AppRoute) => void;
	onToggleSidebarMode: () => void;
	onSetTheme: (theme: ThemeMode) => void;
}

const CONV_STATUS_TEXT: Record<ConversationSummaryView["status"], string> = {
	idle: "",
	running: "处理中",
	waiting_input: "待回答",
	waiting_approval: "待确认",
	interrupted: "已中断",
};

export function CommandPalette({
	initialMode,
	conversations,
	activeSessionId,
	configured,
	theme,
	fallbackFocusRef,
	onClose,
	onSelectConversation,
	onLocateMessage,
	onNewConversation,
	onNavigate,
	onToggleSidebarMode,
	onSetTheme,
}: CommandPaletteProps) {
	const [mode, setMode] = useState<"sessions" | "messages">(initialMode);
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<MessageSearchResultView[]>([]);
	const [loading, setLoading] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);

	useOverlayFocus({
		active: true,
		containerRef: dialogRef,
		onClose,
		trapFocus: true,
		initialFocusRef: inputRef,
		fallbackFocusRef,
	});

	useEffect(() => {
		void mode;
		inputRef.current?.focus();
	}, [mode]);

	useEffect(() => {
		if (mode !== "messages") return;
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
				.searchMessages(trimmed, { limit: 30 })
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
		const q = query.trim().toLowerCase();
		if (!q) return conversations;
		return conversations.filter((c) => c.title.toLowerCase().includes(q));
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
				label: "前往设置",
				keywords: "settings 设置 偏好",
				icon: Settings01Icon,
				run: () => onNavigate("settings"),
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
		const q = query.trim().toLowerCase();
		if (!q) return list;
		return list.filter((a) => `${a.label} ${a.keywords}`.toLowerCase().includes(q));
	}, [configured, theme, query, onNewConversation, onNavigate, onToggleSidebarMode, onSetTheme]);

	return (
		<div className="mb-modal-scrim">
			<button
				type="button"
				className="mb-modal-backdrop"
				aria-label="关闭命令面板"
				tabIndex={-1}
				onClick={onClose}
			/>
			<div
				ref={dialogRef}
				tabIndex={-1}
				className="mb-command-palette"
				role="dialog"
				aria-modal="true"
				aria-label="命令与搜索"
				data-testid="search-history-modal"
			>
				<div className="mb-search-head">
					<AppIcon icon={Search01Icon} size={15} className="mb-tone-muted mb-shrink-0" />
					<input
						ref={inputRef}
						type="text"
						className="mb-search-input"
						placeholder={mode === "sessions" ? "切换会话、跳转视图或执行命令…" : "搜索所有对话中的消息内容…"}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
					<button type="button" className="mb-icon-btn" aria-label="关闭命令面板" onClick={onClose}>
						<AppIcon icon={Cancel01Icon} size={15} />
					</button>
				</div>

				<div className="mb-search-tabs">
					<div className="mb-segmented">
						<button
							type="button"
							className={`mb-seg-btn${mode === "sessions" ? " is-active" : ""}`}
							onClick={() => setMode("sessions")}
						>
							全部会话
							<span className="mb-seg-count">{conversations.length}</span>
						</button>
						<button
							type="button"
							className={`mb-seg-btn${mode === "messages" ? " is-active" : ""}`}
							onClick={() => setMode("messages")}
						>
							消息搜索
						</button>
					</div>
					{configured && (
						<button
							type="button"
							className="mb-btn is-sm is-ghost"
							onClick={() => {
								onClose();
								onNewConversation();
							}}
						>
							<AppIcon icon={Add01Icon} size={13.5} />
							<span>新对话</span>
						</button>
					)}
				</div>

				<div className="mb-search-list">
					{mode === "sessions" ? (
						<>
							{filteredConversations.length > 0 && (
								<>
									<div className="mb-search-section-label">会话</div>
									{filteredConversations.map((c) => {
										const active = c.sessionId === activeSessionId;
										const stLabel = CONV_STATUS_TEXT[c.status];
										return (
											<button
												key={c.sessionId}
												type="button"
												className={`mb-search-row${active ? " is-active" : ""}`}
												onClick={() => {
													onClose();
													onSelectConversation(c.sessionId);
												}}
											>
												<AppIcon
													icon={Message01Icon}
													size={14.5}
													className={active ? "mb-tone-accent" : "mb-tone-muted"}
												/>
												<div className="mb-search-row-body">
													<div className="mb-search-row-title">{c.title}</div>
													<div className="mb-search-row-sub">
														{formatRelativeTime(c.updatedAt)}
														{active ? " · 当前对话" : ""}
													</div>
												</div>
												{c.pendingCount > 0 ? (
													<span className="mb-badge is-warn">{c.pendingCount} 项待办</span>
												) : stLabel ? (
													<span
														className={`mb-badge ${c.status === "interrupted" ? "is-danger" : "is-neutral"}`}
													>
														{stLabel}
													</span>
												) : null}
											</button>
										);
									})}
								</>
							)}

							{quickActions.length > 0 && (
								<>
									<div className="mb-search-section-label">快速跳转与操作</div>
									{quickActions.map((act) => (
										<button
											key={act.id}
											type="button"
											className="mb-search-row"
											onClick={() => {
												onClose();
												act.run();
											}}
										>
											<AppIcon icon={act.icon} size={14.5} className="mb-tone-muted" />
											<div className="mb-search-row-body">
												<div className="mb-search-row-title">{act.label}</div>
											</div>
										</button>
									))}
								</>
							)}

							{filteredConversations.length === 0 && quickActions.length === 0 && (
								<div className="mb-empty-inline">没有匹配的会话或命令。</div>
							)}
						</>
					) : !query.trim() ? (
						<div className="mb-empty-inline">输入关键词，在本地全部对话记录中查找消息。</div>
					) : loading ? (
						<div className="mb-empty-inline">正在搜索…</div>
					) : results.length === 0 ? (
						<div className="mb-empty-inline">未找到包含「{query.trim()}」的历史消息。</div>
					) : (
						results.map((hit) => (
							<button
								key={hit.id}
								type="button"
								className="mb-search-row"
								onClick={() => {
									onClose();
									if (onLocateMessage) onLocateMessage(hit.sessionId, hit.id);
									else onSelectConversation(hit.sessionId);
								}}
							>
								<AppIcon icon={Search01Icon} size={14} className="mb-tone-muted" />
								<div className="mb-search-row-body">
									<div className="mb-search-row-title">
										{hit.sessionTitle}
										<span className="mb-search-role">{hit.role === "user" ? "我" : "Mini Buddy"}</span>
									</div>
									<div className="mb-search-row-sub">{hit.snippet}</div>
								</div>
								<span className="mb-search-time">{formatRelativeTime(hit.createdAt)}</span>
							</button>
						))
					)}
				</div>
			</div>
		</div>
	);
}
