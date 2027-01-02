import {
	Alert02Icon,
	Copy01Icon,
	File02Icon,
	Folder01Icon,
	FolderSearchIcon,
	MailReply01Icon,
	Notification01Icon,
	Settings01Icon,
	SlidersHorizontalIcon,
	Tick01Icon,
} from "@hugeicons/core-free-icons";
import { memo } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type {
	ArtifactRef,
	AssistantChatItem,
	ChatItem,
	DeliveryGroup,
	DesktopSnapshot,
	DiffLine,
	NotificationChatItem,
	UserChatItem,
	WorkerBadgeStatus,
	WorkerCardChatItem,
} from "../../../shared/contracts.ts";
import { useIsSessionStreaming, useSessionStreaming } from "../../app/streamingStore.ts";
import type { ComposerQuote } from "../../app/useDraftSlots.ts";
import { cleanPlainSummary, formatShortTime, WORKER_STATUS_LABEL } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { useCopyFeedback } from "../../ui/useCopyFeedback.ts";
import { DecisionCard, SettledDecisionRow } from "./DecisionCard.tsx";
import { DeliverableRow } from "./DeliverableRow.tsx";
import { TimelineRail } from "./TimelineRail.tsx";

const STARTERS = [
	{
		key: "explore",
		icon: FolderSearchIcon,
		title: "梳理代码库结构",
		desc: "快速摸清入口、核心模块与关键依赖边界",
		prompt: "帮我扫描当前授权工作区的目录结构，梳理主要入口、核心模块职责以及构建与测试命令。",
	},
	{
		key: "git-review",
		icon: File02Icon,
		title: "审查 Git 改动与风险",
		desc: "检查未提交变更、回归风险与遗漏边界",
		prompt: "检查当前工作区的 git status 和 git diff，总结本次改动并指出潜在缺陷或需要补充测试的地方。",
	},
	{
		key: "fix-tests",
		icon: Alert02Icon,
		title: "定位并修复失败测试",
		desc: "运行测试套件、定位根因并给出最小差异修复",
		prompt: "运行当前项目的测试套件，找出失败用例的根因，并在改动前向我展示修复方案与差异。",
	},
	{
		key: "prefs",
		icon: SlidersHorizontalIcon,
		title: "记住我的编码与汇报偏好",
		desc: "沉淀个人规范、架构约定与输出风格",
		prompt: "记住我的工程偏好：结论先行、改动保持最小化、给出可复现的验证命令，避免冗余套话。",
	},
];

function workerDotClass(status: WorkerBadgeStatus): string {
	if (status === "awaiting_approval" || status === "awaiting_input") return "size-[7px] bg-[var(--attention-dot)]";
	if (status === "running" || status === "queued") return "size-1.5 bg-control";
	if (status === "completed") return "size-1.5 bg-success";
	if (status === "failed" || status === "interrupted") return "size-1.5 bg-destructive";
	if (status === "denied") return "size-1.5 bg-warning";
	return "size-1.5 bg-muted-foreground";
}

function CopyActionButton({ text }: { text: string }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<Button
			variant="ghost"
			size="icon-xs"
			className="size-6 rounded-[5px] text-muted-foreground hover:bg-accent hover:text-[var(--text-strong)]"
			title={copied ? "已复制" : "复制回复"}
			aria-label={copied ? "已复制" : "复制回复"}
			onClick={() => copy(text)}
		>
			<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={13.5} />
		</Button>
	);
}

const UserMessageRow = memo(function UserMessageRow({
	item,
	turnIdx,
	virtualize,
}: {
	item: UserChatItem;
	turnIdx: number;
	virtualize: boolean;
}) {
	const hasStatusBadge = item.status === "queued" || item.status === "interrupted" || item.status === "cancelled";
	return (
		<div
			className={cn(
				"k-row is-user group flex justify-end",
				virtualize && "[content-visibility:auto] [contain-intrinsic-size:auto_72px]",
			)}
			data-message-id={item.id}
			data-turn-index={turnIdx}
		>
			<div className="flex max-w-[82%] flex-col items-end gap-1">
				<div className="rounded-tl-[12px] rounded-tr-[12px] rounded-br-[4px] rounded-bl-[12px] border border-border bg-[var(--bg-user-msg)] px-3.5 py-2.5 text-[length:var(--prose-px)] leading-[1.6] break-words whitespace-pre-wrap text-[var(--text-strong)]">
					<div className="k-user-text">{item.text}</div>
				</div>
				<div
					className={cn(
						"flex items-center gap-1.5 opacity-0 transition-opacity duration-120 group-hover:opacity-100",
						hasStatusBadge && "opacity-100",
					)}
				>
					{item.status === "queued" && <Badge variant="secondary">排队中</Badge>}
					{item.status === "interrupted" && <Badge variant="destructive">已中断</Badge>}
					{item.status === "cancelled" && <Badge variant="secondary">已停止</Badge>}
					<span className="ml-1 text-[11px] tabular-nums text-muted-foreground">
						{formatShortTime(item.createdAt)}
					</span>
				</div>
			</div>
		</div>
	);
});

