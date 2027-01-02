import type { ToolBindingEntry } from "../runtime/index.ts";
import type { SkillEntry } from "../tools/index.ts";

export const WORKER_TOOL_GROUPS = [
	"files_read",
	"files_write",
	"calculate",
	"web",
	"shell",
	"code",
	"skills",
	"subagent",
	"mcp",
] as const;

export type WorkerToolGroup = (typeof WORKER_TOOL_GROUPS)[number];

const WORKER_TOOL_GROUP_SET = new Set<string>(WORKER_TOOL_GROUPS);

export interface WorkerToolScope {
	/** Explicit tool groups requested for this Worker. When omitted, all host-authorized tools remain available. */
	toolGroups?: readonly WorkerToolGroup[];
	/** Explicit skill names requested for this Worker. When omitted, all loaded skills remain available. */
	skills?: readonly string[];
}

const TOOL_NAME_TO_GROUP: Record<string, WorkerToolGroup> = {
	file_list: "files_read",
	glob: "files_read",
	grep: "files_read",
	file_read: "files_read",
	file_write: "files_write",
	file_patch: "files_write",
	calculate: "calculate",
	web_search: "web",
	web_fetch: "web",
	shell: "shell",
	run_code: "code",
	skill_read: "skills",
	subagent: "subagent",
};

export function isWorkerToolGroup(value: string): value is WorkerToolGroup {
	return WORKER_TOOL_GROUP_SET.has(value);
}

/**
 * Normalize an explicit Worker tool/skill scope requested by the Secretary.
 * If `files_write` is requested, `files_read` is automatically included so `file_patch`
 * can verify file versions before patching.
 */
export function resolveWorkerToolScope(input?: {
	toolGroups?: readonly string[];
	skills?: readonly string[];
}): WorkerToolScope | undefined {
	if (!input) return undefined;
	const rawGroups = (input.toolGroups ?? [])
		.map((g) => g.trim().toLowerCase())
		.filter((g): g is WorkerToolGroup => isWorkerToolGroup(g));
	const rawSkills = (input.skills ?? []).map((s) => s.trim()).filter(Boolean);
	if (rawGroups.length === 0 && rawSkills.length === 0) return undefined;

	const groupSet = new Set<WorkerToolGroup>(rawGroups);
	if (groupSet.has("files_write")) {
		groupSet.add("files_read");
	}
	if (rawSkills.length > 0 && groupSet.size > 0) {
		groupSet.add("skills");
	}
	return {
		...(groupSet.size > 0 ? { toolGroups: Array.from(groupSet) } : {}),
		...(rawSkills.length > 0 ? { skills: Array.from(new Set(rawSkills)) } : {}),
	};
}

export function getToolBindingName(entry: ToolBindingEntry): string {
	return typeof entry === "object" && entry !== null && "tool" in entry ? entry.tool.name : entry.name;
}

export function getToolGroupForName(toolName: string): WorkerToolGroup {
	return TOOL_NAME_TO_GROUP[toolName] ?? "mcp";
}

export function isGroupAllowedByScope(group: WorkerToolGroup, scope?: WorkerToolScope): boolean {
	if (!scope?.toolGroups || scope.toolGroups.length === 0) return true;
	return scope.toolGroups.includes(group);
}

export function filterWorkerToolsByScope(
	tools: readonly ToolBindingEntry[],
	scope?: WorkerToolScope,
): ToolBindingEntry[] {
	if (!scope?.toolGroups || scope.toolGroups.length === 0) return tools.slice();
	const allowed = new Set(scope.toolGroups);
	return tools.filter((entry) => allowed.has(getToolGroupForName(getToolBindingName(entry))));
}

export function filterSkillsByScope(skills: readonly SkillEntry[], scope?: WorkerToolScope): SkillEntry[] {
	if (!scope) return skills.slice();
	if (scope.toolGroups && scope.toolGroups.length > 0 && !scope.toolGroups.includes("skills")) {
		return [];
	}
	if (!scope.skills || scope.skills.length === 0) return skills.slice();
	const wanted = new Set(scope.skills.map((s) => s.toLowerCase()));
	return skills.filter((s) => wanted.has(s.name.toLowerCase()));
}
