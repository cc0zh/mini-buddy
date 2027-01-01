import { BookOpen01Icon, Cancel01Icon, Delete02Icon, RefreshIcon, Search01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { CapabilitiesView, DesktopConfigView, McpServerView, MemoryListView } from "../../../shared/contracts.ts";
import { SKILL_LABEL } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { Switch } from "../../ui/Switch.tsx";
import type { ExecuteHostActionOpts } from "./ModelAndPermissionsSections.tsx";

const MCP_STATUS_LABEL: Record<McpServerView["status"], string> = {
	connected: "已连接",
	disabled: "已停用",
	error: "连接失败",
	connecting: "待连接",
};

export function MemorySection({
	config,
	memoryView,
	memQuery,
	saving,
	onMemQueryChange,
	onReloadMemories,
	onExecuteHostAction,
}: {
	config: DesktopConfigView;
	memoryView: MemoryListView | null;
	memQuery: string;
	saving: boolean;
	onMemQueryChange: (q: string) => void;
	onReloadMemories: (q?: string) => Promise<void>;
	onExecuteHostAction: (opts: ExecuteHostActionOpts) => Promise<void>;
}) {
	const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label">启用个人记忆</div>
						<div className="mb-setting-desc">允许 Mini Buddy 记住你的长期偏好与背景，以便跨对话沿用。</div>
					</div>
					<Switch
						checked={Boolean(memoryView?.enabled ?? config.memoryEnabled ?? true)}
						disabled={saving}
						label="启用个人记忆"
						onChange={(next) => {
							void onExecuteHostAction({
								label: next ? "启用个人记忆" : "停用个人记忆",
								successText: next ? "已启用个人记忆。" : "已停用个人记忆。",
								invoke: (confirm) => window.miniBuddy.setMemoryEnabled(next, confirm),
								onSuccess: () => onReloadMemories(memQuery),
							});
						}}
					/>
				</div>
			</section>

			<section className="mb-card-section">
				<div className="mb-filter-search" style={{ width: "100%" }}>
					<AppIcon icon={Search01Icon} size={13.5} className="mb-tone-muted" />
					<input
						type="text"
						placeholder="搜索已记住的偏好或背景…"
						value={memQuery}
						onChange={(e) => {
							const next = e.target.value;
							onMemQueryChange(next);
							void onReloadMemories(next);
						}}
					/>
					{memQuery && (
						<button
							type="button"
							className="mb-icon-btn"
							aria-label="清空搜索"
							onClick={() => {
								onMemQueryChange("");
								void onReloadMemories("");
							}}
						>
							<AppIcon icon={Cancel01Icon} size={12.5} />
						</button>
					)}
				</div>

				{!memoryView || memoryView.items.length === 0 ? (
					<div className="mb-hint">
						{memQuery ? "没有匹配的记忆条目。" : "暂时还没有记住的个人偏好。你可以在对话里直接告诉我你的习惯。"}
					</div>
				) : (
					<div className="mb-memory-list">
						{memoryView.items.map((m) => (
							<div key={m.key} className="mb-memory-card" data-testid={`memory-card-${m.key}`}>
								<div className="mb-memory-head">
									<strong>{m.title}</strong>
									<span className="mb-badge is-neutral">{m.kind === "preference" ? "偏好" : "事实"}</span>
									{m.pinned && <span className="mb-badge is-ok">置顶</span>}
									<div style={{ flex: 1 }} />
									{confirmDeleteKey === m.key ? (
										<div style={{ display: "flex", gap: 6 }}>
											<button
												type="button"
												className="mb-btn is-sm is-danger"
												onClick={() => {
													void window.miniBuddy.deleteMemory(m.key).then(() => {
														setConfirmDeleteKey(null);
														return onReloadMemories(memQuery);
													});
												}}
											>
												确认删除
											</button>
											<button
												type="button"
												className="mb-btn is-sm"
												onClick={() => setConfirmDeleteKey(null)}
											>
												取消
											</button>
										</div>
									) : (
										<button
											type="button"
											className="mb-icon-btn"
											aria-label={`删除记忆 ${m.title}`}
											onClick={() => setConfirmDeleteKey(m.key)}
										>
											<AppIcon icon={Delete02Icon} size={13.5} />
										</button>
									)}
								</div>
								<p className="mb-memory-content">{m.content}</p>
								<details className="mb-memory-tech">
									<summary>技术标识</summary>
									<code>
										{m.key} · v{m.version}
									</code>
								</details>
							</div>
						))}
					</div>
				)}
			</section>
		</div>
	);
}

