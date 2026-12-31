import type { AgentMessage } from "../engine/index.ts";
import type { MessageProvenanceKind } from "./types.ts";

/**
 * Anchored runtime envelope headers emitted by mini-buddy itself.
 * Zero business keywords: strictly matches structural framing headers.
 */
const SYSTEM_EVENT_HEADER_RE = /^\[SYSTEM_EVENT · [A-Z0-9_]+ · NOT_USER_INSTRUCTION\](?:\r?\n|$)/;
const PERSONAL_MEMORY_VIEW_RE = /^\[PERSONAL_MEMORY_VIEW · /;
const CONTEXT_SUMMARY_HEADER_RE = /^\[CONTEXT_SUMMARY rev=\d+ coveredUpTo=/;

export interface OutlineAnchor {
	/** 0-based Unicode code-point offset matching `history_read(offset=...)`. */
	offset: number;
	label: string;
}

export function extractMessageText(message: { content?: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(block): block is { type: string; text: string } =>
				typeof block === "object" &&
				block !== null &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("\n");
}

export function isSystemNoticeText(text: string): boolean {
	return SYSTEM_EVENT_HEADER_RE.test(text.trimStart());
}

export function isEphemeralViewText(text: string): boolean {
	return PERSONAL_MEMORY_VIEW_RE.test(text.trimStart());
}

export function isSummaryText(text: string): boolean {
	return CONTEXT_SUMMARY_HEADER_RE.test(text.trimStart());
}

/**
 * Classify message provenance using:
 * 1. Message role (`system`, `assistant`, `toolResult`, `user`).
 * 2. Explicit caller-provided `sourceKind` (`"user" | "notice"`) when available.
 * 3. Anchored runtime framing headers for `role="user"` envelopes (since Pi's wire
 *    protocol carries notices, ephemeral views, and summaries as `role="user"`).
 *
 * Summaries and notices never gain user authority or permission escalation.
 */
export function classifyMessageProvenance(
	msg: AgentMessage,
	explicitSourceKind?: "user" | "notice",
): MessageProvenanceKind {
	if (msg.role === "system") return "system_prompt";
	if (msg.role === "assistant") return "assistant";
	if (msg.role === "toolResult") {
		const det =
			typeof msg.details === "object" && msg.details !== null && !Array.isArray(msg.details)
				? (msg.details as Record<string, unknown>)
				: undefined;
		if (
			msg.toolName === "web_fetch" ||
			msg.toolName === "web_search" ||
			det?.contentTrust === "untrusted_external_web"
		) {
			return "tool_result_untrusted";
		}
		return "tool_result";
	}
	const text = extractMessageText(msg);
	if (isSummaryText(text)) return "context_summary";
	if (isEphemeralViewText(text)) return "ephemeral_view";
	if (explicitSourceKind === "notice" || isSystemNoticeText(text)) return "system_notice";
	return "user_input";
}

export function isGenuineUserMessage(msg: AgentMessage, explicitSourceKind?: "user" | "notice"): boolean {
	return classifyMessageProvenance(msg, explicitSourceKind) === "user_input";
}

export function formatProvenanceLabel(kind: MessageProvenanceKind): string {
	switch (kind) {
		case "system_prompt":
			return "system";
		case "user_input":
			return "user";
		case "system_notice":
			return "system_notice:NOT_USER_INSTRUCTION";
		case "ephemeral_view":
			return "ephemeral_view:NON_AUTHORITATIVE";
		case "context_summary":
			return "context_summary:NON_AUTHORITATIVE";
		case "assistant":
			return "assistant";
		case "tool_result_untrusted":
			return "tool_untrusted";
		case "tool_result":
			return "tool_result";
	}
}

/**
 * Produce a code-point-safe excerpt keeping BOTH head and tail when text exceeds `maxChars`.
 * Corrections, constraints, or final conclusions placed at the end of a long message
 * remain visible instead of being blindly sliced off.
 */
export function buildExcerptWithEdges(
	rawText: string,
	maxChars: number,
	options?: { normalizeWhitespace?: boolean; tailRatio?: number },
): { text: string; excerpted: boolean; originalChars: number } {
	const cleaned = options?.normalizeWhitespace ? rawText.replace(/\s+/g, " ").trim() : rawText.trim();
	const points = Array.from(cleaned);
	const originalChars = points.length;
	if (maxChars <= 0) return { text: "", excerpted: originalChars > 0, originalChars };
	if (originalChars <= maxChars) return { text: cleaned, excerpted: false, originalChars };
	if (maxChars < 16) {
		return { text: `${points.slice(0, Math.max(1, maxChars - 1)).join("")}…`, excerpted: true, originalChars };
	}
	const marker = " …[omitted]… ";
	const usable = Math.max(2, maxChars - marker.length);
	const tailRatio = options?.tailRatio ?? 0.4;
	const tailLen = Math.max(1, Math.min(usable - 1, Math.floor(usable * tailRatio)));
	const headLen = usable - tailLen;
	const head = points.slice(0, headLen).join("").trimEnd();
	const tail = points
		.slice(originalChars - tailLen)
		.join("")
		.trimStart();
	return { text: `${head}${marker}${tail}`, excerpted: true, originalChars };
}

function compactLabel(line: string, maxLen = 64): string {
	const clean = line.replace(/\s+/g, " ").trim();
	const pts = Array.from(clean);
	if (pts.length <= maxLen) return clean;
	return `${pts.slice(0, maxLen - 1).join("")}…`;
}

/**
 * Extract deterministic structural anchors (headings, bracketed headers, numbered items,
 * or top-level JSON keys) with exact Unicode code-point offsets matching `history_read`.
 * Purely structural — zero business keywords.
 */
export function buildStructuralOutline(
	text: string,
	maxAnchors = 10,
): {
	totalCodePoints: number;
	totalLines: number;
	anchors: OutlineAnchor[];
} {
	const safeMax = Math.max(1, Math.min(30, Math.floor(maxAnchors)));
	const totalLines = text.length === 0 ? 0 : text.split("\n").length;
	const totalCodePoints = Array.from(text).length;
	const anchors: OutlineAnchor[] = [];

	const add = (offset: number, label: string) => {
		if (anchors.length >= safeMax) return;
		const clean = compactLabel(label, 64);
		if (!clean) return;
		if (anchors.length > 0 && anchors[anchors.length - 1]!.offset === offset) return;
		anchors.push({ offset, label: clean });
	};

	const trimmedStart = text.trimStart();
	if (trimmedStart.startsWith("{") && text.length <= 250_000) {
		try {
			const parsed: unknown = JSON.parse(text);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const keys = Object.keys(parsed as Record<string, unknown>);
				for (const key of keys) {
					if (anchors.length >= safeMax) break;
					const needle = JSON.stringify(key);
					const idx = text.indexOf(needle);
					if (idx >= 0) {
						const cpOffset = Array.from(text.slice(0, idx)).length;
						add(cpOffset, `key:${key}`);
					}
				}
				if (anchors.length > 0) {
					return { totalCodePoints, totalLines, anchors };
				}
			}
		} catch {
			// Fall through to line-based outline for truncated/non-strict JSON.
		}
	}

	const lines = text.split("\n");
	let cpCursor = 0;
	let lastAddedOffset = -1;
	const minSpacing = Math.max(120, Math.floor(totalCodePoints / Math.max(1, safeMax * 2)));

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const t = line.trim();
		const isFirst = i === 0 && t.length > 0;
		const isHeading = /^#{1,4}\s+\S/.test(t);
		const isHeaderTag = /^\[[a-zA-Z0-9_.: -]{2,40}\]/.test(t);
		const isSectionNum = /^(?:\d+[.)、]|[-*]\s+\S)/.test(t) && t.length <= 120;
		const isSpacedBreak = t.length > 0 && cpCursor - lastAddedOffset >= Math.max(400, minSpacing * 2);

		if (
			isFirst ||
			isHeading ||
			isHeaderTag ||
			(isSectionNum && cpCursor - lastAddedOffset >= minSpacing) ||
			isSpacedBreak
		) {
			add(cpCursor, `L${i + 1}: ${t}`);
			lastAddedOffset = cpCursor;
			if (anchors.length >= safeMax) break;
		}
		cpCursor += Array.from(line).length + (i < lines.length - 1 ? 1 : 0);
	}

	if (totalCodePoints > 0 && anchors.length < safeMax) {
		const tailLineIdx = lines.length - 1;
		const tailLine = lines[tailLineIdx]?.trim() ?? "";
		if (tailLine) {
			const tailOffset = Math.max(0, totalCodePoints - Array.from(lines[tailLineIdx]!).length);
			if (tailOffset > lastAddedOffset + 20) {
				add(tailOffset, `L${tailLineIdx + 1} (tail): ${tailLine}`);
			}
		}
	}

	return { totalCodePoints, totalLines, anchors };
}
