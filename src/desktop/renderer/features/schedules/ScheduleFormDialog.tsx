import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { type RefObject, useEffect, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import type { ConversationSummaryView, ScheduleFormInput, ScheduleItemView } from "../../../shared/contracts.ts";
import { AppIcon } from "../../ui/Icon.tsx";

export interface ScheduleTemplate {
	id: string;
	title: string;
	ruleBadge: string;
	desc: string;
	preset: ScheduleFormInput["preset"];
	timeOfDay: string;
	dayOfWeek?: number;
	action: "notify" | "run";
}

const PRESET_OPTIONS: Array<{ key: ScheduleFormInput["preset"]; label: string }> = [
	{ key: "once_after", label: "几分钟后一次" },
	{ key: "once_at", label: "指定时间一次" },
	{ key: "daily", label: "每天" },
	{ key: "weekdays", label: "工作日" },
	{ key: "weekly", label: "每周" },
	{ key: "hourly", label: "每小时" },
	{ key: "custom_cron", label: "高级表达式" },
];

const SELECT_CLASS =
	"h-8 w-full min-w-0 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border-strong bg-card px-[9px] py-1.5 text-[length:var(--ui-px)] text-foreground outline-none transition-colors focus-visible:border-control focus-visible:ring-2 focus-visible:ring-ring/25 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50";

const FIELD_CLASS = "flex min-w-0 flex-1 flex-col gap-[5px]";
const LABEL_TEXT_CLASS = "text-[calc(var(--ui-px)-1px)] font-medium text-[var(--text-secondary)]";

interface ScheduleFormDialogProps {
	open: boolean;
	editing: ScheduleItemView | null;
	template?: ScheduleTemplate | null;
	activeSessionId: string;
	conversations: ConversationSummaryView[];
	defaultTz: string;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onSaved: () => Promise<void>;
}

export function ScheduleFormDialog({
	open,
	editing,
	template,
	activeSessionId,
	conversations,
	defaultTz,
	fallbackFocusRef,
	onClose,
	onSaved,
}: ScheduleFormDialogProps) {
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

	useEffect(() => {
		if (!open) return;
		setFormError(undefined);
		if (editing) {
			setOwnerSessionId(editing.ownerSessionId);
			setName(editing.name);
			setMessage(editing.message);
			setAction(editing.action);
			if (editing.kind === "once") {
				setPreset("once_at");
				setAt(editing.atLocal ?? "");
			} else if (editing.cronExpr) {
				const parts = editing.cronExpr.trim().split(/\s+/);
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
						setCron(editing.cronExpr);
					}
				} else {
					setPreset("custom_cron");
					setCron(editing.cronExpr);
				}
			}
		} else {
			setOwnerSessionId(activeSessionId);
			setName(template?.title ?? "");
			setMessage(template?.desc ?? "");
			setAction(template?.action ?? "notify");
			setPreset(template?.preset ?? "daily");
			setAfterMinutes(15);
			setAt("");
			setTimeOfDay(template?.timeOfDay ?? "09:00");
			setDayOfWeek(template?.dayOfWeek ?? 1);
			setCron("0 9 * * *");
		}
	}, [open, editing, template, activeSessionId]);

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
			onClose();
			await onSaved();
		} finally {
			setSaving(false);
		}
	};

	const title = editing ? "编辑日程" : "新建日程";

	return (
		<Dialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (!nextOpen && !saving) onClose();
			}}
		>
			<DialogContent
				showCloseButton={false}
				finalFocus={fallbackFocusRef}
				aria-label={title}
				className="k-form-modal flex max-h-[calc(100vh-96px)] w-full max-w-[500px] flex-col gap-0 overflow-hidden rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border-strong bg-card p-0 shadow-[var(--shadow-popover)] sm:max-w-[500px]"
			>
				<DialogHeader className="flex flex-row items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border px-3.5 py-3">
					<DialogTitle className="m-0 text-[calc(var(--ui-px)+2px)] font-semibold text-[var(--text-strong)]">
						{title}
					</DialogTitle>
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						aria-label="关闭"
						disabled={saving}
						onClick={onClose}
					>
						<AppIcon icon={Cancel01Icon} size={15} />
					</Button>
				</DialogHeader>
				<div className="flex min-h-0 flex-1 flex-col gap-[11px] overflow-y-auto p-3.5">
					<label htmlFor="schedule-form-name" className={FIELD_CLASS}>
						<span className={LABEL_TEXT_CLASS}>名称</span>
						<Input
							id="schedule-form-name"
							type="text"
							placeholder="例如：工作日下班前核对"
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</label>
					<label htmlFor="schedule-form-message" className={FIELD_CLASS}>
						<span className={LABEL_TEXT_CLASS}>内容或检查条件</span>
						<Textarea
							id="schedule-form-message"
							rows={3}
							placeholder="到期提醒你做什么，或让 Mini Buddy 检查什么"
							value={message}
							onChange={(e) => setMessage(e.target.value)}
						/>
					</label>
					<div className="grid grid-cols-2 gap-2.5">
						<label className={FIELD_CLASS}>
							<span className={LABEL_TEXT_CLASS}>执行方式</span>
							<select
								className={SELECT_CLASS}
								value={action}
								onChange={(e) => setAction(e.target.value === "run" ? "run" : "notify")}
							>
								<option value="notify">仅系统提醒</option>
								<option value="run">自动检查并汇报</option>
							</select>
						</label>
						{!editing && conversations.length > 0 && (
							<label className={FIELD_CLASS}>
								<span className={LABEL_TEXT_CLASS}>归属对话</span>
								<select
									className={SELECT_CLASS}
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
					<div className="grid grid-cols-2 gap-2.5">
						<label className={FIELD_CLASS}>
							<span className={LABEL_TEXT_CLASS}>触发频率</span>
							<select
								className={SELECT_CLASS}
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
							<label htmlFor="schedule-form-after-minutes" className={FIELD_CLASS}>
								<span className={LABEL_TEXT_CLASS}>多少分钟后</span>
								<Input
									id="schedule-form-after-minutes"
									type="number"
									min={1}
									max={10080}
									value={afterMinutes}
									onChange={(e) => setAfterMinutes(Number(e.target.value))}
								/>
							</label>
						)}
						{preset === "once_at" && (
							<label htmlFor="schedule-form-once-at" className={FIELD_CLASS}>
								<span className={LABEL_TEXT_CLASS}>本地时间</span>
								<Input
									id="schedule-form-once-at"
									type="text"
									placeholder="2027-01-02 09:30"
									value={at}
									onChange={(e) => setAt(e.target.value)}
								/>
							</label>
						)}
						{(preset === "daily" || preset === "weekdays" || preset === "weekly") && (
							<label htmlFor="schedule-form-time" className={FIELD_CLASS}>
								<span className={LABEL_TEXT_CLASS}>时间（HH:MM）</span>
								<Input
									id="schedule-form-time"
									type="time"
									value={timeOfDay}
									onChange={(e) => setTimeOfDay(e.target.value)}
								/>
							</label>
						)}
						{preset === "custom_cron" && (
							<label htmlFor="schedule-form-cron" className={FIELD_CLASS}>
								<span className={LABEL_TEXT_CLASS}>Cron 表达式</span>
								<Input
									id="schedule-form-cron"
									type="text"
									placeholder="0 9 * * 1-5"
									value={cron}
									onChange={(e) => setCron(e.target.value)}
								/>
							</label>
						)}
					</div>
					{preset === "weekly" && (
						<label className={FIELD_CLASS}>
							<span className={LABEL_TEXT_CLASS}>星期几</span>
							<select
								className={SELECT_CLASS}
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
					{formError && (
						<div className="flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-destructive/25 bg-danger-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-destructive">
							{formError}
						</div>
					)}
				</div>
				<DialogFooter className="flex flex-row items-center justify-end gap-2 border-t-[length:var(--border-width)] border-border bg-secondary px-3.5 py-2.5">
					<Button variant="outline" disabled={saving} onClick={onClose}>
						取消
					</Button>
					<Button variant="default" disabled={saving} onClick={() => void handleSubmit()}>
						{saving ? "保存中…" : editing ? "保存修改" : "创建日程"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
