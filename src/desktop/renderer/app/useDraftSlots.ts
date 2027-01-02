import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { DesktopSnapshot, ReferenceFileItem } from "../../shared/contracts.ts";

export interface ComposerQuote {
	kind: "message" | "artifact";
	messageId?: string;
	label: string;
	snippet: string;
	workerSessionId?: string;
	targetPath?: string;
	rootLabel?: string;
	rootPath?: string;
	fullPath?: string;
}

export interface DraftSlot {
	text: string;
	selectionStart: number;
	selectionEnd: number;
	attachments: ReferenceFileItem[];
}

export const EMPTY_DRAFT_SLOT: DraftSlot = {
	text: "",
	selectionStart: 0,
	selectionEnd: 0,
	attachments: [],
};

export function makeDraftSlotKey(sessionId: string, quote: ComposerQuote | null): string {
	if (!quote) return `${sessionId}|chat:secretary|none|default`;
	if (quote.kind === "artifact") {
		const target = quote.workerSessionId ? `worker:${quote.workerSessionId}` : "secretary";
		const canonical = (
			quote.fullPath ?? `${quote.rootPath ?? quote.rootLabel ?? ""}::${quote.targetPath ?? quote.label}`
		).toLowerCase();
		return `${sessionId}|${target}|${canonical}|edit`;
	}
	return `${sessionId}|quote:message|${quote.messageId ?? quote.label}|quote`;
}

