import {
	AlertTriangle,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Eye,
	FolderOpen,
	Send,
	Square,
	X,
	XCircle,
} from "lucide-react";
import { type RefObject, useRef, useState } from "react";
import type { ArtifactRef, WorkerDetailView } from "../../../shared/contracts.ts";
import { formatFileSize, resolveToolLabel, WORKER_STATUS_LABEL } from "../../lib/format.ts";
import { FileTypeIcon } from "../../ui/FileTypeIcon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { useOverlayFocus } from "../../ui/useOverlayFocus.tsx";

interface TaskDrawerProps {
	detail: WorkerDetailView;
	followText: string;
	onFollowTextChange: (value: string) => void;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onStopRun: (sessionId: string, runId: string) => Promise<void>;
	onJumpToDecision: (sessionId: string, askId: string) => void;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onFollowUp: (workerSessionId: string, text: string, mode: "next_run" | "steer", runId?: string) => Promise<boolean>;
}

export function TaskDrawer({
	detail,
	followText,
	onFollowTextChange,
	fallbackFocusRef,
	onClose,
	onStopRun,
	onJumpToDecision,
	onPreviewArtifact,
	onRevealArtifact,
	onFollowUp,
}: TaskDrawerProps) {
	const [showSteps, setShowSteps] = useState(false);
	const [showTech, setShowTech] = useState(false);
	const [sending, setSending] = useState(false);
	const drawerRef = useRef<HTMLElement>(null);
	useOverlayFocus({
		active: true,
		containerRef: drawerRef,
		onClose,
		trapFocus: false,
		fallbackFocusRef,
	});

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
		<aside ref={drawerRef} tabIndex={-1} className="mb-task-drawer" aria-label="任务详情" data-testid="task-drawer">
			<div className="mb-drawer-head">
				<div className="mb-drawer-head-text">
					<div className="mb-drawer-title" title={detail.title}>
						{detail.title}
					</div>
					<div className="mb-drawer-meta">
						<span
							className={`mb-badge ${
								isWaiting
									? "is-warn"
									: detail.status === "completed"
										? "is-accent"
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
				<div className="mb-drawer-head-actions">
					{activeRun && (
						<button
							type="button"
							className="mb-icon-btn"
							title="停止该后台任务"
							aria-label="停止该后台任务"
							onClick={() => void onStopRun(detail.sessionId, activeRun.runId)}
						>
							<Square size={13} />
						</button>
					)}
					<button type="button" className="mb-icon-btn" aria-label="关闭任务详情" onClick={onClose}>
						<X size={16} />
					</button>
				</div>
			</div>

			<div className="mb-drawer-body">
				{detail.pendingDecisions.length > 0 && (
					<div className="mb-alert-strip is-warn">
						<AlertTriangle size={14} className="mb-shrink-0" />
						<span>有 {detail.pendingDecisions.length} 项待你在主对话中确认</span>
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
					<section className="mb-drawer-section">
						<div className="mb-drawer-section-title">产出文件（{detail.artifacts.length}）</div>
						<div className="mb-drawer-artifacts">
							{detail.artifacts.map((art) => (
								<div key={art.id} className="mb-file-card is-compact">
									<FileTypeIcon filename={art.label} size={26} />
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
											<Eye size={14} />
										</button>
										<button
											type="button"
											className="mb-icon-btn"
											title="在文件夹中定位"
											aria-label={`定位 ${art.label}`}
											onClick={() => onRevealArtifact(art)}
										>
											<FolderOpen size={14} />
										</button>
									</div>
								</div>
							))}
						</div>
					</section>
				)}

				{detail.latestResultText && (
					<section className="mb-drawer-section">
						<div className="mb-drawer-section-title">最新结论</div>
						<div className="mb-drawer-result">
							<SafeMarkdown text={detail.latestResultText} />
						</div>
					</section>
				)}

				{detail.tools.length > 0 && (
					<section className="mb-drawer-section">
						<button
							type="button"
							className="mb-collapse-head"
							aria-expanded={showSteps}
							onClick={() => setShowSteps((v) => !v)}
						>
							{showSteps ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
							<span>处理过程（{detail.tools.length} 步）</span>
						</button>
						{showSteps && (
							<div className="mb-drawer-steps">
								<div className="mb-drawer-steps-toggle">
									<button type="button" className="mb-link-btn" onClick={() => setShowTech((v) => !v)}>
										{showTech ? "隐藏技术参数" : "展开技术细节"}
									</button>
								</div>
								{detail.tools.map((t) => (
									<div key={`${t.runId}-${t.toolCallId}`} className="mb-step-row">
										{t.isError ? (
											<XCircle size={13} className="mb-tone-danger mb-shrink-0" />
										) : (
											<CheckCircle2 size={13} className="mb-tone-accent mb-shrink-0" />
										)}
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
					<section className="mb-drawer-section">
						<div className="mb-drawer-section-title">历史确认</div>
						<div className="mb-drawer-steps">
							{detail.resolvedDecisions.map((d) => (
								<div key={d.askId} className="mb-step-row">
									<span
										className={`mb-badge ${d.status === "approved" || d.status === "answered" ? "is-accent" : "is-neutral"}`}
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

			<div className="mb-drawer-footer">
				<div className="mb-drawer-target-label">{canSteer ? "向进行中的任务补充说明：" : "继续修改此任务："}</div>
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
						<Send size={14} />
					</button>
				</div>
			</div>
		</aside>
	);
}
