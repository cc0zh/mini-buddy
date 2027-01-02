import { Cancel01Icon, GaugeIcon, Layers01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { cn } from "@/lib/utils.ts";
import type { SessionContextUsageView } from "../../../shared/contracts.ts";
import { formatShortTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";

function formatCompactTokens(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "0";
	if (n < 1_000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
	return `${(n / 1_000_000).toFixed(2)}M`;
}

function formatFullTokens(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "0";
	return Math.round(n).toLocaleString("en-US");
}

interface ContextMeterProps {
	usage?: SessionContextUsageView;
	activeSessionId: string;
	onCompact?: (sessionId: string) => Promise<{ ok: boolean; error?: string; coveredMessageCount?: number }>;
}

export function ContextMeter({ usage, activeSessionId, onCompact }: ContextMeterProps) {
	const [open, setOpen] = useState(false);
	const [compacting, setCompacting] = useState(false);
	const [feedback, setFeedback] = useState<{
		sessionId: string | undefined;
		tone: "ok" | "error";
		text: string;
	} | null>(null);
	const visibleFeedback = feedback && feedback.sessionId === activeSessionId ? feedback : null;

	const hasUsage = Boolean(usage?.hasUsage);
	const contextWindow = usage?.contextWindow;
	const lastContextTokens = usage?.lastContextTokens;
	const utilizationRatio =
		hasUsage && typeof lastContextTokens === "number" && typeof contextWindow === "number" && contextWindow > 0
			? Math.min(1, lastContextTokens / contextWindow)
			: undefined;
	const utilizationPct = utilizationRatio !== undefined ? Math.round(utilizationRatio * 100) : undefined;
	const meterTone =
		utilizationRatio === undefined
			? "neutral"
			: utilizationRatio >= 0.85
				? "danger"
				: utilizationRatio >= 0.65
					? "warn"
					: "normal";

	const pillLabel = hasUsage
		? utilizationPct !== undefined
			? `${formatCompactTokens(lastContextTokens ?? 0)} · ${utilizationPct}%`
			: `${formatCompactTokens(usage?.lastTotalTokens ?? usage?.totalTokens ?? 0)} tok`
		: "暂无用量";

	const canCompact = Boolean(usage?.canCompact && onCompact && !compacting);
	const compactReason = !onCompact ? "当前环境暂不支持手动压缩" : usage?.compactDisabledReason;

	const handleCompact = async () => {
		if (!onCompact || !canCompact) return;
		setCompacting(true);
		setFeedback(null);
		try {
			const res = await onCompact(activeSessionId);
			if (res.ok) {
				setFeedback({
					sessionId: activeSessionId,
					tone: "ok",
					text:
						typeof res.coveredMessageCount === "number"
							? `已压缩 ${res.coveredMessageCount} 条较早消息`
							: "已完成上下文压缩",
				});
			} else {
				setFeedback({ sessionId: activeSessionId, tone: "error", text: res.error ?? "压缩失败。" });
			}
		} catch (err) {
			setFeedback({
				sessionId: activeSessionId,
				tone: "error",
				text: err instanceof Error ? err.message : "压缩失败。",
			});
		} finally {
			setCompacting(false);
		}
	};

	const fillToneClass = meterTone === "danger" ? "bg-destructive" : meterTone === "warn" ? "bg-warning" : "bg-control";

	return (
		<div className="relative inline-flex shrink-0 items-center">
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger
					type="button"
					className={cn(
						"inline-flex h-[22px] max-w-[160px] min-w-0 items-center gap-1 rounded-[5px] px-1.5 text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
						open && "bg-accent text-[var(--text-strong)]",
						meterTone === "warn" && "text-warning",
						meterTone === "danger" && "text-destructive",
					)}
					data-testid="context-meter-trigger"
					title={hasUsage ? "查看上下文与 Token 用量明细" : "暂无模型上报的 Token 用量"}
				>
					<AppIcon icon={GaugeIcon} size={12.5} className="shrink-0" />
					{utilizationRatio !== undefined && (
						<span className="h-1 w-6 shrink-0 overflow-hidden rounded-full bg-border" aria-hidden="true">
							<span
								className={cn("block h-full rounded-full", fillToneClass)}
								style={{ width: `${Math.max(4, Math.round(utilizationRatio * 100))}%` }}
							/>
						</span>
					)}
					<span className="truncate tabular-nums">{pillLabel}</span>
				</PopoverTrigger>

				<PopoverContent
					side="top"
					align="start"
					sideOffset={10}
					role="dialog"
					aria-label="上下文与用量明细"
					data-testid="context-meter-popover"
					className="w-[300px] overflow-hidden rounded-[var(--radius-lg)] border-[0.5px] border-border-strong bg-popover p-0 shadow-[var(--shadow-popover)] transition-none data-starting-style:scale-100 data-starting-style:opacity-100 data-ending-style:scale-100 data-ending-style:opacity-100"
				>
					<div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border bg-secondary py-2 pr-2.5 pl-3">
						<div className="inline-flex items-center gap-1.5 text-[calc(var(--ui-px)-0.5px)] font-semibold text-[var(--text-strong)]">
							<AppIcon icon={GaugeIcon} size={13.5} className="shrink-0 text-[var(--text-secondary)]" />
							<span>上下文用量</span>
						</div>
						<PopoverClose
							aria-label="关闭用量明细"
							className="inline-flex size-[26px] items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
						>
							<AppIcon icon={Cancel01Icon} size={12.5} />
						</PopoverClose>
					</div>

					<div className="flex flex-col gap-2.5 px-3 py-2.5">
						{hasUsage && usage ? (
							<>
								{utilizationRatio !== undefined && contextWindow ? (
									<div className="flex flex-col gap-[5px]">
										<div className="flex items-center justify-between gap-2 text-[11.5px]">
											<span className="text-[var(--text-secondary)]">当前窗口占用</span>
											<span
												className={cn(
													"font-semibold tabular-nums text-[var(--text-strong)]",
													meterTone === "warn" && "text-warning",
													meterTone === "danger" && "text-destructive",
												)}
											>
												{formatCompactTokens(lastContextTokens ?? 0)} / {formatCompactTokens(contextWindow)}
												（{utilizationPct}%）
											</span>
										</div>
										<div
											className="h-[5px] w-full overflow-hidden rounded-full bg-[var(--bg-active)]"
											aria-hidden="true"
										>
											<div
												className={cn("h-full rounded-full transition-[width] duration-200", fillToneClass)}
												style={{ width: `${Math.max(2, Math.round(utilizationRatio * 100))}%` }}
											/>
										</div>
									</div>
								) : null}

								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
										<span>最近一轮上报</span>
										{usage.lastReportedAt && (
											<span className="font-normal tabular-nums">
												{formatShortTime(usage.lastReportedAt)}
											</span>
										)}
									</div>
									<div className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
										<span className="text-[var(--text-secondary)]">输入 Tokens</span>
										<span
											className="text-right font-medium tabular-nums text-[var(--text-strong)]"
											data-testid="ctx-last-input"
										>
											{formatFullTokens(usage.lastInputTokens ?? 0)}
										</span>
										<span className="text-[var(--text-secondary)]">输出 Tokens</span>
										<span
											className="text-right font-medium tabular-nums text-[var(--text-strong)]"
											data-testid="ctx-last-output"
										>
											{formatFullTokens(usage.lastOutputTokens ?? 0)}
										</span>
										{(usage.lastCacheReadTokens ?? 0) > 0 && (
											<>
												<span className="text-[var(--text-secondary)]">缓存读取</span>
												<span className="text-right font-medium tabular-nums text-[var(--text-strong)]">
													{formatFullTokens(usage.lastCacheReadTokens ?? 0)}
												</span>
											</>
										)}
										{(usage.lastCacheWriteTokens ?? 0) > 0 && (
											<>
												<span className="text-[var(--text-secondary)]">缓存写入</span>
												<span className="text-right font-medium tabular-nums text-[var(--text-strong)]">
													{formatFullTokens(usage.lastCacheWriteTokens ?? 0)}
												</span>
											</>
										)}
									</div>
								</div>

								<Separator className="h-[0.5px]" />

								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
										<span>本会话累计</span>
										<span className="font-normal tabular-nums">{usage.reportedTurns} 轮上报</span>
									</div>
									<div className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
										<span className="text-[var(--text-secondary)]">总输入 / 总输出</span>
										<span className="text-right font-medium tabular-nums text-[var(--text-strong)]">
											{formatCompactTokens(usage.totalInputTokens)} /{" "}
											{formatCompactTokens(usage.totalOutputTokens)}
										</span>
										{(usage.totalCacheReadTokens > 0 || usage.totalCacheWriteTokens > 0) && (
											<>
												<span className="text-[var(--text-secondary)]">累计缓存读 / 写</span>
												<span className="text-right font-medium tabular-nums text-[var(--text-strong)]">
													{formatCompactTokens(usage.totalCacheReadTokens)} /{" "}
													{formatCompactTokens(usage.totalCacheWriteTokens)}
												</span>
											</>
										)}
										<span className="text-[var(--text-secondary)]">总计 Tokens</span>
										<span
											className="text-right font-medium tabular-nums text-[var(--text-strong)]"
											data-testid="ctx-total-tokens"
										>
											{formatFullTokens(usage.totalTokens)}
										</span>
									</div>
								</div>
							</>
						) : (
							<div className="flex flex-col gap-1 py-1" data-testid="ctx-empty-state">
								<div className="text-[12.5px] font-semibold text-[var(--text-strong)]">暂无用量数据</div>
								<div className="text-[11.5px] leading-[1.5] text-muted-foreground">
									仅展示模型接口真实返回的 Token 统计，不进行估算。发送消息后若接口返回 usage 字段将自动显示。
								</div>
								{typeof contextWindow === "number" && contextWindow > 0 && (
									<div className="mt-0.5 text-[11px] tabular-nums text-[var(--text-secondary)]">
										模型窗口：{formatCompactTokens(contextWindow)} tokens
									</div>
								)}
							</div>
						)}

						{usage?.summaryRevision !== undefined && (
							<div className="inline-flex items-center gap-[5px] rounded-[var(--radius-sm)] border-[0.5px] border-border bg-secondary px-2 py-[5px] text-[11px] tabular-nums text-[var(--text-secondary)]">
								<AppIcon icon={Layers01Icon} size={12} className="shrink-0" />
								<span>已压缩第 {usage.summaryRevision} 版摘要</span>
								{usage.summaryUpdatedAt ? <span>· {formatShortTime(usage.summaryUpdatedAt)}</span> : null}
							</div>
						)}

						{visibleFeedback && (
							<output
								className={cn(
									"rounded-[var(--radius-sm)] px-2 py-1.5 text-[11.5px] leading-[1.4]",
									visibleFeedback.tone === "ok"
										? "bg-success-soft text-success"
										: "bg-danger-soft text-destructive",
								)}
							>
								{visibleFeedback.text}
							</output>
						)}
					</div>

					<div className="flex items-center justify-between gap-2 border-t-[0.5px] border-border bg-secondary py-2 pr-2.5 pl-3">
						<div className="min-w-0 flex-1 text-[11px] leading-[1.35] text-muted-foreground">
							{!canCompact && compactReason ? compactReason : `共 ${usage?.messageCount ?? 0} 条上下文记录`}
						</div>
						<Button
							variant="outline"
							size="sm"
							data-testid="btn-compact-context"
							disabled={!canCompact}
							title={!canCompact && compactReason ? compactReason : "将较早对话压缩为结构化摘要"}
							onClick={() => void handleCompact()}
						>
							<AppIcon icon={Layers01Icon} size={12.5} />
							<span>{compacting ? "压缩中…" : "压缩上下文"}</span>
						</Button>
					</div>
				</PopoverContent>
			</Popover>
		</div>
	);
}