const DeliveryGroupBlock = memo(function DeliveryGroupBlock({
	parentId,
	delivery: d,
	expanded,
	onToggleRecord,
	onOpenWorker,
	onPreviewArtifact,
	onRevealArtifact,
	onContinueEditArtifact,
}: {
	parentId: string;
	delivery: DeliveryGroup;
	expanded: boolean;
	onToggleRecord: (key: string) => void;
	onOpenWorker: (workerSessionId: string) => void;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onContinueEditArtifact: (art: ArtifactRef) => void;
}) {
	const recordKey = `${parentId}:${d.workerSessionId}:${d.runId ?? ""}`;
	const hasHonestNonOk =
		d.status === "denied" || d.status === "failed" || d.status === "cancelled" || d.status === "interrupted";
	return (
		<div className="flex flex-col gap-1.5" data-worker-card-id={d.workerSessionId}>
			{hasHonestNonOk && (
				<div className="k-delivery-status-note inline-flex items-center gap-1.5 text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)]">
					<span
						className={cn("inline-block shrink-0 rounded-full", workerDotClass(d.status))}
						aria-hidden="true"
					/>
					<span>
						{d.workerTitle} · {WORKER_STATUS_LABEL[d.status]}
					</span>
				</div>
			)}
			{d.artifacts.length > 0 && (
				<div className="flex flex-col gap-1.5">
					{d.artifacts.map((art) => (
						<DeliverableRow
							key={art.id}
							art={art}
							onPreview={onPreviewArtifact}
							onReveal={onRevealArtifact}
							onContinueEdit={onContinueEditArtifact}
						/>
					))}
				</div>
			)}
			<TimelineRail
				recordKey={recordKey}
				records={d.records}
				workerSessionId={d.workerSessionId}
				toolCount={d.toolCount}
				expanded={expanded}
				onToggle={onToggleRecord}
				onOpenWorker={onOpenWorker}
			/>
		</div>
	);
});

const AssistantMessageRow = memo(function AssistantMessageRow({
	item,
	turnIdx,
	virtualize,
	expandedRecords,
	onToggleRecord,
	onOpenWorker,
	onPreviewArtifact,
	onRevealArtifact,
	onContinueEditArtifact,
	onSetQuote,
	onFocusComposer,
}: {
	item: AssistantChatItem;
	turnIdx: number;
	virtualize: boolean;
	expandedRecords: Record<string, boolean>;
	onToggleRecord: (key: string) => void;
	onOpenWorker: (workerSessionId: string) => void;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onContinueEditArtifact: (art: ArtifactRef) => void;
	onSetQuote: (q: ComposerQuote | null) => void;
	onFocusComposer: () => void;
}) {
	const snippet = cleanPlainSummary(item.text).slice(0, 140);
	return (
		<div
			className={cn(
				"k-row is-assistant group flex min-w-0 flex-col gap-2",
				virtualize && "[content-visibility:auto] [contain-intrinsic-size:auto_140px]",
			)}
			data-message-id={item.id}
			data-turn-index={turnIdx}
		>
			<div
				className={cn(
					"k-assistant-body min-w-0 text-[length:var(--prose-px)] leading-[1.65] break-words text-foreground",
					item.status === "failed" && "text-destructive",
				)}
			>
				<SafeMarkdown text={item.text} />
			</div>
			{item.deliveries && item.deliveries.length > 0 && (
				<div className="flex flex-col gap-2">
					{item.deliveries.map((d) => {
						const recordKey = `${item.id}:${d.workerSessionId}:${d.runId ?? ""}`;
						return (
							<DeliveryGroupBlock
								key={recordKey}
								parentId={item.id}
								delivery={d}
								expanded={Boolean(expandedRecords[recordKey])}
								onToggleRecord={onToggleRecord}
								onOpenWorker={onOpenWorker}
								onPreviewArtifact={onPreviewArtifact}
								onRevealArtifact={onRevealArtifact}
								onContinueEditArtifact={onContinueEditArtifact}
							/>
						);
					})}
				</div>
			)}
			<div className="flex items-center gap-1 opacity-0 transition-opacity duration-120 group-focus-within:opacity-100 group-hover:opacity-100">
				<CopyActionButton text={item.text} />
				<Button
					variant="ghost"
					size="icon-xs"
					className="size-6 rounded-[5px] text-muted-foreground hover:bg-accent hover:text-[var(--text-strong)]"
					title="引用并追问"
					aria-label="引用并追问"
					onClick={() => {
						onSetQuote({ kind: "message", messageId: item.id, label: "Mini Buddy", snippet });
						onFocusComposer();
					}}
				>
					<AppIcon icon={MailReply01Icon} size={13.5} />
				</Button>
				<span className="ml-1 text-[11px] tabular-nums text-muted-foreground">
					{formatShortTime(item.createdAt)}
				</span>
			</div>
		</div>
	);
});

