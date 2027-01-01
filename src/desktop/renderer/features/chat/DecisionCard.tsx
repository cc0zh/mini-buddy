import {
	AlertTriangle,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	FileText,
	HelpCircle,
	ShieldAlert,
	Terminal,
	XCircle,
} from "lucide-react";
import { useState } from "react";
import type { DecisionCardView, SettledDecisionChatItem } from "../../../shared/contracts.ts";
import { basenameOf, formatActionTitle } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";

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
}

export function DecisionCard({ card, noteValue, onNoteChange, onAnswer, onDecide }: DecisionCardProps) {
	const [answerText, setAnswerText] = useState("");
	const [busy, setBusy] = useState(false);
	const [showFullPreview, setShowFullPreview] = useState(false);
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
	const ActionIcon = isShell ? Terminal : ShieldAlert;
	const previewLines = card.previewText ? card.previewText.split("\n") : [];
	const longPreview = previewLines.length > 8;
	const shownPreview = longPreview && !showFullPreview ? previewLines.slice(0, 8).join("\n") : card.previewText;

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
			<div className="mb-approval-top">
				<div className="mb-approval-heading">
					<ActionIcon size={15} className={card.blocked ? "mb-tone-danger" : "mb-tone-warn"} />
					<span className="mb-approval-action">{actionLabel}</span>
					{card.workerTitle && <span className="mb-approval-origin">{card.workerTitle}</span>}
				</div>
				{card.blocked && <span className="mb-badge is-danger">已冲突</span>}
			</div>
			<div className="mb-approval-body">
				{card.targetPath && (
					<div className="mb-approval-target" title={card.targetPath}>
						<FileText size={13.5} className="mb-tone-muted mb-shrink-0" />
						<span className="mb-approval-path">{card.targetPath}</span>
					</div>
				)}
				{card.warning && (
					<div className={`mb-alert-strip${card.blocked ? " is-danger" : " is-warn"}`} role="alert">
						<AlertTriangle size={14} className="mb-shrink-0" />
						<span>{card.warning}</span>
					</div>
				)}
				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} hideFileMeta={Boolean(card.targetPath)} />
				) : card.previewText ? (
					<div className="mb-approval-preview-wrap">
						<pre className="mb-approval-preview">{shownPreview}</pre>
						{longPreview && (
							<button type="button" className="mb-preview-expand" onClick={() => setShowFullPreview((v) => !v)}>
								{showFullPreview ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
								<span>{showFullPreview ? "收起内容" : `展开其余 ${previewLines.length - 8} 行`}</span>
							</button>
						)}
					</div>
				) : (
					<div className="mb-decision-prompt">{card.prompt}</div>
				)}
				{card.isTruncated && <div className="mb-hint">内容较长已按上限截断展示，确认前请核对上方路径与改动。</div>}
				{actionError && <div className="mb-alert-strip is-danger">{actionError}</div>}
			</div>
			<div className="mb-approval-bar">
				<input
					type="text"
					className="mb-input mb-approval-note"
					placeholder="可选备注（例如拒绝原因）"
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
						className="mb-btn is-sm is-danger-outline"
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
						允许本次
					</button>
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
	const deniedOutcome = item.status === "denied" || item.status === "revoked";
	const ok = (item.status === "approved" && !failedOutcome) || item.status === "answered";
	const compactSuccess = ok && !failedOutcome && !deniedOutcome && item.decisionKind === "approval";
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
	const fullWhat =
		item.decisionKind === "question"
			? item.responseText || "已完成问答"
			: `${formatActionTitle(item.toolName)}${item.targetPath ? ` · ${item.targetPath}` : ""}`;
	const shortTarget = item.targetPath ? basenameOf(item.targetPath) : "";
	const compactWhat = `${formatActionTitle(item.toolName)}${shortTarget ? ` ${shortTarget}` : ""}`;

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
			className={`mb-settled-row${failedOutcome ? " is-failed" : ""}`}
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
