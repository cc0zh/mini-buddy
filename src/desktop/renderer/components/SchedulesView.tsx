import { Clock, ExternalLink, Pause, Pencil, Play, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ScheduleFormInput, ScheduleItemView } from "../../shared/contracts.ts";

interface SchedulesViewProps {
	activeSessionId: string;
	configured: boolean;
	onJumpToSession: (sessionId: string) => void;
	onOpenSettings: () => void;
}

type FilterKey = "all" | "active" | "paused" | "ended";

const PRESET_LABELS: Array<{ key: ScheduleFormInput["preset"]; label: string }> = [
	{ key: "once_after", label: "几分钟后一次" },
	{ key: "once_at", label: "指定时间一次" },
	{ key: "daily", label: "每天" },
	{ key: "weekdays", label: "工作日" },
	{ key: "weekly", label: "每周" },
	{ key: "hourly", label: "每小时" },
	{ key: "custom_cron", label: "高级表达式" },
];

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function describeTiming(s: ScheduleItemView): string {
	if (s.kind === "once") {
		return s.atLocal ? `一次 · ${s.atLocal}` : "一次性";
	}
	if (!s.cronExpr) return "周期执行";
	const parts = s.cronExpr.trim().split(/\s+/);
	if (parts.length === 5) {
		const [min, hour, dom, mon, dow] = parts;
		const pad = (v: string) => v.padStart(2, "0");
		if (dom === "*" && mon === "*" && dow === "*" && /^\d+$/.test(min) && hour === "*") {
			return `每小时第 ${min} 分`;
		}
		if (dom === "*" && mon === "*" && dow === "*" && /^\d+$/.test(min) && /^\d+$/.test(hour)) {
			return `每天 ${pad(hour)}:${pad(min)}`;
		}
		if (dom === "*" && mon === "*" && dow === "1-5" && /^\d+$/.test(min) && /^\d+$/.test(hour)) {
			return `工作日 ${pad(hour)}:${pad(min)}`;
		}
		if (dom === "*" && mon === "*" && /^[0-6]$/.test(dow) && /^\d+$/.test(min) && /^\d+$/.test(hour)) {
			return `每${WEEKDAYS[Number(dow)]} ${pad(hour)}:${pad(min)}`;
		}
	}
	return `周期 · ${s.cronExpr}`;
}

