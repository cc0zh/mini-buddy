export interface RunCodeStructuredError {
	code: string;
	message: string;
}

export interface RunCodeCompleteness {
	complete: boolean;
	truncated: boolean;
	reason?: string;
	hasMore?: boolean;
	nextStartLine?: number;
	nextPages?: string;
	nextPageOffset?: number;
	omittedMatches?: number;
	skippedUnreadable?: number;
	skippedTooLarge?: number;
	skippedInvalidUtf8?: number;
	skippedDepthLimit?: number;
	skippedLongLines?: number;
	skippedUnsafe?: number;
}

export interface RunCodeRawResultEnvelope {
	ok: boolean;
	isError: boolean;
	text: string;
	details: Record<string, unknown> | null;
}

export interface RunCodeProjectedResult extends RunCodeRawResultEnvelope {
	data: Record<string, unknown> | null;
	completeness?: RunCodeCompleteness;
	error?: RunCodeStructuredError;
	/** Internal worker signal: true when `data` is lossless so `text`/`details` may be non-enumerable in QuickJS. */
	dedupeTextDetails?: boolean;
}

const LISTING_HEADER_RE = /^\[(?:glob|file_list|grep)\]\s/;
const LISTING_BULLET_RE = /^-\s+\[(?:read-only|read-write)\|[^\]]*\]\s+/;

/**
 * Detect when a caller accidentally feeds a formatted display header or bullet line
 * from `glob` / `file_list` / `grep` back into `file_read` as a path.
 */
