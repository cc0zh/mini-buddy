import { Delete02Icon, LinkSquare02Icon, PencilEdit02Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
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
		<section
			className="flex min-h-0 flex-1 flex-col overflow-hidden"
			data-testid="schedule-detail-pane"
			aria-label="日程详情"
		>
			<div className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-card py-[5px] pr-2.5 pl-3">
				<div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden text-[11.5px] tabular-nums text-muted-foreground">
					<span className="truncate">{describeScheduleTiming(schedule)}</span>
					<span className="shrink-0">· {schedule.timezone}</span>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
				<section className="flex flex-col gap-[7px]">
					<div className="text-[11.5px] font-semibold text-muted-foreground">提醒或检查内容</div>
					<p className="m-0 leading-[1.55] whitespace-pre-wrap text-foreground">{schedule.message}</p>
				</section>

				<section className="flex flex-col gap-[7px]">
					<div className="text-[11.5px] font-semibold text-muted-foreground">归属对话</div>
					<button
						type="button"
						className="inline-flex items-center gap-1.5 self-start rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-[9px] py-[5px] font-medium text-[var(--text-strong)] transition-colors hover:bg-accent"
						onClick={() => onJumpToSession(schedule.ownerSessionId)}
					>
						<span>{schedule.ownerTitle}</span>
						<AppIcon icon={LinkSquare02Icon} size={13} />
					</button>
				</section>

				<section className="flex flex-col gap-[7px]">
					<div className="text-[11.5px] font-semibold text-muted-foreground">
						最近执行记录（{schedule.recentRuns.length}）
					</div>
					{schedule.recentRuns.length === 0 ? (
						<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">暂无执行记录。</div>
					) : (
						<div className="flex flex-col gap-1.5">
							{schedule.recentRuns.map((r) => (
								<div
									key={r.id}
									className="flex flex-col gap-1 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-[9px] py-[7px]"
								>
									<div className="flex items-center justify-between gap-2">
										<Badge
											variant={
												r.status === "failed"
													? "destructive"
													: r.status === "delivered" || r.status === "notified"
														? "success"
														: "secondary"
											}
										>
											{r.statusLabel}
										</Badge>
										<span className="text-[calc(var(--ui-px)-1px)] tabular-nums text-muted-foreground">
											{r.scheduledForLocal}
										</span>
									</div>
									{r.detail && (
										<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">{r.detail}</div>
									)}
								</div>
							))}
						</div>
					)}
				</section>
			</div>

			{(schedule.state === "active" || schedule.state === "paused") && (
				<div className="flex shrink-0 flex-row items-center justify-between gap-1.5 border-t-[length:var(--border-width)] border-border bg-secondary px-3 py-2.5">
					<Button variant="outline" size="sm" onClick={() => onEdit(schedule)}>
						<AppIcon icon={PencilEdit02Icon} size={13.5} />
						<span>编辑</span>
					</Button>
					{confirmCancel ? (
						<div className="inline-flex items-center gap-1.5">
							<Button variant="destructive" size="sm" disabled={busy} onClick={() => void handleConfirmCancel()}>
								确认删除
							</Button>
							<Button variant="outline" size="sm" onClick={() => setConfirmCancel(false)}>
								取消
							</Button>
						</div>
					) : (
						<Button variant="destructive-outline" size="sm" onClick={() => setConfirmCancel(true)}>
							<AppIcon icon={Delete02Icon} size={13.5} />
							<span>取消日程</span>
						</Button>
					)}
				</div>
			)}
		</section>
	);
}
