import {
	Alert02Icon,
	ArrowDown01Icon,
	ArrowRight01Icon,
	ArrowTurnBackwardIcon,
	CancelCircleIcon,
	CheckmarkCircle02Icon,
	Copy01Icon,
	Folder01Icon,
	SentIcon,
	StopIcon,
	Tick01Icon,
	ViewIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import type { ArtifactRef, WorkerDetailView } from "../../../shared/contracts.ts";
import { formatFileSize, resolveToolLabel, WORKER_STATUS_LABEL } from "../../lib/format.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { useCopyFeedback } from "../../ui/useCopyFeedback.ts";

function CopyStepOutputButton({ text }: { text: string }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<button
			type="button"
			className="inline-flex items-center gap-0.5 rounded-[4px] px-1 py-0.5 font-sans text-[10.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
			title={copied ? "已复制" : "复制输出"}
			onClick={() => copy(text)}
		>
			<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={11} />
			<span>{copied ? "已复制" : "复制"}</span>
		</button>
	);
}

interface WorkerPaneProps {
	detail: WorkerDetailView | null;
	followText: string;
	onFollowTextChange: (value: string) => void;
	onStopRun: (sessionId: string, runId: string) => Promise<void>;
	onJumpToDecision: (sessionId: string, askId: string) => void;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onRevertCheckpoint?: (checkpointId: string) => Promise<{ ok: boolean; error?: string; text?: string }>;
	onFollowUp: (workerSessionId: string, text: string, mode: "next_run" | "steer", runId?: string) => Promise<boolean>;
	defaultShowSteps?: boolean;
}

