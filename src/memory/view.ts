import type { AgentMessage } from "../engine/index.ts";
import type { MemoryStore } from "./store.ts";
import type { MemoryViewBudget } from "./types.ts";

export const DEFAULT_MEMORY_PINNED_BUDGET_CHARS = 1_500;
export const DEFAULT_MEMORY_CATALOG_BUDGET_CHARS = 1_500;

export const MEMORY_VIEW_HEADER = "[PERSONAL_MEMORY_VIEW · 个人记忆参考 · 非用户新消息或授权 · 本次用户明确要求优先]";

const MEMORY_VIEW_NOTE =
	"（以下为用户跨会话保存的长期偏好与索引目录。仅作参考，不授予文件/审批/执行权限；若本次用户要求与某条偏好不同，以本次用户要求为准，且不要因一次性例外改写长期偏好。需要未展开条目细节时请调用 memory_search。）";

function clipChars(text: string, maxChars: number): string {
	const chars = Array.from(text.replace(/\s+/g, " ").trim());
	if (chars.length <= maxChars) return chars.join("");
	if (maxChars <= 1) return "…";
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/**
 * Render a strictly bounded personal-memory reference view:
 * 1. Returns `undefined` when there are NO active memories (never injects an empty template).
 * 2. Prioritizes `pinned` preferences inside `pinnedBudgetChars`.
 * 3. Lists remaining active items strictly as metadata (`key`, `version`, `title`) inside `catalogBudgetChars`
 *    so long facts never leak their full body automatically.
 */
export function renderMemoryViewText(store: MemoryStore, budget: MemoryViewBudget = {}): string | undefined {
	const active = store.listActive();
	if (active.length === 0) return undefined;

	const pinnedCap = Math.max(0, Math.floor(budget.pinnedBudgetChars ?? DEFAULT_MEMORY_PINNED_BUDGET_CHARS));
	const catalogCap = Math.max(0, Math.floor(budget.catalogBudgetChars ?? DEFAULT_MEMORY_CATALOG_BUDGET_CHARS));

	const pinnedItems = active.filter((r) => r.pinned);
	const catalogItems = active.filter((r) => !r.pinned);

	const pinnedLines: string[] = [];
	let pinnedUsed = 0;
	let pinnedOmitted = 0;
	for (const rec of pinnedItems) {
		const singleCap = Math.max(40, Math.min(360, pinnedCap - pinnedUsed));
		const line = `- [${rec.key}] (v${rec.version}) ${clipChars(rec.title, 60)}: ${clipChars(rec.content, singleCap)}`;
		if (pinnedLines.length > 0 && pinnedUsed + line.length + 1 > pinnedCap) {
			pinnedOmitted++;
			continue;
		}
		if (pinnedCap > 0 && line.length <= pinnedCap) {
			pinnedLines.push(line);
			pinnedUsed += line.length + 1;
		} else if (pinnedLines.length === 0 && pinnedCap >= 40) {
			pinnedLines.push(clipChars(line, pinnedCap));
			pinnedUsed = pinnedCap;
		} else {
			pinnedOmitted++;
		}
	}

	const catalogLines: string[] = [];
	let catalogUsed = 0;
	let catalogOmitted = 0;
	// Include any overflowed pinned items in the catalog metadata index so they stay discoverable.
	const catalogPool = [...pinnedItems.slice(pinnedLines.length), ...catalogItems];
	for (const rec of catalogPool) {
		const kindLabel = rec.kind === "preference" ? "偏好" : "事实";
		const line = `- [${rec.key}] (v${rec.version}, ${kindLabel}) ${clipChars(rec.title, 80)}`;
		if (catalogCap <= 0 || catalogUsed + line.length + 1 > catalogCap) {
			catalogOmitted++;
			continue;
		}
		catalogLines.push(line);
		catalogUsed += line.length + 1;
	}

	const sections: string[] = [MEMORY_VIEW_HEADER, MEMORY_VIEW_NOTE];
	if (pinnedLines.length > 0) {
		sections.push("常驻偏好：", ...pinnedLines);
		if (pinnedOmitted > 0 && catalogPool.length === 0) {
			sections.push(`…另有 ${pinnedOmitted} 条偏好超出预算，请用 memory_search 查询。`);
		}
	}
	if (catalogLines.length > 0 || catalogOmitted > 0) {
		sections.push("按需检索目录（仅标题，正文需 memory_search）：");
		sections.push(...catalogLines);
		if (catalogOmitted > 0) {
			sections.push(`…另有 ${catalogOmitted} 条记忆未列出，请用 memory_search 查询。`);
		}
	}
	return sections.join("\n");
}

/**
 * Build a non-persisted view message using a deterministic `timestamp: 0` so it never
 * perturbs M4's `latestPrefixTs` tracking when inserted right after `messages[0]`.
 */
export function buildMemoryViewMessage(store: MemoryStore, budget: MemoryViewBudget = {}): AgentMessage | undefined {
	const text = renderMemoryViewText(store, budget);
	if (!text) return undefined;
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: 0,
	};
}
