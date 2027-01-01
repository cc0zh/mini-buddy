import { MessageSquare, Plus, Search, X } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummaryView, MessageSearchResultView } from "../../../shared/contracts.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { useOverlayFocus } from "../../ui/useOverlayFocus.tsx";

interface SearchHistoryModalProps {
	initialMode: "sessions" | "messages";
	conversations: ConversationSummaryView[];
	activeSessionId: string;
	configured: boolean;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onSelectConversation: (sessionId: string) => void;
	onLocateMessage?: (sessionId: string, messageId: string) => void;
	onNewConversation: () => void;
}

const CONV_STATUS_TEXT: Record<ConversationSummaryView["status"], string> = {
	idle: "",
	running: "处理中",
	waiting_input: "待回答",
	waiting_approval: "待确认",
	interrupted: "已中断",
};

export function SearchHistoryModal({
	initialMode,
	conversations,
	activeSessionId,
	configured,
	fallbackFocusRef,
	onClose,
	onSelectConversation,
	onLocateMessage,
	onNewConversation,
}: SearchHistoryModalProps) {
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

	return (
		<div className="mb-modal-scrim">
			<button type="button" className="mb-modal-backdrop" aria-label="关闭搜索" tabIndex={-1} onClick={onClose} />
			<div
				ref={dialogRef}
				tabIndex={-1}
				className="mb-search-modal"
				role="dialog"
				aria-modal="true"
				aria-label="会话与搜索"
				data-testid="search-history-modal"
			>
				<div className="mb-search-head">
					<Search size={16} className="mb-tone-muted mb-shrink-0" />
					<input
						ref={inputRef}
						type="text"
						className="mb-search-input"
						placeholder={mode === "sessions" ? "筛选历史对话标题…" : "搜索所有对话中的消息内容…"}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
					<button type="button" className="mb-icon-btn" aria-label="关闭搜索" onClick={onClose}>
						<X size={16} />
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
							<Plus size={14} />
							<span>新对话</span>
						</button>
					)}
				</div>

				<div className="mb-search-list">
					{mode === "sessions" ? (
						filteredConversations.length === 0 ? (
							<div className="mb-empty-inline">
								{conversations.length === 0
									? "暂无历史对话，发送第一条消息后会自动保存。"
									: "没有匹配的对话标题。"}
							</div>
						) : (
							filteredConversations.map((c) => {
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
										<MessageSquare size={15} className={active ? "mb-tone-accent" : "mb-tone-muted"} />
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
							})
						)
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
								<Search size={14} className="mb-tone-muted" />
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