export function SchedulesView({ activeSessionId, configured, onJumpToSession, onOpenSettings }: SchedulesViewProps) {
	const [items, setItems] = useState<ScheduleItemView[]>([]);
	const [defaultTz, setDefaultTz] = useState("Asia/Shanghai");
	const [filter, setFilter] = useState<FilterKey>("all");
	const [error, setError] = useState<string | undefined>();
	const [modalOpen, setModalOpen] = useState(false);
	const [editing, setEditing] = useState<ScheduleItemView | null>(null);
	const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);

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

	const load = useCallback(async () => {
		const res = await window.miniBuddy.listSchedules();
		setDefaultTz(res.defaultTimezone);
		setItems(res.items);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		if (!modalOpen) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !saving) setModalOpen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [modalOpen, saving]);

	const openCreate = () => {
		setEditing(null);
		setName("");
		setMessage("");
		setAction("notify");
		setPreset("daily");
		setAfterMinutes(15);
		setAt("");
		setTimeOfDay("09:00");
		setDayOfWeek(1);
		setCron("0 9 * * *");
		setError(undefined);
		setModalOpen(true);
	};

	const openEdit = (item: ScheduleItemView) => {
		setEditing(item);
		setName(item.name);
		setMessage(item.message);
		setAction(item.action);
		setError(undefined);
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

	const handleSubmit = async () => {
		if (!name.trim() || !message.trim()) {
			setError("请填写名称和提醒/检查内容。");
			return;
		}
		setSaving(true);
		setError(undefined);
		try {
			const form: ScheduleFormInput = {
				name: name.trim(),
				message: message.trim(),
				action,
				preset,
				afterMinutes,
				at,
				timeOfDay,
				dayOfWeek,
				cron,
				timezone: defaultTz,
			};
			const res = editing
				? await window.miniBuddy.updateSchedule(editing.ownerSessionId, editing.id, editing.revision, form)
				: await window.miniBuddy.createSchedule(form, activeSessionId);
			if (!res.ok) {
				setError(res.error ?? "保存失败");
				return;
			}
			setModalOpen(false);
			await load();
		} finally {
			setSaving(false);
		}
	};

	const toggleEnabled = async (item: ScheduleItemView) => {
		setError(undefined);
		const res = await window.miniBuddy.updateSchedule(item.ownerSessionId, item.id, item.revision, {
			enabled: !item.enabled,
		});
		if (!res.ok) setError(res.error ?? "操作失败");
		await load();
	};

	const handleCancel = async (item: ScheduleItemView) => {
		setError(undefined);
		const res = await window.miniBuddy.cancelSchedule(item.ownerSessionId, item.id);
		if (!res.ok) setError(res.error ?? "取消失败");
		setConfirmCancelId(null);
		await load();
	};

	const filtered = items.filter((s) => {
		if (filter === "active") return s.state === "active" && s.enabled;
		if (filter === "paused") return s.state === "paused" || (s.state === "active" && !s.enabled);
		if (filter === "ended") return s.state === "completed" || s.state === "cancelled";
		return true;
	});

	if (!configured) {
		return (
			<div className="empty-state-wrap">
				<div className="empty-state">
					<h1 className="empty-title">定时委托</h1>
					<p className="empty-desc">先连接模型后，即可在这里创建提醒或周期跟进任务。</p>
					<button type="button" className="btn btn-primary" onClick={onOpenSettings}>
						连接模型
					</button>
				</div>
			</div>
		);
	}

	return (
		<div className="mgmt-pane">
			<div className="mgmt-toolbar">
				<div className="mgmt-tabs">
					{(
						[
							["all", "全部"],
							["active", "已启用"],
							["paused", "已暂停"],
							["ended", "已结束"],
						] as const
					).map(([k, label]) => (
						<button
							key={k}
							type="button"
							className={`panel-tab${filter === k ? " active" : ""}`}
							onClick={() => setFilter(k)}
						>
							{label}
						</button>
					))}
				</div>
				<button type="button" className="btn btn-primary" onClick={openCreate}>
					<Plus size={14} />
					<span>新建委托</span>
				</button>
			</div>

			{error && (
				<div className="error-banner" style={{ maxWidth: 820, margin: "10px auto 0" }}>
					<span>{error}</span>
					<button
						type="button"
						className="icon-btn"
						style={{ width: 22, height: 22 }}
						onClick={() => setError(undefined)}
					>
						<X size={13} />
					</button>
				</div>
			)}

			<div className="mgmt-scroll">
				<div className="mgmt-column">
					{filtered.length === 0 ? (
						<div className="mgmt-empty">
							<Clock size={22} style={{ color: "var(--text-muted)", marginBottom: 8 }} />
							<div style={{ fontWeight: 500, marginBottom: 4 }}>暂无符合条件的定时委托</div>
							<div className="field-hint">可以创建一次性提醒，或让助手定期检查文件并在有变化时再通知你。</div>
						</div>
					) : (
						filtered.map((s) => (
							<div key={s.id} className="card mgmt-card" data-testid={`schedule-card-${s.id}`}>
								<div className="mgmt-card-head">
									<div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
										<span
											className={`pill${
												s.isRunning
													? " blue"
													: s.state === "active" && s.enabled
														? " green"
														: s.state === "paused" || (s.state === "active" && !s.enabled)
															? " amber"
															: ""
											}`}
										>
											{s.isRunning
												? "执行中"
												: s.state === "active" && s.enabled
													? "已启用"
													: s.state === "paused" || (s.state === "active" && !s.enabled)
														? "已暂停"
														: s.state === "completed"
															? "已完成"
															: "已取消"}
										</span>
										<span className="pill">{s.action === "run" ? "执行检查" : "直接提醒"}</span>
										<strong className="mgmt-card-title" title={s.name}>
											{s.name}
										</strong>
									</div>
									<button
										type="button"
										className="text-toggle-btn"
										onClick={() => onJumpToSession(s.ownerSessionId)}
										title={`回到对话：${s.ownerTitle}`}
									>
										<ExternalLink size={12} />
										<span>回到对话</span>
									</button>
								</div>

								<div className="mgmt-card-body">{s.message}</div>

								<div className="mgmt-card-meta">
									<span>{describeTiming(s)}</span>
									{s.nextRunAtLocal && s.state === "active" && (
										<span>
											· 下次：{s.nextRunAtLocal}（{s.timezone}）
										</span>
									)}
									{s.latestRun && (
										<span
											className={
												s.latestRun.status === "failed" || s.latestRun.status === "uncertain"
													? "meta-warn"
													: ""
											}
										>
											· 最近：{s.latestRun.statusLabel}
										</span>
									)}
								</div>

								{(s.state === "active" || s.state === "paused") && (
									<div className="mgmt-card-actions">
										<button type="button" className="btn btn-sm" onClick={() => void toggleEnabled(s)}>
											{s.enabled ? <Pause size={13} /> : <Play size={13} />}
											<span>{s.enabled ? "暂停" : "恢复"}</span>
										</button>
										<button type="button" className="btn btn-sm" onClick={() => openEdit(s)}>
											<Pencil size={13} />
											<span>修改</span>
										</button>
										{confirmCancelId === s.id ? (
											<>
												<button
													type="button"
													className="btn btn-sm btn-danger"
													onClick={() => void handleCancel(s)}
												>
													确认取消
												</button>
												<button
													type="button"
													className="btn btn-sm"
													onClick={() => setConfirmCancelId(null)}
												>
													暂不
												</button>
											</>
										) : (
											<button
												type="button"
												className="btn btn-sm btn-danger"
												onClick={() => setConfirmCancelId(s.id)}
											>
												<Trash2 size={13} />
												<span>取消</span>
											</button>
										)}
									</div>
								)}
							</div>
						))
					)}
				</div>
			</div>

			{modalOpen && (
				<div
					className="modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label={editing ? "修改定时委托" : "新建定时委托"}
				>
					<div className="modal-card">
						<div className="modal-header">
							<span>{editing ? "修改定时委托" : "新建定时委托"}</span>
							<button type="button" className="icon-btn" onClick={() => setModalOpen(false)} aria-label="关闭">
								<X size={16} />
							</button>
						</div>
						<div className="modal-body">
							{error && (
								<div className="error-banner" style={{ margin: 0 }}>
									{error}
								</div>
							)}
							<div className="field">
								<label htmlFor="sch-name">名称</label>
								<input
									id="sch-name"
									type="text"
									placeholder="例如：周五下午评审提醒"
									value={name}
									onChange={(e) => setName(e.target.value)}
								/>
							</div>
							<div className="field-row">
								<div className="field">
									<label htmlFor="sch-action">方式</label>
									<select
										id="sch-action"
										value={action}
										onChange={(e) => setAction(e.target.value as "notify" | "run")}
									>
										<option value="notify">仅提醒我（到点原样提醒，不调用模型）</option>
										<option value="run">执行检查（会调用模型和工具；有变化或异常才通知）</option>
									</select>
								</div>
								<div className="field">
									<label htmlFor="sch-preset">时间规则</label>
									<select
										id="sch-preset"
										value={preset}
										onChange={(e) => setPreset(e.target.value as ScheduleFormInput["preset"])}
									>
										{PRESET_LABELS.map((p) => (
											<option key={p.key} value={p.key}>
												{p.label}
											</option>
										))}
									</select>
								</div>
							</div>

							{preset === "once_after" && (
								<div className="field">
									<label htmlFor="sch-after">多少分钟后</label>
									<input
										id="sch-after"
										type="number"
										min={1}
										max={10080}
										value={afterMinutes}
										onChange={(e) => setAfterMinutes(Number(e.target.value) || 1)}
									/>
								</div>
							)}
							{preset === "once_at" && (
								<div className="field">
									<label htmlFor="sch-at">指定日期与时间（{defaultTz}）</label>
									<input
										id="sch-at"
										type="text"
										placeholder="2026-12-30 14:30"
										value={at}
										onChange={(e) => setAt(e.target.value)}
									/>
								</div>
							)}
							{(preset === "daily" || preset === "weekdays" || preset === "weekly" || preset === "hourly") && (
								<div className="field-row">
									<div className="field">
										<label htmlFor="sch-time">
											{preset === "hourly" ? "每小时触发时间（取分钟）" : "时间（24 小时制）"}
										</label>
										<input
											id="sch-time"
											type="time"
											value={timeOfDay}
											onChange={(e) => setTimeOfDay(e.target.value)}
										/>
									</div>
									{preset === "weekly" && (
										<div className="field">
											<label htmlFor="sch-dow">星期</label>
											<select
												id="sch-dow"
												value={dayOfWeek}
												onChange={(e) => setDayOfWeek(Number(e.target.value))}
											>
												{WEEKDAYS.map((label, idx) => (
													<option key={label} value={idx}>
														{label}
													</option>
												))}
											</select>
										</div>
									)}
								</div>
							)}
							{preset === "custom_cron" && (
								<div className="field">
									<label htmlFor="sch-cron">5 段 Cron 表达式（分 时 日 月 周）</label>
									<input id="sch-cron" type="text" value={cron} onChange={(e) => setCron(e.target.value)} />
								</div>
							)}

							<div className="field">
								<label htmlFor="sch-msg">{action === "run" ? "检查任务与通知条件" : "提醒内容"}</label>
								<textarea
									id="sch-msg"
									className="modal-textarea"
									rows={3}
									placeholder={
										action === "run"
											? "例如：检查周报目录是否有更新；有变化或出错时提醒我，无变化保持安静"
											: "例如：准备周会材料并确认评审日程"
									}
									value={message}
									onChange={(e) => setMessage(e.target.value)}
								/>
							</div>
							<div className="field-hint">
								{action === "run"
									? "到点后会启动助手核对材料；无变化保持安静，有变化、需确认或异常时再提醒你。"
									: "到点后直接弹出上面的文字提醒，不会调用模型或修改文件。"}{" "}
								时区：{defaultTz}。关闭窗口后仍会继续工作；彻底退出或电脑休眠期间无法准时提醒。
							</div>
						</div>
						<div className="modal-footer">
							<button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>
								取消
							</button>
							<button
								type="button"
								className="btn btn-primary"
								onClick={() => void handleSubmit()}
								disabled={saving}
							>
								{saving ? "保存中…" : editing ? "保存修改" : "创建"}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