export function looksLikeListingDisplayLine(rawPath: unknown): boolean {
	if (typeof rawPath !== "string") return false;
	const trimmed = rawPath.trimStart();
	return LISTING_HEADER_RE.test(trimmed) || LISTING_BULLET_RE.test(trimmed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPathOf(entry: Record<string, unknown>): string | undefined {
	if (typeof entry.readPath === "string" && entry.readPath.length > 0) return entry.readPath;
	if (typeof entry.disambiguatePath === "string" && entry.disambiguatePath.length > 0) return entry.disambiguatePath;
	if (typeof entry.path === "string" && entry.path.length > 0) return entry.path;
	return undefined;
}

function toOptionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function buildSearchCompleteness(details: Record<string, unknown>): RunCodeCompleteness {
	const truncated = details.truncated === true;
	const complete = typeof details.scanComplete === "boolean" ? details.scanComplete : !truncated;
	const out: RunCodeCompleteness = { complete, truncated };
	if (typeof details.truncationReason === "string") out.reason = details.truncationReason;
	const nums: Array<[keyof RunCodeCompleteness, unknown]> = [
		["omittedMatches", details.omittedMatches],
		["skippedUnreadable", details.skippedUnreadable],
		["skippedTooLarge", details.skippedTooLarge],
		["skippedInvalidUtf8", details.skippedInvalidUtf8],
		["skippedDepthLimit", details.skippedDepthLimit],
		["skippedLongLines", details.skippedLongLines],
		["skippedUnsafe", details.skippedUnsafe],
	];
	for (const [key, val] of nums) {
		const n = toOptionalNumber(val);
		if (n !== undefined && n > 0) {
			(out as unknown as Record<string, unknown>)[key] = n;
		}
	}
	return out;
}

function extractStructuredError(text: string, details: Record<string, unknown> | null): RunCodeStructuredError {
	const code = details && typeof details.code === "string" && details.code.length > 0 ? details.code : "TOOL_ERROR";
	return {
		code,
		message: text.slice(0, 512),
	};
}

function projectEntryList(rawEntries: unknown): {
	entries: Array<Record<string, unknown>>;
	paths: string[];
	dirs: string[];
} {
	const entries: Array<Record<string, unknown>> = [];
	const paths: string[] = [];
	const dirs: string[] = [];
	if (!Array.isArray(rawEntries)) return { entries, paths, dirs };
	for (const item of rawEntries) {
		if (!isRecord(item)) continue;
		if (item.redactedPath === true) {
			const redactedEntry: Record<string, unknown> = { ...item };
			delete redactedEntry.readPath;
			delete redactedEntry.disambiguatePath;
			entries.push(redactedEntry);
			continue;
		}
		const readPath = readPathOf(item);
		if (!readPath) continue;
		const normalized: Record<string, unknown> = {
			...item,
			readPath,
		};
		entries.push(normalized);
		if (item.kind === "dir") {
			dirs.push(readPath);
		} else {
			paths.push(readPath);
		}
	}
	return { entries, paths, dirs };
}

/**
 * Attach typed, directly consumable `data`, `completeness`, and `error` fields
 * to a bridged tool result WITHOUT dropping existing `ok` / `isError` / `text` / `details` fields
 * and WITHOUT inflating IPC bridge byte counts (runs inside the QuickJS worker after JSON decode).
 */
export function projectToolResult(toolName: string, raw: RunCodeRawResultEnvelope): RunCodeProjectedResult {
	const details = isRecord(raw.details) ? raw.details : null;
	const base: RunCodeProjectedResult = {
		ok: raw.ok,
		isError: raw.isError,
		text: raw.text,
		details,
		data: null,
		...(raw.isError ? { error: extractStructuredError(raw.text, details) } : {}),
	};
	if (raw.isError || !details) {
		return base;
	}

	if (toolName === "file_list" && Array.isArray(details.entries)) {
		const { entries, paths, dirs } = projectEntryList(details.entries);
		const truncated = details.truncated === true;
		base.data = {
			entries,
			paths,
			dirs,
			truncated,
			writableRoots: Array.isArray(details.writableRoots) ? details.writableRoots : [],
		};
		base.completeness = {
			complete: !truncated,
			truncated,
			...(truncated ? { reason: "max_entries" } : {}),
		};
		base.dedupeTextDetails = true;
		return base;
	}

	if (toolName === "glob" && Array.isArray(details.entries)) {
		const { entries, paths, dirs } = projectEntryList(details.entries);
		const completeness = buildSearchCompleteness(details);
		base.data = {
			pattern: typeof details.pattern === "string" ? details.pattern : undefined,
			entries,
			paths,
			dirs,
			scanComplete: completeness.complete,
			truncated: completeness.truncated,
			...(completeness.reason ? { truncationReason: completeness.reason } : {}),
		};
		base.completeness = completeness;
		base.dedupeTextDetails = true;
		return base;
	}

	if (toolName === "grep" && Array.isArray(details.results)) {
		const completeness = buildSearchCompleteness(details);
		const rawFiles = details.results;
		const files: Array<Record<string, unknown>> = [];
		const paths: string[] = [];
		for (const item of rawFiles) {
			if (!isRecord(item)) continue;
			if (item.redactedPath === true) {
				const redactedFile: Record<string, unknown> = { ...item };
				delete redactedFile.readPath;
				delete redactedFile.disambiguatePath;
				files.push(redactedFile);
				continue;
			}
			const readPath = readPathOf(item);
			if (!readPath) continue;
			paths.push(readPath);
			files.push({
				...item,
				readPath,
			});
		}
		base.data = {
			pattern: typeof details.pattern === "string" ? details.pattern : undefined,
			regex: details.regex === true,
			ignoreCase: details.ignoreCase === true,
			filesSearched: toOptionalNumber(details.filesSearched) ?? 0,
			filesMatched: toOptionalNumber(details.filesMatched) ?? files.length,
			matchesReturned: toOptionalNumber(details.matchesReturned) ?? 0,
			...(completeness.omittedMatches !== undefined ? { omittedMatches: completeness.omittedMatches } : {}),
			scanComplete: completeness.complete,
			truncated: completeness.truncated,
			...(completeness.reason ? { truncationReason: completeness.reason } : {}),
			paths,
			files,
		};
		base.completeness = completeness;
		base.dedupeTextDetails = true;
		return base;
	}

	if (toolName === "file_read") {
		const kind =
			details.kind === "pdf" || details.kind === "image" || details.kind === "text" ? details.kind : "text";
		if (kind === "image") {
			base.data = {
				kind: "image",
				path: typeof details.path === "string" ? details.path : undefined,
				mimeType: details.mimeType,
				bytes: details.bytes,
				width: details.width,
				height: details.height,
				imageDelivered: details.imageDelivered === true,
				...(typeof details.degradedReason === "string" ? { degradedReason: details.degradedReason } : {}),
				...(details.mimeMismatch === true ? { mimeMismatch: true } : {}),
			};
			base.completeness = { complete: true, truncated: false };
			base.dedupeTextDetails = true;
			return base;
		}
		const rawOffset = toOptionalNumber(details.bodyStartOffset);
		const validOffset =
			rawOffset !== undefined && Number.isSafeInteger(rawOffset) && rawOffset >= 0 && rawOffset <= raw.text.length;
		if (!validOffset) {
			return base;
		}
		const rawContent = raw.text.slice(rawOffset);
		const content =
			kind !== "pdf" && details.lineNumbered === true && rawContent.length > 0
				? rawContent
						.split("\n")
						.map((line) => line.replace(/^\d+\| /, ""))
						.join("\n")
				: rawContent;
		if (kind === "pdf") {
			const nextPages = typeof details.nextPages === "string" ? details.nextPages : undefined;
			const nextPageOffset = toOptionalNumber(details.nextPageOffset);
			const truncated = details.truncated === true || nextPages !== undefined || nextPageOffset !== undefined;
			base.data = {
				kind: "pdf",
				path: typeof details.path === "string" ? details.path : undefined,
				content,
				totalPages: details.totalPages,
				pagesRequested: details.pagesRequested,
				pagesRead: Array.isArray(details.pagesRead) ? details.pagesRead : [],
				...(Array.isArray(details.partialPages) ? { partialPages: details.partialPages } : {}),
				...(Array.isArray(details.unreadRanges) ? { unreadRanges: details.unreadRanges } : {}),
				...(nextPages !== undefined ? { nextPages } : {}),
				...(details.pageOffset !== undefined ? { pageOffset: details.pageOffset } : {}),
				...(nextPageOffset !== undefined ? { nextPageOffset } : {}),
				...(details.pageTotalChars !== undefined ? { pageTotalChars: details.pageTotalChars } : {}),
				...(details.noTextDetected === true ? { noTextDetected: true } : {}),
				...(details.decodeFailed === true ? { decodeFailed: true } : {}),
				...(Array.isArray(details.missingCmaps) ? { missingCmaps: details.missingCmaps } : {}),
			};
			base.completeness = {
				complete: !truncated && details.decodeFailed !== true,
				truncated,
				...(typeof details.truncationReason === "string" ? { reason: details.truncationReason } : {}),
				...(nextPages !== undefined ? { hasMore: true, nextPages } : {}),
				...(nextPageOffset !== undefined ? { hasMore: true, nextPageOffset } : {}),
			};
			base.dedupeTextDetails = true;
			return base;
		}
		const truncated = details.truncated === true;
		const nextStartLine = toOptionalNumber(details.nextStartLine);
		base.data = {
			kind: "text",
			path: typeof details.path === "string" ? details.path : undefined,
			content,
			startLine: toOptionalNumber(details.startLine) ?? 0,
			endLine: toOptionalNumber(details.endLine) ?? 0,
			linesReturned: toOptionalNumber(details.linesReturned) ?? 0,
			...(details.totalLinesKnown !== undefined ? { totalLinesKnown: details.totalLinesKnown } : {}),
			bytesReturned: toOptionalNumber(details.bytesReturned) ?? 0,
			truncated,
			...(typeof details.truncationReason === "string" ? { truncationReason: details.truncationReason } : {}),
			...(details.partialLine === true ? { partialLine: true } : {}),
			...(details.cannotContinueByLine === true ? { cannotContinueByLine: true } : {}),
			...(nextStartLine !== undefined ? { nextStartLine } : {}),
			...(typeof details.version === "string" ? { version: details.version } : {}),
		};
		base.completeness = {
			complete: !truncated && nextStartLine === undefined,
			truncated,
			...(typeof details.truncationReason === "string" ? { reason: details.truncationReason } : {}),
			...(nextStartLine !== undefined ? { hasMore: true, nextStartLine } : {}),
		};
		base.dedupeTextDetails = true;
		return base;
	}

	if (toolName === "calculate" && typeof details.value === "number" && Number.isFinite(details.value)) {
		base.data = {
			expression: typeof details.expression === "string" ? details.expression : undefined,
			value: details.value,
		};
		base.dedupeTextDetails = true;
		return base;
	}

	return base;
}

function isProjectedBuiltinEnvelope(rec: Record<string, unknown>): boolean {
	if (typeof rec.ok !== "boolean" || typeof rec.isError !== "boolean" || rec.ok !== !rec.isError) return false;
	if (!isRecord(rec.data)) return false;
	const data = rec.data;
	// file_read (text / pdf / image)
	if (
		(data.kind === "text" && typeof data.content === "string" && typeof data.linesReturned === "number") ||
		(data.kind === "pdf" && typeof data.content === "string" && typeof data.totalPages === "number") ||
		(data.kind === "image" && typeof data.imageDelivered === "boolean")
	) {
		return true;
	}
	// file_list
	if (
		Array.isArray(data.entries) &&
		Array.isArray(data.paths) &&
		Array.isArray(data.dirs) &&
		Array.isArray(data.writableRoots)
	) {
		return true;
	}
	// glob
	if (
		Array.isArray(data.entries) &&
		Array.isArray(data.paths) &&
		Array.isArray(data.dirs) &&
		typeof data.scanComplete === "boolean"
	) {
		return true;
	}
	// grep
	if (
		Array.isArray(data.files) &&
		Array.isArray(data.paths) &&
		typeof data.filesSearched === "number" &&
		typeof data.filesMatched === "number"
	) {
		return true;
	}
	// calculate
	if (typeof data.value === "number" && typeof data.expression === "string") {
		return true;
	}
	return false;
}

/**
 * Count bridged tool-result envelopes (both unprojected `{ ok, isError, text, details }`
 * and projected built-in `{ ok, isError, data }` shapes after non-enumerable deduplication)
 * without falsely matching ordinary business objects or leaking content.
 */
export function countRawToolEnvelopes(value: unknown, maxVisit = 200): number {
	let count = 0;
	let visited = 0;
	const walk = (node: unknown, depth: number): void => {
		if (visited >= maxVisit || depth > 5 || node === null || typeof node !== "object") return;
		visited++;
		if (Array.isArray(node)) {
			for (const item of node) {
				walk(item, depth + 1);
				if (visited >= maxVisit) return;
			}
			return;
		}
		const rec = node as Record<string, unknown>;
		const isLegacyRaw =
			typeof rec.ok === "boolean" &&
			typeof rec.isError === "boolean" &&
			typeof rec.text === "string" &&
			"details" in rec;
		if (isLegacyRaw || isProjectedBuiltinEnvelope(rec)) {
			count++;
			return;
		}
		for (const val of Object.values(rec)) {
			walk(val, depth + 1);
			if (visited >= maxVisit) return;
		}
	};
	walk(value, 0);
	return count;
}
