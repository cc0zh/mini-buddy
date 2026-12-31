import {
	AlertTriangle,
	ArrowLeft,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	FileCode2,
	FileDiff,
	FileText,
	HelpCircle,
	Maximize2,
	Minimize2,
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
	awaiting_approval: "待确认",
	awaiting_input: "待回答",
	running: "处理中",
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

const TOOL_LABEL: Record<string, string> = {
	file_read: "已读取文件",
	file_list: "已查看目录",
	file_write: "新建文件",
	file_patch: "修改文件",
	calculate: "计算核对",
	shell: "执行本机命令",
	run_code: "运行隔离 JS 聚合",
	web_search: "检索网页资料",
	web_fetch: "读取网页内容",
	skill_read: "读取参考方法",
	mcp__time_tools__convert_time: "时区换算",
	mcp__time_tools__compare_timezones: "工作时段重叠计算",
	mcp__time_tools__resolve_relative_date: "相对日期推算",
};

const TOOL_ERROR_LABEL: Record<string, string> = {
	file_read: "读取文件失败",
	file_list: "查看目录失败",
	file_write: "新建文件失败",
	file_patch: "修改文件失败",
	calculate: "计算核对失败",
	shell: "本机命令执行失败",
	run_code: "隔离 JS 执行失败",
	web_search: "检索网页失败",
	web_fetch: "读取网页失败",
	skill_read: "读取参考方法失败",
	mcp__time_tools__convert_time: "时区换算失败",
	mcp__time_tools__compare_timezones: "工作时段计算失败",
	mcp__time_tools__resolve_relative_date: "相对日期推算失败",
};

function resolveToolLabel(toolName: string, isError = false): string {
	if (isError) {
		if (TOOL_ERROR_LABEL[toolName]) return TOOL_ERROR_LABEL[toolName];
		const base = TOOL_LABEL[toolName];
		if (base) return `${base.replace(/^已/, "")}失败`;
		if (toolName.startsWith("mcp__")) {
			const parts = toolName.split("__");
			return `外部工具失败 · ${parts[parts.length - 1] ?? toolName}`;
		}
		return `${toolName} 失败`;
	}
	if (TOOL_LABEL[toolName]) return TOOL_LABEL[toolName];
	if (toolName.startsWith("mcp__")) {
		const parts = toolName.split("__");
		return `外部工具 · ${parts[parts.length - 1] ?? toolName}`;
	}
	return toolName;
}

function summarizeCapabilitiesUsed(tools: WorkerDetailView["tools"]): string[] {
	const out = new Set<string>();
	for (const t of tools) {
		if (t.toolName.startsWith("mcp__time_tools__")) out.add("跨时区与日期核对");
		else if (t.toolName.startsWith("mcp__")) out.add("本地扩展服务");
		else if (t.toolName === "skill_read") out.add("内置参考方法");
		else if (t.toolName === "file_write" || t.toolName === "file_patch") out.add("文件写入/修改（审批）");
		else if (t.toolName === "file_read" || t.toolName === "file_list") out.add("文件读取");
		else if (t.toolName === "calculate") out.add("算术核对");
		else if (t.toolName === "shell") out.add("本机命令执行（审批）");
		else if (t.toolName === "run_code") out.add("隔离 JS 编程式调用");
	}
	return [...out];
}

interface WorkerPanelProps {
	detail: WorkerDetailView;
	expanded: boolean;
	openDocNonce?: number;
	onToggleExpand: () => void;
	onClose: () => void;
	onStopRun: (sessionId: string, runId: string) => Promise<void>;
	onJumpToDecision?: (sessionId: string, askId: string) => void;
	onFollowUp: (workerSessionId: string, text: string, mode: "next_run" | "steer", runId?: string) => Promise<boolean>;
}

export function WorkerPanel({
	detail,
	expanded,
	openDocNonce = 0,
	onToggleExpand,
	onClose,
	onStopRun,
	onJumpToDecision,
	onFollowUp,
}: WorkerPanelProps) {
	const hasArtifacts = detail.artifacts.length > 0;
	const [tab, setTab] = useState<"doc" | "details">(hasArtifacts ? "doc" : "details");
	const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(detail.artifacts[0]?.id ?? null);
	const [preview, setPreview] = useState<ArtifactPreviewResult | null>(null);
	const [previewMode, setPreviewMode] = useState<"file" | "diff">("file");
	const [loadingPreview, setLoadingPreview] = useState(false);
	const [showRawTools, setShowRawTools] = useState(false);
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

	useEffect(() => {
		if (openDocNonce > 0 && hasArtifacts) {
			setTab("doc");
			setPreviewMode("file");
		}
	}, [openDocNonce, hasArtifacts]);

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
		const targetWorkerId = detail.sessionId;
		setSending(true);
		try {
			const ok = activeRun
				? await onFollowUp(targetWorkerId, trimmed, "steer", activeRun.runId)
				: await onFollowUp(targetWorkerId, trimmed, "next_run");
			if (ok) {
				setFollowUpText((cur) => (cur.trim() === trimmed ? "" : cur));
			}
		} finally {
			setSending(false);
		}
	};

	const targetLabel = selectedArtifact ? selectedArtifact.label : detail.title;
	const tabKeys: Array<"doc" | "details"> = hasArtifacts ? ["doc", "details"] : ["details"];
	const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		if (tabKeys.length < 2) return;
		const idx = tabKeys.indexOf(tab);
		if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
			e.preventDefault();
			const next = tabKeys[(idx + (e.key === "ArrowRight" ? 1 : -1) + tabKeys.length) % tabKeys.length];
			setTab(next);
			const targetBtn = e.currentTarget.querySelector<HTMLButtonElement>(`[data-panel-tab="${next}"]`);
			targetBtn?.focus();
		} else if (e.key === "Home") {
			e.preventDefault();
			setTab(tabKeys[0]);
			e.currentTarget.querySelector<HTMLButtonElement>(`[data-panel-tab="${tabKeys[0]}"]`)?.focus();
		} else if (e.key === "End") {
			e.preventDefault();
			setTab(tabKeys[tabKeys.length - 1]);
			e.currentTarget.querySelector<HTMLButtonElement>(`[data-panel-tab="${tabKeys[tabKeys.length - 1]}"]`)?.focus();
		}
	};

	const emptyResultHint: Record<WorkerBadgeStatus, string> = {
		awaiting_approval: "请点击上方「前往确认」核对改动并决定是否写入，确认后会继续完成。",
		awaiting_input: "请点击上方「前往回答」回复问题，收到回复后会继续处理。",
		queued: "任务已排队，马上开始处理。",
		running: "后台正在整理结果，完成后会在这里汇总。",
		failed: "任务未能完成，可查看下方步骤详情或继续补充要求。",
		cancelled: "任务已停止，可查看下方记录或重新交代。",
		interrupted: "任务意外中断，可继续补充要求重试。",
		completed: "任务已完成，未生成额外汇总文字。",
	};

	return (
		<aside className="side-panel" aria-label="成果预览与任务详情">
			<div className="panel-header">
				<div className="panel-tabs" role="tablist" aria-label="任务面板视图" onKeyDown={handleTabKeyDown}>
					{hasArtifacts && (
						<button
							type="button"
							role="tab"
							data-panel-tab="doc"
							aria-selected={tab === "doc"}
							tabIndex={tab === "doc" ? 0 : -1}
							className={`panel-tab${tab === "doc" ? " active" : ""}`}
							onClick={() => setTab("doc")}
						>
							<FileText size={13} />
							<span>成果</span>
						</button>
					)}
					<button
						type="button"
						role="tab"
						data-panel-tab="details"
						aria-selected={tab === "details"}
						tabIndex={tab === "details" ? 0 : -1}
						className={`panel-tab${tab === "details" ? " active" : ""}`}
						onClick={() => setTab("details")}
					>
						<span className={`status-dot panel-tab-dot ${detail.status}`} aria-hidden="true" />
						<span>任务详情</span>
					</button>
				</div>
				<div style={{ display: "flex", alignItems: "center", gap: 4 }}>
					{canStop && (
						<>
							<button
								type="button"
								className="panel-stop-btn"
								title="停止当前后台执行"
								aria-label="停止当前执行"
								onClick={() => void onStopRun(detail.sessionId, canStop.runId)}
							>
								<Square size={10} fill="currentColor" />
								<span>停止</span>
							</button>
							<span className="panel-header-divider" aria-hidden="true" />
						</>
					)}
					<button
						type="button"
						className="icon-btn expand-btn"
						title={expanded ? "还原预览宽度" : "扩大阅读区域"}
						aria-label={expanded ? "还原预览宽度" : "扩大阅读区域"}
						onClick={onToggleExpand}
					>
						{expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
					</button>
					<button type="button" className="icon-btn" onClick={onClose} aria-label="收起预览面板">
						<X size={15} />
					</button>
				</div>
			</div>

			{detail.pendingDecisions.length > 0 && onJumpToDecision && (
				<div className="panel-pending-bar" data-testid="panel-pending-jump-bar">
					{detail.pendingDecisions.map((dec) => {
						const isApproval = dec.decisionKind === "approval";
						const targetBase = dec.targetPath ? dec.targetPath.split(/[\\/]/).pop() || dec.targetPath : undefined;
						const label = isApproval
							? targetBase
								? `待确认改动：${targetBase}`
								: "待确认文件改动"
							: "待回答问题";
						return (
							<div key={dec.askId} className="panel-pending-item">
								<div className="panel-pending-info" title={dec.targetPath ?? dec.prompt}>
									{isApproval ? (
										<AlertTriangle size={14} className="decision-icon-amber" style={{ flexShrink: 0 }} />
									) : (
										<HelpCircle size={14} className="decision-icon-blue" style={{ flexShrink: 0 }} />
									)}
									<span className="panel-pending-text">{label}</span>
								</div>
								<button
									type="button"
									className="btn btn-primary panel-pending-btn"
									data-testid={`panel-jump-${dec.askId}`}
									onClick={() => onJumpToDecision(dec.sessionId, dec.askId)}
								>
									<ArrowLeft size={12} />
									<span>{isApproval ? "前往确认" : "前往回答"}</span>
								</button>
							</div>
						);
					})}
				</div>
			)}

			{tab === "doc" && hasArtifacts ? (
				<div className="doc-pane">
					<div className="doc-toolbar">
						<div className="doc-file-tabs">
							{detail.artifacts.map((art) => (
								<button
									key={art.id}
									type="button"
									className={`doc-file-chip${selectedArtifact?.id === art.id ? " active" : ""}`}
									title={art.path}
									onClick={() => {
										setSelectedArtifactId(art.id);
										setPreviewMode("file");
									}}
								>
									{art.kind === "patched" ? <FileDiff size={13} /> : <FileText size={13} />}
									<span>{art.label}</span>
								</button>
							))}
						</div>
						{selectedArtifact?.diffText && (
							<div className="segmented">
								<button
									type="button"
									className={previewMode === "file" ? "active" : ""}
									onClick={() => setPreviewMode("file")}
								>
									文档
								</button>
								<button
									type="button"
									className={previewMode === "diff" ? "active" : ""}
									onClick={() => setPreviewMode("diff")}
								>
									改动
								</button>
							</div>
						)}
					</div>
					<div className="doc-scroll">
						{loadingPreview ? (
							<div className="field-hint">正在打开文档…</div>
						) : preview ? (
							preview.ok ? (
								preview.contentKind === "diff" && preview.diffLines ? (
									<div className="doc-diff-wrap">
										<div className="doc-path-line">{preview.displayPath}</div>
										<DiffView lines={preview.diffLines} hideFileMeta />
									</div>
								) : preview.contentKind === "markdown" ? (
									<article className="doc-sheet">
										<SafeMarkdown text={preview.content} />
										{preview.truncated && (
											<div className="field-hint" style={{ marginTop: 14 }}>
												内容较长，仅展示前段。
											</div>
										)}
									</article>
								) : (
									<pre className="doc-plain">
										{preview.content}
										{preview.truncated ? "\n…（内容较长已截断）" : ""}
									</pre>
								)
							) : (
								<div className="field-hint" style={{ color: "var(--accent-red)" }}>
									{preview.error}
								</div>
							)
						) : null}
					</div>
				</div>
			) : (
				<div className="panel-scroll">
					<div>
						<div className="panel-section-title">
							<span className="panel-detail-title">{detail.title}</span>
							<span className={STATUS_PILL_CLASS[detail.status]}>{STATUS_LABEL[detail.status]}</span>
						</div>
						{detail.latestResultText ? (
							<div className="detail-summary">
								<SafeMarkdown text={detail.latestResultText} />
							</div>
						) : (
							<div className="field-hint">{emptyResultHint[detail.status]}</div>
						)}
					</div>

					{detail.tools.length > 0 && (
						<div className="cap-used-wrap">
							<div className="panel-section-title">
								<span>本次用到的能力</span>
							</div>
							<div className="cap-tool-pills">
								{summarizeCapabilitiesUsed(detail.tools).map((cap) => (
									<span key={cap} className="pill blue">
										{cap}
									</span>
								))}
							</div>
						</div>
					)}

					{detail.tools.length > 0 && (
						<div>
							<div className="panel-section-title">
								<span>处理过程（{detail.tools.length} 步）</span>
								<button type="button" className="text-toggle-btn" onClick={() => setShowRawTools((v) => !v)}>
									{showRawTools ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
									<span>{showRawTools ? "隐藏技术细节" : "查看技术细节"}</span>
								</button>
							</div>
							<div className="tool-list">
								{detail.tools.map((t) => {
									const label = resolveToolLabel(t.toolName, t.isError);
									return (
										<div key={`${t.runId}-${t.toolCallId}`} className="tool-item">
											{t.isError ? (
												<XCircle size={14} style={{ color: "var(--accent-red)", flexShrink: 0 }} />
											) : t.status === "completed" ? (
												<CheckCircle2 size={14} style={{ color: "var(--accent-green)", flexShrink: 0 }} />
											) : (
												<FileCode2 size={14} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
											)}
											<span className="tool-item-label">{label}</span>
											<span className="tool-item-path" title={t.targetPath ?? t.errorSummary ?? ""}>
												{t.targetPath ?? t.errorSummary ?? (t.isError ? "未完成" : "")}
											</span>
											{showRawTools && (
												<span className="tool-item-tech">
													{t.toolName}
													{t.durationMs !== undefined ? ` · ${t.durationMs}ms` : ""}
												</span>
											)}
										</div>
									);
								})}
							</div>
						</div>
					)}

					{detail.resolvedDecisions.length > 0 && (
						<div>
							<div className="panel-section-title">
								<span>已处理确认（{detail.resolvedDecisions.length}）</span>
							</div>
							<div className="tool-list">
								{detail.resolvedDecisions.map((d) => {
									const targetName =
										d.kind === "approval" && d.targetPath
											? d.targetPath.split(/[\\/]/).pop() || d.targetPath
											: undefined;
									return (
										<div
											key={d.askId}
											className="tool-item"
											style={{ flexDirection: "column", alignItems: "flex-start", gap: 3 }}
										>
											<div
												style={{
													display: "flex",
													alignItems: "center",
													gap: 6,
													width: "100%",
													minWidth: 0,
												}}
											>
												<span
													className={
														d.status === "approved" || d.status === "answered" ? "pill green" : "pill"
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
												<span className="tool-item-label">
													{d.kind === "question" ? "问答确认" : resolveToolLabel(d.toolName ?? "")}
												</span>
												{targetName && (
													<span className="tool-item-path" title={targetName}>
														{targetName}
													</span>
												)}
											</div>
											{d.decisionNote && <div className="field-hint">备注：{d.decisionNote}</div>}
										</div>
									);
								})}
							</div>
						</div>
					)}
				</div>
			)}

			{/* Follow-up composer explicitly tied to the active artifact/task */}
			<div className="panel-followup">
				<div className="followup-target">
					<span>{activeRun ? "补充要求到：" : "继续修改："}</span>
					<strong>{targetLabel}</strong>
				</div>
				<div className="followup-row">
					<textarea
						rows={2}
						placeholder={activeRun ? "输入补充说明…" : "例如：把行动项按优先级重新排序"}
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
					<button
						type="button"
						className="send-btn"
						title={activeRun ? "补充要求" : "继续修改"}
						aria-label={activeRun ? "补充要求" : "继续修改"}
						disabled={sending || !followUpText.trim()}
						onClick={() => void submitFollowUp()}
					>
						<Send size={13} />
					</button>
				</div>
			</div>
		</aside>
	);
}
