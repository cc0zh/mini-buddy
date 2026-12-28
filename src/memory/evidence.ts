import { collapseWhitespace, isZeroWidthChar, stripZeroWidth } from "./text.ts";
import type { MemoryUserEvidence } from "./types.ts";

const SURROUNDING_QUOTES_RE = /^["'`“”‘’「」『』《》〈〉\s]+|["'`“”‘’「」『』《》〈〉\s]+$/g;

/**
 * Normalize text for verifying that a `userQuote` evidence string appears verbatim
 * inside one of the current run's genuine user messages (case/whitespace/quote-wrapper insensitive).
 */
export function normalizeEvidenceText(text: string): string {
	return collapseWhitespace(stripZeroWidth(text).replace(SURROUNDING_QUOTES_RE, "")).toLowerCase();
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
		if (isZeroWidthChar(ch)) continue;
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
		const lower = ch.toLowerCase();
		norm += lower;
		for (let unit = 0; unit < lower.length; unit++) {
			origStarts.push(i - charLen);
			origEnds.push(i);
		}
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
	const needleNoCjkSpace = collapseCjkSpacesWithMap(needle).collapsed;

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

const CLAUSE_BREAK = /[。！!；;？?，,、\n]+|然后|但(?:是)?|不过|同时|并(?!不)且?|而/;
// Keep the terminator of the source clause even when the model stops quoting before it.
const QUESTION = /[？?]|[吗么呢][。！!…\s]*$|请问|是否|(\p{Script=Han})不\1|什么|怎么|如何|哪[种个]/u;
const NEGATE_WRITE = /(?:别|不要|不用|勿|暂不|先不|无需|不必).*?(?:记住?|保存|存入|写入|改|覆盖|更新)/;
const NEGATE_DELETE = /(?:别|不要|不用|勿|暂不|先不|无需|不必).*?(?:删|忘|清空|移除|去掉)/;
const TEMPORARY = /这一?[次回趟单轮份场]|本次|此次|单次|临时|暂且|暂时|先按|先用/;
const LASTING = /以后|今后|往后|长期|默认|永久|一律|每次|一直|平时|通常|习惯|偏好是|喜欢/;
const FRAME = /^(?:请)?(?:帮我)?(?:重新)?(?:记住|记下|以后|今后|往后|改成|改为)[：:]?$/;
const REMEMBER = /记住|记下|记得|牢记|(?:存入|写入|记入)记忆/;
const FORGET = /忘(?:记|掉)|不再记|别再记/;
const REMOVE = /删|清空|移除|去掉|撤销|取消|作废/;
const MEMORY_OBJECT = /记忆|偏好|习惯|规则|默认设置/;
const QUOTED = /["'`“‘「『《〈][^"'`”’」』》〉]*["'`”’」』》〉]/g;

function clauses(text: string): string[] {
	return stripZeroWidth(text)
		.split(CLAUSE_BREAK)
		.map((c) => c.trim())
		.filter(Boolean);
}

function prohibits(action: "write" | "delete", quote: string, text: string) {
	const negative = action === "write" ? NEGATE_WRITE : NEGATE_DELETE;
	const parts = clauses(quote);
	return clauses(text.replace(QUOTED, " ")).some((c) => {
		if (!negative.test(c)) return false;
		// An unqualified veto applies even after the preference, e.g. “……，不要记住”。
		return (
			parts.some((part) => c.includes(part)) ||
			!topicTerms(c, false).size ||
			hasSubstantiveEvidenceOverlap(quote, [c])
		);
	});
}

export function isNegatedMemoryIntent(
	action: "write" | "delete",
	userQuote: string,
	genuineUserTexts: readonly string[],
) {
	return genuineUserTexts.some((text) => prohibits(action, userQuote, text));
}

// The locator must identify one complete expression. Inspect the omitted context,
// but never copy neighboring material into the body or borrow its acceptance event.
function inspectExpression(action: "write" | "delete", quote: string, text: string) {
	const mismatch = denied(
		"USER_EVIDENCE_TARGET_MISMATCH",
		"Cite one complete instruction including its subject and qualifications.",
	);
	const at = text.indexOf(quote);
	if (at < 0 || !quote || text.indexOf(quote, at + 1) !== -1) return mismatch;
	const left = stripZeroWidth(text.slice(0, at)).split(CLAUSE_BREAK);
	const before = left.pop()!;
	const previous = left.at(-1)?.trim() ?? "";
	const tail = /[。！!；;？?\n]$/.test(quote) ? "" : stripZeroWidth(text.slice(at + quote.length));
	const boundary = CLAUSE_BREAK.exec(tail);
	const after = tail.slice(0, boundary?.index);
	const expression = stripZeroWidth(before + quote + after);
	// Treat quoted material as data. Only the enclosing request can authorize its use.
	const outside = expression.replace(QUOTED, " ");
	// A detached confirmation still qualifies this clause. Questions about another
	// subject in the next clause must not veto an independent instruction.
	const confirmation = /^[，,]\s*(?:对|是|好|行)?[吗么呢]/.test(tail.slice(after.length));
	if (QUESTION.test(outside) || /[？?]/.test(boundary?.[0] ?? "") || confirmation || previous === "请问") {
		return denied("USER_EVIDENCE_TARGET_MISMATCH", "A question does not authorize a memory change.");
	}
	const parts = clauses(quote);
	if (action === "delete") {
		const command = (s: string) => FORGET.test(s) || (REMOVE.test(s) && MEMORY_OBJECT.test(outside));
		const adjacent = (s: string) => command(s) && !topicTerms(s).size;
		if (
			parts.length !== 1 ||
			!command(outside) ||
			/照旧|保留|不变/.test(outside) ||
			!(command(quote) || adjacent(before) || adjacent(after))
		) {
			return denied("USER_DELETE_EVIDENCE_MISSING", "Cite a single explicit request to forget this memory.");
		}
		return { ok: true } as const;
	}
	if (TEMPORARY.test(expression) || (TEMPORARY.test(previous) && !LASTING.test(expression))) {
		return denied("USER_ONE_OFF_INTENT", "Apply this instruction only to the current task.");
	}
	const introduction = FRAME.test(previous) && (REMEMBER.test(previous) || LASTING.test(previous));
	const list = /(?:记住|记下).*[件项条点]事?[：:]/.test(left[0] ?? "");
	const explicit = REMEMBER.test(outside) || introduction || list;
	const preference = LASTING.test(outside) || (/改成|改为/.test(outside) && /优先|偏好|规则/.test(outside));
	if (!explicit && (outside !== expression || !preference)) return mismatch;
	if (FORGET.test(outside) || (REMOVE.test(outside) && MEMORY_OBJECT.test(outside))) return mismatch;

	// A leading request may be left out. A substantive prefix, negation, or trailing
	// qualifier may not. A colon by itself is not a request to store the following text.
	const prefix = before
		.replace(/(?<=\p{Script=Han})\s+/gu, "")
		.split(/\s/)
		.at(-1)!
		.replace(SURROUNDING_QUOTES_RE, "");
	const framing = !prefix || prefix === "请" || FRAME.test(prefix);
	const preamble = /[：:]$/.test(prefix) && (REMEMBER.test(prefix) || LASTING.test(prefix) || /^我.*改/.test(prefix));
	const wrapped = /^(?:请)?(?:把|将)$/.test(prefix) && REMEMBER.test(after);
	if ((!framing && !preamble && !wrapped) || topicTerms(after).size) return mismatch;
	if (parts.length > 1) {
		// Retain an explicitly scoped rule with its details or a dated qualifier in a
		// numbered list. Otherwise require one item per call, including for private facts.
		const scopedRule = /^(?:以后|今后|往后)/.test(parts[0]) && /^(?:一律|默认|每次)/.test(parts[1]);
		const datedItem = list && parts.length === 2 && /^\d/.test(parts[1]);
		if ((!scopedRule && !datedItem) || /[。；;\n]/.test(quote.slice(0, -1))) return mismatch;
	}
	return { ok: true } as const;
}

export function checkMemoryActionIntent(
	action: "write" | "delete",
	groundedQuote: string,
	genuineUserTexts: readonly string[],
) {
	if (isNegatedMemoryIntent(action, groundedQuote, genuineUserTexts)) {
		return denied("USER_NEGATION_DETECTED", "The user prohibited this change.");
	}
	const source = genuineUserTexts.find((text) => text.includes(groundedQuote));
	return source
		? inspectExpression(action, groundedQuote, source)
		: denied("USER_EVIDENCE_MISMATCH", "Quote a genuine user input from this run.");
}

function denied<T extends string>(code: T, reason: string) {
	return {
		ok: false,
		code,
		error: `${reason} Preserve existing memory and clarify with ask_user if necessary.`,
	} as const;
}

// ICU words, independent of FTS n-grams, token caps, ranking and query expansion.
const words = new Intl.Segmenter("zh", { granularity: "word" });
const NON_TOPIC = new Set(
	"以后 今后 往后 长期 默认 永久 一律 每次 一直 平时 通常 习惯 喜欢 记住 记下 记得 保存 写进 存入 写入 记入 改为 改成 改掉 更新 覆盖 忘掉 忘记 删除 删掉 清空 移除 去掉 撤销 作废 不再 别再 偏好 规则 记忆 重新 设置 之前 原来 刚才 关于 排序 优先 时间 不要 不用 暂不 先不 无需 不必 这条 这个 这次 我不".split(
		" ",
	),
);

function topicTerms(text: string, joinSingles = true): Set<string> {
	const terms = new Set<string>();
	let singles = "";
	for (const { segment, isWordLike } of words.segment(normalizeEvidenceText(text))) {
		if (isWordLike && segment.length === 1) {
			singles += segment;
			if (joinSingles && singles.length >= 2 && !NON_TOPIC.has(singles.slice(-2))) terms.add(singles.slice(-2));
		} else {
			singles = "";
			if (isWordLike && !NON_TOPIC.has(segment)) terms.add(segment);
		}
	}
	return terms;
}

export function hasSubstantiveEvidenceOverlap(targetText: string, genuineUserTexts: readonly string[]): boolean {
	const target = topicTerms(targetText);
	// A shared value (e.g. 不加糖) does not identify the subject being updated.
	const [first] = target;
	return genuineUserTexts.some((src) => {
		const terms = topicTerms(src);
		const [subject] = terms;
		return terms.has(first) || target.has(subject);
	});
}

export function hasSubstantiveTargetContent(text: string): boolean {
	return topicTerms(text).size > 0;
}

/** The acceptance event identifies both the source and its position in the shared SQLite log. */
export function resolveMemoryEvidence(
	action: "write" | "delete",
	userQuote: string,
	evidence: readonly MemoryUserEvidence[],
) {
	if (!userQuote.trim()) return denied("USER_EVIDENCE_MISSING", "Cite the user's exact words.");
	let chosen: MemoryUserEvidence | undefined;
	let groundedText = "";
	for (const entry of evidence) {
		const slice = extractVerbatimUserSlice(userQuote, [entry.text]);
		if (slice && (!chosen || entry.acceptEventId > chosen.acceptEventId)) {
			chosen = entry;
			groundedText = slice;
		}
	}
	if (!chosen) return denied("USER_EVIDENCE_MISMATCH", "Quote a genuine user input from this run.");
	const intent = checkMemoryActionIntent(action, groundedText, [chosen.text]);
	if (!intent.ok) return intent;
	for (const other of evidence) {
		if (other.acceptEventId > chosen.acceptEventId && prohibits(action, groundedText, other.text)) {
			return denied("USER_NEGATION_DETECTED", "A newer user input prohibits this change.");
		}
	}
	return { ok: true, evidence: chosen, groundedText } as const;
}
