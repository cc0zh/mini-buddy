import {
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	FileCode2,
	FileDiff,
	FileText,
	Send,
	Square,
	X,
	XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import type {
	ArtifactPreviewResult,
	ArtifactRef,
	WorkerBadgeStatus,
	WorkerDetailView,
} from "../../shared/contracts.ts";
import { DiffView } from "./DiffView.tsx";
import { SafeMarkdown } from "./SafeMarkdown.tsx";

const STATUS_LABEL: Record<WorkerBadgeStatus, string> = {
	awaiting_approval: "待你审批",
	awaiting_input: "待你回答",
	running: "执行中",
	queued: "排队中",
	completed: "已完成",
	failed: "未完成",
	cancelled: "已停止",
	interrupted: "已中断",
};

const STATUS_PILL_CLASS: Record<WorkerBadgeStatus, string> = {
	awaiting_approval: "pill amber",
	awaiting_input: "pill amber",
	running: "pill blue",
	queued: "pill blue",
	completed: "pill green",
	failed: "pill red",
	cancelled: "pill",
	interrupted: "pill red",
};

interface WorkerPanelProps {
	detail: WorkerDetailView;
	onClose: () => void;
	onStopRun: (sessionId: string, runId: string) => Promise<void>;
	onFollowUp: (workerSessionId: string, text: string, mode: "next_run" | "steer", runId?: string) => Promise<boolean>;
}

export function WorkerPanel({ detail, onClose, onStopRun, onFollowUp }: WorkerPanelProps) {
	const [toolsOpen, setToolsOpen] = useState(detail.tools.length <= 6);
	const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(detail.artifacts[0]?.id ?? null);
	const [preview, setPreview] = useState<ArtifactPreviewResult | null>(null);
	const [previewMode, setPreviewMode] = useState<"file" | "diff">(detail.artifacts[0]?.diffText ? "diff" : "file");
	const [loadingPreview, setLoadingPreview] = useState(false);
	const [followUpText, setFollowUpText] = useState("");
	const [sending, setSending] = useState(false);

	const selectedArtifact: ArtifactRef | null =
		detail.artifacts.find((a) => a.id === selectedArtifactId) ?? detail.artifacts[0] ?? null;
	const activeArtPath = selectedArtifact?.path;
	const activeArtDiff = selectedArtifact?.diffText;

	useEffect(() => {
		if (!activeArtPath) {
			setPreview(null);
			return;
		}
		let cancelled = false;
		setLoadingPreview(true);
		const diffArg = previewMode === "diff" && activeArtDiff ? activeArtDiff : undefined;
		void window.miniBuddy
			.previewArtifact(activeArtPath, diffArg)
			.then((res) => {
				if (!cancelled) setPreview(res);
			})
			.finally(() => {
				if (!cancelled) setLoadingPreview(false);
			});
		return () => {
			cancelled = true;
		};
	}, [activeArtPath, activeArtDiff, previewMode]);

	const activeRun = detail.runs.find((r) => r.status === "running");
	const canStop = detail.runs.find(
		(r) =>
			r.status === "running" ||
			r.status === "queued" ||
			r.status === "waiting_input" ||
			r.status === "waiting_approval",
	);

	const submitFollowUp = async () => {
		const trimmed = followUpText.trim();
		if (!trimmed || sending) return;
		setSending(true);
		try {
			const ok = activeRun
				? await onFollowUp(detail.sessionId, trimmed, "steer", activeRun.runId)
				: await onFollowUp(detail.sessionId, trimmed, "next_run");
			if (ok) setFollowUpText("");
		} finally {
			setSending(false);
		}
	};

	return (
		<aside className="side-panel" aria-label="后台工作与成果预览">
			<div className="panel-header">
				<div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
					<span className={STATUS_PILL_CLASS[detail.status]}>{STATUS_LABEL[detail.status]}</span>
					<span className="panel-title" title={detail.title}>
						{detail.title}
					</span>
				</div>
				<div style={{ display: "flex", alignItems: "center", gap: 4 }}>
					{canStop && (
						<button
							type="button"
							className="icon-btn"
							title="停止当前执行"
							aria-label="停止当前执行"
							onClick={() => void onStopRun(detail.sessionId, canStop.runId)}
						>
							<Square size={13} />
						</button>
					)}
					<button type="button" className="icon-btn" onClick={onClose} aria-label="收起预览面板">
						<X size={16} />
					</button>
				</div>
			</div>

			<div className="panel-scroll">
				{/* Artifacts & Preview */}
				{detail.artifacts.length > 0 && (
					<div>
						<div className="panel-section-title">
							<span>产出文件 ({detail.artifacts.length})</span>
							{selectedArtifact?.diffText && (
								<div style={{ display: "flex", gap: 4 }}>
									<button
										type="button"
										className={`btn btn-ghost${previewMode === "file" ? " active" : ""}`}
										style={{ height: 22, padding: "0 6px", fontSize: 11 }}
										onClick={() => setPreviewMode("file")}
									>
										文件
									</button>
									<button
										type="button"
										className={`btn btn-ghost${previewMode === "diff" ? " active" : ""}`}
										style={{ height: 22, padding: "0 6px", fontSize: 11 }}
										onClick={() => setPreviewMode("diff")}
									>
										对比
									</button>
								</div>
							)}
						</div>
						<div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
							{detail.artifacts.map((art) => (
								<button
									key={art.id}
									type="button"
									className={`artifact-btn${selectedArtifact?.id === art.id ? " active" : ""}`}
									onClick={() => {
										setSelectedArtifactId(art.id);
										setPreviewMode(art.diffText ? "diff" : "file");
									}}
								>
									{art.kind === "patched" ? (
										<FileDiff size={14} style={{ flexShrink: 0 }} />
									) : (
										<FileText size={14} style={{ flexShrink: 0 }} />
									)}
									<span
										style={{
											flex: 1,
											minWidth: 0,
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
										}}
									>
										{art.path}
									</span>
									<span className="pill">{art.kind === "patched" ? "已修改" : "已新建"}</span>
								</button>
							))}
						</div>

						{loadingPreview ? (
							<div className="field-hint">正在加载预览…</div>
						) : preview ? (
							preview.ok ? (
								preview.contentKind === "diff" && preview.diffLines ? (
									<DiffView lines={preview.diffLines} />
								) : preview.contentKind === "markdown" ? (
									<div className="artifact-preview-box">
										<SafeMarkdown text={preview.content} />
										{preview.truncated && (
											<div className="field-hint" style={{ marginTop: 8 }}>
												内容较长已截断显示。
											</div>
										)}
									</div>
								) : (
									<pre className="decision-preview" style={{ maxHeight: 340 }}>
										{preview.content}
										{preview.truncated ? "\n…（内容已截断）" : ""}
									</pre>
								)
							) : (
								<div className="field-hint" style={{ color: "var(--accent-red)" }}>
									{preview.error}
								</div>
							)
						) : null}
					</div>
				)}

				{/* Latest Result Summary */}
				{detail.latestResultText && (
					<div>
						<div className="panel-section-title">
							<span>最新汇报摘要</span>
						</div>
						<div className="artifact-preview-box">
							<SafeMarkdown text={detail.latestResultText} />
						</div>
					</div>
				)}

				{/* Collapsible Tool Progress */}
				{detail.tools.length > 0 && (
					<div>
						<button
							type="button"
							className="panel-section-title"
							style={{ width: "100%", border: "none", background: "transparent", padding: 0, cursor: "pointer" }}
							onClick={() => setToolsOpen((v) => !v)}
						>
							<span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
								{toolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
								<span>执行步骤 ({detail.tools.length})</span>
							</span>
						</button>
						{toolsOpen && (
							<div className="tool-list">
								{detail.tools.map((t) => (
									<div key={`${t.runId}-${t.toolCallId}`} className="tool-item">
										{t.isError ? (
											<XCircle size={13} style={{ color: "var(--accent-red)", flexShrink: 0 }} />
										) : t.status === "completed" ? (
											<CheckCircle2 size={13} style={{ color: "var(--accent-green)", flexShrink: 0 }} />
										) : (
											<FileCode2 size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
										)}
										<span className="tool-item-name">{t.toolName}</span>
										<span className="tool-item-path" title={t.targetPath ?? t.errorSummary ?? t.status}>
											{t.targetPath ?? t.errorSummary ?? t.status}
										</span>
										{t.durationMs !== undefined && (
											<span style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
												{t.durationMs}ms
											</span>
										)}
									</div>
								))}
							</div>
						)}
					</div>
				)}

				{/* Resolved Decisions History */}
				{detail.resolvedDecisions.length > 0 && (
					<div>
						<div className="panel-section-title">
							<span>已处理决策 ({detail.resolvedDecisions.length})</span>
						</div>
						<div className="tool-list">
							{detail.resolvedDecisions.map((d) => (
								<div
									key={d.askId}
									className="tool-item"
									style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}
								>
									<div style={{ display: "flex", alignItems: "center", gap: 6, width: "100%" }}>
										<span className="pill">{d.kind === "approval" ? "审批" : "问答"}</span>
										<span
											className={
												d.status === "approved" || d.status === "answered" ? "pill green" : "pill red"
											}
										>
											{d.status === "approved"
												? "已允许"
												: d.status === "denied"
													? "已拒绝"
													: d.status === "answered"
														? "已回答"
														: d.status}
										</span>
										{d.toolName && <span className="tool-item-name">{d.toolName}</span>}
									</div>
									{d.decisionNote && <div className="field-hint">备注：{d.decisionNote}</div>}
								</div>
							))}
						</div>
					</div>
				)}
			</div>

			{/* Follow-up composer targeting the ORIGINAL Worker */}
			<div className="panel-followup">
				<textarea
					placeholder={activeRun ? "补充要求（将在当前运行中插话）" : "继续交代此 Worker 修改或完善…"}
					value={followUpText}
					disabled={sending}
					onChange={(e) => setFollowUpText(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
							e.preventDefault();
							void submitFollowUp();
						}
					}}
				/>
				<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
					<span className="field-hint">{activeRun ? "将发送至当前运行" : "将由原 Worker 续办"}</span>
					<button
						type="button"
						className="btn btn-primary"
						style={{ height: 28, fontSize: 12 }}
						disabled={sending || !followUpText.trim()}
						onClick={() => void submitFollowUp()}
					>
						<Send size={12} />
						<span>{activeRun ? "补充要求" : "继续修改"}</span>
					</button>
				</div>
			</div>
		</aside>
	);
}
