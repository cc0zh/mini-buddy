import { stripZeroWidth } from "./text.ts";

const TERM_SEGMENT_RE = /[A-Za-z0-9_.-]+|[\u4e00-\u9fff]+/g;
const CJK_START_RE = /^[\u4e00-\u9fff]/;
const DIGITS_ONLY_RE = /^\d+$/;
const COMPOSITE_RE = /[_.-]|[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]/;

export function tokenizeBilingual(text: string): string[] {
	if (!text) return [];
	const out: string[] = [];
	const cleaned = stripZeroWidth(text);
	for (const match of cleaned.matchAll(TERM_SEGMENT_RE)) {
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
