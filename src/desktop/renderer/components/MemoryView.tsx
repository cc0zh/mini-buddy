import { Bookmark, MessageSquare, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { MemoryItemView } from "../../shared/contracts.ts";

interface MemoryViewProps {
	onEditInChat: (prompt: string) => void;
}

export function MemoryView({ onEditInChat }: MemoryViewProps) {
	const [enabled, setEnabled] = useState(true);
	const [items, setItems] = useState<MemoryItemView[]>([]);
	const [query, setQuery] = useState("");
	const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();

	const load = useCallback(async (q: string) => {
		const res = await window.miniBuddy.listMemories(q);
		setEnabled(res.enabled);
		setItems(res.items);
	}, []);

	useEffect(() => {
		void load("");
	}, [load]);

	const handleToggle = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const res = await window.miniBuddy.setMemoryEnabled(!enabled);
			if (!res.ok) setError(res.error ?? "切换失败");
			await load(query);
		} finally {
			setBusy(false);
		}
	};

	const handleDelete = async (key: string) => {
		setBusy(true);
		setError(undefined);
		try {
			const res = await window.miniBuddy.deleteMemory(key);
			if (!res.ok) {
				setError(res.error ?? "删除失败");
				return;
			}
			setConfirmDeleteKey(null);
			await load(query);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="mgmt-pane">
			<div className="mgmt-toolbar">
				<div className="search-box">
					<Search size={14} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
					<input
						type="text"
						placeholder="搜索已保存的偏好或事实…"
						value={query}
						onChange={(e) => {
							const v = e.target.value;
							setQuery(v);
							void load(v);
						}}
					/>
				</div>
				<button
					type="button"
					className={`btn${enabled ? "" : " btn-primary"}`}
					disabled={busy}
					onClick={() => void handleToggle()}
				>
					{enabled ? "停用记忆" : "重新启用"}
				</button>
			</div>

			<div className="mgmt-scroll">
				<div className="mgmt-column">
					{!enabled && (
						<div className="conflict-banner" style={{ marginBottom: 4 }}>
							<span>记忆已停用：对话不再引用以下内容，但已有数据仍安全保留，可随时重新启用。</span>
						</div>
					)}
					{error && (
						<div className="error-banner" style={{ margin: 0 }}>
							<span>{error}</span>
						</div>
					)}

					{items.length === 0 ? (
						<div className="mgmt-empty">
							<Bookmark size={22} style={{ color: "var(--text-muted)", marginBottom: 8 }} />
							<div style={{ fontWeight: 500, marginBottom: 4 }}>
								{query.trim() ? "没有匹配的记忆" : "暂无已保存的个人记忆"}
							</div>
							<div className="field-hint">
								在对话中明确告诉秘书你的长期偏好（如汇报格式或工作习惯），就会保存在这里。
							</div>
						</div>
					) : (
						items.map((m) => (
							<div key={m.key} className="card mgmt-card" data-testid={`memory-card-${m.key}`}>
								<div className="mgmt-card-head">
									<div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
										<span className="pill">{m.kind === "preference" ? "偏好" : "事实"}</span>
										{m.pinned && <span className="pill blue">常驻</span>}
										<strong className="mgmt-card-title">{m.title || m.key}</strong>
									</div>
								</div>
								{m.content && m.content !== m.title && <div className="mgmt-card-body">{m.content}</div>}
								<details className="memory-details">
									<summary>详情</summary>
									<div className="memory-details-body">
										<span className="tool-item-tech">存储标识：{m.key}</span>
										<span className="tool-item-tech">版本：v{m.version}</span>
									</div>
								</details>
								<div className="mgmt-card-actions">
									<button
										type="button"
										className="btn btn-sm"
										onClick={() => onEditInChat(`请更新我之前保存的偏好「${m.title || m.key}」：`)}
									>
										<MessageSquare size={13} />
										<span>在对话中修改</span>
									</button>
									{confirmDeleteKey === m.key ? (
										<>
											<button
												type="button"
												className="btn btn-sm btn-danger"
												disabled={busy}
												onClick={() => void handleDelete(m.key)}
											>
												确认删除
											</button>
											<button
												type="button"
												className="btn btn-sm"
												disabled={busy}
												onClick={() => setConfirmDeleteKey(null)}
											>
												取消
											</button>
										</>
									) : (
										<button
											type="button"
											className="btn btn-sm btn-danger"
											disabled={busy}
											onClick={() => setConfirmDeleteKey(m.key)}
										>
											<Trash2 size={13} />
											<span>删除</span>
										</button>
									)}
								</div>
							</div>
						))
					)}
				</div>
			</div>
		</div>
	);
}
