/**
 * Pure sanitization for inline ghost-text completions returned by an LLM.
 * Guarantees no markdown code fences, no wrapper quotes, no conversational preamble,
 * and no duplication of the user's existing prefix.
 */

const MAX_GHOST_CHARS = 140;
const MAX_GHOST_LINES = 2;

const CHATTER_PREFIX_RE = /^(?:continuation|completion|suggestion|next|output|reply|续写|补全|建议)\s*[:：]\s*/i;

function stripMarkdownFences(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("```")) return raw;
	const lines = trimmed.split(/\r?\n/);
	if (lines.length >= 2 && lines[0]?.startsWith("```")) {
		const inner = lines.slice(1);
		if (inner.length > 0 && inner[inner.length - 1]?.trim().startsWith("```")) {
			inner.pop();
		}
		return inner.join("\n");
	}
	return trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/\s*```$/, "");
}

function stripOuterQuotes(text: string): string {
	if (text.length < 2) return text;
	const first = text[0];
	const last = text[text.length - 1];
	if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "“" && last === "”")) {
		return text.slice(1, -1);
	}
	return text;
}

/**
 * Find the longest suffix of `prefix` that matches a prefix of `candidate` (case-sensitive,
 * bounded to avoid false positives on 1-char punctuation unless it's >= 2 chars).
 */
function stripBoundaryOverlap(prefix: string, candidate: string): string {
	const maxCheck = Math.min(prefix.length, candidate.length, 64);
	for (let len = maxCheck; len >= 2; len--) {
		const tail = prefix.slice(prefix.length - len);
		if (candidate.startsWith(tail)) {
			return candidate.slice(len);
		}
	}
	return candidate;
}

export function sanitizeGhostSuggestion(prefix: string, rawText: string): string {
	if (!prefix || !rawText) return "";

	let text = rawText.replace(/\r\n/g, "\n");
	text = stripMarkdownFences(text);
	text = text.replace(CHATTER_PREFIX_RE, "");

	// Strip wrapping quotes if the entire response was quoted
	const trimmedForQuotes = text.trim();
	const unquoted = stripOuterQuotes(trimmedForQuotes);
	if (unquoted !== trimmedForQuotes) {
		text = unquoted;
	}

	// Avoid leading newlines when continuing a non-newline-terminated line
	if (!prefix.endsWith("\n")) {
		text = text.replace(/^\n+/, "");
	}

	// Strip exact full-prefix echo (exact or trimmed)
	if (text.startsWith(prefix)) {
		text = text.slice(prefix.length);
	} else {
		const trimmedPrefix = prefix.trimStart();
		if (trimmedPrefix.length >= 4 && text.startsWith(trimmedPrefix)) {
			text = text.slice(trimmedPrefix.length);
		} else {
			text = stripBoundaryOverlap(prefix, text);
		}
	}

	// Avoid doubling a trailing space already present at the end of prefix
	if (prefix.endsWith(" ") && text.startsWith(" ")) {
		text = text.replace(/^ +/, "");
	}

	// Limit to at most MAX_GHOST_LINES lines and trim trailing whitespace
	const lines = text.split("\n").slice(0, MAX_GHOST_LINES);
	text = lines.join("\n").replace(/\s+$/, "");

	// Reject any remaining markdown fence markers
	if (text.includes("```")) {
		text = text.split("```")[0]?.replace(/\s+$/, "") ?? "";
	}

	if (!text || !text.trim()) return "";

	if (text.length > MAX_GHOST_CHARS) {
		text = text.slice(0, MAX_GHOST_CHARS).replace(/\s+$/, "");
	}

	return text;
}
