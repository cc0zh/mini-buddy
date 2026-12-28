import type { MemoryRecord, MemoryStore } from "../../memory/index.ts";
import type { Runtime } from "../../runtime/index.ts";
import { deletePersonalMemory } from "../../secretary/index.ts";
import type { MemoryItemView, MemoryListView } from "../shared/contracts.ts";

function toView(runtime: Runtime, rec: MemoryRecord): MemoryItemView {
	return {
		key: rec.key,
		kind: rec.kind,
		title: runtime.getRedactor().text(rec.title, 120),
		content: runtime.getRedactor().text(rec.content, 2_000),
		pinned: rec.pinned,
		version: rec.version,
		updatedAt: rec.updatedAt,
	};
}

export function listActiveMemoriesView(
	runtime: Runtime,
	store: MemoryStore,
	enabled: boolean,
	query?: string,
): MemoryListView {
	const trimmed = query?.trim() ?? "";
	if (!trimmed) {
		const items = store.listActive({ limit: 100 }).map((r) => toView(runtime, r));
		return { enabled, items, query: "" };
	}
	const hits = store.search(trimmed, { limit: 50 });
	const activeByKey = new Map(store.listActive({ limit: 200 }).map((r) => [r.key, r]));
	const items: MemoryItemView[] = [];
	for (const h of hits) {
		const full = activeByKey.get(h.key);
		if (full) items.push(toView(runtime, full));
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