const NotificationMessageRow = memo(function NotificationMessageRow({ item }: { item: NotificationChatItem }) {
	return (
		<div className="flex items-start gap-[9px] rounded-[var(--radius-md)] border border-border bg-secondary px-3 py-[9px]">
			<AppIcon
				icon={Notification01Icon}
				size={14}
				className={cn("shrink-0", item.severity === "error" ? "text-destructive" : "text-[var(--text-secondary)]")}
			/>
			<div className="min-w-0">
				<div className="text-[calc(var(--ui-px)-0.5px)] font-semibold text-[var(--text-strong)]">{item.title}</div>
				<div className="text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">{item.text}</div>
			</div>
		</div>
	);
});

const WorkerCardRow = memo(function WorkerCardRow({
	item,
	expanded,
	onToggleRecord,
	onOpenWorker,
	onStopWorker,
	onPreviewArtifact,
	onRevealArtifact,
	onContinueEditArtifact,
}: {
	item: WorkerCardChatItem;
	expanded: boolean;
	onToggleRecord: (key: string) => void;
	onOpenWorker: (workerSessionId: string) => void;
	onStopWorker?: (workerSessionId: string, runId: string) => Promise<void>;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onContinueEditArtifact: (art: ArtifactRef) => void;
}) {
	if (item.standaloneDelivery) {
		const hasNonOk =
			item.status === "denied" ||
			item.status === "failed" ||
			item.status === "cancelled" ||
			item.status === "interrupted";
		return (
			<div className="k-row is-assistant flex min-w-0 flex-col gap-2" data-worker-card-id={item.workerSessionId}>
				<div className="flex items-center gap-2 text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)]">
					<span className="font-semibold text-[var(--text-strong)]">{item.title}</span>
					{hasNonOk && (
						<Badge
							variant={item.status === "failed" || item.status === "interrupted" ? "destructive" : "warning"}
						>
							{WORKER_STATUS_LABEL[item.status]}
						</Badge>
					)}
					<span className="ml-1 text-[11px] tabular-nums text-muted-foreground">
						{formatShortTime(item.finishedAt ?? item.createdAt)}
					</span>
				</div>
				{item.summary && (
					<div
						className={cn(
							"k-assistant-body min-w-0 text-[length:var(--prose-px)] leading-[1.65] break-words text-foreground",
							item.status === "failed" && "text-destructive",
						)}
					>
						<SafeMarkdown text={item.summary} />
					</div>
				)}
				{item.artifacts.length > 0 && (
					<div className="flex flex-col gap-1.5">
						{item.artifacts.map((art) => (
							<DeliverableRow
								key={art.id}
								art={art}
								onPreview={onPreviewArtifact}
								onReveal={onRevealArtifact}
								onContinueEdit={onContinueEditArtifact}
							/>
						))}
					</div>
				)}
				<TimelineRail
					recordKey={item.id}
					records={item.records ?? []}
					workerSessionId={item.workerSessionId}
					toolCount={item.toolCount}
					expanded={expanded}
					onToggle={onToggleRecord}
					onOpenWorker={onOpenWorker}
				/>
			</div>
		);
	}

	return (
		<div
			className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-border bg-secondary px-2.5 py-1.5 text-[calc(var(--ui-px)-0.5px)]"
			data-worker-card-id={item.workerSessionId}
		>
			<span className={cn("inline-block shrink-0 rounded-full", workerDotClass(item.status))} aria-hidden="true" />
			<span className="min-w-0 flex-1 truncate text-foreground">
				{WORKER_STATUS_LABEL[item.status]} · {item.title}
			</span>
			<Button
				variant="ghost"
				size="xs"
				className="h-auto rounded-[4px] px-1 py-0.5 text-[calc(var(--ui-px)-1px)] font-normal text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
				onClick={() => onOpenWorker(item.workerSessionId)}
			>
				查看详情
			</Button>
			{item.runId && onStopWorker && (item.status === "running" || item.status === "queued") && (
				<Button
					variant="ghost"
					size="xs"
					className="h-auto rounded-[4px] px-1 py-0.5 text-[calc(var(--ui-px)-1px)] font-normal text-destructive hover:bg-danger-soft hover:text-destructive"
					onClick={() => void onStopWorker(item.workerSessionId, item.runId as string)}
				>
					停止
				</Button>
			)}
		</div>
	);
});

