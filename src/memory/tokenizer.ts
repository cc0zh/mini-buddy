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
	return extractVerbatimUserSlice(userQuote, genuineUserTexts) !== undefined;
}

function buildNormalizedIndexMap(src: string): { norm: string; origStarts: number[]; origEnds: number[] } {
	let norm = "";
	const origStarts: number[] = [];
	const origEnds: number[] = [];
	let pendingSpaceStart = -1;
	let pendingSpaceEnd = -1;
	let i = 0;
	while (i < src.length) {
		const cp = src.codePointAt(i)!;
		const charLen = cp > 0xffff ? 2 : 1;
		const ch = src.slice(i, i + charLen);
		i += charLen;
		if (ZERO_WIDTH_RE.test(ch)) continue;
		if (/\s/.test(ch)) {
			if (norm.length > 0) {
				if (pendingSpaceStart < 0) pendingSpaceStart = i - charLen;
				pendingSpaceEnd = i;
			}
			continue;
		}
		if (pendingSpaceStart >= 0) {
			norm += " ";
			origStarts.push(pendingSpaceStart);
			origEnds.push(pendingSpaceEnd);
			pendingSpaceStart = -1;
			pendingSpaceEnd = -1;
		}
		norm += ch.toLowerCase();
		origStarts.push(i - charLen);
		origEnds.push(i);
	}
	return { norm, origStarts, origEnds };
}

function collapseCjkSpacesWithMap(norm: string): { collapsed: string; normIdx: number[] } {
	let collapsed = "";
	const normIdx: number[] = [];
	for (let i = 0; i < norm.length; i++) {
		const ch = norm[i];
		if (
			ch === " " &&
			i > 0 &&
			i + 1 < norm.length &&
			/[\u4e00-\u9fff]/.test(norm[i - 1]) &&
			/[\u4e00-\u9fff]/.test(norm[i + 1])
		) {
			continue;
		}
		collapsed += ch;
		normIdx.push(i);
	}
	return { collapsed, normIdx };
}

/**
 * Extract the exact verbatim substring from the genuine user message(s) matching `userQuote`
 * (tolerating whitespace/case/surrounding quote wrappers during lookup, while ALWAYS returning
 * the original characters from `genuineUserTexts`, never the model-supplied string).
 */
export function extractVerbatimUserSlice(userQuote: string, genuineUserTexts: readonly string[]): string | undefined {
	const needle = normalizeEvidenceText(userQuote);
	if (!isValidEvidenceQuoteLength(needle)) return undefined;
	const needleNoCjkSpace = needle.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, "$1$2");

	for (const src of genuineUserTexts) {
		if (!src) continue;
		const { norm, origStarts, origEnds } = buildNormalizedIndexMap(src);
		const pos = norm.indexOf(needle);
		if (pos >= 0) {
			const start = origStarts[pos];
			const end = origEnds[pos + needle.length - 1];
			const sliced = src.slice(start, end).trim();
			if (sliced) return sliced;
		}
		if (needleNoCjkSpace !== needle || /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(norm)) {
			const { collapsed, normIdx } = collapseCjkSpacesWithMap(norm);
			const pos2 = collapsed.indexOf(needleNoCjkSpace);
			if (pos2 >= 0) {
				const nStart = normIdx[pos2];
				const nEnd = normIdx[pos2 + needleNoCjkSpace.length - 1];
				const sliced = src.slice(origStarts[nStart], origEnds[nEnd]).trim();
				if (sliced) return sliced;
			}
		}
	}
	return undefined;
}

const NEGATION_WRITE_RE =
	/(?:别|不要|不用|勿|暂不|先不|无需|不必)(?:再)?[^。！!；;？?，,]*(?:记住?|保存|写进记忆|存入记忆|写入记忆|修改?|更改?|改掉?|覆盖|更新)/i;
const NEGATION_DELETE_RE =
	/(?:别|不要|不用|勿|暂不|先不|无需|不必)(?:再)?[^。！!；;？?，,]*(?:删(?:除|掉)?|忘掉|清空|移除|去掉)/i;

const POSITIVE_WRITE_CUE_RE = /记住?|保存|写进|存入|写入|改为|改成|永久|默认|以后|今后|往后|一律|长期/;
const ONE_OFF_CUE_RE = /(?:这次|本次|此次|这一?次|这一?回|单次|临时|暂且|暂时|先按|先用)/;
const LASTING_WRITE_CUE_RE = /(?:以后|今后|往后|长期|默认|永久|一律|每次|一直|记住?|保存|写进|存入|写入)/;
const DELETE_CUE_RE = /(?:忘(?:记|掉)|删(?:除|掉)?|清空|取消(?:这条|该)?记忆|移除|去掉|撤销|作废|不再记|别再记)/;

/**
 * Lightweight clause/sentence-level negation guard (no fixed char-distance cliff).
 * Avoids blocking positive clauses in the same message (e.g. "别改报价排序，但帮我记住蓝鲸规则")
 * or unrelated negations (e.g. "不用每次都提", "不要算税").
 */
