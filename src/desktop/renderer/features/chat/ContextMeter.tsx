import { Cancel01Icon, GaugeIcon, Layers01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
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
	const wrapRef = useRef<HTMLDivElement>(null);
	const visibleFeedback = feedback && feedback.sessionId === activeSessionId ? feedback : null;

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: MouseEvent) => {
			if (!wrapRef.current?.contains(e.target as Node)) {
				setOpen(false);
			}
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				setOpen(false);
			}
		};
		document.addEventListener("mousedown", onPointerDown);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("mousedown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, [open]);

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

	return (
		<div className="k-ctx-meter-wrap" ref={wrapRef}>
			<button
				type="button"
				className={`k-composer-ctx-btn k-ctx-meter-btn is-${meterTone}${open ? " is-open" : ""}`}
				data-testid="context-meter-trigger"
				aria-expanded={open}
				aria-haspopup="dialog"
				title={hasUsage ? "查看上下文与 Token 用量明细" : "暂无模型上报的 Token 用量"}
				onClick={() => setOpen((v) => !v)}
			>
				<AppIcon icon={GaugeIcon} size={12.5} className="k-shrink-0" />
				{utilizationRatio !== undefined && (
					<span className="k-ctx-mini-bar" aria-hidden="true">
						<span
							className="k-ctx-mini-fill"
							style={{ width: `${Math.max(4, Math.round(utilizationRatio * 100))}%` }}
						/>
					</span>
				)}
				<span className="k-composer-ctx-label k-tabular">{pillLabel}</span>
			</button>

			{open && (
				<div
					className="k-ctx-popover"
					role="dialog"
					aria-label="上下文与用量明细"
					data-testid="context-meter-popover"
				>
					<div className="k-ctx-pop-head">
						<div className="k-ctx-pop-title">
							<AppIcon icon={GaugeIcon} size={13.5} className="k-tone-secondary k-shrink-0" />
							<span>上下文用量</span>
						</div>
						<button type="button" className="k-icon-btn" aria-label="关闭用量明细" onClick={() => setOpen(false)}>
							<AppIcon icon={Cancel01Icon} size={12.5} />
						</button>
					</div>

					<div className="k-ctx-pop-body">
						{hasUsage && usage ? (
							<>
								{utilizationRatio !== undefined && contextWindow ? (
									<div className="k-ctx-util-block">
										<div className="k-ctx-util-row">
											<span className="k-ctx-label">当前窗口占用</span>
											<span className={`k-ctx-util-pct is-${meterTone} k-tabular`}>
												{formatCompactTokens(lastContextTokens ?? 0)} / {formatCompactTokens(contextWindow)}
												（{utilizationPct}%）
											</span>
										</div>
										<div className="k-ctx-bar-track" aria-hidden="true">
											<div
												className={`k-ctx-bar-fill is-${meterTone}`}
												style={{ width: `${Math.max(2, Math.round(utilizationRatio * 100))}%` }}
											/>
										</div>
									</div>
								) : null}

								<div className="k-ctx-section">
									<div className="k-ctx-section-head">
										<span>最近一轮上报</span>
										{usage.lastReportedAt && (
											<span className="k-ctx-meta k-tabular">{formatShortTime(usage.lastReportedAt)}</span>
										)}
									</div>
									<div className="k-ctx-grid">
										<span className="k-ctx-label">输入 Tokens</span>
										<span className="k-ctx-val k-tabular" data-testid="ctx-last-input">
											{formatFullTokens(usage.lastInputTokens ?? 0)}
										</span>
										<span className="k-ctx-label">输出 Tokens</span>
										<span className="k-ctx-val k-tabular" data-testid="ctx-last-output">
											{formatFullTokens(usage.lastOutputTokens ?? 0)}
										</span>
										{(usage.lastCacheReadTokens ?? 0) > 0 && (
											<>
												<span className="k-ctx-label">缓存读取</span>
												<span className="k-ctx-val k-tabular">
													{formatFullTokens(usage.lastCacheReadTokens ?? 0)}
												</span>
											</>
										)}
										{(usage.lastCacheWriteTokens ?? 0) > 0 && (
											<>
												<span className="k-ctx-label">缓存写入</span>
												<span className="k-ctx-val k-tabular">
													{formatFullTokens(usage.lastCacheWriteTokens ?? 0)}
												</span>
											</>
										)}
									</div>
								</div>

								<div className="k-ctx-divider" />

								<div className="k-ctx-section">
									<div className="k-ctx-section-head">
										<span>本会话累计</span>
										<span className="k-ctx-meta k-tabular">{usage.reportedTurns} 轮上报</span>
									</div>
									<div className="k-ctx-grid">
										<span className="k-ctx-label">总输入 / 总输出</span>
										<span className="k-ctx-val k-tabular">
											{formatCompactTokens(usage.totalInputTokens)} /{" "}
											{formatCompactTokens(usage.totalOutputTokens)}
										</span>
										{(usage.totalCacheReadTokens > 0 || usage.totalCacheWriteTokens > 0) && (
											<>
												<span className="k-ctx-label">累计缓存读 / 写</span>
												<span className="k-ctx-val k-tabular">
													{formatCompactTokens(usage.totalCacheReadTokens)} /{" "}
													{formatCompactTokens(usage.totalCacheWriteTokens)}
												</span>
											</>
										)}
										<span className="k-ctx-label">总计 Tokens</span>
										<span className="k-ctx-val k-tabular" data-testid="ctx-total-tokens">
											{formatFullTokens(usage.totalTokens)}
										</span>
									</div>
								</div>
							</>
						) : (
							<div className="k-ctx-empty" data-testid="ctx-empty-state">
								<div className="k-ctx-empty-title">暂无用量数据</div>
								<div className="k-ctx-empty-desc">
									仅展示模型接口真实返回的 Token 统计，不进行估算。发送消息后若接口返回 usage 字段将自动显示。
								</div>
								{typeof contextWindow === "number" && contextWindow > 0 && (
									<div className="k-ctx-empty-meta k-tabular">
										模型窗口：{formatCompactTokens(contextWindow)} tokens
									</div>
								)}
							</div>
						)}

						{usage?.summaryRevision !== undefined && (
							<div className="k-ctx-summary-note k-tabular">
								<AppIcon icon={Layers01Icon} size={12} className="k-shrink-0" />
								<span>已压缩第 {usage.summaryRevision} 版摘要</span>
								{usage.summaryUpdatedAt ? <span>· {formatShortTime(usage.summaryUpdatedAt)}</span> : null}
							</div>
						)}

						{visibleFeedback && (
							<output className={`k-ctx-feedback is-${visibleFeedback.tone}`}>{visibleFeedback.text}</output>
						)}
					</div>

					<div className="k-ctx-pop-foot">
						<div className="k-ctx-foot-hint">
							{!canCompact && compactReason ? compactReason : `共 ${usage?.messageCount ?? 0} 条上下文记录`}
						</div>
						<button
							type="button"
							className="k-btn is-sm"
							data-testid="btn-compact-context"
							disabled={!canCompact}
							title={!canCompact && compactReason ? compactReason : "将较早对话压缩为结构化摘要"}
							onClick={() => void handleCompact()}
						>
							<AppIcon icon={Layers01Icon} size={12.5} />
							<span>{compacting ? "压缩中…" : "压缩上下文"}</span>
						</button>
					</div>
				</div>
			)}
		</div>
	);
}
