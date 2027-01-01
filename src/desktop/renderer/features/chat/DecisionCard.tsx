import {
	AlertTriangle,
	Check,
	CheckCircle2,
	ChevronRight,
	Clock,
	Code2,
	FileText,
	HelpCircle,
	ShieldAlert,
	ShieldCheck,
	Terminal,
	XCircle,
} from "lucide-react";
import { useState } from "react";
import type { DecisionCardView, SettledDecisionChatItem } from "../../../shared/contracts.ts";
import { basenameOf, dirnameOf, formatActionTitle } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { FileTypeIcon } from "../../ui/FileTypeIcon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";

interface DecisionCardProps {
	card: DecisionCardView;
	noteValue: string;
	onNoteChange: (value: string) => void;
	onAnswer: (sessionId: string, askId: string, text: string) => Promise<void>;
	onDecide: (
		sessionId: string,
		askId: string,
		approved: boolean,
		note?: string,
	) => Promise<{ ok: boolean; error?: string }>;
	onOpenWorker?: (workerSessionId: string) => void;
}

export function DecisionCard({ card, noteValue, onNoteChange, onAnswer, onDecide, onOpenWorker }: DecisionCardProps) {
	const [answerText, setAnswerText] = useState("");
	const [busy, setBusy] = useState(false);
	const [showRaw, setShowRaw] = useState(false);
	const [actionError, setActionError] = useState<string | undefined>();

	if (card.decisionKind === "question") {
		const submitAnswer = async (value: string) => {
			const trimmed = value.trim();
			if (!trimmed || busy) return;
			setBusy(true);
			try {
				await onAnswer(card.sessionId, card.askId, trimmed);
			} finally {
				setBusy(false);
			}
		};

		return (
			<section
				className="mb-decision-card is-question"
				tabIndex={-1}
				data-testid={`question-card-${card.askId}`}
				data-session-id={card.sessionId}
				data-ask-id={card.askId}
				aria-label="需要你回答的问题"
			>
				<div className="mb-decision-head">
					<div className="mb-decision-head-left">
						<HelpCircle size={15} className="mb-tone-info" />
						<span>{card.workerTitle ? `想跟你确认 · ${card.workerTitle}` : "想先跟你确认一下"}</span>
					</div>
					<span className="mb-badge is-info">提问</span>
				</div>
				<div className="mb-decision-body">
					<div className="mb-decision-prompt">{card.prompt}</div>
					{card.options && card.options.length > 0 && (
						<div className="mb-decision-options">
							{card.options.map((opt, idx) => (
								<button
									key={`${card.askId}-opt-${idx}`}
									type="button"
									className={`mb-option-btn${answerText === opt ? " is-selected" : ""}`}
									onClick={() => setAnswerText(opt)}
									disabled={busy}
								>
									<span className="mb-option-num">{idx + 1}</span>
									<span>{opt}</span>
								</button>
							))}
						</div>
					)}
				</div>
				<div className="mb-decision-footer">
					<div className="mb-decision-actions">
						<input
							type="text"
							className="mb-input mb-decision-note"
							placeholder="选择一项，或直接输入你的回答"
							value={answerText}
							disabled={busy}
							onChange={(e) => setAnswerText(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
									e.preventDefault();
									void submitAnswer(answerText);
								}
							}}
						/>
						<button
							type="button"
							className="mb-btn is-primary"
							disabled={busy || !answerText.trim()}
							onClick={() => void submitAnswer(answerText)}
						>
							<Check size={14} />
							<span>提交回答</span>
						</button>
					</div>
				</div>
			</section>
		);
	}

	const isShell = card.toolName === "shell";
	const actionLabel = formatActionTitle(card.toolName);
	const targetDir = card.targetPath ? dirnameOf(card.targetPath) : "";
	const targetName = card.targetPath ? basenameOf(card.targetPath) : "";
	const parentSegment = targetDir ? basenameOf(targetDir) : "";
	const grandParentSegment = targetDir && dirnameOf(targetDir) ? basenameOf(dirnameOf(targetDir)) : "";
	const shortDirLabel = grandParentSegment && parentSegment ? `${grandParentSegment}/${parentSegment}` : targetDir;
	const isMarkdownPreview =
		!isShell &&
		Boolean(card.previewText) &&
		(!card.diffLines || card.diffLines.length === 0) &&
		/\.(md|markdown)$/i.test(targetName);
	const riskLabel = card.blocked ? "已冲突" : isShell ? "本机命令 · 仅本次" : "仅本次写入";

	const handleDecision = async (approved: boolean) => {
		if (busy) return;
		if (approved && card.blocked) return;
		setBusy(true);
		setActionError(undefined);
		try {
			const res = await onDecide(card.sessionId, card.askId, approved, noteValue.trim() || undefined);
			if (!res.ok) {
				setActionError(res.error ?? "审批提交失败，请重试。");
			}
		} finally {
			setBusy(false);
		}
	};

	return (
		<section
			className={`mb-approval-card${card.blocked ? " is-blocked" : ""}`}
			tabIndex={-1}
			data-testid={`approval-card-${card.askId}`}
			data-session-id={card.sessionId}
			data-ask-id={card.askId}
			aria-label={actionLabel}
		>
			<div className="mb-approval-main">
				<div className="mb-approval-top">
					<div className="mb-approval-icon-wrap" aria-hidden="true">
						{isShell ? (
							<span className="mb-approval-shell-badge">
								<Terminal size={15} strokeWidth={1.85} />
							</span>
						) : targetName ? (
							<FileTypeIcon filename={targetName} size={28} />
						) : (
							<span className="mb-approval-shell-badge">
								<FileText size={15} strokeWidth={1.85} />
							</span>
						)}
					</div>
					<div className="mb-approval-heading-col">
						<div className="mb-approval-heading">
							<span className="mb-approval-action">{actionLabel}</span>
							<span className={`mb-approval-risk${card.blocked || isShell ? " is-danger" : " is-warn"}`}>
								{card.blocked || isShell ? <ShieldAlert size={11.5} /> : <ShieldCheck size={11.5} />}
								<span>{riskLabel}</span>
							</span>
							{card.workerTitle &&
								(card.ownerKind === "worker" && onOpenWorker ? (
									<button
										type="button"
										className="mb-approval-origin is-link"
										title="查看该任务详情与步骤"
										onClick={() => onOpenWorker(card.sessionId)}
									>
										{card.workerTitle}
									</button>
								) : (
									<span className="mb-approval-origin">{card.workerTitle}</span>
								))}
						</div>
						{card.targetPath && (
							<div className="mb-approval-target" title={card.targetPath}>
								<span className="mb-approval-filename">{targetName || card.targetPath}</span>
								{shortDirLabel && <span className="mb-approval-dir">{shortDirLabel}</span>}
							</div>
						)}
					</div>
					{isMarkdownPreview && (
						<button
							type="button"
							className="mb-approval-view-toggle"
							title={showRaw ? "切换为排版预览" : "查看原始源码"}
							onClick={() => setShowRaw((v) => !v)}
						>
							<Code2 size={12.5} />
							<span>{showRaw ? "排版" : "源码"}</span>
						</button>
					)}
				</div>

				{card.warning && (
					<div className={`mb-alert-strip${card.blocked ? " is-danger" : " is-warn"}`} role="alert">
						<AlertTriangle size={14} className="mb-shrink-0" />
						<span>{card.warning}</span>
					</div>
				)}

				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} hideFileMeta={Boolean(card.targetPath)} />
				) : card.previewText ? (
					<div className={`mb-approval-preview-wrap${isMarkdownPreview && !showRaw ? " is-paper" : ""}`}>
						{isMarkdownPreview && !showRaw ? (
							<div className="mb-approval-preview is-prose">
								<SafeMarkdown text={card.previewText} />
							</div>
						) : (
							<pre className="mb-approval-preview">{card.previewText}</pre>
						)}
					</div>
				) : (
					<div className="mb-decision-prompt">{card.prompt}</div>
				)}

				{(card.targetPath || card.isTruncated) && (
					<details className="mb-approval-tech">
						<summary>
							<ChevronRight size={13} className="mb-approval-tech-chevron" aria-hidden="true" />
							<span>技术详情{card.isTruncated ? "（已截断展示）" : ""}</span>
						</summary>
						<div className="mb-approval-tech-body">
							{card.targetPath && <code>{card.targetPath}</code>}
							<p>
								{card.blocked
									? "目标校验未通过，未执行写入或命令。请先拒绝后核对路径与权限。"
									: isShell
										? "以当前系统用户权限仅执行本次命令。"
										: "仅允许本次写入上方目标文件；确认前不会落盘。"}
							</p>
						</div>
					</details>
				)}

				{actionError && <div className="mb-alert-strip is-danger">{actionError}</div>}
			</div>

			<div className="mb-approval-bar">
				<input
					type="text"
					className="mb-approval-note"
					placeholder="可选备注（如拒绝原因）…"
					value={noteValue}
					disabled={busy}
					onChange={(e) => onNoteChange(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
							e.preventDefault();
						}
					}}
				/>
				<div className="mb-decision-btns">
					<button
						type="button"
						className="mb-btn is-sm"
						disabled={busy}
						onClick={() => void handleDecision(false)}
					>
						拒绝
					</button>
					<button
						type="button"
						className="mb-btn is-sm is-primary"
						disabled={busy || Boolean(card.blocked)}
						title={card.blocked ? "检测到冲突或校验未通过，请先拒绝" : "仅本次生效"}
						onClick={() => void handleDecision(true)}
					>
						{busy ? "正在提交…" : "允许本次"}
					</button>
				</div>
			</div>
		</section>
	);
}

