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

function structuredOnlyToView(runtime: Runtime, entry: StructuredMemoryEntry): MemoryItemView {
	const updatedMs = Date.parse(entry.frontmatter.updatedAt);
	return {
		key: entry.frontmatter.key ?? entry.relativePath,
		kind: entry.category === "preferences" ? "preference" : "fact",
		title: runtime.getRedactor().text(entry.frontmatter.title, 120),
		content: runtime.getRedactor().text(entry.body, 2_000),
		pinned: Boolean(entry.frontmatter.pinned),
		version: entry.frontmatter.version ?? 1,
		updatedAt: Number.isFinite(updatedMs) ? updatedMs : 0,
		category: entry.category,
		relativePath: entry.relativePath,
		abstract: runtime.getRedactor().text(entry.frontmatter.abstract, 240),
	};
}

function indexStructuredEntries(store: MemoryStore): {
	byKey: Map<string, StructuredMemoryEntry>;
	byPath: Map<string, StructuredMemoryEntry>;
	all: StructuredMemoryEntry[];
} {
	const byKey = new Map<string, StructuredMemoryEntry>();
	const byPath = new Map<string, StructuredMemoryEntry>();
	if (!store.hasStructuredVault()) return { byKey, byPath, all: [] };
	const all = store.listStructured({ includeDeprecated: false, limit: 200 });
	for (const entry of all) {
		if (entry.frontmatter.key) byKey.set(entry.frontmatter.key, entry);
		for (const alias of entry.frontmatter.aliases) {
			if (alias && !byKey.has(alias)) byKey.set(alias, entry);
		}
		byKey.set(entry.relativePath, entry);
		byPath.set(entry.relativePath, entry);
	}
	return { byKey, byPath, all };
}

export function listActiveMemoriesView(
	runtime: Runtime,
	store: MemoryStore,
	enabled: boolean,
	query?: string,
): MemoryListView {
	const trimmed = query?.trim() ?? "";
	const structured = indexStructuredEntries(store);
	if (!trimmed) {
		const seenPaths = new Set<string>();
		const seenKeys = new Set<string>();
		const items: MemoryItemView[] = [];
		for (const r of store.listActive({ limit: 100 })) {
			const matched = structured.byKey.get(r.key);
			if (matched) seenPaths.add(matched.relativePath);
			seenKeys.add(r.key);
			items.push(toView(runtime, r, matched));
		}
		for (const entry of structured.all) {
			if (seenPaths.has(entry.relativePath)) continue;
			if (entry.frontmatter.key && seenKeys.has(entry.frontmatter.key)) continue;
			seenPaths.add(entry.relativePath);
			items.push(structuredOnlyToView(runtime, entry));
		}
		items.sort((a, b) => {
			if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
			return b.updatedAt - a.updatedAt;
		});
		return { enabled, items: items.slice(0, 150), query: "" };
	}
	const hits = store.search(trimmed, { limit: 50 });
	const activeByKey = new Map(store.listActive({ limit: 200 }).map((r) => [r.key, r]));
	const seenPaths = new Set<string>();
	const seenKeys = new Set<string>();
	const items: MemoryItemView[] = [];
	for (const h of hits) {
		const full = activeByKey.get(h.key);
		if (full) {
			const matched = structured.byKey.get(full.key);
			if (matched) seenPaths.add(matched.relativePath);
			seenKeys.add(full.key);
			items.push(toView(runtime, full, matched));
		}
	}
	if (store.hasStructuredVault()) {
		const vaultHits = store.searchBm25f(trimmed, { limit: 50, skipFillers: false });
		for (const vh of vaultHits) {
			if (seenPaths.has(vh.relativePath)) continue;
			if (vh.key && seenKeys.has(vh.key)) continue;
			const entry = structured.byPath.get(vh.relativePath) ?? store.readStructuredMemory(vh.relativePath);
			if (!entry) continue;
			seenPaths.add(entry.relativePath);
			if (entry.frontmatter.key) seenKeys.add(entry.frontmatter.key);
			items.push(structuredOnlyToView(runtime, entry));
		}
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
