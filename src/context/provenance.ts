import type { AgentMessage } from "../engine/index.ts";
import type { MessageSourceInfo, MessageSourceKind } from "./types.ts";

export interface OutlineAnchor {
	/** 0-based Unicode code-point offset matching `history_read(offset=...)`. */
	offset: number;
	label: string;
}

export interface StructuralOutlineResult {
	totalCodePoints: number;
	totalLines: number;
	/**
	 * True only when the text contains genuine structural landmarks (Markdown headings,
	 * top-level JSON keys, or distinct bracketed section headers). Never fabricated via
	 * equidistant line sampling on plain prose.
	 */
	hasUsefulStructure: boolean;
	anchors: OutlineAnchor[];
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

/**
 * Resolve the authoritative source kind of a message strictly from:
 * 1. Explicit host-recorded metadata (`sourceInfo.sourceKind`), when supplied.
 * 2. Structural `message.role` (and `tool_result` trust metadata).
 *
 * NEVER parses message body text or framing headers for authority or provenance.
 * A `role="user"` message without explicit host metadata is classified as `"unknown"`.
 */
export function resolveAuthoritativeSourceKind(msg: AgentMessage, sourceInfo?: MessageSourceInfo): MessageSourceKind {
	if (sourceInfo?.sourceKind) return sourceInfo.sourceKind;
	if (msg.role === "system") return "system";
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
	return "unknown";
}

export function isGenuineUserSourceKind(kind: MessageSourceKind): boolean {
	return kind === "user" || kind === "steer";
}

export function formatSourceLabel(kind: MessageSourceKind): string {
	switch (kind) {
		case "system":
			return "system";
		case "user":
			return "user";
		case "steer":
			return "user_steer";
		case "notice":
			return "system_notice:NOT_USER_INSTRUCTION";
		case "scheduled":
			return "scheduled_run:NOT_USER_INSTRUCTION";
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
		case "unknown":
			return "unknown_origin";
	}
}

/**
 * Produce a code-point-safe excerpt keeping BOTH head and tail when text exceeds `maxChars`.
 * Constraints or corrections placed at the end of a long message remain visible.
 */
export function buildExcerptWithEdges(
	rawText: string,
	maxChars: number,
	options?: { normalizeWhitespace?: boolean; tailRatio?: number },
): { text: string; excerpted: boolean; originalChars: number; headChars: number; tailChars: number } {
	const cleaned = options?.normalizeWhitespace ? rawText.replace(/\s+/g, " ").trim() : rawText.trim();
	const points = Array.from(cleaned);
	const originalChars = points.length;
	if (maxChars <= 0) return { text: "", excerpted: originalChars > 0, originalChars, headChars: 0, tailChars: 0 };
	if (originalChars <= maxChars) {
		return { text: cleaned, excerpted: false, originalChars, headChars: originalChars, tailChars: 0 };
	}
	if (maxChars < 16) {
		const headChars = Math.max(1, maxChars - 1);
		return {
			text: `${points.slice(0, headChars).join("")}…`,
			excerpted: true,
			originalChars,
			headChars,
			tailChars: 0,
		};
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
	return {
		text: `${head}${marker}${tail}`,
		excerpted: true,
		originalChars,
		headChars: Array.from(head).length,
		tailChars: Array.from(tail).length,
	};
}

function compactLabel(line: string, maxLen = 64): string {
	const clean = line.replace(/\s+/g, " ").trim();
	const pts = Array.from(clean);
	if (pts.length <= maxLen) return clean;
	return `${pts.slice(0, maxLen - 1).join("")}…`;
}

/**
 * Extract ONLY genuine structural landmarks (top-level JSON keys, Markdown headings,
 * or distinct bracketed section headers) with exact Unicode code-point offsets matching
 * `history_read`. Never fabricates equidistant pseudo-outline entries on plain prose.
 */
export function buildStructuralOutline(text: string, maxAnchors = 10): StructuralOutlineResult {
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
				if (keys.length >= 2) {
					for (const key of keys) {
						if (anchors.length >= safeMax) break;
						const needle = JSON.stringify(key);
						const idx = text.indexOf(needle);
						if (idx >= 0) {
							const cpOffset = Array.from(text.slice(0, idx)).length;
							add(cpOffset, `key:${key}`);
						}
					}
					if (anchors.length >= 2) {
						return { totalCodePoints, totalLines, hasUsefulStructure: true, anchors };
					}
					anchors.length = 0;
				}
			}
		} catch {
			// Fall through to heading scan.
		}
	}

	const lines = text.split("\n");
	let cpCursor = 0;
	const seenHeaderTags = new Set<string>();
	const headingAnchors: OutlineAnchor[] = [];
	const tagAnchors: OutlineAnchor[] = [];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const t = line.trim();
		if (/^#{1,4}\s+\S/.test(t) && headingAnchors.length < safeMax) {
			headingAnchors.push({ offset: cpCursor, label: compactLabel(`L${i + 1}: ${t}`, 64) });
		} else {
			const tagMatch = /^(\[[a-zA-Z0-9_.: -]{2,32}\])/.exec(t);
			if (tagMatch && !seenHeaderTags.has(tagMatch[1]!) && tagAnchors.length < safeMax) {
				// Skip the synthetic `[file_read]` header prefix on line 0 when counting distinct sections.
				if (!(i === 0 && tagMatch[1] === "[file_read]")) {
					seenHeaderTags.add(tagMatch[1]!);
					tagAnchors.push({ offset: cpCursor, label: compactLabel(`L${i + 1}: ${t}`, 64) });
				}
			}
		}
		cpCursor += Array.from(line).length + (i < lines.length - 1 ? 1 : 0);
	}

	const chosen = headingAnchors.length >= 2 ? headingAnchors : tagAnchors.length >= 2 ? tagAnchors : [];
	for (const a of chosen) add(a.offset, a.label);

	return {
		totalCodePoints,
		totalLines,
		hasUsefulStructure: anchors.length >= 2,
		anchors,
	};
}
