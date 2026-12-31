import { AlertTriangle, Check, CheckCircle2, FileCode2, HelpCircle, X, XCircle } from "lucide-react";
import { useState } from "react";
import type { DecisionCardView, SettledDecisionChatItem } from "../../shared/contracts.ts";
import { DiffView } from "./DiffView.tsx";

interface DecisionCardProps {
	card: DecisionCardView;
	noteValue?: string;
	onNoteChange?: (value: string) => void;
	onAnswer: (sessionId: string, askId: string, text: string) => Promise<void>;
	onDecide: (sessionId: string, askId: string, approved: boolean, note?: string) => Promise<void>;
}

export function formatActionTitle(toolName?: string): string {
	if (toolName === "file_patch") return "修改文件";
	if (toolName === "file_write") return "新建文件";
	if (toolName === "shell") return "执行本机命令";
	return toolName ? `执行操作` : "确认操作";
}

export function DecisionCard({ card, noteValue, onNoteChange, onAnswer, onDecide }: DecisionCardProps) {
	const [answerText, setAnswerText] = useState("");
	const [localNote, setLocalNote] = useState("");
	const [busy, setBusy] = useState(false);
	const note = noteValue ?? localNote;
	const setNote = (next: string) => {
		if (onNoteChange) onNoteChange(next);
		else setLocalNote(next);
	};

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
				className="card decision-card question"
				tabIndex={-1}
				data-testid={`question-card-${card.askId}`}
				data-session-id={card.sessionId}
				data-ask-id={card.askId}
			>
				<div className="decision-header">
					<div className="decision-header-main">
						<HelpCircle size={15} className="decision-icon-blue" />
						<span>{card.workerTitle ? `需要确认 · ${card.workerTitle}` : "想先跟你确认一下"}</span>
					</div>
					<span className="pill amber">等你回答</span>
				</div>
				<div className="decision-body">
					<div className="decision-prompt">{card.prompt}</div>
					{card.options && card.options.length > 0 && (
						<div className="decision-options">
							{card.options.map((opt, idx) => (
								<button
									key={`${card.askId}-opt-${idx}`}
									type="button"
									className={`option-btn${answerText === opt ? " selected" : ""}`}
									onClick={() => setAnswerText(opt)}
									disabled={busy}
								>
									<span className="option-num">{idx + 1}</span>
									<span>{opt}</span>
								</button>
							))}
						</div>
					)}
				</div>
				<div className="decision-footer">
					<div className="decision-footer-actions">
						<input
							type="text"
							className="note-input"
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
							className="btn btn-primary"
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

	const actionLabel =
		card.toolName === "file_patch"
			? "申请修改现有文件"
			: card.toolName === "file_write"
				? "申请新建文件"
				: card.toolName === "shell"
					? "申请执行本机命令（非文件沙箱）"
					: "申请执行操作";
	const handleDecision = async (approved: boolean) => {
		if (busy) return;
		if (approved && card.blocked) return;
		setBusy(true);
		try {
			await onDecide(card.sessionId, card.askId, approved, note.trim() || undefined);
		} finally {
			setBusy(false);
		}
	};

	return (
		<section
			className="card decision-card approval"
			tabIndex={-1}
			data-testid={`approval-card-${card.askId}`}
			data-session-id={card.sessionId}
			data-ask-id={card.askId}
		>
			<div className="decision-header">
				<div className="decision-header-main">
					<AlertTriangle size={15} className="decision-icon-amber" />
					<span>{actionLabel}</span>
				</div>
				{card.workerTitle && <span className="pill">{card.workerTitle}</span>}
			</div>
			<div className="decision-body">
				{card.warning && (
					<div className="conflict-banner" role="alert">
						<AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
						<span>{card.warning}</span>
					</div>
				)}
				{card.targetPath && (
					<div className="decision-target" title={card.targetPath}>
						<FileCode2 size={14} style={{ flexShrink: 0 }} />
						<span>{card.targetPath}</span>
					</div>
				)}
				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} hideFileMeta={Boolean(card.targetPath)} />
				) : card.previewText ? (
					<pre className="decision-preview">{card.previewText}</pre>
				) : (
					<div className="decision-prompt">{card.prompt}</div>
				)}
				{card.isTruncated && <div className="field-hint">内容较长已按上限截断展示，确认前可核对目标路径。</div>}
			</div>
			<div className="decision-footer">
				<div className="decision-footer-target" title={card.targetPath}>
					{card.targetPath ? (
						<>
							<span>{formatActionTitle(card.toolName)}：</span>
							<strong>{card.targetPath.split(/[\\/]/).pop() || card.targetPath}</strong>
						</>
					) : (
						<span>确认后将执行上述操作</span>
					)}
					<span className="decision-scope-note">仅本次生效</span>
				</div>
				<div className="decision-footer-actions">
					<input
						type="text"
						className="note-input"
						placeholder="可选备注（说明拒绝原因或修改意见）"
						value={note}
						disabled={busy}
						onChange={(e) => setNote(e.target.value)}
					/>
					<div className="decision-btn-group">
						<button
							type="button"
							className="btn btn-danger"
							disabled={busy}
							onClick={() => void handleDecision(false)}
						>
							<X size={14} />
							<span>拒绝</span>
						</button>
						<button
							type="button"
							className="btn btn-primary"
							disabled={busy || Boolean(card.blocked)}
							title={card.blocked ? "检测到冲突或校验未通过，请先拒绝" : undefined}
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
			: `${formatActionTitle(item.toolName)}${item.targetPath ? ` ${item.targetPath}` : ""}`;

	return (
		<div className={`settled-row${failedOutcome ? " failed" : ""}`} data-testid={`settled-decision-${item.askId}`}>
			<Icon
				size={14}
				className={failedOutcome ? "settled-icon-fail" : ok ? "settled-icon-ok" : "settled-icon-muted"}
				style={{ flexShrink: 0 }}
			/>
			<span className="settled-badge">{label}</span>
			<span className="settled-text" title={what}>
				{what}
			</span>
			{item.decisionNote && <span className="settled-note">备注：{item.decisionNote}</span>}
		</div>
	);
}