export function WorkerPane({
	detail,
	followText,
	onFollowTextChange,
	onStopRun,
	onJumpToDecision,
	onPreviewArtifact,
	onRevealArtifact,
	onRevertCheckpoint,
	onFollowUp,
	defaultShowSteps = false,
}: WorkerPaneProps) {
	const [showSteps, setShowSteps] = useState(defaultShowSteps);
	const [showTech, setShowTech] = useState(false);
	const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>(() =>
		defaultShowSteps && detail
			? Object.fromEntries(detail.tools.map((t) => [`${t.runId}-${t.toolCallId}`, true]))
			: {},
	);
	const [expandedOutputs, setExpandedOutputs] = useState<Record<string, boolean>>({});
	const [revertingId, setRevertingId] = useState<string | null>(null);
	const [revertNoteById, setRevertNoteById] = useState<Record<string, { ok: boolean; text: string }>>({});
	const [sending, setSending] = useState(false);

	if (!detail) {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="worker-pane">
				<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
					正在加载任务详情…
				</div>
			</div>
		);
	}

	const activeRun = detail.runs.find((r) => r.runId === detail.activeRunId);
	const isWaiting = detail.status === "awaiting_approval" || detail.status === "awaiting_input";
	const canSteer = Boolean(activeRun && activeRun.status === "running");
	const canRetry = detail.status === "failed" || detail.status === "interrupted";

	const toggleToolExpanded = (key: string) => {
		setExpandedTools((prev) => ({ ...prev, [key]: !prev[key] }));
	};

	const handleRetry = async () => {
		if (sending) return;
		setSending(true);
		try {
			await onFollowUp(detail.sessionId, "请重试刚才未完成的任务", "next_run");
		} finally {
			setSending(false);
		}
	};

	const submitFollow = async () => {
		const trimmed = followText.trim();
		if (!trimmed || sending) return;
		setSending(true);
		try {
			const mode = canSteer ? "steer" : "next_run";
			const ok = await onFollowUp(detail.sessionId, trimmed, mode, canSteer ? activeRun?.runId : undefined);
			if (ok) onFollowTextChange("");
		} finally {
			setSending(false);
		}
	};

	return (
		<section className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="worker-pane" aria-label="任务详情">
			<div className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-card py-[5px] pr-2.5 pl-3">
				<div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden text-[11.5px] tabular-nums text-muted-foreground">
					<span className="min-w-0 truncate font-semibold text-[var(--text-strong)]" title={detail.title}>
						{detail.title}
					</span>
					<Badge
						variant={
							isWaiting
								? "warning"
								: detail.status === "completed"
									? "success"
									: detail.status === "failed" || detail.status === "interrupted"
										? "destructive"
										: "secondary"
						}
					>
						{WORKER_STATUS_LABEL[detail.status]}
					</Badge>
					<span className="shrink-0">{detail.tools.length} 步调用</span>
				</div>
				<div className="inline-flex shrink-0 items-center gap-1">
					{canRetry && (
						<Button
							variant="outline"
							size="xs"
							className="h-6 px-2 text-[11px]"
							disabled={sending}
							data-testid="btn-retry-worker"
							onClick={() => void handleRetry()}
						>
							重试
						</Button>
					)}
					{activeRun && (
						<Button
							variant="ghost"
							size="icon-sm"
							className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
							title="停止该后台任务"
							aria-label="停止该后台任务"
							onClick={() => void onStopRun(detail.sessionId, activeRun.runId)}
						>
							<AppIcon icon={StopIcon} size={13.5} />
						</Button>
					)}
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
				{detail.pendingDecisions.length > 0 && (
					<div className="flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-warning/25 bg-warning-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-[var(--text-strong)]">
						<AppIcon icon={Alert02Icon} size={14} className="shrink-0" />
						<span className="flex-1">有 {detail.pendingDecisions.length} 项待你在主对话中确认</span>
						<button
							type="button"
							className="inline-flex items-center gap-1 rounded-[4px] px-1 py-0.5 text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
							onClick={() =>
								onJumpToDecision(detail.pendingDecisions[0].sessionId, detail.pendingDecisions[0].askId)
							}
						>
							去处理
						</button>
					</div>
				)}

				{detail.artifacts.length > 0 && (
					<section className="flex flex-col gap-[7px]">
						<div className="text-[11.5px] font-semibold text-muted-foreground">
							产出文件（{detail.artifacts.length}）
						</div>
						<div className="flex flex-col gap-1.5">
							{detail.artifacts.map((art) => (
								<div
									key={art.id}
									className="k-file-card flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary px-[9px] py-[7px]"
								>
									<span
										className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card text-[var(--text-secondary)]"
										aria-hidden="true"
									>
										<AppIcon icon={fileIconForName(art.label)} size={14.5} />
									</span>
									<div className="min-w-0 flex-1">
										<div
											className="truncate font-medium text-[var(--text-strong)]"
											title={art.fullPath ?? art.path}
										>
											{art.label}
										</div>
										<div className="truncate text-[11px] tabular-nums text-muted-foreground">
											{art.displayRoot || art.rootLabel ? `${art.displayRoot ?? art.rootLabel} · ` : ""}
											{art.kind === "created" ? "新建" : "已修订"}
											{art.bytes !== undefined ? ` · ${formatFileSize(art.bytes)}` : ""}
										</div>
									</div>
									<div className="inline-flex shrink-0 items-center gap-0.5">
										<Button
											variant="ghost"
											size="icon-sm"
											className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
											title="预览文件"
											aria-label={`预览 ${art.label}`}
											onClick={() => onPreviewArtifact(art)}
										>
											<AppIcon icon={ViewIcon} size={14} />
										</Button>
										<Button
											variant="ghost"
											size="icon-sm"
											className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
											title="在文件夹中定位"
											aria-label={`定位 ${art.label}`}
											onClick={() => onRevealArtifact(art)}
										>
											<AppIcon icon={Folder01Icon} size={14} />
										</Button>
									</div>
								</div>
							))}
						</div>
					</section>
				)}

				{detail.latestResultText && (
					<section className="flex flex-col gap-[7px]">
						<div className="text-[11.5px] font-semibold text-muted-foreground">最新结论</div>
						<div className="k-drawer-result rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary px-3 py-2.5">
							<SafeMarkdown text={detail.latestResultText} />
						</div>
					</section>
				)}

				{detail.tools.length > 0 && (
					<section className="flex flex-col gap-[7px]">
						<button
							type="button"
							className="inline-flex items-center gap-[5px] self-start text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]"
							aria-expanded={showSteps}
							onClick={() => setShowSteps((v) => !v)}
						>
							<AppIcon icon={showSteps ? ArrowDown01Icon : ArrowRight01Icon} size={13.5} />
							<span>处理过程（{detail.tools.length} 步）</span>
						</button>
						{showSteps && (
							<div className="flex flex-col gap-[5px]">
								<div>
									<button
										type="button"
										className="inline-flex items-center gap-1 rounded-[4px] px-1 py-0.5 text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
										onClick={() => setShowTech((v) => !v)}
									>
										{showTech ? "隐藏技术参数" : "展开技术细节"}
									</button>
								</div>
								{detail.tools.map((t) => {
									const toolKey = `${t.runId}-${t.toolCallId}`;
									const isExpanded = Boolean(expandedTools[toolKey]);
									const hasDetails = Boolean(
										t.inputSummary ||
											t.outputSnippet ||
											t.errorSummary ||
											t.exitCode !== undefined ||
											t.durationMs !== undefined,
									);
									return (
										<div
											key={toolKey}
											className="flex flex-col rounded-[5px] bg-secondary text-xs text-[var(--text-secondary)]"
											data-testid={`worker-tool-step-${t.toolCallId}`}
										>
											<button
												type="button"
												className="flex w-full items-center gap-1.5 rounded-[5px] px-1.5 py-1 text-left transition-colors hover:bg-accent/70"
												aria-expanded={isExpanded}
												onClick={() => toggleToolExpanded(toolKey)}
											>
												<AppIcon
													icon={isExpanded ? ArrowDown01Icon : ArrowRight01Icon}
													size={11.5}
													className="shrink-0 text-muted-foreground"
												/>
												<AppIcon
													icon={t.isError ? CancelCircleIcon : CheckmarkCircle02Icon}
													size={13}
													className={t.isError ? "shrink-0 text-destructive" : "shrink-0 text-success"}
												/>
												<span className="shrink-0 font-medium text-foreground">
													{resolveToolLabel(t.toolName, t.isError)}
												</span>
												<span
													className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
													title={t.targetPath ?? t.errorSummary ?? ""}
												>
													{t.targetPath ?? t.errorSummary ?? ""}
												</span>
												{showTech && (
													<span
														className="min-w-0 max-w-[140px] truncate font-mono text-[10.5px] text-muted-foreground"
														title={t.toolName}
													>
														{t.toolName}
													</span>
												)}
												{(t.exitCode !== undefined || (showTech && t.durationMs !== undefined)) && (
													<span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
														{t.exitCode !== undefined ? `exit ${t.exitCode}` : ""}
														{t.exitCode !== undefined && showTech && t.durationMs !== undefined
															? " · "
															: ""}
														{showTech && t.durationMs !== undefined ? `${t.durationMs}ms` : ""}
													</span>
												)}
											</button>
											{isExpanded && (
												<div
													className="flex flex-col gap-1.5 border-t border-border/70 px-2.5 py-2 font-mono text-[11px] text-[var(--text-secondary)]"
													data-testid={`worker-tool-detail-${t.toolCallId}`}
												>
													<div className="flex flex-wrap items-center justify-between gap-2">
														<div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10.5px] tabular-nums text-muted-foreground">
															<span className="max-w-[200px] truncate" title={t.toolName}>
																工具：{t.toolName}
															</span>
															<span>状态：{t.isError ? "失败" : "成功"}</span>
															{t.exitCode !== undefined && <span>退出码：{t.exitCode}</span>}
															{t.durationMs !== undefined && <span>耗时：{t.durationMs}ms</span>}
														</div>
														{t.checkpointId && onRevertCheckpoint && (
															<button
																type="button"
																disabled={revertingId === t.checkpointId}
																data-testid={`btn-revert-checkpoint-${t.checkpointId}`}
																className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-card px-1.5 py-0.5 font-sans text-[10.5px] text-foreground transition-colors hover:border-border-strong hover:bg-accent disabled:opacity-50"
																onClick={async () => {
																	if (!t.checkpointId) return;
																	setRevertingId(t.checkpointId);
																	try {
																		const res = await onRevertCheckpoint(t.checkpointId);
																		setRevertNoteById((prev) => ({
																			...prev,
																			[t.checkpointId!]: {
																				ok: res.ok,
																				text: res.ok ? "已撤销此修改" : (res.error ?? "撤销失败"),
																			},
																		}));
																	} finally {
																		setRevertingId(null);
																	}
																}}
															>
																<AppIcon icon={ArrowTurnBackwardIcon} size={11} />
																<span>
																	{revertingId === t.checkpointId ? "正在撤销…" : "撤销此修改"}
																</span>
															</button>
														)}
													</div>
													{t.checkpointId && revertNoteById[t.checkpointId] && (
														<div
															className={`font-sans text-[11px] ${
																revertNoteById[t.checkpointId]!.ok ? "text-success" : "text-destructive"
															}`}
														>
															{revertNoteById[t.checkpointId]!.text}
														</div>
													)}
													{t.inputSummary && (
														<div className="flex flex-col gap-0.5">
															<span className="font-sans text-[10.5px] font-medium text-muted-foreground">
																输入摘要
															</span>
															<pre className="k-scroll-visible m-0 max-h-[120px] overflow-auto rounded-[4px] bg-card px-2 py-1 text-[11px] leading-[1.45] whitespace-pre-wrap break-words text-foreground">
																{t.inputSummary}
															</pre>
														</div>
													)}
													{(t.outputSnippet || t.errorSummary) && (
														<div className="flex flex-col gap-0.5">
															<div className="flex items-center justify-between gap-2">
																<span className="font-sans text-[10.5px] font-medium text-muted-foreground">
																	{t.isError ? "错误 / 输出摘要" : "输出摘要"}
																</span>
																<div className="inline-flex items-center gap-1">
																	<CopyStepOutputButton
																		text={t.outputSnippet ?? t.errorSummary ?? ""}
																	/>
																	{(t.outputSnippet ?? t.errorSummary ?? "").length > 180 && (
																		<button
																			type="button"
																			className="rounded-[4px] px-1 py-0.5 font-sans text-[10.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
																			onClick={() =>
																				setExpandedOutputs((prev) => ({
																					...prev,
																					[toolKey]: !prev[toolKey],
																				}))
																			}
																		>
																			{expandedOutputs[toolKey] ? "收起输出" : "展开完整输出"}
																		</button>
																	)}
																</div>
															</div>
															<pre
																className={`k-scroll-visible m-0 overflow-auto rounded-[4px] bg-card px-2 py-1 text-[11px] leading-[1.45] whitespace-pre-wrap break-words ${
																	expandedOutputs[toolKey] ? "max-h-[480px]" : "max-h-[140px]"
																} ${t.isError ? "text-destructive" : "text-foreground"}`}
															>
																{t.outputSnippet ?? t.errorSummary}
															</pre>
														</div>
													)}
													{!hasDetails && (
														<div className="font-sans text-[11px] text-muted-foreground">
															无更多执行详情。
														</div>
													)}
												</div>
											)}
										</div>
									);
								})}
							</div>
						)}
					</section>
				)}

				{detail.resolvedDecisions.length > 0 && (
					<section className="flex flex-col gap-[7px]">
						<div className="text-[11.5px] font-semibold text-muted-foreground">历史确认</div>
						<div className="flex flex-col gap-[5px]">
							{detail.resolvedDecisions.map((d) => (
								<div
									key={d.askId}
									className="flex items-center gap-1.5 rounded-[5px] bg-secondary px-1.5 py-1 text-xs text-[var(--text-secondary)]"
								>
									<Badge
										variant={d.status === "approved" || d.status === "answered" ? "success" : "secondary"}
									>
										{d.status === "approved"
											? "已允许"
											: d.status === "denied"
												? "已拒绝"
												: d.status === "answered"
													? "已回答"
													: d.status}
									</Badge>
									<span
										className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
										title={d.targetPath ?? d.summary}
									>
										{d.targetPath ?? d.summary}
									</span>
								</div>
							))}
						</div>
					</section>
				)}
			</div>

			<div className="flex shrink-0 flex-col gap-1.5 border-t-[length:var(--border-width)] border-border bg-secondary px-3 py-2.5">
				<div className="text-[11.5px] font-semibold text-muted-foreground">
					{canSteer ? "向进行中的任务补充说明：" : "继续修改此任务："}
				</div>
				<div className="flex items-end gap-1.5">
					<Textarea
						rows={2}
						className="min-h-[54px] resize-y rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border-strong bg-card px-[9px] py-1.5 text-[length:var(--ui-px)] leading-[1.45] focus-visible:border-control focus-visible:ring-0"
						placeholder={canSteer ? "补充要求或修正方向…" : "例如：把重点行动项再精简为 3 条"}
						value={followText}
						disabled={sending}
						onChange={(e) => onFollowTextChange(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
								e.preventDefault();
								void submitFollow();
							}
						}}
					/>
					<button
						type="button"
						className="k-send-btn inline-flex size-7 shrink-0 items-center justify-center rounded-[9px] bg-send text-white transition-colors hover:enabled:bg-send-hover disabled:bg-[var(--bg-active)] disabled:text-muted-foreground disabled:opacity-100"
						aria-label={canSteer ? "补充说明" : "继续修改"}
						disabled={sending || !followText.trim()}
						onClick={() => void submitFollow()}
					>
						<AppIcon icon={SentIcon} size={14} />
					</button>
				</div>
			</div>
		</section>
	);
}