export function useDraftSlots(snapshot: DesktopSnapshot | null, composerRef: RefObject<HTMLTextAreaElement | null>) {
	const [draftSlots, setDraftSlots] = useState<Record<string, DraftSlot>>({});
	const [quotesBySession, setQuotesBySession] = useState<Record<string, ComposerQuote | null>>({});
	const [drawerDrafts, setDrawerDrafts] = useState<Record<string, string>>({});
	const [approvalNotesByKey, setApprovalNotesByKey] = useState<Record<string, string>>({});
	const restoreSelectionRef = useRef<{ start: number; end: number } | null>(null);

	const activeSessionId = snapshot?.activeSessionId ?? "";
	const activeQuote = quotesBySession[activeSessionId] ?? null;
	const activeSlotKey = makeDraftSlotKey(activeSessionId, activeQuote);
	const activeSlot = draftSlots[activeSlotKey] ?? EMPTY_DRAFT_SLOT;

	useEffect(() => {
		void activeSlotKey;
		const pending = restoreSelectionRef.current;
		if (!pending) return;
		restoreSelectionRef.current = null;
		const el = composerRef.current;
		if (!el) return;
		window.requestAnimationFrame(() => {
			el.focus();
			try {
				el.setSelectionRange(Math.min(pending.start, el.value.length), Math.min(pending.end, el.value.length));
			} catch {
				// ignore
			}
		});
	}, [activeSlotKey, composerRef]);

	// Prune resolved approval note drafts only for active session or zero-pending sessions.
	useEffect(() => {
		if (!snapshot) return;
		const rootId = snapshot.activeSessionId;
		const liveKeys = new Set<string>();
		for (const item of snapshot.chat) {
			if (item.kind === "decision" && item.decisionKind === "approval") {
				liveKeys.add(`${rootId}:${item.sessionId}:${item.askId}`);
			}
		}
		const convPending = new Map(snapshot.conversations.map((c) => [c.sessionId, c.pendingCount]));
		setApprovalNotesByKey((prev) => {
			let changed = false;
			const next: Record<string, string> = {};
			for (const [k, v] of Object.entries(prev)) {
				const sep = k.indexOf(":");
				const keyRoot = sep >= 0 ? k.slice(0, sep) : "";
				if (keyRoot === rootId) {
					if (liveKeys.has(k)) next[k] = v;
					else changed = true;
				} else if (!convPending.has(keyRoot) || (convPending.get(keyRoot) ?? 0) === 0) {
					changed = true;
				} else {
					next[k] = v;
				}
			}
			return changed ? next : prev;
		});
	}, [snapshot]);

	const setDraft = useCallback(
		(value: string, selStart?: number, selEnd?: number) => {
			if (!activeSessionId) return;
			const slotKey = activeSlotKey;
			setDraftSlots((prev) => {
				const cur = prev[slotKey] ?? EMPTY_DRAFT_SLOT;
				const nextStart = selStart ?? value.length;
				const nextEnd = selEnd ?? value.length;
				if (cur.text === value && cur.selectionStart === nextStart && cur.selectionEnd === nextEnd) {
					return prev;
				}
				return {
					...prev,
					[slotKey]: { ...cur, text: value, selectionStart: nextStart, selectionEnd: nextEnd },
				};
			});
		},
		[activeSessionId, activeSlotKey],
	);

	const setQuote = useCallback(
		(q: ComposerQuote | null) => {
			if (!activeSessionId) return;
			const el = composerRef.current;
			if (el) {
				const prevKey = activeSlotKey;
				const start = el.selectionStart ?? el.value.length;
				const end = el.selectionEnd ?? el.value.length;
				setDraftSlots((prev) => {
					const cur = prev[prevKey] ?? EMPTY_DRAFT_SLOT;
					if (cur.selectionStart === start && cur.selectionEnd === end) return prev;
					return { ...prev, [prevKey]: { ...cur, selectionStart: start, selectionEnd: end } };
				});
			}
			const nextKey = makeDraftSlotKey(activeSessionId, q);
			const targetSlot = draftSlots[nextKey];
			restoreSelectionRef.current = targetSlot
				? { start: targetSlot.selectionStart, end: targetSlot.selectionEnd }
				: { start: 0, end: 0 };
			setQuotesBySession((prev) => ({ ...prev, [activeSessionId]: q }));
		},
		[activeSessionId, activeSlotKey, draftSlots, composerRef],
	);

	const setQuoteForSession = useCallback(
		(targetSid: string, q: ComposerQuote | null) => {
			const nextKey = makeDraftSlotKey(targetSid, q);
			const targetSlot = draftSlots[nextKey];
			restoreSelectionRef.current = targetSlot
				? { start: targetSlot.selectionStart, end: targetSlot.selectionEnd }
				: { start: 0, end: 0 };
			setQuotesBySession((prev) => ({ ...prev, [targetSid]: q }));
		},
		[draftSlots],
	);

	const handleAddAttachments = useCallback(
		(files: ReferenceFileItem[]) => {
			if (!activeSessionId) return;
			const slotKey = activeSlotKey;
			setDraftSlots((prev) => {
				const cur = prev[slotKey] ?? EMPTY_DRAFT_SLOT;
				const byPath = new Map(cur.attachments.map((f) => [f.fullPath, f]));
				for (const f of files) byPath.set(f.fullPath, f);
				return { ...prev, [slotKey]: { ...cur, attachments: [...byPath.values()] } };
			});
		},
		[activeSessionId, activeSlotKey],
	);

	const handleRemoveAttachment = useCallback(
		(fullPath: string) => {
			if (!activeSessionId) return;
			const slotKey = activeSlotKey;
			setDraftSlots((prev) => {
				const cur = prev[slotKey] ?? EMPTY_DRAFT_SLOT;
				return {
					...prev,
					[slotKey]: { ...cur, attachments: cur.attachments.filter((f) => f.fullPath !== fullPath) },
				};
			});
		},
		[activeSessionId, activeSlotKey],
	);

	const clearSentSlot = useCallback((targetSessionId: string, sendSlotKey: string, rawDraft: string) => {
		setDraftSlots((prev) => {
			const cur = prev[sendSlotKey];
			if (!cur || cur.text !== rawDraft) return prev;
			const next = { ...prev };
			delete next[sendSlotKey];
			return next;
		});
		setQuotesBySession((prev) => {
			const curKey = makeDraftSlotKey(targetSessionId, prev[targetSessionId] ?? null);
			return curKey === sendSlotKey ? { ...prev, [targetSessionId]: null } : prev;
		});
	}, []);

	const clearApprovalNote = useCallback((key: string) => {
		setApprovalNotesByKey((prev) => {
			if (!(key in prev)) return prev;
			const next = { ...prev };
			delete next[key];
			return next;
		});
	}, []);

	const setApprovalNote = useCallback((key: string, value: string) => {
		setApprovalNotesByKey((prev) => ({ ...prev, [key]: value }));
	}, []);

	const getProtectedSessionIds = useCallback(() => {
		return Array.from(
			new Set(
				Object.entries(draftSlots)
					.filter(([, v]) => v.text.trim().length > 0 || v.attachments.length > 0)
					.map(([k]) => k.split("|", 1)[0])
					.filter(Boolean),
			),
		);
	}, [draftSlots]);

	return {
		draftSlots,
		quotesBySession,
		drawerDrafts,
		setDrawerDrafts,
		approvalNotesByKey,
		setApprovalNote,
		clearApprovalNote,
		activeSessionId,
		activeQuote,
		activeSlotKey,
		activeSlot,
		setDraft,
		setQuote,
		setQuoteForSession,
		handleAddAttachments,
		handleRemoveAttachment,
		clearSentSlot,
		getProtectedSessionIds,
	};
}
