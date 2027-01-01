import {
	Alert02Icon,
	ArrowRight01Icon,
	CancelCircleIcon,
	CheckmarkCircle02Icon,
	Clock01Icon,
	CodeIcon,
	CommandLineIcon,
	HelpCircleIcon,
	LinkSquare02Icon,
	Tick01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { DecisionCardView, DiffLine, SettledDecisionChatItem } from "../../../shared/contracts.ts";
import { basenameOf, dirnameOf, formatActionTitle } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";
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
	onOpenDiff?: (title: string, diffLines: DiffLine[], targetPath?: string) => void;
}

export function DecisionCard({
	card,
	noteValue,
	onNoteChange,
	onAnswer,
	onDecide,
	onOpenWorker,
	onOpenDiff,
}: DecisionCardProps) {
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
						<span className="mb-dot is-attention" aria-hidden="true" />
						<AppIcon icon={HelpCircleIcon} size={15} className="mb-tone-secondary mb-shrink-0" />
						<span>{card.workerTitle ? `想跟你确认 · ${card.workerTitle}` : "想先跟你确认一下"}</span>
					</div>
					<span className="mb-badge is-neutral">提问</span>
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
							<AppIcon icon={Tick01Icon} size={14} />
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
					<span className="mb-deliverable-icon" aria-hidden="true">
						<AppIcon icon={isShell ? CommandLineIcon : fileIconForName(targetName || "file")} size={15} />
					</span>
					<div className="mb-approval-heading-col">
						<div className="mb-approval-heading">
							<span className="mb-dot is-attention" aria-hidden="true" />
							<span className="mb-approval-action">{actionLabel}</span>
							<span className={`mb-badge ${card.blocked || isShell ? "is-danger" : "is-warn"}`}>
								{riskLabel}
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
					<div className="mb-pane-head-actions">
						{card.diffLines && card.diffLines.length > 0 && onOpenDiff && (
							<button
								type="button"
								className="mb-approval-view-toggle"
								title="在右侧面板查看差异"
								onClick={() => onOpenDiff(targetName || actionLabel, card.diffLines!, card.targetPath)}
							>
								<AppIcon icon={LinkSquare02Icon} size={12} />
								<span>侧栏查看</span>
							</button>
						)}
						{isMarkdownPreview && (
							<button
								type="button"
								className="mb-approval-view-toggle"
								title={showRaw ? "切换为排版预览" : "查看原始源码"}
								onClick={() => setShowRaw((v) => !v)}
							>
								<AppIcon icon={CodeIcon} size={12.5} />
								<span>{showRaw ? "排版" : "源码"}</span>
							</button>
						)}
					</div>
				</div>

				{card.warning && (
					<div className={`mb-alert-strip${card.blocked ? " is-danger" : " is-warn"}`} role="alert">
						<AppIcon icon={Alert02Icon} size={14} className="mb-shrink-0" />
						<span>{card.warning}</span>
					</div>
				)}

				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} hideFileMeta={Boolean(card.targetPath)} />
				) : card.previewText ? (
					<div className="mb-approval-preview-wrap">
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
							<AppIcon icon={ArrowRight01Icon} size={12.5} />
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
				<AppIcon icon={Clock01Icon} size={13.5} className="mb-tone-muted mb-shrink-0" />
				<span className="mb-settled-badge">正在保存…</span>
				<span className="mb-settled-text" title={fullWhat}>
					{shortTarget || fullWhat}
				</span>
			</div>
		);
	}

	const statusIcon = ok ? CheckmarkCircle02Icon : CancelCircleIcon;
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
					<AppIcon icon={statusIcon} size={13} className="mb-tone-success mb-shrink-0" />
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
			<AppIcon
				icon={statusIcon}
				size={13.5}
				className={failedOutcome ? "mb-tone-danger" : ok ? "mb-tone-success" : "mb-tone-muted"}
			/>
			<span className="mb-settled-badge">{label}</span>
			<span className="mb-settled-text" title={fullWhat}>
				{fullWhat}
			</span>
			{item.decisionNote && <span className="mb-settled-note">备注：{item.decisionNote}</span>}
		</div>
	);
}
