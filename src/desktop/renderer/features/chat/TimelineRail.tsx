import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button.tsx";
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

const ENTRY_CLASS =
	"relative flex items-baseline gap-2 text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)] before:absolute before:-left-[15.5px] before:top-[6px] before:size-[5px] before:rounded-full before:bg-border-strong before:content-['']";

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
		<div className="flex flex-col gap-1.5" data-record-key={recordKey}>
			<Button
				variant="ghost"
				size="xs"
				className="k-record-toggle h-auto gap-[5px] self-start rounded-[5px] px-1.5 py-0.5 text-[calc(var(--ui-px)-1px)] font-normal text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-expanded={expanded}
				onClick={() => onToggle(recordKey)}
			>
				<AppIcon icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
				<span>查看记录{toolCount > 0 ? ` · ${toolCount} 步` : ""}</span>
			</Button>
			{expanded && (
				<div className="ml-[7px] flex flex-col gap-1.5 border-l border-border pl-3">
					{records.map((rec) =>
						rec.kind === "message" ? (
							<div key={rec.id} className={ENTRY_CLASS} data-message-id={rec.id}>
								<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
									{formatShortTime(rec.createdAt)}
								</span>
								<span className="min-w-0 break-words">{rec.text}</span>
							</div>
						) : (
							<div key={rec.id} className={ENTRY_CLASS} data-record-id={rec.id}>
								<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
									{formatShortTime(rec.createdAt)}
								</span>
								<span className="min-w-0 break-words" title={rec.targetPath ?? undefined}>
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
					<div className="pt-0.5">
						<Button
							variant="ghost"
							size="xs"
							className="h-auto gap-1 rounded-[4px] px-1 py-0.5 text-[calc(var(--ui-px)-1px)] font-normal text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
							onClick={() => onOpenWorker(workerSessionId)}
						>
							查看完整执行详情{toolCount > 0 ? `（${toolCount} 步）` : ""}
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}
