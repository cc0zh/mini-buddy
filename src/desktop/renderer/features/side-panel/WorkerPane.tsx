import {
	Alert02Icon,
	ArrowDown01Icon,
	ArrowRight01Icon,
	CancelCircleIcon,
	CheckmarkCircle02Icon,
	Folder01Icon,
	SentIcon,
	StopIcon,
	ViewIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { ArtifactRef, WorkerDetailView } from "../../../shared/contracts.ts";
import { formatFileSize, resolveToolLabel, WORKER_STATUS_LABEL } from "../../lib/format.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";

interface WorkerPaneProps {
	detail: WorkerDetailView | null;
	followText: string;
	onFollowTextChange: (value: string) => void;
	onStopRun: (sessionId: string, runId: string) => Promise<void>;
	onJumpToDecision: (sessionId: string, askId: string) => void;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onFollowUp: (workerSessionId: string, text: string, mode: "next_run" | "steer", runId?: string) => Promise<boolean>;
}

export function WorkerPane({
	detail,
	followText,
	onFollowTextChange,
	onStopRun,
	onJumpToDecision,
	onPreviewArtifact,
	onRevealArtifact,
	onFollowUp,
}: WorkerPaneProps) {
	const [showSteps, setShowSteps] = useState(false);
	const [showTech, setShowTech] = useState(false);
	const [sending, setSending] = useState(false);

	if (!detail) {
		return (
			<div className="mb-pane" data-testid="task-drawer">
				<div className="mb-empty-inline">正在加载任务详情…</div>
			</div>
		);
	}

	const activeRun = detail.runs.find((r) => r.runId === detail.activeRunId);
	const isWaiting = detail.status === "awaiting_approval" || detail.status === "awaiting_input";
	const canSteer = Boolean(activeRun && activeRun.status === "running");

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
		<section className="mb-pane" data-testid="task-drawer" aria-label="任务详情">
			<div className="mb-pane-head">
				<div className="mb-pane-head-text">
					<div className="mb-pane-title" title={detail.title}>
						{detail.title}
					</div>
					<div className="mb-pane-meta">
						<span
							className={`mb-badge ${
								isWaiting
									? "is-warn"
									: detail.status === "completed"
										? "is-success"
										: detail.status === "failed" || detail.status === "interrupted"
											? "is-danger"
											: "is-neutral"
							}`}
						>
							{WORKER_STATUS_LABEL[detail.status]}
						</span>
						<span>{detail.tools.length} 步调用</span>
					</div>
				</div>
				{activeRun && (
					<div className="mb-pane-head-actions">
						<button
							type="button"
							className="mb-icon-btn"
							title="停止该后台任务"
							aria-label="停止该后台任务"
							onClick={() => void onStopRun(detail.sessionId, activeRun.runId)}
						>
							<AppIcon icon={StopIcon} size={13.5} />
						</button>
					</div>
				)}
			</div>

			<div className="mb-pane-body">
				{detail.pendingDecisions.length > 0 && (
					<div className="mb-alert-strip is-warn">
						<AppIcon icon={Alert02Icon} size={14} className="mb-shrink-0" />
						<span style={{ flex: 1 }}>有 {detail.pendingDecisions.length} 项待你在主对话中确认</span>
						<button
							type="button"
							className="mb-link-btn"
							onClick={() =>
								onJumpToDecision(detail.pendingDecisions[0].sessionId, detail.pendingDecisions[0].askId)
							}
						>
							去处理
						</button>
					</div>
				)}

				{detail.artifacts.length > 0 && (
					<section className="mb-pane-section">
						<div className="mb-pane-section-title">产出文件（{detail.artifacts.length}）</div>
						<div className="mb-pane-artifacts">
							{detail.artifacts.map((art) => (
								<div key={art.id} className="mb-file-card">
									<span className="mb-deliverable-icon" aria-hidden="true">
										<AppIcon icon={fileIconForName(art.label)} size={14.5} />
									</span>
									<div className="mb-file-card-meta">
										<div className="mb-file-card-name" title={art.fullPath ?? art.path}>
											{art.label}
										</div>
										<div className="mb-file-card-sub">
											{art.displayRoot || art.rootLabel ? `${art.displayRoot ?? art.rootLabel} · ` : ""}
											{art.kind === "created" ? "新建" : "已修订"}
											{art.bytes !== undefined ? ` · ${formatFileSize(art.bytes)}` : ""}
										</div>
									</div>
									<div className="mb-file-card-actions">
										<button
											type="button"
											className="mb-icon-btn"
											title="预览文件"
											aria-label={`预览 ${art.label}`}
											onClick={() => onPreviewArtifact(art)}
										>
											<AppIcon icon={ViewIcon} size={14} />
										</button>
										<button
											type="button"
											className="mb-icon-btn"
											title="在文件夹中定位"
											aria-label={`定位 ${art.label}`}
											onClick={() => onRevealArtifact(art)}
										>
											<AppIcon icon={Folder01Icon} size={14} />
										</button>
									</div>
								</div>
							))}
						</div>
					</section>
				)}

				{detail.latestResultText && (
					<section className="mb-pane-section">
						<div className="mb-pane-section-title">最新结论</div>
						<div className="mb-drawer-result">
							<SafeMarkdown text={detail.latestResultText} />
						</div>
					</section>
				)}

				{detail.tools.length > 0 && (
					<section className="mb-pane-section">
						<button
							type="button"
							className="mb-collapse-head"
							aria-expanded={showSteps}
							onClick={() => setShowSteps((v) => !v)}
						>
							<AppIcon icon={showSteps ? ArrowDown01Icon : ArrowRight01Icon} size={13.5} />
							<span>处理过程（{detail.tools.length} 步）</span>
						</button>
						{showSteps && (
							<div className="mb-pane-steps">
								<div>
									<button type="button" className="mb-link-btn" onClick={() => setShowTech((v) => !v)}>
										{showTech ? "隐藏技术参数" : "展开技术细节"}
									</button>
								</div>
								{detail.tools.map((t) => (
									<div key={`${t.runId}-${t.toolCallId}`} className="mb-step-row">
										<AppIcon
											icon={t.isError ? CancelCircleIcon : CheckmarkCircle02Icon}
											size={13}
											className={t.isError ? "mb-tone-danger mb-shrink-0" : "mb-tone-success mb-shrink-0"}
										/>
										<span className="mb-step-label">{resolveToolLabel(t.toolName, t.isError)}</span>
										<span className="mb-step-path" title={t.targetPath ?? t.errorSummary ?? ""}>
											{t.targetPath ?? t.errorSummary ?? ""}
										</span>
										{showTech && (
											<span className="mb-step-tech">
												{t.toolName}
												{t.durationMs !== undefined ? ` · ${t.durationMs}ms` : ""}
											</span>
										)}
									</div>
								))}
							</div>
						)}
					</section>
				)}

				{detail.resolvedDecisions.length > 0 && (
					<section className="mb-pane-section">
						<div className="mb-pane-section-title">历史确认</div>
						<div className="mb-pane-steps">
							{detail.resolvedDecisions.map((d) => (
								<div key={d.askId} className="mb-step-row">
									<span
										className={`mb-badge ${d.status === "approved" || d.status === "answered" ? "is-success" : "is-neutral"}`}
									>
										{d.status === "approved"
											? "已允许"
											: d.status === "denied"
												? "已拒绝"
												: d.status === "answered"
													? "已回答"
													: d.status}
									</span>
									<span className="mb-step-path" title={d.targetPath ?? d.summary}>
										{d.targetPath ?? d.summary}
									</span>
								</div>
							))}
						</div>
					</section>
				)}
			</div>

			<div className="mb-pane-footer">
				<div className="mb-pane-section-title">{canSteer ? "向进行中的任务补充说明：" : "继续修改此任务："}</div>
				<div className="mb-drawer-input-row">
					<textarea
						rows={2}
						className="mb-textarea"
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
						className="mb-send-btn"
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
