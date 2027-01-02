import {
	Alert02Icon,
	ArrowRight01Icon,
	CancelCircleIcon,
	CheckmarkCircle02Icon,
	Clock01Icon,
	CodeIcon,
	CommandLineIcon,
	Folder01Icon,
	HelpCircleIcon,
	LinkSquare02Icon,
	Tick01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { cn } from "@/lib/utils.ts";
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
		allowForSession?: boolean,
	) => Promise<{ ok: boolean; error?: string }>;
	onOpenWorker?: (workerSessionId: string) => void;
	onOpenDiff?: (title: string, diffLines: DiffLine[], targetPath?: string) => void;
	onRevealPath?: (targetPath: string) => void;
}

export function DecisionCard({
	card,
	noteValue,
	onNoteChange,
	onAnswer,
	onDecide,
	onOpenWorker,
	onOpenDiff,
	onRevealPath,
}: DecisionCardProps) {
	const [answerText, setAnswerText] = useState("");
	const [busy, setBusy] = useState(false);
	const [showRaw, setShowRaw] = useState(false);
	const [actionError, setActionError] = useState<string | undefined>();
	const [previewOverflows, setPreviewOverflows] = useState(false);
	const previewScrollRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const el = previewScrollRef.current;
		if (!el || (!card.previewText && !showRaw)) {
			setPreviewOverflows(false);
			return;
		}
		const measure = () => {
			setPreviewOverflows(el.scrollHeight > el.clientHeight + 2);
		};
		measure();
		if (typeof ResizeObserver !== "undefined") {
			const ro = new ResizeObserver(measure);
			ro.observe(el);
			return () => ro.disconnect();
		}
	}, [card.previewText, showRaw]);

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
				className="flex min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border-strong bg-card shadow-[var(--elevation-card)]"
				tabIndex={-1}
				data-testid={`question-card-${card.askId}`}
				data-session-id={card.sessionId}
				data-ask-id={card.askId}
				aria-label="需要你回答的问题"
			>
				<div className="flex min-w-0 items-center justify-between gap-2.5 border-b border-border px-3.5 py-2.5">
					<div className="flex min-w-0 items-center gap-2 font-semibold text-[var(--text-strong)]">
						<span
							className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--attention-dot)]"
							aria-hidden="true"
						/>
						<AppIcon icon={HelpCircleIcon} size={15} className="shrink-0 text-[var(--text-secondary)]" />
						<span>{card.workerTitle ? `想跟你确认 · ${card.workerTitle}` : "想先跟你确认一下"}</span>
					</div>
					<Badge variant="secondary">提问</Badge>
				</div>
				<div className="flex flex-col gap-2.5 px-3.5 py-3">
					<div className="leading-[1.55] break-words whitespace-pre-wrap text-foreground">{card.prompt}</div>
					{card.options && card.options.length > 0 && (
						<div className="flex flex-wrap gap-1.5">
							{card.options.map((opt, idx) => (
								<button
									key={`${card.askId}-opt-${idx}`}
									type="button"
									className={cn(
										"inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-border-strong bg-secondary px-2.5 py-[5px] text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:bg-accent disabled:opacity-50",
										answerText === opt && "border-control bg-control-soft text-control hover:bg-control-soft",
									)}
									onClick={() => setAnswerText(opt)}
									disabled={busy}
								>
									<span className="text-[11px] tabular-nums text-muted-foreground">{idx + 1}</span>
									<span>{opt}</span>
								</button>
							))}
						</div>
					)}
				</div>
				<div className="border-t border-border bg-secondary px-3 py-2">
					<div className="flex items-center gap-2">
						<Input
							type="text"
							className="min-w-0 flex-1"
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
						<Button disabled={busy || !answerText.trim()} onClick={() => void submitAnswer(answerText)}>
							<AppIcon icon={Tick01Icon} size={14} />
							<span>提交回答</span>
						</Button>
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
	const riskLabel = card.blocked ? "已冲突" : isShell ? "本机命令 · 可按前缀放行" : "仅本次写入";

	const handleDecision = async (approved: boolean, allowForSession = false) => {
		if (busy) return;
		if (approved && card.blocked) return;
		setBusy(true);
		setActionError(undefined);
		try {
			const res = await onDecide(
				card.sessionId,
				card.askId,
				approved,
				noteValue.trim() || undefined,
				allowForSession || undefined,
			);
			if (!res.ok) {
				setActionError(res.error ?? "审批提交失败，请重试。");
			}
		} finally {
			setBusy(false);
		}
	};

	const handleCardKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
		if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) {
			return;
		}
		e.preventDefault();
		if (e.shiftKey) {
			void handleDecision(false);
		} else if (!card.blocked) {
			void handleDecision(true);
		}
	};

	return (
		<section
			className={cn(
				"flex min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border-strong bg-card shadow-[var(--elevation-card)] [&_.k-diff-box]:rounded-[var(--radius-sm)] [&_.k-diff-box]:border-0 [&_.k-diff-box]:bg-secondary [&_.k-diff-scroll]:max-h-[200px] max-[760px]:[&_.k-diff-scroll]:max-h-[120px] [@media(max-height:580px)]:[&_.k-diff-scroll]:max-h-[120px]",
				card.blocked && "border-[rgba(209,52,56,0.45)]",
			)}
			tabIndex={-1}
			data-testid={`approval-card-${card.askId}`}
			data-session-id={card.sessionId}
			data-ask-id={card.askId}
			aria-label={actionLabel}
			onKeyDown={handleCardKeyDown}
		>
			<div className="flex min-w-0 flex-col gap-2.5 px-3.5 py-3 max-[760px]:gap-2 max-[760px]:px-3 max-[760px]:py-2.5 [@media(max-height:580px)]:gap-2 [@media(max-height:580px)]:px-3 [@media(max-height:580px)]:py-2.5">
				<div className="flex min-w-0 items-start justify-between gap-2.5">
					<span
						className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-border bg-card text-[var(--text-secondary)]"
						aria-hidden="true"
					>
						<AppIcon icon={isShell ? CommandLineIcon : fileIconForName(targetName || "file")} size={15} />
					</span>
					<div className="flex min-w-0 flex-1 flex-col gap-[3px]">
						<div className="flex flex-wrap items-center gap-[7px]">
							<span
								className="inline-block size-[7px] shrink-0 rounded-full bg-[var(--attention-dot)]"
								aria-hidden="true"
							/>
							<span className="font-semibold text-[var(--text-strong)]">{actionLabel}</span>
							<Badge variant={card.blocked || isShell ? "destructive" : "warning"}>{riskLabel}</Badge>
							{card.workerTitle &&
								(card.ownerKind === "worker" && onOpenWorker ? (
									<button
										type="button"
										className="k-approval-origin is-link rounded-[4px] px-1 py-px text-[calc(var(--ui-px)-1px)] text-control transition-colors hover:bg-control-soft"
										title="查看该任务详情与步骤"
										onClick={() => onOpenWorker(card.sessionId)}
									>
										{card.workerTitle}
									</button>
								) : (
									<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
										{card.workerTitle}
									</span>
								))}
						</div>
						{card.targetPath && (
							<div
								className="k-approval-target flex min-w-0 flex-wrap items-baseline gap-1.5 font-mono text-[calc(var(--ui-px)-1px)]"
								title={card.targetPath}
							>
								<span className="font-medium break-all text-[var(--text-strong)]">
									{targetName || card.targetPath}
								</span>
								{shortDirLabel && <span className="break-all text-muted-foreground">{shortDirLabel}</span>}
							</div>
						)}
					</div>
					<div className="inline-flex shrink-0 items-center gap-1.5">
						{!isShell && card.targetPath && onRevealPath && (
							<Button
								variant="outline"
								size="xs"
								className="h-6 shrink-0 gap-1 rounded-[5px] border border-border bg-secondary px-2 text-[11px] font-normal text-[var(--text-secondary)] hover:border-border-strong hover:text-[var(--text-strong)]"
								title="在文件夹中显示"
								onClick={() => onRevealPath(card.targetPath!)}
							>
								<AppIcon icon={Folder01Icon} size={12} />
								<span>定位</span>
							</Button>
						)}
						{card.diffLines && card.diffLines.length > 0 && onOpenDiff && (
							<Button
								variant="outline"
								size="xs"
								className="h-6 shrink-0 gap-1 rounded-[5px] border border-border bg-secondary px-2 text-[11px] font-normal text-[var(--text-secondary)] hover:border-border-strong hover:text-[var(--text-strong)]"
								title="在右侧面板查看差异"
								onClick={() => onOpenDiff(targetName || actionLabel, card.diffLines!, card.targetPath)}
							>
								<AppIcon icon={LinkSquare02Icon} size={12} />
								<span>侧栏查看</span>
							</Button>
						)}
						{isMarkdownPreview && (
							<Button
								variant="outline"
								size="xs"
								className="h-6 shrink-0 gap-1 rounded-[5px] border border-border bg-secondary px-2 text-[11px] font-normal text-[var(--text-secondary)] hover:border-border-strong hover:text-[var(--text-strong)]"
								title={showRaw ? "切换为排版预览" : "查看原始源码"}
								onClick={() => setShowRaw((v) => !v)}
							>
								<AppIcon icon={CodeIcon} size={12.5} />
								<span>{showRaw ? "排版" : "源码"}</span>
							</Button>
						)}
					</div>
				</div>

				{card.warning && (
					<div
						className={cn(
							"flex items-center gap-2 rounded-[var(--radius-md)] border px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45]",
							card.blocked
								? "border-[rgba(209,52,56,0.25)] bg-danger-soft text-destructive"
								: "border-[rgba(179,107,0,0.25)] bg-warning-soft text-[var(--text-strong)]",
						)}
						role="alert"
					>
						<AppIcon icon={Alert02Icon} size={14} className="shrink-0" />
						<span>{card.warning}</span>
					</div>
				)}

				{card.diffLines && card.diffLines.length > 0 ? (
					<DiffView lines={card.diffLines} filePath={card.targetPath} hideFileMeta={Boolean(card.targetPath)} />
				) : card.previewText ? (
					<div className="relative overflow-hidden rounded-[var(--radius-sm)] bg-secondary">
						<div
							ref={previewScrollRef}
							className="k-scroll-visible max-h-[200px] overflow-auto max-[760px]:max-h-[120px] [@media(max-height:580px)]:max-h-[120px]"
						>
							{isMarkdownPreview && !showRaw ? (
								<div className="k-approval-preview m-0 px-3 py-2.5 font-sans text-[length:var(--ui-px)] leading-[1.5] whitespace-normal break-words">
									<SafeMarkdown text={card.previewText} />
								</div>
							) : (
								<pre className="k-approval-preview m-0 px-3 py-2.5 font-mono text-[calc(var(--ui-px)-1px)] leading-[1.5] break-words whitespace-pre-wrap">
									{card.previewText}
								</pre>
							)}
						</div>
						{previewOverflows && (
							<div
								className="pointer-events-none absolute right-0 bottom-0 left-0 h-5 bg-gradient-to-t from-secondary to-transparent"
								aria-hidden="true"
							/>
						)}
					</div>
				) : (
					<div className="leading-[1.55] break-words whitespace-pre-wrap text-foreground">{card.prompt}</div>
				)}

				{(card.targetPath || card.isTruncated) && (
					<details>
						<summary className="inline-flex cursor-pointer list-none items-center gap-1 text-[11.5px] text-muted-foreground">
							<AppIcon icon={ArrowRight01Icon} size={12.5} />
							<span>技术详情{card.isTruncated ? "（已截断展示）" : ""}</span>
						</summary>
						<div className="mt-1.5 rounded-[var(--radius-sm)] bg-secondary px-2.5 py-2 text-[11.5px] text-[var(--text-secondary)]">
							{card.targetPath && <code className="mb-1 block font-mono break-all">{card.targetPath}</code>}
							<p className="m-0">
								{card.blocked
									? "目标校验未通过，未执行写入或命令。请先拒绝后核对路径与权限。"
									: isShell
										? "以当前系统用户权限仅执行本次命令。"
										: "仅允许本次写入上方目标文件；确认前不会落盘。"}
							</p>
						</div>
					</details>
				)}

				{actionError && (
					<div className="flex items-center gap-2 rounded-[var(--radius-md)] border border-[rgba(209,52,56,0.25)] bg-danger-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-destructive">
						{actionError}
					</div>
				)}
			</div>

			<div className="flex flex-wrap items-center gap-2 border-t border-border bg-secondary px-3 py-2 max-[760px]:px-2.5 max-[760px]:py-1.5 [@media(max-height:580px)]:px-2.5 [@media(max-height:580px)]:py-1.5">
				<Input
					type="text"
					className="k-approval-note h-7 min-w-[120px] flex-[1_1_160px] border border-border px-[9px] py-0 text-[calc(var(--ui-px)-0.5px)]"
					placeholder="可选备注（如拒绝原因）…"
					value={noteValue}
					disabled={busy}
					onChange={(e) => onNoteChange(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
							e.preventDefault();
							if (e.metaKey || e.ctrlKey) {
								e.stopPropagation();
								if (e.shiftKey) {
									void handleDecision(false);
								} else if (!card.blocked) {
									void handleDecision(true);
								}
							}
						}
					}}
				/>
				<div className="ml-auto inline-flex shrink-0 items-center gap-1.5">
					<Button
						variant="outline"
						size="sm"
						disabled={busy}
						title="拒绝（Ctrl/Cmd+Shift+Enter）"
						data-shortcut="⇧↵"
						className="after:ml-1 after:font-mono after:text-[10px] after:opacity-65 after:content-[attr(data-shortcut)] max-[640px]:after:hidden"
						onClick={() => void handleDecision(false)}
					>
						拒绝
					</Button>
					<Button
						variant="outline"
						size="sm"
						data-testid={`btn-approve-session-${card.askId}`}
						disabled={busy || Boolean(card.blocked)}
						title={card.blocked ? "检测到冲突或校验未通过，请先拒绝" : "本会话内同类操作自动放行"}
						onClick={() => void handleDecision(true, true)}
					>
						允许本会话
					</Button>
					<Button
						size="sm"
						disabled={busy || Boolean(card.blocked)}
						title={card.blocked ? "检测到冲突或校验未通过，请先拒绝" : "仅本次生效（Ctrl/Cmd+Enter）"}
						data-shortcut={busy ? undefined : "⌘↵"}
						className={
							busy
								? undefined
								: "after:ml-1 after:font-mono after:text-[10px] after:opacity-75 after:content-[attr(data-shortcut)] max-[640px]:after:hidden"
						}
						onClick={() => void handleDecision(true)}
					>
						{busy ? "正在提交…" : "允许本次"}
					</Button>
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

