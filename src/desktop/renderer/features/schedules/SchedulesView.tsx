import {
	Add01Icon,
	ArrowDown01Icon,
	ArrowRight01Icon,
	Calendar03Icon,
	Cancel01Icon,
	RefreshIcon,
	RepeatIcon,
	Search01Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { cn } from "@/lib/utils.ts";
import type { ConversationSummaryView, ScheduleItemView } from "../../../shared/contracts.ts";
import { describeScheduleTiming, formatCountdown, formatFriendlyScheduleTime } from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { ScheduleFormDialog, type ScheduleTemplate } from "./ScheduleFormDialog.tsx";

interface SchedulesViewProps {
	activeSessionId: string;
	conversations: ConversationSummaryView[];
	configured: boolean;
	selectedScheduleId: string | null;
	refreshNonce: number;
	editingRequest: ScheduleItemView | null;
	onClearEditingRequest: () => void;
	onSelectSchedule: (schedule: ScheduleItemView) => void;
	onUpdateScheduleTab: (schedule: ScheduleItemView) => void;
	onOpenSettings: () => void;
}

type FilterKey = "all" | "active" | "paused" | "ended";

const QUICK_TEMPLATES: ScheduleTemplate[] = [
	{
		id: "morning-brief",
		title: "每日晨间简报",
		ruleBadge: "每天 · 09:00",
		desc: "梳理今天的关键事项与待跟进文件，简洁列出前三项优先级。",
		preset: "daily",
		timeOfDay: "09:00",
		action: "run",
	},
	{
		id: "workday-wrap",
		title: "工作日收尾核对",
		ruleBadge: "工作日 · 18:00",
		desc: "提醒核对今天已完成的交付成果与明天需要推进的事项。",
		preset: "weekdays",
		timeOfDay: "18:00",
		action: "notify",
	},
	{
		id: "weekly-risk",
		title: "每周一风险回顾",
		ruleBadge: "每周一 · 09:30",
		desc: "回顾本周待确认项与潜在阻塞，提前准备需要的材料。",
		preset: "weekly",
		timeOfDay: "09:30",
		dayOfWeek: 1,
		action: "run",
	},
];

export function SchedulesView({
	activeSessionId,
	conversations,
	configured,
	selectedScheduleId,
	refreshNonce,
	editingRequest,
	onClearEditingRequest,
	onSelectSchedule,
	onUpdateScheduleTab,
	onOpenSettings,
}: SchedulesViewProps) {
	const [items, setItems] = useState<ScheduleItemView[]>([]);
	const [defaultTz, setDefaultTz] = useState("Asia/Shanghai");
	const [filter, setFilter] = useState<FilterKey>("all");
	const [query, setQuery] = useState("");
	const [endedExpanded, setEndedExpanded] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const [busyId, setBusyId] = useState<string | null>(null);

	const [modalOpen, setModalOpen] = useState(false);
	const [editing, setEditing] = useState<ScheduleItemView | null>(null);
	const [template, setTemplate] = useState<ScheduleTemplate | null>(null);
	const newBtnRef = useRef<HTMLButtonElement>(null);

	const load = useCallback(async () => {
		const res = await window.miniBuddy.listSchedules();
		setDefaultTz(res.defaultTimezone);
		setItems(res.items);
		for (const s of res.items) {
			if (s.id === selectedScheduleId) onUpdateScheduleTab(s);
		}
	}, [selectedScheduleId, onUpdateScheduleTab]);

	useEffect(() => {
		void refreshNonce;
		void load();
	}, [load, refreshNonce]);

	useEffect(() => {
		if (editingRequest) {
			setEditing(editingRequest);
			setTemplate(null);
			setModalOpen(true);
			onClearEditingRequest();
		}
	}, [editingRequest, onClearEditingRequest]);

	const activeList = useMemo(() => items.filter((s) => s.state === "active"), [items]);
	const pausedList = useMemo(() => items.filter((s) => s.state === "paused"), [items]);
	const endedList = useMemo(() => items.filter((s) => s.state === "completed" || s.state === "cancelled"), [items]);

	const nextUpcoming = useMemo(() => {
		return (
			activeList
				.filter((s) => typeof s.nextRunAtMs === "number")
				.sort((a, b) => (a.nextRunAtMs ?? 0) - (b.nextRunAtMs ?? 0))[0] ?? null
		);
	}, [activeList]);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		return items.filter((s) => {
			const isActive = s.state === "active";
			const isPaused = s.state === "paused";
			const isEnded = s.state === "completed" || s.state === "cancelled";
			if (filter === "active" && !isActive) return false;
			if (filter === "paused" && !isPaused) return false;
			if (filter === "ended" && !isEnded) return false;
			if (!q) return true;
			return `${s.name} ${s.message} ${s.ownerTitle} ${s.timezone}`.toLowerCase().includes(q);
		});
	}, [items, filter, query]);

	const liveVisible = filtered.filter((s) => s.state === "active" || s.state === "paused");
	const runningVisible = liveVisible.filter((s) => s.state === "active");
	const pausedVisible = liveVisible.filter((s) => s.state === "paused");
	const endedVisible = filtered.filter((s) => s.state === "completed" || s.state === "cancelled");

	const openCreate = (tpl?: ScheduleTemplate) => {
		setEditing(null);
		setTemplate(tpl ?? null);
		setModalOpen(true);
	};

	const handleToggle = async (item: ScheduleItemView, nextEnabled: boolean) => {
		setBusyId(item.id);
		setError(undefined);
		try {
			const res = await window.miniBuddy.updateSchedule(item.ownerSessionId, item.id, item.revision, {
				enabled: nextEnabled,
			});
			if (!res.ok) setError(res.error ?? "切换状态失败");
			await load();
		} finally {
			setBusyId(null);
		}
	};

	const renderRow = (s: ScheduleItemView) => {
		const isActive = s.state === "active";
		const isPaused = s.state === "paused";
		const isEnded = s.state === "completed" || s.state === "cancelled";
		const hasFailedLatest = s.latestRun?.status === "failed";
		const dotColor = hasFailedLatest
			? "bg-destructive"
			: isActive
				? "bg-success"
				: isPaused
					? "bg-warning"
					: "bg-muted-foreground";
		return (
			<article
				key={s.id}
				className={cn(
					"k-schedule-card flex items-center gap-2.5 border-b-[length:var(--border-width)] border-border px-[11px] py-2 transition-colors last:border-b-0 hover:bg-secondary",
					selectedScheduleId === s.id && "bg-accent hover:bg-accent",
					isEnded && "opacity-70",
				)}
				data-testid={`schedule-card-${s.id}`}
			>
				<button
					type="button"
					className="k-schedule-main flex min-w-0 flex-1 flex-col gap-0.5 text-left"
					onClick={() => onSelectSchedule(s)}
				>
					<div className="flex flex-wrap items-center gap-[7px]">
						<span className={cn("inline-block size-1.5 shrink-0 rounded-full", dotColor)} aria-hidden="true" />
						<span className="font-semibold text-[var(--text-strong)]">{s.name}</span>
						<span className="inline-flex items-center gap-1 text-[11.5px] tabular-nums text-[var(--text-secondary)]">
							<AppIcon icon={s.kind === "once" ? Calendar03Icon : RepeatIcon} size={11.5} />
							<span>{describeScheduleTiming(s)}</span>
						</span>
						<Badge variant="secondary">{s.action === "run" ? "自动检查" : "仅提醒"}</Badge>
						{hasFailedLatest && <Badge variant="destructive">上次失败</Badge>}
					</div>
					<p className="m-0 truncate text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">{s.message}</p>
					<div className="flex flex-wrap items-center justify-between gap-2.5 text-[11.5px] tabular-nums text-muted-foreground">
						<span title={isActive && s.nextRunAtLocal ? `${s.nextRunAtLocal}（${s.timezone}）` : undefined}>
							{isActive && s.nextRunAtLocal ? (
								<>
									<span className="text-muted-foreground">下次运行 · </span>
									<strong className="font-medium text-foreground">
										{formatFriendlyScheduleTime(s.nextRunAtMs, s.nextRunAtLocal)}
									</strong>
									<span className="text-control"> · {formatCountdown(s.nextRunAtMs)}</span>
								</>
							) : isPaused ? (
								"已暂停"
							) : s.state === "completed" ? (
								"已完成"
							) : (
								"已取消"
							)}
						</span>
						<span>
							{s.ownerTitle}
							{s.recentRuns.length > 0 ? ` · 近 ${s.recentRuns.length} 次` : ""}
						</span>
					</div>
				</button>
				{!isEnded && (
					<div className="shrink-0">
						<Switch
							className="k-switch"
							checked={isActive}
							disabled={busyId === s.id}
							aria-label={isActive ? `暂停 ${s.name}` : `启用 ${s.name}`}
							onClick={(e) => e.stopPropagation()}
							onCheckedChange={(next) => void handleToggle(s, next)}
						/>
					</div>
				)}
			</article>
		);
	};

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3.5 pb-6" data-testid="schedules-view">
			<div className="k-page-container mx-auto flex w-full max-w-[var(--page-max-w)] flex-col gap-3">
				<div className="flex min-h-7 flex-wrap items-center justify-between gap-2.5">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
						{items.length > 1 && (
							<>
								<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary p-0.5">
									{(
										[
											["all", "全部", items.length],
											["active", "进行中", activeList.length],
											["paused", "已暂停", pausedList.length],
											["ended", "已结束", endedList.length],
										] as const
									)
										.filter(([key, , count]) => key === "all" || filter === key || count > 0)
										.map(([key, label, count]) => (
											<button
												key={key}
												type="button"
												className={cn(
													"inline-flex h-6 items-center gap-[5px] rounded-[6px] px-[9px] text-[calc(var(--ui-px)-1px)] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
													filter === key &&
														"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
												)}
												onClick={() => setFilter(key)}
											>
												{label}
												<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
													{count}
												</span>
											</button>
										))}
								</div>
								<div className="flex h-7 min-w-[210px] items-center gap-1.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-[9px]">
									<AppIcon icon={Search01Icon} size={13.5} className="shrink-0 text-muted-foreground" />
									<input
										type="text"
										className="min-w-0 flex-1 border-none bg-transparent text-[calc(var(--ui-px)-0.5px)] outline-none placeholder:text-muted-foreground"
										placeholder="筛选日程…"
										value={query}
										onChange={(e) => setQuery(e.target.value)}
									/>
								</div>
							</>
						)}
					</div>
					<div className="flex items-center gap-2">
						<Button
							variant="ghost"
							size="icon-sm"
							className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
							onClick={() => void load()}
							aria-label="刷新日程状态"
							title="刷新日程状态"
						>
							<AppIcon icon={RefreshIcon} size={14} />
						</Button>
						<Button
							ref={newBtnRef}
							variant="default"
							size="sm"
							data-testid="btn-new-schedule"
							disabled={!configured}
							onClick={() => openCreate()}
						>
							<AppIcon icon={Add01Icon} size={13.5} />
							<span>新建日程</span>
						</Button>
					</div>
				</div>

				{error && (
					<div
						className="mb-2 flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-destructive/25 bg-danger-soft px-2.5 py-[7px] text-[calc(var(--ui-px)-0.5px)] text-destructive"
						role="alert"
					>
						<span className="min-w-0 flex-1">{error}</span>
						<Button
							variant="ghost"
							size="icon-sm"
							className="text-destructive hover:bg-danger-soft hover:text-destructive"
							onClick={() => setError(undefined)}
							aria-label="关闭提示"
						>
							<AppIcon icon={Cancel01Icon} size={13} />
						</Button>
					</div>
				)}

				{nextUpcoming && activeList.length > 3 && (
					<button
						type="button"
						className="flex w-full items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary px-3 py-2 text-left tabular-nums transition-colors hover:bg-accent"
						title={
							nextUpcoming.nextRunAtLocal
								? `${nextUpcoming.nextRunAtLocal}（${nextUpcoming.timezone}）`
								: undefined
						}
						onClick={() => onSelectSchedule(nextUpcoming)}
					>
						<span className="inline-block size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
						<span className="text-[11.5px] text-muted-foreground">下次运行</span>
						<span className="font-medium text-[var(--text-strong)]">
							{formatFriendlyScheduleTime(nextUpcoming.nextRunAtMs, nextUpcoming.nextRunAtLocal)} ·{" "}
							{formatCountdown(nextUpcoming.nextRunAtMs)}
						</span>
						<span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{nextUpcoming.name}</span>
						<AppIcon icon={ArrowRight01Icon} size={14} className="shrink-0 text-muted-foreground" />
					</button>
				)}

				{!configured ? (
					<div className="flex flex-col items-center gap-2.5 rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border bg-secondary px-6 py-9 text-center">
						<span
							className="inline-flex size-9 items-center justify-center rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card text-[var(--text-secondary)]"
							aria-hidden="true"
						>
							<AppIcon icon={Calendar03Icon} size={18} />
						</span>
						<h2 className="m-0 text-[calc(var(--ui-px)+2px)] font-semibold text-[var(--text-strong)]">
							连接模型后即可安排日程
						</h2>
						<p className="m-0 max-w-[440px] text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">
							先完成模型连接设置，再创建和管理定时提醒与检查计划。
						</p>
						<Button variant="default" onClick={onOpenSettings}>
							前往设置
						</Button>
					</div>
				) : filtered.length === 0 ? (
					items.length === 0 ? (
						<div className="flex flex-col items-center gap-2.5 rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border bg-secondary px-6 py-9 text-center">
							<span
								className="inline-flex size-9 items-center justify-center rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card text-[var(--text-secondary)]"
								aria-hidden="true"
							>
								<AppIcon icon={Calendar03Icon} size={18} />
							</span>
							<h2 className="m-0 text-[calc(var(--ui-px)+2px)] font-semibold text-[var(--text-strong)]">
								还没有日程安排
							</h2>
							<p className="m-0 max-w-[440px] text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">
								把周期性汇报、提醒或资料核对交给 Mini Buddy，也可以直接从下方常用模板开始。
							</p>
							<Button variant="default" onClick={() => openCreate()}>
								<AppIcon icon={Add01Icon} size={14} />
								<span>新建日程</span>
							</Button>
							<div className="mt-3 flex w-full flex-col gap-2 text-left">
								<div className="text-[11.5px] font-semibold text-muted-foreground">常用模板</div>
								<div className="grid grid-cols-3 gap-2 max-[720px]:grid-cols-1">
									{QUICK_TEMPLATES.map((tpl) => (
										<button
											key={tpl.id}
											type="button"
											className="flex flex-col gap-[5px] rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-border-strong hover:bg-accent"
											onClick={() => openCreate(tpl)}
										>
											<span className="font-semibold text-[var(--text-strong)]">{tpl.title}</span>
											<span className="text-[11px] tabular-nums text-muted-foreground">{tpl.ruleBadge}</span>
											<p className="m-0 text-xs leading-[1.45] text-[var(--text-secondary)]">{tpl.desc}</p>
										</button>
									))}
								</div>
							</div>
						</div>
					) : (
						<div className="flex flex-col items-center gap-2.5 rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border bg-secondary px-6 py-9 text-center">
							<span
								className="inline-flex size-9 items-center justify-center rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card text-[var(--text-secondary)]"
								aria-hidden="true"
							>
								<AppIcon icon={Calendar03Icon} size={18} />
							</span>
							<p className="m-0 max-w-[440px] text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">
								没有匹配的日程。
							</p>
							<Button
								variant="outline"
								size="sm"
								onClick={() => {
									setFilter("all");
									setQuery("");
								}}
							>
								重置筛选
							</Button>
						</div>
					)
				) : (
					<div className="flex flex-col gap-4">
						{filter === "all" ? (
							<>
								{runningVisible.length > 0 && (
									<div className="flex flex-col gap-1.5">
										<div className="flex items-center gap-[7px] py-0.5 text-xs font-semibold text-[var(--text-secondary)]">
											<span
												className="inline-block size-1.5 shrink-0 rounded-full bg-success"
												aria-hidden="true"
											/>
											<span>进行中</span>
											<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
												{runningVisible.length}
											</span>
											<span className="h-[var(--border-width)] flex-1 bg-border" aria-hidden="true" />
										</div>
										<div className="overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card">
											{runningVisible.map(renderRow)}
										</div>
									</div>
								)}
								{pausedVisible.length > 0 && (
									<div className="flex flex-col gap-1.5">
										<div className="flex items-center gap-[7px] py-0.5 text-xs font-semibold text-[var(--text-secondary)]">
											<span
												className="inline-block size-1.5 shrink-0 rounded-full bg-warning"
												aria-hidden="true"
											/>
											<span>已暂停</span>
											<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
												{pausedVisible.length}
											</span>
											<span className="h-[var(--border-width)] flex-1 bg-border" aria-hidden="true" />
										</div>
										<div className="overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card">
											{pausedVisible.map(renderRow)}
										</div>
									</div>
								)}
							</>
						) : (
							liveVisible.length > 0 && (
								<div className="overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card">
									{liveVisible.map(renderRow)}
								</div>
							)
						)}

						{endedVisible.length > 0 && (
							<div className="flex flex-col gap-1.5">
								<button
									type="button"
									className="flex items-center gap-[7px] py-0.5 text-xs font-semibold text-[var(--text-secondary)]"
									aria-expanded={filter === "ended" || endedExpanded}
									onClick={() => setEndedExpanded((v) => !v)}
								>
									<span
										className="inline-block size-1.5 shrink-0 rounded-full bg-muted-foreground"
										aria-hidden="true"
									/>
									<span>已结束日程</span>
									<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
										{endedVisible.length}
									</span>
									<span className="h-[var(--border-width)] flex-1 bg-border" aria-hidden="true" />
									<AppIcon
										icon={filter === "ended" || endedExpanded ? ArrowDown01Icon : ArrowRight01Icon}
										size={14}
									/>
								</button>
								{(filter === "ended" || endedExpanded) && (
									<div className="overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card">
										{endedVisible.map(renderRow)}
									</div>
								)}
							</div>
						)}
					</div>
				)}
			</div>

			<ScheduleFormDialog
				open={modalOpen}
				editing={editing}
				template={template}
				activeSessionId={activeSessionId}
				conversations={conversations}
				defaultTz={defaultTz}
				fallbackFocusRef={newBtnRef}
				onClose={() => setModalOpen(false)}
				onSaved={load}
			/>
		</div>
	);
}