interface ThreadViewProps {
	snapshot: DesktopSnapshot;
	expandedRecords: Record<string, boolean>;
	onToggleRecord: (key: string) => void;
	approvalNotes: Record<string, string>;
	onApprovalNoteChange: (key: string, value: string) => void;
	recoveryBusy: boolean;
	loadingOlder: boolean;
	onLoadOlder?: () => void;
	onStarterPick: (prompt: string) => void;
	onOpenSettings: (page?: "model" | "folders") => void;
	onQuickOpenProjectDir?: () => void;
	onSetQuote: (q: ComposerQuote | null) => void;
	onFocusComposer: () => void;
	onAnswer: (sessionId: string, askId: string, text: string) => Promise<void>;
	onDecide: (
		sessionId: string,
		askId: string,
		approved: boolean,
		note?: string,
		allowForSession?: boolean,
	) => Promise<{ ok: boolean; error?: string }>;
	onOpenWorker: (workerSessionId: string) => void;
	onStopWorker?: (workerSessionId: string, runId: string) => Promise<void>;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onRevealPath?: (targetPath: string) => void;
	onContinueEditArtifact: (art: ArtifactRef) => void;
	onOpenDiff?: (title: string, diffLines: DiffLine[], targetPath?: string) => void;
	onResumeBlocked: (sessionId: string, runId: string) => Promise<void>;
	onSkipBlocked: (sessionId: string, runId: string) => Promise<void>;
}

const StreamingMessage = memo(function StreamingMessage({ sessionId }: { sessionId: string }) {
	const streaming = useSessionStreaming(sessionId);
	if (!streaming) return null;
	return (
		<div className="k-row is-assistant is-streaming flex min-w-0 flex-col gap-2" data-testid="streaming-preview">
			<div className="k-assistant-body min-w-0 text-[length:var(--prose-px)] leading-[1.65] break-words text-foreground">
				<SafeMarkdown text={streaming.text || "正在思考…"} streaming />
				<span
					className="ml-[3px] inline-block h-3.5 w-1.5 animate-[k-blink_1s_steps(2,start)_infinite] rounded-[1px] bg-muted-foreground align-text-bottom"
					aria-hidden="true"
				/>
			</div>
		</div>
	);
});

