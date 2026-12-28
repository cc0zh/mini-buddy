const ZERO_WIDTH_RE = /[\u200b-\u200d\ufeff]/g;

export function stripZeroWidth(text: string): string {
	return text.replace(ZERO_WIDTH_RE, "");
}

export function isZeroWidthChar(ch: string): boolean {
	return ch === "\u200b" || ch === "\u200c" || ch === "\u200d" || ch === "\ufeff";
}

export function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function clipCodePoints(
	text: string,
	maxChars: number,
	options?: { normalizeWhitespace?: boolean; countEllipsis?: boolean },
): { text: string; truncated: boolean } {
	const src = options?.normalizeWhitespace ? collapseWhitespace(text) : text;
	const chars = Array.from(src);
	if (chars.length <= maxChars) return { text: src, truncated: false };
	if (maxChars <= 0) return { text: "", truncated: true };
	if (options?.countEllipsis) {
		if (maxChars <= 1) return { text: "…", truncated: true };
		return { text: `${chars.slice(0, maxChars - 1).join("")}…`, truncated: true };
	}
	return { text: `${chars.slice(0, maxChars).join("")}…`, truncated: true };
}

/**
 * Single authoritative decision point for effective memory body across indexing,
 * search hits, outbound views, and mutation target checks.
 * Prefers verbatim `userQuote` when present (legacy rows may carry model prose in `content`).
 */
export function getEffectiveMemoryText(record: { content: string; userQuote?: string | null }): string {
	const quote = record.userQuote?.trim();
	return quote ? quote : record.content;
}

/**
 * Single authoritative decision point for effective memory title/label across search hits
 * and catalog views.
 */
export function getEffectiveMemoryTitle(
	record: { title: string; userQuote?: string | null },
	maxQuoteChars?: number,
): string {
	const quote = record.userQuote?.trim();
	if (quote) {
		return maxQuoteChars !== undefined ? clipCodePoints(quote, maxQuoteChars).text : quote;
	}
	return record.title;
}
