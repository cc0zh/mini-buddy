import {
	CalendarClock,
	ChevronDown,
	ChevronRight,
	ExternalLink,
	Pencil,
	Plus,
	RefreshCw,
	Repeat2,
	Search,
	Sparkles,
	Trash2,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummaryView, ScheduleFormInput, ScheduleItemView } from "../../../shared/contracts.ts";
import {
	describeScheduleTiming,
	formatCountdown,
	formatFriendlyScheduleTime,
	formatShortTime,
} from "../../lib/format.ts";
import { BrandMark } from "../../ui/BrandMark.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useOverlayFocus } from "../../ui/useOverlayFocus.tsx";

interface SchedulesViewProps {
	activeSessionId: string;
	conversations: ConversationSummaryView[];
	configured: boolean;
	onJumpToSession: (sessionId: string) => void;
	onOpenSettings: () => void;
}

type FilterKey = "all" | "active" | "paused" | "ended";

const QUICK_TEMPLATES: Array<{
	id: string;
	title: string;
	ruleBadge: string;
	desc: string;
	preset: ScheduleFormInput["preset"];
	timeOfDay: string;
	dayOfWeek?: number;
	action: "notify" | "run";
}> = [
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

const PRESET_OPTIONS: Array<{ key: ScheduleFormInput["preset"]; label: string }> = [
	{ key: "once_after", label: "几分钟后一次" },
	{ key: "once_at", label: "指定时间一次" },
	{ key: "daily", label: "每天" },
	{ key: "weekdays", label: "工作日" },
	{ key: "weekly", label: "每周" },
	{ key: "hourly", label: "每小时" },
	{ key: "custom_cron", label: "高级表达式" },
];

export function SchedulesView({
	activeSessionId,
	conversations,
	configured,
	onJumpToSession,
	onOpenSettings,
}: SchedulesViewProps) {
	const [items, setItems] = useState<ScheduleItemView[]>([]);
	const [defaultTz, setDefaultTz] = useState("Asia/Shanghai");
	const [filter, setFilter] = useState<FilterKey>("all");
	const [query, setQuery] = useState("");
	const [endedExpanded, setEndedExpanded] = useState(false);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [error, setError] = useState<string | undefined>();
	const [busyId, setBusyId] = useState<string | null>(null);
	const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
	const drawerRef = useRef<HTMLElement>(null);
	const modalRef = useRef<HTMLDivElement>(null);
	const newBtnRef = useRef<HTMLButtonElement>(null);

	const [modalOpen, setModalOpen] = useState(false);
	const [editing, setEditing] = useState<ScheduleItemView | null>(null);
	const [ownerSessionId, setOwnerSessionId] = useState(activeSessionId);
	const [name, setName] = useState("");
	const [message, setMessage] = useState("");
	const [action, setAction] = useState<"notify" | "run">("notify");
	const [preset, setPreset] = useState<ScheduleFormInput["preset"]>("daily");
	const [afterMinutes, setAfterMinutes] = useState(15);
	const [at, setAt] = useState("");
	const [timeOfDay, setTimeOfDay] = useState("09:00");
	const [dayOfWeek, setDayOfWeek] = useState(1);
	const [cron, setCron] = useState("0 9 * * *");
	const [saving, setSaving] = useState(false);
	const [formError, setFormError] = useState<string | undefined>();
	const [syncedAtMs, setSyncedAtMs] = useState(() => Date.now());

	const load = useCallback(async () => {
		const res = await window.miniBuddy.listSchedules();
		setDefaultTz(res.defaultTimezone);
		setItems(res.items);
		setSyncedAtMs(Date.now());
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useOverlayFocus({
		active: Boolean(selectedId) && !modalOpen,
		containerRef: drawerRef,
		onClose: () => setSelectedId(null),
		trapFocus: false,
		fallbackFocusRef: newBtnRef,
	});
	useOverlayFocus({
		active: modalOpen,
		containerRef: modalRef,
		onClose: () => setModalOpen(false),
		trapFocus: true,
		closeOnEscape: !saving,
		fallbackFocusRef: newBtnRef,
	});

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
	const selected = items.find((s) => s.id === selectedId) ?? null;

	const openCreate = (tpl?: (typeof QUICK_TEMPLATES)[number]) => {
		setEditing(null);
		setOwnerSessionId(activeSessionId);
		setName(tpl?.title ?? "");
		setMessage(tpl?.desc ?? "");
		setAction(tpl?.action ?? "notify");
		setPreset(tpl?.preset ?? "daily");
		setAfterMinutes(15);
		setAt("");
		setTimeOfDay(tpl?.timeOfDay ?? "09:00");
		setDayOfWeek(tpl?.dayOfWeek ?? 1);
		setCron("0 9 * * *");
		setFormError(undefined);
		setModalOpen(true);
	};

	const openEdit = (item: ScheduleItemView) => {
		setEditing(item);
		setOwnerSessionId(item.ownerSessionId);
		setName(item.name);
		setMessage(item.message);
		setAction(item.action);
		setFormError(undefined);
		if (item.kind === "once") {
			setPreset("once_at");
			setAt(item.atLocal ?? "");
		} else if (item.cronExpr) {
			const parts = item.cronExpr.trim().split(/\s+/);
			const [min, hour, dom, mon, dow] = parts;
			if (parts.length === 5 && dom === "*" && mon === "*" && /^\d+$/.test(min) && /^\d+$/.test(hour)) {
				setTimeOfDay(`${hour.padStart(2, "0")}:${min.padStart(2, "0")}`);
				if (dow === "*") setPreset("daily");
				else if (dow === "1-5") setPreset("weekdays");
				else if (/^[0-6]$/.test(dow)) {
					setPreset("weekly");
					setDayOfWeek(Number(dow));
				} else {
					setPreset("custom_cron");
					setCron(item.cronExpr);
				}
			} else {
				setPreset("custom_cron");
				setCron(item.cronExpr);
			}
		}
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

	const handleCancel = async (item: ScheduleItemView) => {
		setBusyId(item.id);
		setError(undefined);
		try {
			const res = await window.miniBuddy.cancelSchedule(item.ownerSessionId, item.id);
			if (!res.ok) setError(res.error ?? "删除日程失败");
			setConfirmCancelId(null);
			if (selectedId === item.id) setSelectedId(null);
			await load();
		} finally {
			setBusyId(null);
		}
	};

	const handleSubmit = async () => {
		setSaving(true);
		setFormError(undefined);
		try {
			const form: ScheduleFormInput = {
				name,
				message,
				action,
				preset,
				afterMinutes,
				at,
				timeOfDay,
				dayOfWeek,
				cron,
				timezone: editing?.timezone ?? defaultTz,
			};
			const res = editing
				? await window.miniBuddy.updateSchedule(editing.ownerSessionId, editing.id, editing.revision, form)
				: await window.miniBuddy.createSchedule(form, ownerSessionId);
			if (!res.ok) {
				setFormError(res.error ?? "保存日程失败");
				return;
			}
			setModalOpen(false);
			await load();
		} finally {
			setSaving(false);
		}
	};

	const renderCard = (s: ScheduleItemView) => {
		const isActive = s.state === "active";
		const isPaused = s.state === "paused";
		const isEnded = s.state === "completed" || s.state === "cancelled";
		const dotCls = isActive ? "is-accent" : isPaused ? "is-warn" : "is-muted";
		const hasFailedLatest = s.latestRun?.status === "failed";
		return (
			<article
				key={s.id}
				className={`mb-schedule-card${selectedId === s.id ? " is-selected" : ""}${isEnded ? " is-ended" : ""}`}
				data-testid={`schedule-card-${s.id}`}
			>
				<button type="button" className="mb-schedule-main" onClick={() => setSelectedId(s.id)}>
					<div className="mb-schedule-head">
						<span className={`mb-dot ${hasFailedLatest ? "is-danger" : dotCls}`} aria-hidden="true" />
						<span className="mb-schedule-title">{s.name}</span>
						<span className="mb-schedule-rule-pill">
							{s.kind === "once" ? <CalendarClock size={11} /> : <Repeat2 size={11} />}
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
		<div className="mb-page-scroll is-schedules-bg" data-testid="schedules-view">
			<div className="mb-sched-ambient" aria-hidden="true" />
			<div className="mb-page-container is-schedules">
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
							<RefreshCw size={13} />
							<span>已同步 {formatShortTime(syncedAtMs)}</span>
						</button>
						<button
							ref={newBtnRef}
							type="button"
							className="mb-btn is-primary is-pill"
							data-testid="btn-new-schedule"
							disabled={!configured}
							onClick={() => openCreate()}
						>
							<Plus size={15} />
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
							<X size={13} />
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
						onClick={() => setSelectedId(nextUpcoming.id)}
					>
						<span className="mb-dot is-accent" aria-hidden="true" />
						<span className="mb-upnext-label">下次运行</span>
						<span className="mb-upnext-time">
							{formatFriendlyScheduleTime(nextUpcoming.nextRunAtMs, nextUpcoming.nextRunAtLocal)} ·{" "}
							{formatCountdown(nextUpcoming.nextRunAtMs)}
						</span>
						<span className="mb-upnext-name">{nextUpcoming.name}</span>
						<ChevronRight size={14} className="mb-tone-muted" />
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
							<Search size={13.5} className="mb-tone-muted" />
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
					<div className="mb-sched-empty-surface">
						<BrandMark size={40} />
						<h2 className="mb-empty-title">连接模型后即可安排日程</h2>
						<p className="mb-empty-desc">先完成模型连接设置，再创建和管理定时提醒与检查计划。</p>
						<button type="button" className="mb-btn is-primary is-pill" onClick={onOpenSettings}>
							前往设置
						</button>
					</div>
				) : filtered.length === 0 ? (
					items.length === 0 ? (
						<div className="mb-sched-empty-surface">
							<div className="mb-sched-empty-hero">
								<BrandMark size={40} />
								<h2 className="mb-empty-title">还没有日程安排</h2>
								<p className="mb-empty-desc">
									把周期性汇报、提醒或资料核对交给 Mini Buddy，也可以直接从下方常用模板开始。
								</p>
								<button type="button" className="mb-btn is-primary is-pill" onClick={() => openCreate()}>
									<Plus size={14} />
									<span>新建日程</span>
								</button>
							</div>
							<div className="mb-sched-templates">
								<div className="mb-sched-templates-head">
									<Sparkles size={13} className="mb-tone-accent" />
									<span>快速开始</span>
								</div>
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
						<div className="mb-sched-empty-surface is-compact">
							<span className="mb-empty-circle">
								<CalendarClock size={18} />
							</span>
							<p className="mb-empty-desc">没有匹配的日程。</p>
							<button
								type="button"
								className="mb-btn is-sm is-pill"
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
										<div className="mb-sched-group-head is-active">
											<span className="mb-dot is-accent" aria-hidden="true" />
											<span>进行中</span>
											<span className="mb-sched-group-count">{runningVisible.length}</span>
											<span className="mb-sched-group-line" aria-hidden="true" />
										</div>
										<div className="mb-schedule-list">{runningVisible.map(renderCard)}</div>
									</div>
								)}
								{pausedVisible.length > 0 && (
									<div className="mb-sched-group">
										<div className="mb-sched-group-head is-paused">
											<span className="mb-dot is-warn" aria-hidden="true" />
											<span>已暂停</span>
											<span className="mb-sched-group-count">{pausedVisible.length}</span>
											<span className="mb-sched-group-line" aria-hidden="true" />
										</div>
										<div className="mb-schedule-list">{pausedVisible.map(renderCard)}</div>
									</div>
								)}
							</>
						) : (
							liveVisible.length > 0 && <div className="mb-schedule-list">{liveVisible.map(renderCard)}</div>
						)}
						{endedVisible.length > 0 && (
							<div className="mb-ended-section">
								<button
									type="button"
									className="mb-ended-toggle"
									aria-expanded={filter === "ended" || endedExpanded}
									onClick={() => setEndedExpanded((v) => !v)}
								>
									<span className="mb-dot is-muted" aria-hidden="true" />
									<span>已结束日程</span>
									<span className="mb-seg-count">{endedVisible.length}</span>
									<span className="mb-sched-group-line" aria-hidden="true" />
									{filter === "ended" || endedExpanded ? (
										<ChevronDown size={14} />
									) : (
										<ChevronRight size={14} />
									)}
								</button>
								{(filter === "ended" || endedExpanded) && (
									<div className="mb-schedule-list">{endedVisible.map(renderCard)}</div>
								)}
							</div>
						)}
					</div>
				)}
			</div>

			{selected && (
				<aside ref={drawerRef} tabIndex={-1} className="mb-task-drawer" aria-label="日程详情">
					<div className="mb-drawer-head">
						<div className="mb-drawer-head-text">
							<div className="mb-drawer-title">{selected.name}</div>
							<div className="mb-drawer-meta">
								<span>{describeScheduleTiming(selected)}</span>
								<span>· {selected.timezone}</span>
							</div>
						</div>
						<button
							type="button"
							className="mb-icon-btn"
							aria-label="关闭详情"
							onClick={() => setSelectedId(null)}
						>
							<X size={16} />
						</button>
					</div>
					<div className="mb-drawer-body">
						<div className="mb-drawer-section">
							<div className="mb-drawer-section-title">提醒或检查内容</div>
							<p className="mb-detail-copy">{selected.message}</p>
						</div>
						<div className="mb-drawer-section">
							<div className="mb-drawer-section-title">归属对话</div>
							<button
								type="button"
								className="mb-owner-link"
								onClick={() => {
									setSelectedId(null);
									onJumpToSession(selected.ownerSessionId);
								}}
							>
								<span>{selected.ownerTitle}</span>
								<ExternalLink size={13} />
							</button>
						</div>
						<div className="mb-drawer-section">
							<div className="mb-drawer-section-title">最近执行记录（{selected.recentRuns.length}）</div>
							{selected.recentRuns.length === 0 ? (
								<div className="mb-hint">暂无执行记录。</div>
							) : (
								<div className="mb-run-history">
									{selected.recentRuns.map((r) => (
										<div key={r.id} className="mb-run-row">
											<div className="mb-run-row-head">
												<span
													className={`mb-badge ${
														r.status === "failed"
															? "is-danger"
															: r.status === "delivered" || r.status === "notified"
																? "is-accent"
																: "is-neutral"
													}`}
												>
													{r.statusLabel}
												</span>
												<span className="mb-hint">{r.scheduledForLocal}</span>
											</div>
											{r.detail && <div className="mb-hint">{r.detail}</div>}
										</div>
									))}
								</div>
							)}
						</div>
					</div>
					{(selected.state === "active" || selected.state === "paused") && (
						<div className="mb-drawer-footer is-row">
							<button type="button" className="mb-btn" onClick={() => openEdit(selected)}>
								<Pencil size={13.5} />
								<span>编辑</span>
							</button>
							{confirmCancelId === selected.id ? (
								<div className="mb-confirm-inline">
									<button
										type="button"
										className="mb-btn is-danger"
										disabled={busyId === selected.id}
										onClick={() => void handleCancel(selected)}
									>
										确认删除
									</button>
									<button type="button" className="mb-btn" onClick={() => setConfirmCancelId(null)}>
										取消
									</button>
								</div>
							) : (
								<button
									type="button"
									className="mb-btn is-danger-outline"
									onClick={() => setConfirmCancelId(selected.id)}
								>
									<Trash2 size={13.5} />
									<span>取消日程</span>
								</button>
							)}
						</div>
					)}
				</aside>
			)}

			{modalOpen && (
				<div className="mb-modal-scrim">
					<button
						type="button"
						className="mb-modal-backdrop"
						aria-label="关闭日程窗口"
						tabIndex={-1}
						disabled={saving}
						onClick={() => setModalOpen(false)}
					/>
					<div
						ref={modalRef}
						tabIndex={-1}
						className="mb-form-modal"
						role="dialog"
						aria-modal="true"
						aria-label={editing ? "编辑日程" : "新建日程"}
					>
						<div className="mb-modal-head">
							<h2>{editing ? "编辑日程" : "新建日程"}</h2>
							<button
								type="button"
								className="mb-icon-btn"
								aria-label="关闭"
								onClick={() => setModalOpen(false)}
							>
								<X size={16} />
							</button>
						</div>
						<div className="mb-modal-body">
							<label className="mb-field">
								<span>名称</span>
								<input
									type="text"
									className="mb-input"
									placeholder="例如：工作日下班前核对"
									value={name}
									onChange={(e) => setName(e.target.value)}
								/>
							</label>
							<label className="mb-field">
								<span>内容或检查条件</span>
								<textarea
									rows={3}
									className="mb-textarea"
									placeholder="到期提醒你做什么，或让 Mini Buddy 检查什么"
									value={message}
									onChange={(e) => setMessage(e.target.value)}
								/>
							</label>
							<div className="mb-field-row">
								<label className="mb-field">
									<span>执行方式</span>
									<select
										className="mb-input"
										value={action}
										onChange={(e) => setAction(e.target.value === "run" ? "run" : "notify")}
									>
										<option value="notify">仅系统提醒</option>
										<option value="run">自动检查并汇报</option>
									</select>
								</label>
								{!editing && conversations.length > 0 && (
									<label className="mb-field">
										<span>归属对话</span>
										<select
											className="mb-input"
											value={ownerSessionId}
											onChange={(e) => setOwnerSessionId(e.target.value)}
										>
											{conversations.map((c) => (
												<option key={c.sessionId} value={c.sessionId}>
													{c.title}
												</option>
											))}
										</select>
									</label>
								)}
							</div>
							<div className="mb-field-row">
								<label className="mb-field">
									<span>触发频率</span>
									<select
										className="mb-input"
										value={preset}
										onChange={(e) => setPreset(e.target.value as ScheduleFormInput["preset"])}
									>
										{PRESET_OPTIONS.map((p) => (
											<option key={p.key} value={p.key}>
												{p.label}
											</option>
										))}
									</select>
								</label>
								{preset === "once_after" && (
									<label className="mb-field">
										<span>多少分钟后</span>
										<input
											type="number"
											min={1}
											max={10080}
											className="mb-input"
											value={afterMinutes}
											onChange={(e) => setAfterMinutes(Number(e.target.value))}
										/>
									</label>
								)}
								{preset === "once_at" && (
									<label className="mb-field">
										<span>本地时间</span>
										<input
											type="text"
											className="mb-input"
											placeholder="2027-01-02 09:30"
											value={at}
											onChange={(e) => setAt(e.target.value)}
										/>
									</label>
								)}
								{(preset === "daily" || preset === "weekdays" || preset === "weekly") && (
									<label className="mb-field">
										<span>时间（HH:MM）</span>
										<input
											type="time"
											className="mb-input"
											value={timeOfDay}
											onChange={(e) => setTimeOfDay(e.target.value)}
										/>
									</label>
								)}
								{preset === "custom_cron" && (
									<label className="mb-field">
										<span>Cron 表达式</span>
										<input
											type="text"
											className="mb-input"
											placeholder="0 9 * * 1-5"
											value={cron}
											onChange={(e) => setCron(e.target.value)}
										/>
									</label>
								)}
							</div>
							{preset === "weekly" && (
								<label className="mb-field">
									<span>星期几</span>
									<select
										className="mb-input"
										value={dayOfWeek}
										onChange={(e) => setDayOfWeek(Number(e.target.value))}
									>
										<option value={1}>周一</option>
										<option value={2}>周二</option>
										<option value={3}>周三</option>
										<option value={4}>周四</option>
										<option value={5}>周五</option>
										<option value={6}>周六</option>
										<option value={0}>周日</option>
									</select>
								</label>
							)}
							{formError && <div className="mb-alert-strip is-danger">{formError}</div>}
						</div>
						<div className="mb-modal-foot">
							<button type="button" className="mb-btn" disabled={saving} onClick={() => setModalOpen(false)}>
								取消
							</button>
							<button
								type="button"
								className="mb-btn is-primary"
								disabled={saving}
								onClick={() => void handleSubmit()}
							>
								{saving ? "保存中…" : editing ? "保存修改" : "创建日程"}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
