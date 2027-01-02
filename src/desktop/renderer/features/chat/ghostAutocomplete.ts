import type { ChatItem, ReferenceFileItem, WorkspaceWatchEvent } from "../../../shared/contracts.ts";

export interface LocalGhostMatch {
	suffix: string;
	source: "path" | "history";
}

export interface GhostGuardInput {
	draft: string;
	selectionStart: number;
	selectionEnd: number;
	isComposing: boolean;
	dismissedForDraft: string | null;
}

export interface LocalGhostMatchInput {
	draft: string;
	workspacePaths: readonly string[];
	recentUserPrompts: readonly string[];
	recentFilePaths?: readonly string[];
}

export interface AiGhostTriggerInput extends GhostGuardInput {
	enabled: boolean;
	configured: boolean;
	focused: boolean;
	isBusy: boolean;
	hasLocalMatch: boolean;
}

export const AI_GHOST_MIN_PREFIX_CHARS = 6;
export const AI_GHOST_DEBOUNCE_MS = 520;

const AT_TOKEN_RE = /(?:^|\s)@([^\s@]+)$/;
const TRAILING_AT_RE = /(?:^|\s)@[^\s@]*$/;

/**
 * Guard determining whether inline ghost text is eligible to display at all.
 * Requires non-empty draft, no active IME composition, collapsed caret strictly at end of draft,
 * and not explicitly dismissed for the current draft text.
 */
export function canShowGhostText(input: GhostGuardInput): boolean {
	if (!input.draft || input.isComposing) return false;
	if (input.selectionStart !== input.selectionEnd) return false;
	if (input.selectionStart !== input.draft.length) return false;
	if (input.dismissedForDraft === input.draft) return false;
	return true;
}

/**
 * Tier 1 — Instant synchronous local completion (zero latency, zero API cost):
 * 1. `@` workspace file path prefix completion (recent files prioritized, then workspace listing).
 * 2. Recent user prompt prefix completion (from current session's user messages, most recent first).
 */
export function matchLocalGhostSuggestion(input: LocalGhostMatchInput): LocalGhostMatch | null {
	const { draft, workspacePaths, recentUserPrompts, recentFilePaths = [] } = input;
	if (!draft) return null;

	// 1. `@` file path completion at end of input
	const atMatch = AT_TOKEN_RE.exec(draft);
	if (atMatch) {
		const rawQuery = atMatch[1] ?? "";
		if (rawQuery.length >= 1) {
			const queryLower = rawQuery.toLowerCase();
			const seen = new Set<string>();
			const candidates: string[] = [];
			for (const p of recentFilePaths) {
				const clean = p.replace(/\\/g, "/").replace(/^\/+/, "");
				if (!clean) continue;
				const key = clean.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				candidates.push(clean);
			}
			for (const p of workspacePaths) {
				const clean = p.replace(/\\/g, "/").replace(/^\/+/, "");
				if (!clean) continue;
				const key = clean.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				candidates.push(clean);
			}
			for (const candidate of candidates) {
				if (candidate.length > rawQuery.length && candidate.toLowerCase().startsWith(queryLower)) {
					return {
						suffix: candidate.slice(rawQuery.length),
						source: "path",
					};
				}
			}
		}
		return null;
	}

	// 2. Recent user prompt prefix completion
	if (draft.trim().length >= 2) {
		const draftLower = draft.toLowerCase();
		for (const prompt of recentUserPrompts) {
			if (prompt.length > draft.length && prompt.toLowerCase().startsWith(draftLower)) {
				return {
					suffix: prompt.slice(draft.length),
					source: "history",
				};
			}
		}
	}

	return null;
}

/**
 * Tier 2 — Gate deciding whether to schedule a debounced AI inline continuation request.
 */
export function shouldTriggerAiGhostText(input: AiGhostTriggerInput): boolean {
	if (!input.enabled || !input.configured || !input.focused || input.isBusy || input.hasLocalMatch) {
		return false;
	}
	if (!canShowGhostText(input)) return false;
	if (input.draft.trim().length < AI_GHOST_MIN_PREFIX_CHARS) return false;
	// Never ask AI to hallucinate file paths while user is typing an `@` reference token.
	if (TRAILING_AT_RE.test(input.draft)) return false;
	return true;
}

/**
 * Extract recent user prompts (most recent first, deduplicated) from current session chat items.
 */
export function extractRecentUserPrompts(chat: readonly ChatItem[], limit = 25): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (let i = chat.length - 1; i >= 0 && out.length < limit; i--) {
		const item = chat[i];
		if (!item || item.kind !== "user") continue;
		const text = item.text.replace(/\r\n/g, "\n").trim();
		if (text.length < 3 || text.length > 240) continue;
		const key = text.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(text);
	}
	return out;
}

/**
 * Extract recent file paths (from file watcher events and current attachments) for `@` completion priority.
 */
export function extractRecentFilePaths(
	recentChanges: readonly WorkspaceWatchEvent[] | undefined,
	attachments: readonly ReferenceFileItem[],
	multiRoot: boolean,
): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (val: string) => {
		const clean = val.replace(/\\/g, "/").replace(/^\/+/, "");
		if (!clean) return;
		const key = clean.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		out.push(clean);
	};
	for (const att of attachments) {
		push(multiRoot ? `${att.rootLabel}/${att.displayPath}` : att.displayPath);
	}
	if (recentChanges) {
		for (let i = recentChanges.length - 1; i >= 0; i--) {
			const ev = recentChanges[i];
			if (!ev || ev.kind === "deleted") continue;
			push(multiRoot ? `${ev.rootLabel}/${ev.relativePath}` : ev.relativePath);
		}
	}
	return out;
}

/**
 * Extract recent user/assistant turns for compact Tier-2 AI context.
 */
export function extractRecentTurns(
	chat: readonly ChatItem[],
	limit = 4,
): Array<{ role: "user" | "assistant"; text: string }> {
	const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
	for (let i = chat.length - 1; i >= 0 && turns.length < limit; i--) {
		const item = chat[i];
		if (!item) continue;
		if (item.kind === "user" || item.kind === "assistant") {
			const text = item.text.trim();
			if (text) {
				turns.push({ role: item.kind, text: text.slice(0, 240) });
			}
		}
	}
	return turns.reverse();
}