const SETTLED_LABEL: Record<string, string> = {
	approved: "已允许",
	denied: "未写入 · 已拒绝",
	answered: "已回答",
	revoked: "已撤销",
	expired: "已过期",
	cancelled: "已取消",
};

export function SettledDecisionRow({ item }: { item: SettledDecisionChatItem }) {
	const failedOutcome = item.status === "approved" && item.outcome === "failed";
	const pendingExec = item.status === "approved" && item.outcome === "pending_exec";
	const deniedOutcome = item.status === "denied" || item.status === "revoked";
	const ok = (item.status === "approved" && !failedOutcome && !pendingExec) || item.status === "answered";
	const compactSuccess = ok && !failedOutcome && !deniedOutcome && !pendingExec && item.decisionKind === "approval";
	const fullWhat =
		item.decisionKind === "question"
			? item.responseText || "已完成问答"
			: `${formatActionTitle(item.toolName)}${item.targetPath ? ` · ${item.targetPath}` : ""}`;
	const shortTarget = item.targetPath ? basenameOf(item.targetPath) : "";
	const compactWhat = `${formatActionTitle(item.toolName)}${shortTarget ? ` ${shortTarget}` : ""}`;

	if (pendingExec) {
		return (
			<div className="mb-settled-row is-pending" data-testid={`settled-decision-${item.askId}`} aria-live="polite">
				<Clock size={13.5} className="mb-tone-muted mb-shrink-0" />
				<span className="mb-settled-badge">正在保存…</span>
				<span className="mb-settled-text" title={fullWhat}>
					{shortTarget || fullWhat}
				</span>
			</div>
		);
	}

	const Icon = ok ? CheckCircle2 : XCircle;
	const label =
		item.status === "approved"
			? item.outcome === "succeeded"
				? "已写入"
				: item.outcome === "failed"
					? "写入未成功"
					: "已允许"
			: (SETTLED_LABEL[item.status] ?? item.status);

	if (compactSuccess) {
		return (
			<details className="mb-settled-details" data-testid={`settled-decision-${item.askId}`}>
				<summary className="mb-settled-chip" title={fullWhat}>
					<Icon size={12.5} className="mb-tone-accent mb-shrink-0" />
					<span className="mb-settled-badge">{label}</span>
					<span className="mb-settled-text">{compactWhat}</span>
					{item.decisionNote && <span className="mb-settled-note">备注：{item.decisionNote}</span>}
				</summary>
				{item.targetPath && <div className="mb-settled-path">{item.targetPath}</div>}
			</details>
		);
	}

	return (
		<div
			className={`mb-settled-row${failedOutcome ? " is-failed" : deniedOutcome ? " is-denied" : ""}`}
			data-testid={`settled-decision-${item.askId}`}
		>
			<Icon size={13.5} className={failedOutcome ? "mb-tone-danger" : ok ? "mb-tone-accent" : "mb-tone-muted"} />
			<span className="mb-settled-badge">{label}</span>
			<span className="mb-settled-text" title={fullWhat}>
				{fullWhat}
			</span>
			{item.decisionNote && <span className="mb-settled-note">备注：{item.decisionNote}</span>}
		</div>
	);
}
