import type { MemoryRecord, MemoryStore, StructuredMemoryEntry } from "../../memory/index.ts";
import type { Runtime } from "../../runtime/index.ts";
import { deletePersonalMemory } from "../../secretary/index.ts";
import type { MemoryItemView, MemoryListView } from "../shared/contracts.ts";

function toView(runtime: Runtime, rec: MemoryRecord, structured?: StructuredMemoryEntry): MemoryItemView {
	return {
		key: rec.key,
		kind: rec.kind,
		title: runtime.getRedactor().text(rec.title, 120),
		content: runtime.getRedactor().text(rec.content, 2_000),
		pinned: rec.pinned,
		version: rec.version,
		updatedAt: rec.updatedAt,
		...(structured
			? {
					category: structured.category,
					relativePath: structured.relativePath,
					abstract: runtime.getRedactor().text(structured.frontmatter.abstract, 240),
				}
			: {}),
	};
}

function indexStructuredByKey(store: MemoryStore): Map<string, StructuredMemoryEntry> {
	const map = new Map<string, StructuredMemoryEntry>();
	if (!store.hasStructuredVault()) return map;
	for (const entry of store.listStructured({ includeDeprecated: false, limit: 200 })) {
		for (const alias of entry.frontmatter.aliases) {
			if (alias) map.set(alias, entry);
		}
		map.set(entry.relativePath, entry);
	}
	return map;
}

export function listActiveMemoriesView(
	runtime: Runtime,
	store: MemoryStore,
	enabled: boolean,
	query?: string,
): MemoryListView {
	const trimmed = query?.trim() ?? "";
	const structuredByKey = indexStructuredByKey(store);
	if (!trimmed) {
		const items = store.listActive({ limit: 100 }).map((r) => toView(runtime, r, structuredByKey.get(r.key)));
		return { enabled, items, query: "" };
	}
	const hits = store.search(trimmed, { limit: 50 });
	const activeByKey = new Map(store.listActive({ limit: 200 }).map((r) => [r.key, r]));
	const items: MemoryItemView[] = [];
	for (const h of hits) {
		const full = activeByKey.get(h.key);
		if (full) items.push(toView(runtime, full, structuredByKey.get(full.key)));
	}
	return { enabled, items, query: trimmed };
}

export function deleteMemoryView(
	runtime: Runtime,
	store: MemoryStore,
	key: string,
	ownerSessionId: string,
): { ok: boolean; error?: string } {
	const trimmed = key.trim();
	if (!trimmed) return { ok: false, error: "记忆键不能为空。" };
	const res = deletePersonalMemory(runtime, store, trimmed, ownerSessionId);
	if (!res.ok) return { ok: false, error: res.error };
	return { ok: true };
}
