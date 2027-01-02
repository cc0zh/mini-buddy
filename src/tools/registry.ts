/**
 * Single declarative metadata registry for all built-in tools.
 * Pure TypeScript with zero Node.js dependencies so both main/runtime and desktop renderer can import it.
 */
export interface BuiltinToolMeta {
	readonly name: string;
	readonly labelZh: string;
	readonly reserved: boolean;
	readonly subagentAllowed: boolean;
	readonly runCodeAllowed: boolean;
	readonly foldEligible: boolean;
}

export const BUILTIN_TOOL_REGISTRY: readonly BuiltinToolMeta[] = Object.freeze([
	{
		name: "file_list",
		labelZh: "查看目录",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "glob",
		labelZh: "按路径匹配文件",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "grep",
		labelZh: "搜索文件内容",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "file_read",
		labelZh: "读取文件",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "file_write",
		labelZh: "新建文件",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "file_patch",
		labelZh: "修改文件",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "file_checkpoint_restore",
		labelZh: "撤销文件修改",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "git_status",
		labelZh: "查看 Git 状态",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "git_diff",
		labelZh: "查看 Git 变更",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: false,
		foldEligible: true,
	},
	{
		name: "git_log",
		labelZh: "查看 Git 提交记录",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: false,
		foldEligible: true,
	},
	{
		name: "calculate",
		labelZh: "算术核对",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: false,
	},
	{
		name: "shell",
		labelZh: "执行本机命令",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "run_code",
		labelZh: "隔离脚本聚合",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "subagent",
		labelZh: "内部子代理调查",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "web_search",
		labelZh: "检索网页资料",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "web_fetch",
		labelZh: "读取网页内容",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "browser",
		labelZh: "浏览网页",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "skill_read",
		labelZh: "读取参考方法",
		reserved: true,
		subagentAllowed: true,
		runCodeAllowed: true,
		foldEligible: true,
	},
	{
		name: "ask_user",
		labelZh: "向用户提问",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: false,
	},
	{
		name: "history_read",
		labelZh: "回溯历史记录",
		reserved: true,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: true,
	},
	{
		name: "session_read",
		labelZh: "查看委托详情",
		reserved: false,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: true,
	},
	{
		name: "session_list",
		labelZh: "查看委托列表",
		reserved: false,
		subagentAllowed: false,
		runCodeAllowed: false,
		foldEligible: true,
	},
]);

export function getReservedBuiltinToolNames(): readonly string[] {
	return BUILTIN_TOOL_REGISTRY.filter((t) => t.reserved).map((t) => t.name);
}

export function getSubagentAllowedToolNames(): ReadonlySet<string> {
	return new Set(BUILTIN_TOOL_REGISTRY.filter((t) => t.subagentAllowed).map((t) => t.name));
}

export function getRunCodeAllowedToolNames(): ReadonlySet<string> {
	return new Set(BUILTIN_TOOL_REGISTRY.filter((t) => t.runCodeAllowed).map((t) => t.name));
}

export function getFoldEligibleToolNames(): readonly string[] {
	return BUILTIN_TOOL_REGISTRY.filter((t) => t.foldEligible).map((t) => t.name);
}

export function getBuiltinToolLabels(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of BUILTIN_TOOL_REGISTRY) {
		out[entry.name] = entry.labelZh;
	}
	return out;
}
