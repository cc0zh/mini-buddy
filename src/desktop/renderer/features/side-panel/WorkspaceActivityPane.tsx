import { Delete02Icon, FolderSearchIcon, ViewIcon } from "@hugeicons/core-free-icons";
import { Badge, type BadgeProps } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import type { ArtifactRef, WorkspaceWatchEvent, WorkspaceWatcherStatusView } from "../../../shared/contracts.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";

interface WorkspaceActivityPaneProps {
	status?: WorkspaceWatcherStatusView;
	changes: WorkspaceWatchEvent[];
	onPreviewFile: (art: ArtifactRef) => void;
	onClear: () => Promise<void>;
}

const KIND_LABELS: Record<WorkspaceWatchEvent["kind"], { label: string; variant: BadgeProps["variant"] }> = {
	created: { label: "新增", variant: "success" },
	modified: { label: "修改", variant: "secondary" },
	deleted: { label: "删除", variant: "destructive" },
};

export function WorkspaceActivityPane({ status, changes, onPreviewFile, onClear }: WorkspaceActivityPaneProps) {
	const dirCount = status?.watchedDirs.length ?? 0;
	const stateBadge: { label: string; variant: BadgeProps["variant"] } = !status?.enabled
		? { label: "已停用", variant: "secondary" }
		: status.state === "error"
			? { label: "异常", variant: "destructive" }
			: status.state === "watching"
				? { label: `监听中 · ${dirCount} 个目录`, variant: "success" }
				: { label: "未配置目录", variant: "secondary" };

	return (
		<section
			className="flex min-h-0 flex-1 flex-col overflow-hidden"
			data-testid="workspace-activity-pane"
			aria-label="本地目录实时变更"
		>
			<div className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-card py-[5px] pr-2.5 pl-3">
				<div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden text-[11.5px] tabular-nums text-muted-foreground">
					<AppIcon icon={FolderSearchIcon} size={13.5} className="shrink-0 text-muted-foreground" />
					<Badge variant={stateBadge.variant} data-testid="watcher-status-badge">
						{stateBadge.label}
					</Badge>
				</div>
				<div className="inline-flex shrink-0 items-center gap-[3px]">
					{changes.length > 0 && (
						<Button
							variant="outline"
							size="sm"
							data-testid="btn-clear-workspace-changes"
							onClick={() => void onClear()}
						>
							<AppIcon icon={Delete02Icon} size={12.5} />
							<span>清空</span>
						</Button>
					)}
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
				{status?.error && (
					<div className="flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-destructive/25 bg-danger-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-destructive">
						{status.error}
					</div>
				)}
				{!status?.enabled ? (
					<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
						文件实时监听已关闭，可在「设置 → 文件目录权限」中重新开启。
					</div>
				) : dirCount === 0 ? (
					<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
						尚未配置授权目录。添加只读或可写目录后，这里将自动汇总文件新增与修改记录。
					</div>
				) : changes.length === 0 ? (
					<div
						className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground"
						data-testid="watcher-empty-state"
					>
						正在监听 {dirCount} 个授权目录（已自动忽略 .git、node_modules 与构建产物），暂无新变更。
					</div>
				) : (
					<div className="flex flex-col gap-1.5" data-testid="watcher-change-list">
						{changes.map((ev) => {
							const meta = KIND_LABELS[ev.kind];
							const filename = ev.relativePath.split("/").pop() || ev.relativePath;
							const canPreview = ev.kind !== "deleted";
							return (
								<div
									key={ev.id}
									className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary px-2.5 py-2 transition-colors hover:border-border-strong hover:bg-accent"
									data-testid="watcher-change-item"
								>
									<div className="flex min-w-0 flex-1 items-start gap-2">
										<AppIcon
											icon={fileIconForName(filename)}
											size={14}
											className="mt-0.5 shrink-0 text-muted-foreground"
										/>
										<div className="flex min-w-0 flex-1 flex-col gap-[3px]">
											<div
												className="truncate text-[calc(var(--ui-px)-0.5px)] font-medium text-[var(--text-strong)]"
												title={ev.fullPath}
											>
												{ev.relativePath}
											</div>
											<div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground">
												<Badge variant={meta.variant}>{meta.label}</Badge>
												<span>{ev.rootLabel}</span>
												{ev.coalescedCount > 1 && <span>×{ev.coalescedCount}</span>}
												<span>{formatRelativeTime(ev.timestamp)}</span>
											</div>
										</div>
									</div>
									{canPreview && (
										<Button
											variant="ghost"
											size="icon-sm"
											className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
											title="只读预览"
											aria-label={`预览 ${filename}`}
											data-testid={`watcher-preview-${filename}`}
											onClick={() =>
												onPreviewFile({
													id: `watch_${ev.id}`,
													workerSessionId: "",
													label: filename,
													path: ev.relativePath,
													rootLabel: ev.rootLabel,
													rootPath: ev.rootPath,
													fullPath: ev.fullPath,
													kind: ev.kind === "created" ? "created" : "patched",
													updatedAt: ev.timestamp,
												})
											}
										>
											<AppIcon icon={ViewIcon} size={14} />
										</Button>
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
		</section>
	);
}