export const ThreadView = memo(function ThreadView({
	snapshot,
	expandedRecords,
	onToggleRecord,
	approvalNotes,
	onApprovalNoteChange,
	recoveryBusy,
	loadingOlder,
	onLoadOlder,
	onStarterPick,
	onOpenSettings,
	onQuickOpenProjectDir,
	onSetQuote,
	onFocusComposer,
	onAnswer,
	onDecide,
	onOpenWorker,
	onStopWorker,
	onPreviewArtifact,
	onRevealArtifact,
	onRevealPath,
	onContinueEditArtifact,
	onOpenDiff,
	onResumeBlocked,
	onSkipBlocked,
}: ThreadViewProps) {
	const blockingRun = snapshot.secretary.blockingRun;
	const isStreaming = useIsSessionStreaming(snapshot.activeSessionId);
	const isEmpty = snapshot.chat.length === 0 && !isStreaming && !blockingRun;
	const authorizedDirCount = (snapshot.config?.readDirs?.length ?? 0) + (snapshot.config?.writeDirs?.length ?? 0);

	const virtualizeRows = snapshot.chat.length > 30;
	let turnCounter = 0;
	const renderItem = (item: ChatItem) => {
		if (item.kind === "user") {
			const turnIdx = turnCounter++;
			return <UserMessageRow key={item.id} item={item} turnIdx={turnIdx} virtualize={virtualizeRows} />;
		}

		if (item.kind === "assistant") {
			const turnIdx = turnCounter++;
			return (
				<AssistantMessageRow
					key={item.id}
					item={item}
					turnIdx={turnIdx}
					virtualize={virtualizeRows}
					expandedRecords={expandedRecords}
					onToggleRecord={onToggleRecord}
					onOpenWorker={onOpenWorker}
					onPreviewArtifact={onPreviewArtifact}
					onRevealArtifact={onRevealArtifact}
					onContinueEditArtifact={onContinueEditArtifact}
					onSetQuote={onSetQuote}
					onFocusComposer={onFocusComposer}
				/>
			);
		}

		if (item.kind === "notification") {
			return <NotificationMessageRow key={item.id} item={item} />;
		}

		if (item.kind === "worker_card") {
			return (
				<WorkerCardRow
					key={item.id}
					item={item}
					expanded={Boolean(expandedRecords[item.id])}
					onToggleRecord={onToggleRecord}
					onOpenWorker={onOpenWorker}
					onStopWorker={onStopWorker}
					onPreviewArtifact={onPreviewArtifact}
					onRevealArtifact={onRevealArtifact}
					onContinueEditArtifact={onContinueEditArtifact}
				/>
			);
		}

		if (item.kind === "decision") {
			const noteKey = `${snapshot.activeSessionId}:${item.sessionId}:${item.askId}`;
			return (
				<DecisionCard
					key={item.id}
					card={item}
					noteValue={approvalNotes[noteKey] ?? ""}
					onNoteChange={(val) => onApprovalNoteChange(noteKey, val)}
					onAnswer={onAnswer}
					onDecide={onDecide}
					onOpenWorker={onOpenWorker}
					onOpenDiff={onOpenDiff}
					onRevealPath={onRevealPath}
				/>
			);
		}

		if (item.kind === "settled_decision") {
			return <SettledDecisionRow key={item.id} item={item} />;
		}
		return null;
	};

	if (isEmpty) {
		return (
			<div className="flex flex-col gap-7 pt-14 pb-8">
				<div className="flex flex-col gap-2.5">
					<span className="inline-flex items-center gap-1.5 text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						<span
							className={cn(
								"inline-block size-1.5 shrink-0 rounded-full",
								snapshot.configured ? "bg-success" : "bg-muted-foreground",
							)}
							aria-hidden="true"
						/>
						<span>{snapshot.configured ? "本地运行时已就绪" : "首次使用"}</span>
					</span>
					<h1 className="k-welcome-title m-0 font-[family-name:var(--greeting-face)] text-[calc(var(--ui-px)+17px)] font-medium leading-[1.22] tracking-[-0.025em] text-[var(--text-strong)]">
						{snapshot.configured ? "你好，今天有什么想让我先处理的？" : "欢迎使用 Mini Buddy"}
					</h1>
					<p className="m-0 max-w-[560px] text-[length:var(--prose-px)] leading-[1.6] text-[var(--text-secondary)]">
						{snapshot.configured
							? "把资料、提醒或待核对的事情直接交代给我；改动文件前一定会先让你确认。"
							: "先连接你的模型服务与授权目录即可开始使用。对话与记录保存在本机；连接远程服务时，发送内容会提交给该服务。"}
					</p>
				</div>

				{snapshot.configured ? (
					<div className="flex flex-col gap-3.5">
						{authorizedDirCount === 0 && onQuickOpenProjectDir && (
							<div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border border-border bg-secondary px-3.5 py-2.5">
								<div className="flex min-w-0 items-center gap-2.5">
									<AppIcon icon={Folder01Icon} size={16} className="shrink-0 text-control" />
									<div className="flex min-w-0 flex-col gap-0.5">
										<span className="text-[calc(var(--ui-px)-0.5px)] font-medium text-[var(--text-strong)]">
											尚未授权项目目录
										</span>
										<span className="text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)]">
											授权一个本地项目文件夹后，即可使用 @文件引用、代码检索、差异审批与检查点撤销。
										</span>
									</div>
								</div>
								<Button
									size="sm"
									variant="outline"
									data-testid="btn-quick-open-project-dir"
									onClick={onQuickOpenProjectDir}
								>
									<AppIcon icon={Folder01Icon} size={13.5} />
									<span>打开项目目录</span>
								</Button>
							</div>
						)}
						<section className="grid grid-cols-2 gap-2.5 max-[640px]:grid-cols-1" aria-label="起步建议">
							{STARTERS.map((s) => (
								<button
									key={s.key}
									type="button"
									className="k-starter-card flex items-start gap-2.5 rounded-[var(--radius-md)] border border-border bg-secondary px-3.5 py-3 text-left transition-colors hover:border-border-strong hover:bg-accent"
									onClick={() => onStarterPick(s.prompt)}
								>
									<span
										className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-border bg-card text-[var(--text-secondary)]"
										aria-hidden="true"
									>
										<AppIcon icon={s.icon} size={15} strokeWidth={1.55} />
									</span>
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="font-medium text-[var(--text-strong)]">{s.title}</span>
										<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">{s.desc}</span>
									</span>
								</button>
							))}
						</section>
					</div>
				) : (
					<div className="flex flex-wrap items-center justify-between gap-3.5 rounded-[var(--radius-md)] border border-border-strong bg-secondary px-4 py-3.5">
						<div className="flex items-center gap-2.5">
							<AppIcon
								icon={Settings01Icon}
								size={18}
								strokeWidth={1.55}
								className="shrink-0 text-[var(--text-secondary)]"
							/>
							<div className="flex flex-col gap-[3px]">
								<strong className="text-[var(--text-strong)]">完成模型与目录设置</strong>
								<span className="text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)]">
									支持内置供应商预设、系统钥匙串加密保存 API Key、环境变量或本机回环免密钥连接。
								</span>
							</div>
						</div>
						<div className="flex items-center gap-2">
							{authorizedDirCount === 0 && onQuickOpenProjectDir && (
								<Button
									variant="outline"
									data-testid="btn-quick-open-project-dir"
									onClick={onQuickOpenProjectDir}
								>
									<AppIcon icon={Folder01Icon} size={14} />
									<span>打开项目目录</span>
								</Button>
							)}
							<Button onClick={() => onOpenSettings("model")}>前往设置</Button>
						</div>
					</div>
				)}
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-5 pb-3">
			{snapshot.hasOlderChat && onLoadOlder && (
				<Button
					variant="outline"
					size="sm"
					className="h-[26px] self-center rounded-full border border-border bg-secondary px-3 text-[calc(var(--ui-px)-1px)] font-normal tabular-nums text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
					data-testid="btn-load-older"
					disabled={loadingOlder}
					onClick={onLoadOlder}
				>
					{loadingOlder ? "正在加载更早记录…" : `查看更早的 ${snapshot.olderChatCount ?? ""} 条记录`}
				</Button>
			)}

			{snapshot.chat.map(renderItem)}

			<StreamingMessage sessionId={snapshot.activeSessionId} />

			{blockingRun && (
				<div
					className="flex flex-col gap-2 rounded-[var(--radius-md)] border border-[rgba(209,52,56,0.35)] bg-danger-soft px-3.5 py-3"
					role="alert"
					data-testid="interrupted-banner"
				>
					<div className="flex items-center gap-[7px] text-[var(--text-strong)]">
						<AppIcon icon={Alert02Icon} size={15} className="text-destructive" />
						<strong>上次执行已中断：{blockingRun.summary}</strong>
					</div>
					<p className="m-0 text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">
						{blockingRun.canResume
							? blockingRun.queuedAfterCount > 0
								? `后续还有 ${blockingRun.queuedAfterCount} 条消息在等待。你可以继续执行，或跳过这一项。`
								: "你可以继续执行未完成的任务，或跳过这一项。"
							: `检测到 ${blockingRun.unknownToolCount} 个操作结果待核实，为避免重复执行，请确认后选择「跳过并继续」。`}
					</p>
					<div className="flex items-center justify-end gap-2">
						<Button
							variant="destructive-outline"
							size="sm"
							disabled={recoveryBusy}
							onClick={() => void onSkipBlocked(snapshot.activeSessionId, blockingRun.runId)}
						>
							跳过并继续
						</Button>
						{blockingRun.canResume && (
							<Button
								size="sm"
								disabled={recoveryBusy}
								onClick={() => void onResumeBlocked(snapshot.activeSessionId, blockingRun.runId)}
							>
								继续执行
							</Button>
						)}
					</div>
				</div>
			)}
		</div>
	);
});
