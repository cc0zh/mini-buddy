import { BookOpen01Icon, Cancel01Icon, Delete02Icon, RefreshIcon, Search01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import type { CapabilitiesView, DesktopConfigView, McpServerView, MemoryListView } from "../../../shared/contracts.ts";
import { SKILL_LABEL } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import type { ExecuteHostActionOpts } from "./ModelAndPermissionsSections.tsx";

const MCP_STATUS_LABEL: Record<McpServerView["status"], string> = {
	connected: "已连接",
	disabled: "已停用",
	error: "连接失败",
	connecting: "待连接",
};

const cardSectionClass =
	"k-card-section flex flex-col gap-[9px] rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card px-3.5 py-3 shadow-[var(--shadow-sheet)]";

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
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">启用个人记忆</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							允许 Mini Buddy 记住你的长期偏好与背景，以便跨对话沿用。
						</div>
					</div>
					<Switch
						checked={Boolean(memoryView?.enabled ?? config.memoryEnabled ?? true)}
						disabled={saving}
						aria-label="启用个人记忆"
						onCheckedChange={(next) => {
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

			<section className={cardSectionClass}>
				<div className="flex h-7 w-full items-center gap-1.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-[9px] focus-within:border-border-strong">
					<AppIcon icon={Search01Icon} size={13.5} className="shrink-0 text-muted-foreground" />
					<input
						type="text"
						className="min-w-0 flex-1 border-none bg-transparent text-[calc(var(--ui-px)-0.5px)] text-[var(--text-strong)] outline-none placeholder:text-muted-foreground"
						placeholder="搜索已记住的偏好或背景…"
						value={memQuery}
						onChange={(e) => {
							const next = e.target.value;
							onMemQueryChange(next);
							void onReloadMemories(next);
						}}
					/>
					{memQuery && (
						<Button
							variant="ghost"
							size="icon-xs"
							className="text-muted-foreground hover:text-[var(--text-strong)]"
							aria-label="清空搜索"
							onClick={() => {
								onMemQueryChange("");
								void onReloadMemories("");
							}}
						>
							<AppIcon icon={Cancel01Icon} size={12.5} />
						</Button>
					)}
				</div>

				{!memoryView || memoryView.items.length === 0 ? (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						{memQuery ? "没有匹配的记忆条目。" : "暂时还没有记住的个人偏好。你可以在对话里直接告诉我你的习惯。"}
					</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{memoryView.items.map((m) => (
							<div
								key={m.key}
								className="rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-2.5 py-2"
								data-testid={`memory-card-${m.key}`}
							>
								<div className="mb-1 flex items-center gap-1.5">
									<strong className="text-[var(--text-strong)]">{m.title}</strong>
									<Badge variant="secondary">{m.kind === "preference" ? "偏好" : "事实"}</Badge>
									{m.pinned && <Badge variant="success">置顶</Badge>}
									<div className="flex-1" />
									{confirmDeleteKey === m.key ? (
										<div className="flex items-center gap-1.5">
											<Button
												variant="destructive"
												size="sm"
												onClick={() => {
													void window.miniBuddy.deleteMemory(m.key).then(() => {
														setConfirmDeleteKey(null);
														return onReloadMemories(memQuery);
													});
												}}
											>
												确认删除
											</Button>
											<Button variant="outline" size="sm" onClick={() => setConfirmDeleteKey(null)}>
												取消
											</Button>
										</div>
									) : (
										<Button
											variant="ghost"
											size="icon-sm"
											className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
											aria-label={`删除记忆 ${m.title}`}
											onClick={() => setConfirmDeleteKey(m.key)}
										>
											<AppIcon icon={Delete02Icon} size={13.5} />
										</Button>
									)}
								</div>
								<p className="m-0 text-[calc(var(--ui-px)-0.5px)] text-foreground">{m.content}</p>
								<details className="mt-1.5 text-[11px] text-muted-foreground">
									<summary className="cursor-pointer">技术标识</summary>
									<code className="mt-1 inline-block break-all rounded-[4px] border-[length:var(--border-width)] border-border bg-card px-1.5 py-0.5 font-mono text-[11.5px]">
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
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center gap-1.5 text-[calc(var(--ui-px)-0.5px)] font-semibold text-[var(--text-strong)]">
					<AppIcon icon={BookOpen01Icon} size={14} className="text-muted-foreground" />
					<span>内置参考技能</span>
				</div>
				{!caps || caps.skills.length === 0 ? (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">暂无可用内置技能。</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{caps.skills.map((s) => (
							<div
								key={s.name}
								className="flex items-center justify-between gap-3 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-2.5 py-2"
								data-testid={`skill-item-${s.name}`}
							>
								<div>
									<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
										{SKILL_LABEL[s.name] ?? s.name}
									</div>
									<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
										{s.description}
									</div>
								</div>
								<Badge variant="secondary">只读可用</Badge>
							</div>
						))}
					</div>
				)}
			</section>

			<section className={cardSectionClass}>
				<div className="text-[calc(var(--ui-px)-0.5px)] font-semibold text-[var(--text-strong)]">
					扩展服务（MCP）
				</div>
				{!caps || caps.mcpServers.length === 0 ? (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">当前未注册扩展服务。</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{caps.mcpServers.map((srv) => (
							<div
								key={srv.id}
								className="rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-2.5 py-2"
								data-testid={`mcp-server-${srv.id}`}
							>
								<div className="flex items-center justify-between gap-3">
									<div>
										<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
											<span>{srv.label}</span>
											<Badge
												variant={
													srv.status === "connected"
														? "success"
														: srv.status === "error"
															? "destructive"
															: "secondary"
												}
											>
												{MCP_STATUS_LABEL[srv.status]}
											</Badge>
										</div>
										<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
											{srv.description}
										</div>
									</div>
									<div className="flex items-center gap-2">
										{srv.enabled && (
											<Button
												variant="ghost"
												size="icon-sm"
												className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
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
											</Button>
										)}
										<Switch
											checked={srv.enabled}
											disabled={capBusyId === srv.id}
											aria-label={`启用 ${srv.label}`}
											onCheckedChange={(next) =>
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
								{srv.error && (
									<div className="mt-1 text-[calc(var(--ui-px)-1px)] text-destructive">{srv.error}</div>
								)}
							</div>
						))}
					</div>
				)}
			</section>
		</div>
	);
}
