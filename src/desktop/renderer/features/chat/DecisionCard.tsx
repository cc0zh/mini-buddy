import { AlertTriangle, Check, CheckCircle2, FileCode2, HelpCircle, X, XCircle } from "lucide-react";
import { useState } from "react";
import type { DecisionCardView, SettledDecisionChatItem } from "../../../shared/contracts.ts";
import { basenameOf, formatActionTitle } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";

interface DecisionCardProps {
	card: DecisionCardView;
	noteValue: string;
	onNoteChange: (value: string) => void;
	onAnswer: (sessionId: string, askId: string, text: string) => Promise<void>;
	onDecide: (sessionId: string, askId: string, approved: boolean, note?: string) => Promise<void>;
}

export function DecisionCard({ card, noteValue, onNoteChange, onAnswer, onDecide }: DecisionCardProps) {
	const [answerText, setAnswerText] = useState("");
	const [busy, setBusy] = useState(false);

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
	const actionLabel =
		card.toolName === "file_patch"
			? "申请修改现有文件"
			: card.toolName === "file_write"
				? "申请新建文件"
				: isShell
					? "申请执行本机命令（非文件沙箱）"
					: "申请执行操作";

	const handleDecision = async (approved: boolean) => {
		if (busy) return;
		if (approved && card.blocked) return;
		setBusy(true);
		try {
			await onDecide(card.sessionId, card.askId, approved, noteValue.trim() || undefined);
		} finally {
			setBusy(false);
		}
	};

	return (
		<section
			className={`mb-decision-card is-approval${card.blocked ? " is-blocked" : ""}`}
			tabIndex={-1}
			data-testid={`approval-card-${card.askId}`}
			data-session-id={card.sessionId}
			data-ask-id={card.askId}
			aria-label={actionLabel}
		>
			<div className="mb-decision-head">
				<div className="mb-decision-head-left">
					<AlertTriangle size={15} className="mb-tone-warn" />
					<span>{actionLabel}</span>
				</div>
				<div className="mb-decision-head-right">
					{card.workerTitle && <span className="mb-badge is-neutral">{card.workerTitle}</span>}
					<span className="mb-badge is-warn">{card.blocked ? "有冲突" : "需授权"}</span>
				</div>
			</div>
			<div className="mb-decision-body">
				{card.warning && (
					<div className={`mb-alert-strip${card.blocked ? " is-danger" : " is-warn"}`} role="alert">
						<AlertTriangle size={14} className="mb-shrink-0" />
						<span>{card.warning}</span>
					</div>
				)}
				{card.targetPath && (
					<div className="mb-decision-target" title={card.targetPath}>
						<FileCode2 size={14} className="mb-shrink-0" />
						<span className="mb-decision-target-path">{card.targetPath}</span>
					</div>
				)}
				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} hideFileMeta={Boolean(card.targetPath)} />
				) : card.previewText ? (
					<pre className="mb-decision-preview">{card.previewText}</pre>
				) : (
					<div className="mb-decision-prompt">{card.prompt}</div>
				)}
				{card.isTruncated && (
					<div className="mb-hint">内容较长已按上限截断展示，确认前请核对上方目标路径与改动范围。</div>
				)}
			</div>
			<div className="mb-decision-footer">
				<div className="mb-decision-meta" title={card.targetPath}>
					<span>
						{card.targetPath ? (
							<>
								{formatActionTitle(card.toolName)}：<strong>{basenameOf(card.targetPath)}</strong>
							</>
						) : (
							"确认后将执行上述操作"
						)}
					</span>
					<span className="mb-scope-pill">仅允许本次</span>
				</div>
				<div className="mb-decision-actions">
					<input
						type="text"
						className="mb-input mb-decision-note"
						placeholder="可选备注（拒绝原因或修改意见）"
						value={noteValue}
						disabled={busy}
						onChange={(e) => onNoteChange(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && !card.blocked) {
								// Enter never auto-approves destructive actions; user clicks Allow explicitly.
								e.preventDefault();
							}
						}}
					/>
					<div className="mb-decision-btns">
						<button
							type="button"
							className="mb-btn is-danger-outline"
							disabled={busy}
							onClick={() => void handleDecision(false)}
						>
							<X size={14} />
							<span>拒绝</span>
						</button>
						<button
							type="button"
							className="mb-btn is-primary"
							disabled={busy || Boolean(card.blocked)}
							title={card.blocked ? "检测到冲突或校验未通过，请先拒绝" : "仅本次允许该操作"}
							onClick={() => void handleDecision(true)}
						>
							<Check size={14} />
							<span>允许本次</span>
						</button>
					</div>
				</div>
			</div>
		</section>
	);
}

const SETTLED_LABEL: Record<string, string> = {
	approved: "已允许",
	denied: "已拒绝",
	answered: "已回答",
	revoked: "已撤销",
	expired: "已过期",
	cancelled: "已取消",
};

export function SettledDecisionRow({ item }: { item: SettledDecisionChatItem }) {
	const failedOutcome = item.status === "approved" && item.outcome === "failed";
	const ok = (item.status === "approved" && !failedOutcome) || item.status === "answered";
	const Icon = ok ? CheckCircle2 : XCircle;
	const label =
		item.status === "approved"
			? item.outcome === "succeeded"
				? "已允许 · 已执行"
				: item.outcome === "failed"
					? "已允许 · 未执行成功"
					: item.outcome === "pending_exec"
						? "已允许 · 执行中"
						: "已允许"
			: (SETTLED_LABEL[item.status] ?? item.status);
	const what =
		item.decisionKind === "question"
			? item.responseText || "已完成问答"
			: `${formatActionTitle(item.toolName)}${item.targetPath ? ` · ${item.targetPath}` : ""}`;

	return (
		<div
			className={`mb-settled-row${failedOutcome ? " is-failed" : ""}`}
			data-testid={`settled-decision-${item.askId}`}
		>
			<Icon size={13.5} className={failedOutcome ? "mb-tone-danger" : ok ? "mb-tone-accent" : "mb-tone-muted"} />
			<span className="mb-settled-badge">{label}</span>
			<span className="mb-settled-text" title={what}>
				{what}
			</span>
			{item.decisionNote && <span className="mb-settled-note">备注：{item.decisionNote}</span>}
		</div>
	);
}
