import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import type { DeliveryHistoryRecord } from "../../../shared/contracts.ts";
import { basenameOf, formatActionTitle, formatShortTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface TimelineRailProps {
	recordKey: string;
	records: DeliveryHistoryRecord[];
	workerSessionId: string;
	toolCount: number;
	expanded: boolean;
	onToggle: (key: string) => void;
	onOpenWorker: (wid: string) => void;
}

export function TimelineRail({
	recordKey,
	records,
	workerSessionId,
	toolCount,
	expanded,
	onToggle,
	onOpenWorker,
}: TimelineRailProps) {
	if (records.length === 0 && toolCount === 0) return null;
	return (
		<div className="mb-timeline-rail" data-record-key={recordKey}>
			<button
				type="button"
				className="mb-record-toggle"
				aria-expanded={expanded}
				onClick={() => onToggle(recordKey)}
			>
				<AppIcon icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
				<span>查看记录{toolCount > 0 ? ` · ${toolCount} 步` : ""}</span>
			</button>
			{expanded && (
				<div className="mb-timeline-body">
					{records.map((rec) =>
						rec.kind === "message" ? (
							<div key={rec.id} className="mb-timeline-entry" data-message-id={rec.id}>
								<span className="mb-timeline-time">{formatShortTime(rec.createdAt)}</span>
								<span className="mb-timeline-text">{rec.text}</span>
							</div>
						) : (
							<div key={rec.id} className="mb-timeline-entry is-approval" data-record-id={rec.id}>
								<span className="mb-timeline-time">{formatShortTime(rec.createdAt)}</span>
								<span className="mb-timeline-text" title={rec.targetPath ?? undefined}>
									{rec.status === "approved" && rec.outcome === "succeeded"
										? `已写入 · ${formatActionTitle(rec.toolName)}`
										: rec.status === "answered"
											? "已回答问题"
											: rec.status}
									{rec.targetPath ? `：${basenameOf(rec.targetPath)}` : ""}
									{rec.decisionNote ? `（备注：${rec.decisionNote}）` : ""}
								</span>
							</div>
						),
					)}
					<div className="mb-timeline-foot">
						<button type="button" className="mb-link-btn" onClick={() => onOpenWorker(workerSessionId)}>
							查看完整执行详情{toolCount > 0 ? `（${toolCount} 步）` : ""}
						</button>
					</div>
				</div>
			)}
		</div>
	);
}
