export type SlashCommandId = "new" | "compact" | "mode" | "stop" | "undo" | "git" | "settings" | "browser" | "clear";

export interface SlashCommandItem {
	id: SlashCommandId;
	command: `/${SlashCommandId}`;
	label: string;
	description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandItem[] = [
	{ id: "new", command: "/new", label: "新建对话", description: "创建一个新的对话线程" },
	{ id: "compact", command: "/compact", label: "压缩上下文", description: "整理并压缩当前会话上下文" },
	{
		id: "mode",
		command: "/mode",
		label: "切换审批模式",
		description: "在 Ask（逐次确认）与 Auto-Edit（自动改文）间切换",
	},
	{ id: "stop", command: "/stop", label: "停止运行", description: "停止当前回复或正在运行的后台任务" },
	{ id: "undo", command: "/undo", label: "撤销上次修改", description: "恢复最近一次文件检查点修改" },
	{ id: "git", command: "/git", label: "检查 Git 改动", description: "插入查看 git status 与 diff 的快捷提示" },
	{ id: "settings", command: "/settings", label: "打开设置", description: "配置模型、目录与外观偏好" },
	{ id: "browser", command: "/browser", label: "内置浏览器", description: "在侧边栏打开网页预览" },
	{ id: "clear", command: "/clear", label: "清空输入", description: "清除当前输入框草稿" },
];

export const GIT_QUICK_PROMPT = "检查当前工作区的 git status 和 git diff，总结改动并指出潜在风险。";

export function matchSlashCommands(draft: string): SlashCommandItem[] {
	if (!draft.startsWith("/") || /\s/.test(draft)) return [];
	const q = draft.slice(1).toLowerCase();
	if (!q) return [...SLASH_COMMANDS];
	return SLASH_COMMANDS.filter(
		(item) => item.id.includes(q) || item.command.includes(q) || item.label.toLowerCase().includes(q),
	);
}

function scoreAtFileCandidate(candidate: string, query: string, isRecent: boolean): number {
	const recentBonus = isRecent ? 1 : 0;
	if (!query) return 100 + recentBonus;
	const target = candidate.toLowerCase();
	const q = query.toLowerCase();
	const lastSlash = Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"));
	const base = lastSlash >= 0 ? target.slice(lastSlash + 1) : target;

	// Tier 1: exact basename match
	if (base === q) return 1000 + recentBonus;
	// Tier 2: basename prefix match
	if (base.startsWith(q)) return 800 + recentBonus - Math.min(base.length, 200) * 0.001;
	// Tier 3: basename substring match
	if (base.includes(q)) return 600 + recentBonus - Math.min(base.length, 200) * 0.001;
	// Tier 4: full path substring match
	if (target.includes(q)) return 400 + recentBonus - Math.min(target.length, 500) * 0.0005;
	// Tier 5: fuzzy subsequence match
	let qi = 0;
	for (let i = 0; i < target.length && qi < q.length; i += 1) {
		if (target[i] === q[qi]) qi += 1;
	}
	if (qi === q.length) return 200 + recentBonus - Math.min(target.length, 500) * 0.0005;
	return -1;
}

export interface AtFileMatchResult {
	tokenStart: number;
	query: string;
	items: string[];
	emptyReason?: "no_dirs" | "no_matches";
}

export function matchAtFileCandidates(
	draft: string,
	selectionEnd: number,
	recentFilePaths: readonly string[],
	workspacePaths: readonly string[],
	limit = 8,
): AtFileMatchResult | null {
	const beforeCaret = draft.slice(0, selectionEnd);
	const m = /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret);
	if (!m) return null;
	const query = m[1] ?? "";
	const tokenStart = beforeCaret.length - query.length - 1;
	const recentSet = new Set<string>();
	const seen = new Set<string>();
	const pool: string[] = [];
	for (const p of recentFilePaths) {
		if (p && !seen.has(p)) {
			seen.add(p);
			recentSet.add(p);
			pool.push(p);
		}
	}
	for (const p of workspacePaths) {
		if (p && !seen.has(p)) {
			seen.add(p);
			pool.push(p);
		}
	}
	if (pool.length === 0) {
		return { tokenStart, query, items: [], emptyReason: "no_dirs" };
	}
	const scored: Array<{ path: string; score: number; index: number }> = [];
	for (let i = 0; i < pool.length; i += 1) {
		const path = pool[i]!;
		const score = scoreAtFileCandidate(path, query, recentSet.has(path));
		if (score >= 0) {
			scored.push({ path, score, index: i });
		}
	}
	if (scored.length === 0) {
		return { tokenStart, query, items: [], emptyReason: "no_matches" };
	}
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	const matched = scored.map((entry) => entry.path);
	// If the user already completed an exact match and there are no other candidates, hide the popover.
	if (matched.length === 1 && matched[0] === query) return null;
	return { tokenStart, query, items: matched.slice(0, limit) };
}

export function stepPromptHistory(
	state: { index: number; savedDraft: string },
	direction: "up" | "down",
	history: readonly string[],
	currentDraft: string,
): { nextDraft: string; nextIndex: number; nextSavedDraft: string } | null {
	if (direction === "up") {
		if (history.length === 0) return null;
		if (state.index === -1) {
			return { nextDraft: history[0]!, nextIndex: 0, nextSavedDraft: currentDraft };
		}
		if (state.index + 1 < history.length) {
			return {
				nextDraft: history[state.index + 1]!,
				nextIndex: state.index + 1,
				nextSavedDraft: state.savedDraft,
			};
		}
		return null;
	}
	if (state.index === -1) return null;
	if (state.index === 0) {
		return { nextDraft: state.savedDraft, nextIndex: -1, nextSavedDraft: "" };
	}
	return {
		nextDraft: history[state.index - 1]!,
		nextIndex: state.index - 1,
		nextSavedDraft: state.savedDraft,
	};
}
