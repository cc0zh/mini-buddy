const TOKEN_RE = /[A-Za-z0-9_.-]+|[\u4e00-\u9fff]+/g;
const CJK_START_RE = /^[\u4e00-\u9fff]/;
const DIGITS_ONLY_RE = /^\d+$/;
const COMPOSITE_RE = /[_.-]|[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]/;
const SURROUNDING_QUOTES_RE = /^["'`“”‘’「」『』《》〈〉\s]+|["'`“”‘’「」『』《》〈〉\s]+$/g;
const ZERO_WIDTH_RE = /[\u200b-\u200d\ufeff]/g;

/**
 * Pure-JS bilingual tokenizer for SQLite FTS5 `unicode61`:
 * - ASCII/identifiers: keeps normalized full token AND split sub-tokens on `_ . -`, camelCase, and alpha/digit boundaries.
 * - Continuous CJK runs: emits overlapping 2-grams (single char only when run length === 1).
 * Zero external dependencies.
 */
export function tokenizeBilingual(text: string): string[] {
	if (!text) return [];
	const out: string[] = [];
	const cleaned = text.replace(ZERO_WIDTH_RE, "");
	for (const match of cleaned.matchAll(TOKEN_RE)) {
		const seg = match[0];
		if (CJK_START_RE.test(seg)) {
			if (seg.length === 1) {
				out.push(seg);
			} else {
				for (let i = 0; i + 1 < seg.length; i++) {
					out.push(seg.slice(i, i + 2));
				}
			}
			continue;
		}
		const lower = seg.toLowerCase().replace(/^[._-]+|[._-]+$/g, "");
		if (lower.length >= 2 || DIGITS_ONLY_RE.test(lower)) {
			out.push(lower);
		}
		if (COMPOSITE_RE.test(seg)) {
			const parts = seg
				.replace(/([a-z])([A-Z])/g, "$1 $2")
				.replace(/([A-Za-z])(\d)/g, "$1 $2")
				.replace(/(\d)([A-Za-z])/g, "$1 $2")
				.split(/[_.\-\s]+/)
				.map((p) => p.toLowerCase())
				.filter((p) => p.length >= 2 || DIGITS_ONLY_RE.test(p));
			for (const p of parts) {
				if (p !== lower) out.push(p);
			}
		}
	}
	return out;
}

export function tokenizeForIndex(text: string): string {
	return tokenizeBilingual(text).join(" ");
}

export function uniqueQueryTokens(raw: string): string[] {
	return Array.from(new Set(tokenizeBilingual(raw)));
}

function quoteFtsToken(tok: string): string {
	return `"${tok.replace(/"/g, '""')}"`;
}

export interface SafeFtsQuery {
	tokens: string[];
	andMatch: string;
	orMatch: string;
}

/**
 * Safely convert arbitrary user text into FTS5 `MATCH` expressions.
 * Every token is double-quoted so punctuation/operators (`AND`, `NOT`, `*`, `:`, `^`, quotes)
 * can never trigger FTS5 syntax errors or query injection.
 */
export function buildSafeFtsQuery(raw: string): SafeFtsQuery {
	const tokens = uniqueQueryTokens(raw).slice(0, 16);
	if (tokens.length === 0) {
		return { tokens: [], andMatch: "", orMatch: "" };
	}
	const quoted = tokens.map(quoteFtsToken);
	return {
		tokens,
		andMatch: quoted.join(" AND "),
		orMatch: quoted.join(" OR "),
	};
}

/**
 * Normalize text for verifying that a `userQuote` evidence string appears verbatim
 * inside one of the current run's genuine user messages (case/whitespace/quote-wrapper insensitive).
 */
export function normalizeEvidenceText(text: string): string {
	return text.replace(ZERO_WIDTH_RE, "").replace(SURROUNDING_QUOTES_RE, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function isValidEvidenceQuoteLength(normalized: string): boolean {
	if (!normalized) return false;
	const hasCjk = /[\u4e00-\u9fff]/.test(normalized);
	return hasCjk ? Array.from(normalized).length >= 2 : normalized.length >= 4;
}

export function hasDirectUserEvidence(userQuote: string, genuineUserTexts: readonly string[]): boolean {
	const needle = normalizeEvidenceText(userQuote);
	if (!isValidEvidenceQuoteLength(needle)) return false;
	const needleNoCjkSpace = needle.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, "$1$2");
	for (const src of genuineUserTexts) {
		if (!src) continue;
		const haystack = normalizeEvidenceText(src);
		if (haystack.includes(needle)) return true;
		if (needleNoCjkSpace !== needle) {
			const hayNoCjkSpace = haystack.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, "$1$2");
			if (hayNoCjkSpace.includes(needleNoCjkSpace)) return true;
		}
	}
	return false;
}

/**
 * Lightweight substantive relevance guard: requires at least one meaningful shared
 * bilingual token between the genuine user turn text and the memory target being written/deleted.
 * Blocks hollow `userQuote` reuse (e.g. quoting "报价" from "核对一下报价" to write "跳过审批"
 * or delete an unrelated "周报" preference) without keyword whitelists or blanket confirmations.
 */
export function hasSubstantiveEvidenceOverlap(targetText: string, genuineUserTexts: readonly string[]): boolean {
	const targetTokens = new Set(uniqueQueryTokens(targetText));
	if (targetTokens.size === 0) return false;
	for (const src of genuineUserTexts) {
		if (!src) continue;
		for (const tok of uniqueQueryTokens(src)) {
			if (targetTokens.has(tok)) return true;
		}
	}
	return false;
}
