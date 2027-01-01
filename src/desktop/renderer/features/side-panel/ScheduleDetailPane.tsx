import { Delete02Icon, LinkSquare02Icon, PencilEdit02Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { ScheduleItemView } from "../../../shared/contracts.ts";
import { describeScheduleTiming } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface ScheduleDetailPaneProps {
	schedule: ScheduleItemView;
	onJumpToSession: (sessionId: string) => void;
	onEdit: (schedule: ScheduleItemView) => void;
	onCancel: (schedule: ScheduleItemView) => Promise<void>;
}

export function ScheduleDetailPane({ schedule, onJumpToSession, onEdit, onCancel }: ScheduleDetailPaneProps) {
	const [confirmCancel, setConfirmCancel] = useState(false);
	const [busy, setBusy] = useState(false);

	const handleConfirmCancel = async () => {
		setBusy(true);
		try {
			await onCancel(schedule);
			setConfirmCancel(false);
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="k-pane" data-testid="schedule-detail-pane" aria-label="日程详情">
			<div className="k-pane-head">
				<div className="k-pane-head-text">
					<div className="k-pane-title" title={schedule.name}>
						{schedule.name}
					</div>
					<div className="k-pane-meta">
						<span>{describeScheduleTiming(schedule)}</span>
						<span>· {schedule.timezone}</span>
					</div>
				</div>
			</div>

			<div className="k-pane-body">
				<section className="k-pane-section">
					<div className="k-pane-section-title">提醒或检查内容</div>
					<p className="k-detail-copy">{schedule.message}</p>
				</section>

				<section className="k-pane-section">
					<div className="k-pane-section-title">归属对话</div>
					<button type="button" className="k-owner-link" onClick={() => onJumpToSession(schedule.ownerSessionId)}>
						<span>{schedule.ownerTitle}</span>
						<AppIcon icon={LinkSquare02Icon} size={13} />
					</button>
				</section>

				<section className="k-pane-section">
					<div className="k-pane-section-title">最近执行记录（{schedule.recentRuns.length}）</div>
					{schedule.recentRuns.length === 0 ? (
						<div className="k-hint">暂无执行记录。</div>
					) : (
						<div className="k-run-history">
							{schedule.recentRuns.map((r) => (
								<div key={r.id} className="k-run-row">
									<div className="k-run-row-head">
										<span
											className={`k-badge ${
												r.status === "failed"
													? "is-danger"
													: r.status === "delivered" || r.status === "notified"
														? "is-success"
														: "is-neutral"
											}`}
										>
											{r.statusLabel}
										</span>
										<span className="k-hint k-tabular">{r.scheduledForLocal}</span>
									</div>
									{r.detail && <div className="k-hint">{r.detail}</div>}
								</div>
							))}
						</div>
					)}
				</section>
			</div>

			{(schedule.state === "active" || schedule.state === "paused") && (
				<div className="k-pane-footer is-row">
					<button type="button" className="k-btn is-sm" onClick={() => onEdit(schedule)}>
						<AppIcon icon={PencilEdit02Icon} size={13.5} />
						<span>编辑</span>
					</button>
					{confirmCancel ? (
						<div className="k-confirm-inline">
							<button
								type="button"
								className="k-btn is-sm is-danger"
								disabled={busy}
								onClick={() => void handleConfirmCancel()}
							>
								确认删除
							</button>
							<button type="button" className="k-btn is-sm" onClick={() => setConfirmCancel(false)}>
								取消
							</button>
						</div>
					) : (
						<button
							type="button"
							className="k-btn is-sm is-danger-outline"
							onClick={() => setConfirmCancel(true)}
						>
							<AppIcon icon={Delete02Icon} size={13.5} />
							<span>取消日程</span>
						</button>
					)}
				</div>
			)}
		</section>
	);
}
