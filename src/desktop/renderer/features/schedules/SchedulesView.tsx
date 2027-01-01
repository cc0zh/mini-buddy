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
import type { ConversationSummaryView, ScheduleItemView } from "../../../shared/contracts.ts";
import {
	describeScheduleTiming,
	formatCountdown,
	formatFriendlyScheduleTime,
	formatShortTime,
} from "../../lib/format.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { Switch } from "../../ui/Switch.tsx";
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
	const [syncedAtMs, setSyncedAtMs] = useState(() => Date.now());

	const [modalOpen, setModalOpen] = useState(false);
	const [editing, setEditing] = useState<ScheduleItemView | null>(null);
	const [template, setTemplate] = useState<ScheduleTemplate | null>(null);
	const newBtnRef = useRef<HTMLButtonElement>(null);

	const load = useCallback(async () => {
		const res = await window.miniBuddy.listSchedules();
		setDefaultTz(res.defaultTimezone);
		setItems(res.items);
		setSyncedAtMs(Date.now());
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
		const dotCls = isActive ? "is-accent" : isPaused ? "is-warn" : "";
		const hasFailedLatest = s.latestRun?.status === "failed";
		return (
			<article
				key={s.id}
				className={`mb-schedule-card${selectedScheduleId === s.id ? " is-selected" : ""}${isEnded ? " is-ended" : ""}`}
				data-testid={`schedule-card-${s.id}`}
			>
				<button type="button" className="mb-schedule-main" onClick={() => onSelectSchedule(s)}>
					<div className="mb-schedule-head">
						<span className={`mb-dot ${hasFailedLatest ? "is-danger" : dotCls}`} aria-hidden="true" />
						<span className="mb-schedule-title">{s.name}</span>
						<span className="mb-schedule-rule-pill">
							<AppIcon icon={s.kind === "once" ? Calendar03Icon : RepeatIcon} size={11.5} />
							<span>{describeScheduleTiming(s)}</span>
						</span>
						<span className="mb-badge is-neutral">{s.action === "run" ? "自动检查" : "仅提醒"}</span>
						{hasFailedLatest && <span className="mb-badge is-danger">上次失败</span>}
					</div>
					<p className="mb-schedule-desc">{s.message}</p>
					<div className="mb-schedule-foot">
						<span title={isActive && s.nextRunAtLocal ? `${s.nextRunAtLocal}（${s.timezone}）` : undefined}>
							{isActive && s.nextRunAtLocal ? (
								<>
									<span className="mb-tone-muted">下次运行 · </span>
									<strong className="mb-schedule-next-val">
										{formatFriendlyScheduleTime(s.nextRunAtMs, s.nextRunAtLocal)}
									</strong>
									<span className="mb-tone-accent"> · {formatCountdown(s.nextRunAtMs)}</span>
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
					<div className="mb-schedule-toggle">
						<Switch
							checked={isActive}
							disabled={busyId === s.id}
							label={isActive ? `暂停 ${s.name}` : `启用 ${s.name}`}
							onChange={(next) => void handleToggle(s, next)}
						/>
					</div>
				)}
			</article>
		);
	};

	return (
		<div className="mb-page-scroll" data-testid="schedules-view">
			<div className="mb-page-container">
				<div className="mb-page-header">
					<div>
						<h1 className="mb-page-title">日程</h1>
						<p className="mb-page-subtitle">让 Mini Buddy 按时提醒你，或定期在后台巡检汇报。</p>
					</div>
					<div className="mb-page-actions">
						<button
							type="button"
							className="mb-sync-pill"
							onClick={() => void load()}
							aria-label="刷新日程状态"
							title="同步日程状态"
						>
							<AppIcon icon={RefreshIcon} size={13} />
							<span>已同步 {formatShortTime(syncedAtMs)}</span>
						</button>
						<button
							ref={newBtnRef}
							type="button"
							className="mb-btn is-primary"
							data-testid="btn-new-schedule"
							disabled={!configured}
							onClick={() => openCreate()}
						>
							<AppIcon icon={Add01Icon} size={14.5} />
							<span>新建日程</span>
						</button>
					</div>
				</div>

				{error && (
					<div className="mb-banner-error" role="alert">
						<span>{error}</span>
						<button
							type="button"
							className="mb-icon-btn"
							onClick={() => setError(undefined)}
							aria-label="关闭提示"
						>
							<AppIcon icon={Cancel01Icon} size={13} />
						</button>
					</div>
				)}

				{nextUpcoming && activeList.length > 3 && (
					<button
						type="button"
						className="mb-upnext-bar"
						title={
							nextUpcoming.nextRunAtLocal
								? `${nextUpcoming.nextRunAtLocal}（${nextUpcoming.timezone}）`
								: undefined
						}
						onClick={() => onSelectSchedule(nextUpcoming)}
					>
						<span className="mb-dot is-accent" aria-hidden="true" />
						<span className="mb-upnext-label">下次运行</span>
						<span className="mb-upnext-time">
							{formatFriendlyScheduleTime(nextUpcoming.nextRunAtMs, nextUpcoming.nextRunAtLocal)} ·{" "}
							{formatCountdown(nextUpcoming.nextRunAtMs)}
						</span>
						<span className="mb-upnext-name">{nextUpcoming.name}</span>
						<AppIcon icon={ArrowRight01Icon} size={14} className="mb-tone-muted" />
					</button>
				)}

				{items.length > 1 && (
					<div className="mb-filter-bar">
						<div className="mb-segmented">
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
										className={`mb-seg-btn${filter === key ? " is-active" : ""}`}
										onClick={() => setFilter(key)}
									>
										{label}
										<span className="mb-seg-count">{count}</span>
									</button>
								))}
						</div>
						<div className="mb-filter-search">
							<AppIcon icon={Search01Icon} size={13.5} className="mb-tone-muted" />
							<input
								type="text"
								placeholder="筛选标题、内容或归属对话…"
								value={query}
								onChange={(e) => setQuery(e.target.value)}
							/>
						</div>
					</div>
				)}

				{!configured ? (
					<div className="mb-empty-surface">
						<span className="mb-empty-icon" aria-hidden="true">
							<AppIcon icon={Calendar03Icon} size={18} />
						</span>
						<h2 className="mb-empty-title">连接模型后即可安排日程</h2>
						<p className="mb-empty-desc">先完成模型连接设置，再创建和管理定时提醒与检查计划。</p>
						<button type="button" className="mb-btn is-primary" onClick={onOpenSettings}>
							前往设置
						</button>
					</div>
				) : filtered.length === 0 ? (
					items.length === 0 ? (
						<div className="mb-empty-surface">
							<span className="mb-empty-icon" aria-hidden="true">
								<AppIcon icon={Calendar03Icon} size={18} />
							</span>
							<h2 className="mb-empty-title">还没有日程安排</h2>
							<p className="mb-empty-desc">
								把周期性汇报、提醒或资料核对交给 Mini Buddy，也可以直接从下方常用模板开始。
							</p>
							<button type="button" className="mb-btn is-primary" onClick={() => openCreate()}>
								<AppIcon icon={Add01Icon} size={14} />
								<span>新建日程</span>
							</button>
							<div className="mb-sched-templates">
								<div className="mb-sched-templates-head">常用模板</div>
								<div className="mb-sched-template-grid">
									{QUICK_TEMPLATES.map((tpl) => (
										<button
											key={tpl.id}
											type="button"
											className="mb-sched-template-card"
											onClick={() => openCreate(tpl)}
										>
											<span className="mb-sched-template-title">{tpl.title}</span>
											<span className="mb-sched-template-pill">{tpl.ruleBadge}</span>
											<p className="mb-sched-template-desc">{tpl.desc}</p>
										</button>
									))}
								</div>
							</div>
						</div>
					) : (
						<div className="mb-empty-surface">
							<span className="mb-empty-icon" aria-hidden="true">
								<AppIcon icon={Calendar03Icon} size={18} />
							</span>
							<p className="mb-empty-desc">没有匹配的日程。</p>
							<button
								type="button"
								className="mb-btn is-sm"
								onClick={() => {
									setFilter("all");
									setQuery("");
								}}
							>
								重置筛选
							</button>
						</div>
					)
				) : (
					<div className="mb-schedule-groups">
						{filter === "all" ? (
							<>
								{runningVisible.length > 0 && (
									<div className="mb-sched-group">
										<div className="mb-sched-group-head">
											<span className="mb-dot is-accent" aria-hidden="true" />
											<span>进行中</span>
											<span className="mb-seg-count">{runningVisible.length}</span>
											<span className="mb-sched-group-line" aria-hidden="true" />
										</div>
										<div className="mb-schedule-list">{runningVisible.map(renderRow)}</div>
									</div>
								)}
								{pausedVisible.length > 0 && (
									<div className="mb-sched-group">
										<div className="mb-sched-group-head">
											<span className="mb-dot is-warn" aria-hidden="true" />
											<span>已暂停</span>
											<span className="mb-seg-count">{pausedVisible.length}</span>
											<span className="mb-sched-group-line" aria-hidden="true" />
										</div>
										<div className="mb-schedule-list">{pausedVisible.map(renderRow)}</div>
									</div>
								)}
							</>
						) : (
							liveVisible.length > 0 && <div className="mb-schedule-list">{liveVisible.map(renderRow)}</div>
						)}

						{endedVisible.length > 0 && (
							<div className="mb-sched-group">
								<button
									type="button"
									className="mb-ended-toggle"
									aria-expanded={filter === "ended" || endedExpanded}
									onClick={() => setEndedExpanded((v) => !v)}
								>
									<span className="mb-dot" aria-hidden="true" />
									<span>已结束日程</span>
									<span className="mb-seg-count">{endedVisible.length}</span>
									<span className="mb-sched-group-line" aria-hidden="true" />
									<AppIcon
										icon={filter === "ended" || endedExpanded ? ArrowDown01Icon : ArrowRight01Icon}
										size={14}
									/>
								</button>
								{(filter === "ended" || endedExpanded) && (
									<div className="mb-schedule-list">{endedVisible.map(renderRow)}</div>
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