export function ToolsSection({
	caps,
	capBusyId,
	onSetCapBusyId,
	onReloadCaps,
	onExecuteHostAction,
}: {
	caps: CapabilitiesView | null;
	capBusyId: string | null;
	onSetCapBusyId: (id: string | null) => void;
	onReloadCaps: () => Promise<void>;
	onExecuteHostAction: (opts: ExecuteHostActionOpts) => Promise<void>;
}) {
	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-card-section-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
					<AppIcon icon={BookOpen01Icon} size={14} className="mb-tone-muted" />
					<span>内置参考技能</span>
				</div>
				{!caps || caps.skills.length === 0 ? (
					<div className="mb-hint">暂无可用内置技能。</div>
				) : (
					<div className="mb-tool-rows">
						{caps.skills.map((s) => (
							<div key={s.name} className="mb-tool-row" data-testid={`skill-item-${s.name}`}>
								<div>
									<div className="mb-setting-label">{SKILL_LABEL[s.name] ?? s.name}</div>
									<div className="mb-setting-desc">{s.description}</div>
								</div>
								<span className="mb-badge is-neutral">只读可用</span>
							</div>
						))}
					</div>
				)}
			</section>

			<section className="mb-card-section">
				<div className="mb-card-section-title">扩展服务（MCP）</div>
				{!caps || caps.mcpServers.length === 0 ? (
					<div className="mb-hint">当前未注册扩展服务。</div>
				) : (
					<div className="mb-tool-rows">
						{caps.mcpServers.map((srv) => (
							<div key={srv.id} className="mb-mcp-card" data-testid={`mcp-server-${srv.id}`}>
								<div className="mb-setting-row">
									<div>
										<div
											className="mb-setting-label"
											style={{ display: "flex", alignItems: "center", gap: 6 }}
										>
											<span>{srv.label}</span>
											<span
												className={`mb-badge ${
													srv.status === "connected"
														? "is-ok"
														: srv.status === "error"
															? "is-danger"
															: "is-neutral"
												}`}
											>
												{MCP_STATUS_LABEL[srv.status]}
											</span>
										</div>
										<div className="mb-setting-desc">{srv.description}</div>
									</div>
									<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
										{srv.enabled && (
											<button
												type="button"
												className="mb-icon-btn"
												title="重新连接"
												aria-label={`重启 ${srv.label}`}
												onClick={() => {
													onSetCapBusyId(srv.id);
													void window.miniBuddy
														.restartMcpServer(srv.id)
														.then(() => onReloadCaps())
														.finally(() => onSetCapBusyId(null));
												}}
											>
												<AppIcon icon={RefreshIcon} size={13.5} />
											</button>
										)}
										<Switch
											checked={srv.enabled}
											disabled={capBusyId === srv.id}
											label={`启用 ${srv.label}`}
											onChange={(next) =>
												void onExecuteHostAction({
													label: next ? `启用 ${srv.label}` : `停用 ${srv.label}`,
													successText: next ? `已启用 ${srv.label}。` : `已停用 ${srv.label}。`,
													invoke: (confirm) => window.miniBuddy.setMcpServerEnabled(srv.id, next, confirm),
													onSuccess: onReloadCaps,
													busySetter: (b) => onSetCapBusyId(b ? srv.id : null),
												})
											}
										/>
									</div>
								</div>
								{srv.error && <div className="mb-hint mb-tone-danger">{srv.error}</div>}
							</div>
						))}
					</div>
				)}
			</section>
		</div>
	);
}
