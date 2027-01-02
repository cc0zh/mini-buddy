import { Delete02Icon, FolderSearchIcon, ViewIcon } from "@hugeicons/core-free-icons";
import type { ArtifactRef, WorkspaceWatchEvent, WorkspaceWatcherStatusView } from "../../../shared/contracts.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";

interface WorkspaceActivityPaneProps {
	status?: WorkspaceWatcherStatusView;
	changes: WorkspaceWatchEvent[];
	onPreviewFile: (art: ArtifactRef) => void;
	onClear: () => Promise<void>;
}

const KIND_LABELS: Record<WorkspaceWatchEvent["kind"], { label: string; badgeClass: string }> = {
	created: { label: "新增", badgeClass: "is-success" },
	modified: { label: "修改", badgeClass: "is-neutral" },
	deleted: { label: "删除", badgeClass: "is-danger" },
};

export function WorkspaceActivityPane({ status, changes, onPreviewFile, onClear }: WorkspaceActivityPaneProps) {
	const dirCount = status?.watchedDirs.length ?? 0;
	const stateBadge = !status?.enabled
		? { label: "已停用", cls: "is-neutral" }
		: status.state === "error"
			? { label: "异常", cls: "is-danger" }
			: status.state === "watching"
				? { label: `监听中 · ${dirCount} 个目录`, cls: "is-success" }
				: { label: "未配置目录", cls: "is-neutral" };

	return (
		<section className="k-pane" data-testid="workspace-activity-pane" aria-label="本地目录实时变更">
			<div className="k-pane-meta-bar">
				<div className="k-pane-meta" style={{ gap: 6 }}>
					<AppIcon icon={FolderSearchIcon} size={13.5} className="k-tone-muted k-shrink-0" />
					<span className={`k-badge ${stateBadge.cls}`} data-testid="watcher-status-badge">
						{stateBadge.label}
					</span>
				</div>
				<div className="k-pane-head-actions">
					{changes.length > 0 && (
						<button
							type="button"
							className="k-btn is-sm"
							data-testid="btn-clear-workspace-changes"
							onClick={() => void onClear()}
						>
							<AppIcon icon={Delete02Icon} size={12.5} />
							<span>清空</span>
						</button>
					)}
				</div>
			</div>

			<div className="k-pane-body">
				{status?.error && <div className="k-alert-strip is-danger">{status.error}</div>}
				{!status?.enabled ? (
					<div className="k-empty-inline">文件实时监听已关闭，可在「设置 → 文件目录权限」中重新开启。</div>
				) : dirCount === 0 ? (
					<div className="k-empty-inline">
						尚未配置授权目录。添加只读或可写目录后，这里将自动汇总文件新增与修改记录。
					</div>
				) : changes.length === 0 ? (
					<div className="k-empty-inline" data-testid="watcher-empty-state">
						正在监听 {dirCount} 个授权目录（已自动忽略 .git、node_modules 与构建产物），暂无新变更。
					</div>
				) : (
					<div className="k-activity-list" data-testid="watcher-change-list">
						{changes.map((ev) => {
							const meta = KIND_LABELS[ev.kind];
							const filename = ev.relativePath.split("/").pop() || ev.relativePath;
							const canPreview = ev.kind !== "deleted";
							return (
								<div key={ev.id} className="k-activity-item" data-testid="watcher-change-item">
									<div className="k-activity-item-main">
										<AppIcon icon={fileIconForName(filename)} size={14} className="k-tone-muted k-shrink-0" />
										<div className="k-activity-item-text">
											<div className="k-activity-item-path" title={ev.fullPath}>
												{ev.relativePath}
											</div>
											<div className="k-activity-item-meta">
												<span className={`k-badge ${meta.badgeClass}`}>{meta.label}</span>
												<span>{ev.rootLabel}</span>
												{ev.coalescedCount > 1 && <span>×{ev.coalescedCount}</span>}
												<span>{formatRelativeTime(ev.timestamp)}</span>
											</div>
										</div>
									</div>
									{canPreview && (
										<button
											type="button"
											className="k-icon-btn"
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
										</button>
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
