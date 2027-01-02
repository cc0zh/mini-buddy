import { useSyncExternalStore } from "react";
import type { ReferenceFileItem } from "../../shared/contracts.ts";

export interface DraftSlot {
	text: string;
	selectionStart: number;
	selectionEnd: number;
	attachments: ReferenceFileItem[];
}

export const EMPTY_DRAFT_SLOT: DraftSlot = Object.freeze({
	text: "",
	selectionStart: 0,
	selectionEnd: 0,
	attachments: [],
});

const draftSlots = new Map<string, DraftSlot>();
const slotListeners = new Map<string, Set<() => void>>();

function notifySlot(slotKey: string): void {
	const set = slotListeners.get(slotKey);
	if (!set) return;
	for (const listener of set) {
		listener();
	}
}

export function subscribeDraftSlot(slotKey: string, listener: () => void): () => void {
	let set = slotListeners.get(slotKey);
	if (!set) {
		set = new Set();
		slotListeners.set(slotKey, set);
	}
	set.add(listener);
	return () => {
		const cur = slotListeners.get(slotKey);
		if (!cur) return;
		cur.delete(listener);
		if (cur.size === 0) {
			slotListeners.delete(slotKey);
		}
	};
}

export function getDraftSlot(slotKey: string): DraftSlot {
	if (!slotKey) return EMPTY_DRAFT_SLOT;
	return draftSlots.get(slotKey) ?? EMPTY_DRAFT_SLOT;
}

export function setDraftSlotText(slotKey: string, value: string, selStart?: number, selEnd?: number): void {
	if (!slotKey) return;
	const cur = draftSlots.get(slotKey) ?? EMPTY_DRAFT_SLOT;
	const nextStart = selStart ?? value.length;
	const nextEnd = selEnd ?? value.length;
	if (cur.text === value && cur.selectionStart === nextStart && cur.selectionEnd === nextEnd) {
		return;
	}
	draftSlots.set(slotKey, {
		...cur,
		text: value,
		selectionStart: nextStart,
		selectionEnd: nextEnd,
	});
	notifySlot(slotKey);
}

export function setDraftSlotSelection(slotKey: string, selStart: number, selEnd: number): void {
	if (!slotKey) return;
	const cur = draftSlots.get(slotKey) ?? EMPTY_DRAFT_SLOT;
	if (cur.selectionStart === selStart && cur.selectionEnd === selEnd) return;
	draftSlots.set(slotKey, { ...cur, selectionStart: selStart, selectionEnd: selEnd });
	notifySlot(slotKey);
}

export function addDraftSlotAttachments(slotKey: string, files: ReferenceFileItem[]): void {
	if (!slotKey || files.length === 0) return;
	const cur = draftSlots.get(slotKey) ?? EMPTY_DRAFT_SLOT;
	const byPath = new Map(cur.attachments.map((f) => [f.fullPath, f]));
	for (const f of files) byPath.set(f.fullPath, f);
	draftSlots.set(slotKey, { ...cur, attachments: [...byPath.values()] });
	notifySlot(slotKey);
}

export function removeDraftSlotAttachment(slotKey: string, fullPath: string): void {
	if (!slotKey) return;
	const cur = draftSlots.get(slotKey) ?? EMPTY_DRAFT_SLOT;
	const next = cur.attachments.filter((f) => f.fullPath !== fullPath);
	if (next.length === cur.attachments.length) return;
	draftSlots.set(slotKey, { ...cur, attachments: next });
	notifySlot(slotKey);
}

export function clearDraftSlotIfMatching(slotKey: string, rawDraft: string): boolean {
	const cur = draftSlots.get(slotKey);
	if (!cur || cur.text !== rawDraft) return false;
	draftSlots.delete(slotKey);
	notifySlot(slotKey);
	return true;
}

export function getProtectedDraftSessionIds(): string[] {
	const ids = new Set<string>();
	for (const [key, slot] of draftSlots.entries()) {
		if (slot.text.trim().length > 0 || slot.attachments.length > 0) {
			const sid = key.split("|", 1)[0];
			if (sid) ids.add(sid);
		}
	}
	return Array.from(ids);
}

export function resetDraftStore(): void {
	const keys = Array.from(draftSlots.keys());
	draftSlots.clear();
	for (const key of keys) {
		notifySlot(key);
	}
}

export function useDraftSlot(slotKey: string): DraftSlot {
	return useSyncExternalStore(
		(listener) => subscribeDraftSlot(slotKey, listener),
		() => getDraftSlot(slotKey),
		() => getDraftSlot(slotKey),
	);
}
