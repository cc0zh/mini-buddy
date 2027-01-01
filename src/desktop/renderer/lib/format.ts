import type { ScheduleItemView, WorkerBadgeStatus } from "../../shared/contracts.ts";

export const WORKER_STATUS_LABEL: Record<WorkerBadgeStatus, string> = {
	awaiting_approval: "待确认",
	awaiting_input: "待回答",
	running: "处理中",
	queued: "排队中",
	completed: "已完成",
	failed: "未完成",
	cancelled: "已停止",
	denied: "已拒绝",
	interrupted: "已中断",
};

export const TOOL_LABEL: Record<string, string> = {
	file_read: "读取文件",
	file_list: "查看目录",
	file_write: "新建文件",
	file_patch: "修改文件",
	calculate: "算术核对",
	shell: "执行本机命令",
	run_code: "隔离脚本聚合",
	web_search: "检索网页资料",
	web_fetch: "读取网页内容",
	skill_read: "读取参考方法",
	mcp__time_tools__convert_time: "时区换算",
	mcp__time_tools__compare_timezones: "工作时段重叠计算",
	mcp__time_tools__resolve_relative_date: "相对日期推算",
};

export const SKILL_LABEL: Record<string, string> = {
	"meeting-brief": "会议简报整理",
	"source-fact-check": "来源核查与修订",
	pdf: "PDF 文档读取与处理",
	docx: "Word (DOCX) 文档处理",
	xlsx: "Excel (XLSX) 表格处理",
	pptx: "PowerPoint (PPTX) 演示文稿处理",
};

export function resolveToolLabel(toolName: string, isError = false): string {
	const base = TOOL_LABEL[toolName];
	if (base) return isError ? `${base}失败` : base;
	if (toolName.startsWith("mcp__")) {
		const parts = toolName.split("__");
		const short = parts[parts.length - 1] ?? toolName;
		return isError ? `扩展工具失败 · ${short}` : `扩展工具 · ${short}`;
	}
	return isError ? `${toolName} 失败` : toolName;
}

export function formatActionTitle(toolName?: string): string {
	if (toolName === "file_patch") return "修改文件";
	if (toolName === "file_write") return "新建文件";
	if (toolName === "shell") return "执行本机命令";
	return "确认操作";
}

export function formatFileSize(bytes?: number): string {
	if (bytes === undefined || bytes < 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatShortTime(ts?: number): string {
	if (!ts) return "";
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

export function formatRelativeTime(ts?: number): string {
	if (!ts) return "";
	const diff = Date.now() - ts;
	if (diff < 60_000) return "刚刚";
	if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
	const d = new Date(ts);
	const now = new Date();
	if (d.toDateString() === now.toDateString()) return formatShortTime(ts);
	const mon = d.getMonth() + 1;
	const day = d.getDate();
	return `${mon}月${day}日`;
}

export function formatCountdown(targetMs?: number, nowMs = Date.now()): string {
	if (!targetMs) return "";
	const diff = targetMs - nowMs;
	if (diff <= 0) return "即将执行";
	const mins = Math.ceil(diff / 60_000);
	if (mins < 60) return `${mins} 分钟后`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
	const days = Math.floor(hours / 24);
	return `${days} 天后`;
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function describeScheduleTiming(s: ScheduleItemView): string {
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

export function cleanPlainSummary(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s*>\s?/gm, "")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

export function basenameOf(p: string): string {
	const parts = p.split(/[\\/]/);
	return parts[parts.length - 1] || p;
}

export function dirnameOf(p: string): string {
	const norm = p.replace(/\\/g, "/");
	const idx = norm.lastIndexOf("/");
	return idx > 0 ? norm.slice(0, idx) : "";
}

export function formatFriendlyScheduleTime(targetMs?: number, fallback?: string, nowMs = Date.now()): string {
	if (typeof targetMs !== "number" || !Number.isFinite(targetMs)) {
		return fallback ? fallback.replace(/:\d{2}(?=\s|$)/, "") : "—";
	}
	const d = new Date(targetMs);
	const now = new Date(nowMs);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);
	if (dayDiff === 0) return `今天 ${hh}:${mm}`;
	if (dayDiff === 1) return `明天 ${hh}:${mm}`;
	if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
	return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

/** Hide redundant owner conversation title when it duplicates or closely overlaps the worker task title. */
export function shouldShowOwnerTitle(workerTitle: string, ownerTitle: string): boolean {
	const w = workerTitle.trim().toLowerCase().replace(/\s+/g, "");
	const o = ownerTitle.trim().toLowerCase().replace(/\s+/g, "");
	if (!o || o === "新对话" || w === o) return false;
	if (w.includes(o) || o.includes(w)) return false;
	// Check high bigram overlap (e.g., "双目录会议简报整理" vs "双目录整理简报")
	if (o.length >= 4 && w.length >= 4) {
		const oSet = new Set<string>();
		for (let i = 0; i < o.length - 1; i++) oSet.add(o.slice(i, i + 2));
		let shared = 0;
		for (let i = 0; i < w.length - 1; i++) {
			if (oSet.has(w.slice(i, i + 2))) shared++;
		}
		if (shared / Math.max(1, oSet.size) >= 0.5) return false;
	}
	return true;
}
