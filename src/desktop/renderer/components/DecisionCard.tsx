import { AlertTriangle, Check, FileCode2, HelpCircle, X } from "lucide-react";
import { useState } from "react";
import type { DecisionCardView } from "../../shared/contracts.ts";
import { DiffView } from "./DiffView.tsx";

interface DecisionCardProps {
	card: DecisionCardView;
	onAnswer: (sessionId: string, askId: string, text: string) => Promise<void>;
	onDecide: (sessionId: string, askId: string, approved: boolean, note?: string) => Promise<void>;
}

export function DecisionCard({ card, onAnswer, onDecide }: DecisionCardProps) {
	const [answerText, setAnswerText] = useState("");
	const [note, setNote] = useState("");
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
			<section className="card decision-card question" data-testid={`question-card-${card.askId}`}>
				<div className="decision-header">
					<div className="decision-header-main">
						<HelpCircle size={15} />
						<span>
							{card.ownerKind === "worker" ? `需要回答 · ${card.workerTitle ?? "后台任务"}` : "秘书向你提问"}
						</span>
					</div>
					<span className="pill amber">等你回答</span>
				</div>
				<div className="decision-body">
					<div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{card.prompt}</div>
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
					<input
						type="text"
						className="note-input"
						placeholder="选择上方选项，或直接输入你的回答"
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
			</section>
		);
	}

	const isPatch = card.toolName === "file_patch";
	const actionLabel = isPatch
		? "申请修改现有文件"
		: card.toolName === "file_write"
			? "申请新建文件"
			: `申请执行 ${card.toolName ?? "操作"}`;
	const handleDecision = async (approved: boolean) => {
		if (busy) return;
		setBusy(true);
		try {
			await onDecide(card.sessionId, card.askId, approved, note.trim() || undefined);
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="card decision-card approval" data-testid={`approval-card-${card.askId}`}>
			<div className="decision-header">
				<div className="decision-header-main">
					<AlertTriangle size={15} />
					<span>{actionLabel}</span>
					{card.workerTitle && <span className="pill">{card.workerTitle}</span>}
				</div>
				<span className="pill amber">精确审批 · 仅本次</span>
			</div>
			<div className="decision-body">
				{card.targetPath && (
					<div className="decision-target">
						<FileCode2 size={14} style={{ flexShrink: 0 }} />
						<span>{card.targetPath}</span>
					</div>
				)}
				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} />
				) : card.previewText ? (
					<pre className="decision-preview">{card.previewText}</pre>
				) : (
					<div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{card.prompt}</div>
				)}
				{card.isTruncated && (
					<div className="field-hint">提示：内容较长已按上限截断展示，确认前可核对目标路径。</div>
				)}
			</div>
			<div className="decision-footer">
				<input
					type="text"
					className="note-input"
					placeholder="可选备注（说明拒绝原因或修改建议）"
					value={note}
					disabled={busy}
					onChange={(e) => setNote(e.target.value)}
				/>
				<button type="button" className="btn btn-danger" disabled={busy} onClick={() => void handleDecision(false)}>
					<X size={14} />
					<span>拒绝</span>
				</button>
				<button type="button" className="btn btn-primary" disabled={busy} onClick={() => void handleDecision(true)}>
					<Check size={14} />
					<span>允许本次</span>
				</button>
			</div>
		</section>
	);
}