const SETTLED_PILL_CLASS =
	"inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-sm)] border-[0.5px] border-border bg-secondary px-2 py-1 text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)]";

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
			<div
				className={cn("k-settled-row", SETTLED_PILL_CLASS)}
				data-testid={`settled-decision-${item.askId}`}
				aria-live="polite"
			>
				<AppIcon icon={Clock01Icon} size={13.5} className="shrink-0 text-muted-foreground" />
				<span className="shrink-0 font-medium text-[var(--text-strong)]">正在保存…</span>
				<span className="truncate" title={fullWhat}>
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
			<details data-testid={`settled-decision-${item.askId}`}>
				<summary className={cn("cursor-pointer list-none", SETTLED_PILL_CLASS)} title={fullWhat}>
					<AppIcon icon={statusIcon} size={13} className="shrink-0 text-success" />
					<span className="shrink-0 font-medium text-[var(--text-strong)]">{label}</span>
					<span className="truncate">{compactWhat}</span>
					{item.decisionNote && <span className="text-muted-foreground">备注：{item.decisionNote}</span>}
				</summary>
				{item.targetPath && (
					<div className="mt-1 font-mono text-[11px] break-all text-muted-foreground">{item.targetPath}</div>
				)}
			</details>
		);
	}

	return (
		<div
			className={cn("k-settled-row", deniedOutcome && "is-denied", SETTLED_PILL_CLASS)}
			data-testid={`settled-decision-${item.askId}`}
		>
			<AppIcon
				icon={statusIcon}
				size={13.5}
				className={cn(
					"shrink-0",
					failedOutcome ? "text-destructive" : ok ? "text-success" : "text-muted-foreground",
				)}
			/>
			<span className="shrink-0 font-medium text-[var(--text-strong)]">{label}</span>
			<span className="truncate" title={fullWhat}>
				{fullWhat}
			</span>
			{item.decisionNote && <span className="text-muted-foreground">备注：{item.decisionNote}</span>}
		</div>
	);
}
