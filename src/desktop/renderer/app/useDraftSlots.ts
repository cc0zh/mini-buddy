import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { DesktopSnapshot, ReferenceFileItem } from "../../shared/contracts.ts";
import {
	addDraftSlotAttachments,
	clearDraftSlotIfMatching,
	type DraftSlot,
	EMPTY_DRAFT_SLOT,
	getDraftSlot,
	getProtectedDraftSessionIds,
	removeDraftSlotAttachment,
	setDraftSlotSelection,
	setDraftSlotText,
} from "./draftStore.ts";

export type { DraftSlot };
export { EMPTY_DRAFT_SLOT };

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
	const [quotesBySession, setQuotesBySession] = useState<Record<string, ComposerQuote | null>>({});
	const [drawerDrafts, setDrawerDrafts] = useState<Record<string, string>>({});
	const [approvalNotesByKey, setApprovalNotesByKey] = useState<Record<string, string>>({});
	const restoreSelectionRef = useRef<{ start: number; end: number } | null>(null);

	const activeSessionId = snapshot?.activeSessionId ?? "";
	const activeQuote = quotesBySession[activeSessionId] ?? null;
	const activeSlotKey = makeDraftSlotKey(activeSessionId, activeQuote);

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
			setDraftSlotText(activeSlotKey, value, selStart, selEnd);
		},
		[activeSessionId, activeSlotKey],
	);

	const setQuote = useCallback(
		(q: ComposerQuote | null) => {
			if (!activeSessionId) return;
			const el = composerRef.current;
			if (el) {
				const start = el.selectionStart ?? el.value.length;
				const end = el.selectionEnd ?? el.value.length;
				setDraftSlotSelection(activeSlotKey, start, end);
			}
			const nextKey = makeDraftSlotKey(activeSessionId, q);
			const targetSlot = getDraftSlot(nextKey);
			restoreSelectionRef.current = { start: targetSlot.selectionStart, end: targetSlot.selectionEnd };
			setQuotesBySession((prev) => ({ ...prev, [activeSessionId]: q }));
		},
		[activeSessionId, activeSlotKey, composerRef],
	);

	const setQuoteForSession = useCallback((targetSid: string, q: ComposerQuote | null) => {
		const nextKey = makeDraftSlotKey(targetSid, q);
		const targetSlot = getDraftSlot(nextKey);
		restoreSelectionRef.current = { start: targetSlot.selectionStart, end: targetSlot.selectionEnd };
		setQuotesBySession((prev) => ({ ...prev, [targetSid]: q }));
	}, []);

	const handleAddAttachments = useCallback(
		(files: ReferenceFileItem[]) => {
			if (!activeSessionId) return;
			addDraftSlotAttachments(activeSlotKey, files);
		},
		[activeSessionId, activeSlotKey],
	);

	const handleRemoveAttachment = useCallback(
		(fullPath: string) => {
			if (!activeSessionId) return;
			removeDraftSlotAttachment(activeSlotKey, fullPath);
		},
		[activeSessionId, activeSlotKey],
	);

	const clearSentSlot = useCallback((targetSessionId: string, sendSlotKey: string, rawDraft: string) => {
		clearDraftSlotIfMatching(sendSlotKey, rawDraft);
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
		return getProtectedDraftSessionIds();
	}, []);

	return {
		quotesBySession,
		drawerDrafts,
		setDrawerDrafts,
		approvalNotesByKey,
		setApprovalNote,
		clearApprovalNote,
		activeSessionId,
		activeQuote,
		activeSlotKey,
		setDraft,
		setQuote,
		setQuoteForSession,
		handleAddAttachments,
		handleRemoveAttachment,
		clearSentSlot,
		getProtectedSessionIds,
	};
}