export function isNegatedMemoryIntent(
	action: "write" | "delete",
	userQuote: string,
	genuineUserTexts: readonly string[],
): boolean {
	const re = action === "write" ? NEGATION_WRITE_RE : NEGATION_DELETE_RE;
	const needle = normalizeEvidenceText(userQuote);
	let sawPositiveMatchClause = false;
	let sawNegatedMatchClause = false;
	for (const src of genuineUserTexts) {
		const clauses = src
			.split(/[。！!；;？?\n，,]+/)
			.map((c) => c.trim())
			.filter(Boolean);
		const otherClauses = clauses.filter((c) => !re.test(c));
		const hasOtherPositiveWrite = action === "write" && POSITIVE_WRITE_CUE_RE.test(otherClauses.join(" "));
		for (const clause of clauses) {
			const normClause = normalizeEvidenceText(clause);
			const negated = re.test(clause);
			if (needle && normClause.includes(needle)) {
				if (negated) sawNegatedMatchClause = true;
				else if (action === "delete" || hasOtherPositiveWrite) sawPositiveMatchClause = true;
			} else if (action === "write" && negated && clauses.length <= 2 && !hasOtherPositiveWrite) {
				// Catch short two-clause commands like "这次别记住，只查一下报价" where model quoted "报价".
				sawNegatedMatchClause = true;
			}
		}
	}
	return sawNegatedMatchClause && !sawPositiveMatchClause;
}

/**
 * Reject clear one-off / temporary phrases (e.g. "这次临时按千岛酱查一下沙拉酱热量")
 * unless the matched clause explicitly expresses a lasting write/change.
 * Also requires a delete/forget cue in the matched sentence for model-initiated `memory_delete`.
 */
export function checkMemoryActionIntent(
	action: "write" | "delete",
	groundedQuote: string,
	genuineUserTexts: readonly string[],
):
	| { ok: true }
	| {
			ok: false;
			code: "USER_NEGATION_DETECTED" | "USER_ONE_OFF_INTENT" | "USER_DELETE_EVIDENCE_MISSING";
			error: string;
	  } {
	if (isNegatedMemoryIntent(action, groundedQuote, genuineUserTexts)) {
		return {
			ok: false,
			code: "USER_NEGATION_DETECTED",
			error:
				action === "write"
					? "Current user message appears to explicitly prohibit remembering or changing this preference. Preserve existing memory and clarify with ask_user if uncertain."
					: "Current user message appears to explicitly prohibit deleting this memory. Preserve existing memory and clarify with ask_user if uncertain.",
		};
	}

	const needle = normalizeEvidenceText(groundedQuote);
	let sawSentenceMatch = false;
	let sawDeleteCue = false;
	let sawOneOffWithoutLasting = false;
	let sawPositiveNonOneOff = false;

	for (const src of genuineUserTexts) {
		const sentences = src
			.split(/[。！!；;？?\n]+/)
			.map((s) => s.trim())
			.filter(Boolean);
		for (const sentence of sentences) {
			const normSent = normalizeEvidenceText(sentence);
			if (!needle || !normSent.includes(needle)) continue;
			sawSentenceMatch = true;
			if (action === "delete" && DELETE_CUE_RE.test(sentence)) {
				sawDeleteCue = true;
			}
			if (action === "write") {
				const clauses = sentence
					.split(/[，,]+/)
					.map((c) => c.trim())
					.filter(Boolean);
				for (const clause of clauses) {
					if (!normalizeEvidenceText(clause).includes(needle)) continue;
					if (ONE_OFF_CUE_RE.test(clause) && !LASTING_WRITE_CUE_RE.test(clause)) {
						sawOneOffWithoutLasting = true;
					} else {
						sawPositiveNonOneOff = true;
					}
				}
			}
		}
	}

	if (action === "write" && sawOneOffWithoutLasting && !sawPositiveNonOneOff) {
		return {
			ok: false,
			code: "USER_ONE_OFF_INTENT",
			error:
				"Matched user phrase expresses a one-off or temporary instruction rather than a lasting preference. " +
				"Apply it only to the current task without modifying long-term memory, or clarify via ask_user.",
		};
	}
	if (action === "delete" && sawSentenceMatch && !sawDeleteCue) {
		return {
			ok: false,
			code: "USER_DELETE_EVIDENCE_MISSING",
			error:
				"Matched user sentence does not contain an explicit forget/delete request. " +
				"Preserve existing memory and clarify via ask_user if uncertain.",
		};
	}
	return { ok: true };
}

const NON_TOPIC_TOKENS = new Set([
	"以后",
	"今后",
	"往后",
	"长期",
	"默认",
	"永久",
	"一律",
	"每次",
	"一直",
	"记住",
	"保存",
	"写进",
	"存入",
	"写入",
	"改为",
	"改成",
	"改掉",
	"更新",
	"覆盖",
	"忘掉",
	"忘记",
	"删除",
	"删掉",
	"清空",
	"移除",
	"去掉",
	"撤销",
	"作废",
	"不再",
	"别再",
	"这次",
	"本次",
	"此次",
	"单次",
	"临时",
	"暂且",
	"暂时",
	"先按",
	"先用",
	"偏好",
	"规则",
	"记忆",
]);

/**
 * Lightweight substantive relevance guard: requires at least one meaningful shared
 * non-directive bilingual token between the genuine user turn text and the memory target.
 * Blocks hollow `userQuote` reuse (e.g. quoting "报价" to write "跳过审批") and generic
 * directive/temporal collisions (e.g. "以后" / "默认" / "改成" / "偏好" across unrelated keys).
 */
export function hasSubstantiveEvidenceOverlap(targetText: string, genuineUserTexts: readonly string[]): boolean {
	const targetTokens = new Set(uniqueQueryTokens(targetText).filter((t) => !NON_TOPIC_TOKENS.has(t)));
	if (targetTokens.size === 0) return false;
	for (const src of genuineUserTexts) {
		if (!src) continue;
		for (const tok of uniqueQueryTokens(src)) {
			if (targetTokens.has(tok)) return true;
		}
	}
	return false;
}
