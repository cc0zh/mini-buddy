import { type Dirent, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import {
	compareKey,
	findMatchingRoot,
	isSensitiveRelativePath,
	isSensitiveSegmentName,
	resolveAllowedRoots,
	resolveAndAuthorizePath,
	toDisplayRelativePath,
} from "./path-security.ts";

export const DEFAULT_GLOB_MAX_RESULTS = 100;
export const MAX_GLOB_RESULTS = 500;
export const DEFAULT_GLOB_MAX_VISITED = 10_000;
export const DEFAULT_GLOB_MAX_DEPTH = 20;
export const DEFAULT_GLOB_TIMEOUT_MS = 5_000;
export const DEFAULT_GLOB_MAX_OUTPUT_BYTES = 16_384;

export const DEFAULT_GREP_MAX_MATCHES = 50;
export const MAX_GREP_MATCHES = 200;
export const DEFAULT_GREP_MAX_MATCHES_PER_FILE = 20;
export const MAX_GREP_MATCHES_PER_FILE = 100;
export const DEFAULT_GREP_MAX_CONTEXT_LINES = 5;
export const DEFAULT_GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_GREP_MAX_FILES_SCANNED = 5_000;
export const DEFAULT_GREP_MAX_OUTPUT_BYTES = 16_384;
export const DEFAULT_GREP_TIMEOUT_MS = 5_000;
const MAX_LINE_PREVIEW_CHARS = 400;
const MAX_GREP_PATTERN_LENGTH = 200;
const MAX_BRACE_EXPANSIONS = 16;
const MAX_GLOB_PATTERN_LENGTH = 240;
const BINARY_SNIFF_BYTES = 8_192;

const SKIPPED_DEFAULT_DIRS = new Set([".git", "node_modules"]);

export type GlobTruncationReason = "max_results" | "max_visited" | "max_output_bytes" | "timeout";

export interface GlobEntry {
	path: string;
	rootLabel: string;
	access: "read-only" | "read-write";
	kind: "file" | "dir";
	sizeBytes?: number;
	disambiguatePath?: string;
}

export interface GlobDetails {
	ok: boolean;
	code?: string;
	pattern?: string;
	entries?: GlobEntry[];
	totalMatchedReturned?: number;
	totalVisited?: number;
	skippedUnreadable?: number;
	skippedUnsafe?: number;
	skippedDepthLimit?: number;
	truncated?: boolean;
	truncationReason?: GlobTruncationReason;
}

export interface GlobToolOptions {
	readRoots: readonly string[];
	writeRoots?: readonly string[];
	maxResults?: number;
	maxVisited?: number;
	maxDepth?: number;
	maxOutputBytes?: number;
	timeoutMs?: number;
}

export type GrepTruncationReason = "max_matches" | "max_files_scanned" | "max_output_bytes" | "timeout";

export interface GrepContextLine {
	line: number;
	text: string;
	isMatch: boolean;
	truncatedLine?: boolean;
}

export interface GrepFileMatch {
	path: string;
	rootLabel: string;
	access: "read-only" | "read-write";
	disambiguatePath?: string;
	matches: Array<{ line: number; text: string; truncatedLine?: boolean }>;
	context?: GrepContextLine[];
	fileMatchesTruncated?: boolean;
}

export interface GrepDetails {
	ok: boolean;
	code?: string;
	pattern?: string;
	regex?: boolean;
	ignoreCase?: boolean;
	filesSearched?: number;
	filesMatched?: number;
	matchesReturned?: number;
	skippedBinary?: number;
	skippedInvalidUtf8?: number;
	skippedTooLarge?: number;
	skippedUnreadable?: number;
	skippedUnsafe?: number;
	skippedLongLines?: number;
	truncated?: boolean;
	truncationReason?: GrepTruncationReason;
	results?: GrepFileMatch[];
}

export interface GrepToolOptions {
	readRoots: readonly string[];
	writeRoots?: readonly string[];
	maxMatches?: number;
	maxMatchesPerFile?: number;
	maxFileBytes?: number;
	maxFilesScanned?: number;
	maxOutputBytes?: number;
	timeoutMs?: number;
}

function errorResult<T extends { ok: boolean; code?: string }>(message: string, code: string): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, code } as T,
		isError: true,
	};
}

function truncateUtf8(text: string, maxBytes: number): { value: string; bytes: number; cut: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return { value: text, bytes: buf.byteLength, cut: false };
	if (maxBytes <= 0) return { value: "", bytes: 0, cut: true };
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	const slice = buf.subarray(0, end);
	return { value: slice.toString("utf8"), bytes: slice.byteLength, cut: true };
}

function truncateLineChars(line: string, maxChars = MAX_LINE_PREVIEW_CHARS): { text: string; truncated: boolean } {
	const clean = line.replace(/\r$/, "");
	const pts = Array.from(clean);
	if (pts.length <= maxChars) return { text: clean, truncated: false };
	return { text: `${pts.slice(0, maxChars).join("")}…`, truncated: true };
}

function dedupeRoots(roots: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const r of roots) {
		const k = compareKey(r);
		if (!seen.has(k)) {
			seen.add(k);
			out.push(r);
		}
	}
	return out;
}

function findMostSpecificRoot(target: string, roots: readonly string[], allowRootSelf: boolean): string | undefined {
	let best: string | undefined;
	for (const root of roots) {
		const matched = findMatchingRoot(target, [root], allowRootSelf);
		if (matched && (!best || matched.length > best.length)) {
			best = matched;
		}
	}
	return best;
}

function normalizeGlobInput(raw: string): string {
	return raw
		.trim()
		.replace(/\\/g, "/")
		.replace(/^(?:\.\/)+/, "")
		.replace(/\/+/g, "/")
		.replace(/\/$/, "");
}

/**
 * Bounded brace expansion (`*.{ts,js}` -> `["*.ts", "*.js"]`) rejecting excessive nesting/fan-out.
 */
function expandGlobBraces(pattern: string): { ok: true; patterns: string[] } | { ok: false; message: string } {
	const results: string[] = [pattern];
	let idx = 0;
	while (idx < results.length) {
		const cur = results[idx];
		const open = cur.indexOf("{");
		if (open === -1) {
			idx++;
			continue;
		}
		let depth = 0;
		let close = -1;
		const parts: string[] = [];
		let segStart = open + 1;
		for (let i = open; i < cur.length; i++) {
			const ch = cur[i];
			if (ch === "{") {
				depth++;
			} else if (ch === "}") {
				depth--;
				if (depth === 0) {
					parts.push(cur.slice(segStart, i));
					close = i;
					break;
				}
			} else if (ch === "," && depth === 1) {
				parts.push(cur.slice(segStart, i));
				segStart = i + 1;
			}
		}
		if (close === -1) {
			// Unmatched brace: treat literally by advancing past it.
			idx++;
			continue;
		}
		if (results.length - 1 + parts.length > MAX_BRACE_EXPANSIONS) {
			return {
				ok: false,
				message: `Glob brace expansion exceeds maximum allowed branches (${MAX_BRACE_EXPANSIONS}).`,
			};
		}
		const prefix = cur.slice(0, open);
		const suffix = cur.slice(close + 1);
		const expanded = parts.map((p) => `${prefix}${p}${suffix}`);
		results.splice(idx, 1, ...expanded);
	}
	return { ok: true, patterns: Array.from(new Set(results)) };
}

type SegmentToken =
	| { kind: "star" }
	| { kind: "qmark" }
	| { kind: "lit"; ch: string }
	| { kind: "class"; negate: boolean; ranges: Array<{ from: string; to: string }> };

function tokenizeGlobSegment(segment: string, ignoreCase: boolean): SegmentToken[] {
	const norm = (c: string) => (ignoreCase ? c.toLowerCase() : c);
	const tokens: SegmentToken[] = [];
	const chars = Array.from(segment);
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (ch === "*") {
			if (tokens[tokens.length - 1]?.kind !== "star") {
				tokens.push({ kind: "star" });
			}
		} else if (ch === "?") {
			tokens.push({ kind: "qmark" });
		} else if (ch === "[") {
			const close = chars.indexOf("]", i + 1);
			if (close === -1 || close === i + 1) {
				tokens.push({ kind: "lit", ch: norm(ch) });
				continue;
			}
			let pos = i + 1;
			let negate = false;
			if (chars[pos] === "!" || chars[pos] === "^") {
				negate = true;
				pos++;
			}
			const ranges: Array<{ from: string; to: string }> = [];
			while (pos < close) {
				const c = norm(chars[pos]);
				if (pos + 2 < close && chars[pos + 1] === "-") {
					const end = norm(chars[pos + 2]);
					ranges.push({ from: c <= end ? c : end, to: c <= end ? end : c });
					pos += 3;
				} else {
					ranges.push({ from: c, to: c });
					pos++;
				}
			}
			tokens.push({ kind: "class", negate, ranges });
			i = close;
		} else {
			tokens.push({ kind: "lit", ch: norm(ch) });
		}
	}
	return tokens;
}

/**
 * Iterative O(N*M) wildcard segment matcher — completely immune to ReDoS backtracking.
 */
function matchSegmentTokens(tokens: readonly SegmentToken[], text: string, ignoreCase: boolean): boolean {
	const chars = Array.from(ignoreCase ? text.toLowerCase() : text);
	let ti = 0;
	let si = 0;
	let starTi = -1;
	let starSi = 0;

	const matchChar = (tok: SegmentToken, ch: string): boolean => {
		if (tok.kind === "qmark") return true;
		if (tok.kind === "lit") return tok.ch === ch;
		if (tok.kind === "class") {
			const hit = tok.ranges.some((r) => ch >= r.from && ch <= r.to);
			return tok.negate ? !hit : hit;
		}
		return false;
	};

	while (si < chars.length) {
		if (ti < tokens.length && tokens[ti].kind === "star") {
			starTi = ti++;
			starSi = si;
		} else if (ti < tokens.length && matchChar(tokens[ti], chars[si])) {
			ti++;
			si++;
		} else if (starTi !== -1) {
			ti = starTi + 1;
			si = ++starSi;
		} else {
			return false;
		}
	}
	while (ti < tokens.length && tokens[ti].kind === "star") ti++;
	return ti === tokens.length;
}

/**
 * Iterative DP segment-array matcher supporting `**` across zero or more path segments.
 * Completely immune to catastrophic backtracking (no JS RegExp generated from glob input).
 */
function matchGlobSegments(
	patternSegs: readonly (SegmentToken[] | "**")[],
	pathSegs: readonly string[],
	ignoreCase: boolean,
): boolean {
	const pLen = patternSegs.length;
	const sLen = pathSegs.length;
	let pi = 0;
	let si = 0;
	let globstarPi = -1;
	let globstarSi = 0;

	while (si < sLen) {
		if (pi < pLen && patternSegs[pi] === "**") {
			globstarPi = pi++;
			globstarSi = si;
		} else if (pi < pLen && matchSegmentTokens(patternSegs[pi] as SegmentToken[], pathSegs[si], ignoreCase)) {
			pi++;
			si++;
		} else if (globstarPi !== -1) {
			pi = globstarPi + 1;
			si = ++globstarSi;
		} else {
			return false;
		}
	}
	while (pi < pLen && patternSegs[pi] === "**") pi++;
	return pi === pLen;
}

export interface CompiledGlobMatcher {
	readonly raw: string;
	readonly patterns: readonly string[];
	match(posixRelPath: string): boolean;
}

export function buildSafeGlobMatcher(
	rawPattern: string,
	options: { ignoreCase?: boolean } = {},
): { ok: true; matcher: CompiledGlobMatcher } | { ok: false; message: string } {
	if (typeof rawPattern !== "string" || rawPattern.trim().length === 0) {
		return { ok: false, message: "Glob pattern must be a non-empty string." };
	}
	if (rawPattern.length > MAX_GLOB_PATTERN_LENGTH) {
		return { ok: false, message: `Glob pattern exceeds maximum length (${MAX_GLOB_PATTERN_LENGTH} chars).` };
	}
	if (rawPattern.includes("\0")) {
		return { ok: false, message: "Glob pattern must not contain NUL bytes." };
	}
	const expanded = expandGlobBraces(rawPattern);
	if (!expanded.ok) return expanded;

	const ignoreCase = options.ignoreCase ?? process.platform === "win32";
	const compiled: Array<{ basenameOnly: boolean; segs: (SegmentToken[] | "**")[] }> = [];
	for (const p of expanded.patterns) {
		const norm = normalizeGlobInput(p);
		if (!norm) {
			return { ok: false, message: "Glob pattern contains an empty branch." };
		}
		if (norm.split("/").some((s) => s === "..")) {
			return { ok: false, message: "Glob pattern must not contain parent traversal ('..')." };
		}
		const hasSlash = norm.includes("/");
		const rawSegs = norm.split("/").filter(Boolean);
		const segs: (SegmentToken[] | "**")[] = [];
		for (const seg of rawSegs) {
			if (seg === "**") {
				if (segs[segs.length - 1] !== "**") segs.push("**");
			} else {
				segs.push(tokenizeGlobSegment(seg, ignoreCase));
			}
		}
		compiled.push({ basenameOnly: !hasSlash, segs });
	}

	return {
		ok: true,
		matcher: {
			raw: rawPattern,
			patterns: expanded.patterns,
			match(posixRelPath: string) {
				const clean = posixRelPath
					.replace(/\\/g, "/")
					.replace(/^(?:\.\/)+/, "")
					.replace(/^\/+/, "");
				if (!clean) return false;
				const pathSegs = clean.split("/").filter(Boolean);
				const base = pathSegs[pathSegs.length - 1];
				for (const item of compiled) {
					if (item.basenameOnly) {
						if (matchGlobSegments(item.segs, [base], ignoreCase)) return true;
					} else if (matchGlobSegments(item.segs, pathSegs, ignoreCase)) {
						return true;
					}
				}
				return false;
			},
		},
	};
}

/**
 * Conservatively validate a user/model-supplied regex against catastrophic backtracking (ReDoS).
 * Rejects backreferences, lookarounds, nested quantifiers, and oversized patterns.
 */
export function validateSafeRegex(
	pattern: string,
	ignoreCase: boolean,
): { ok: true; regex: RegExp } | { ok: false; message: string } {
	if (typeof pattern !== "string" || pattern.length === 0) {
		return { ok: false, message: "Regex pattern must be a non-empty string." };
	}
	if (pattern.length > MAX_GREP_PATTERN_LENGTH) {
		return { ok: false, message: `Regex pattern exceeds maximum length (${MAX_GREP_PATTERN_LENGTH} chars).` };
	}
	if (pattern.includes("\0")) {
		return { ok: false, message: "Regex pattern must not contain NUL bytes." };
	}

	// Scan tokens outside character classes to reject backreferences, lookarounds, and nested quantifiers.
	let inClass = false;
	let escaped = false;
	const groupHasQuantifier: boolean[] = [];
	const groupHasAlternation: boolean[] = [];

	const readQuantifierEnd = (idx: number): number => {
		const ch = pattern[idx];
		if (ch === "*" || ch === "+" || ch === "?") {
			return idx + (pattern[idx + 1] === "?" ? 1 : 0);
		}
		if (ch === "{") {
			const close = pattern.indexOf("}", idx + 1);
			if (close !== -1) {
				const spec = pattern.slice(idx + 1, close);
				if (/^\d+(?:,\d*)?$/.test(spec)) {
					return close + (pattern[close + 1] === "?" ? 1 : 0);
				}
			}
		}
		return -1;
	};

	const markQuantifier = () => {
		for (let g = 0; g < groupHasQuantifier.length; g++) {
			groupHasQuantifier[g] = true;
		}
	};

	let lastAtomWasQuantified = false;
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (escaped) {
			if (!inClass && /^[1-9]$/.test(ch)) {
				return { ok: false, message: "Backreferences are not allowed in grep regex patterns." };
			}
			escaped = false;
			lastAtomWasQuantified = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (inClass) {
			if (ch === "]") inClass = false;
			continue;
		}
		if (ch === "[") {
			inClass = true;
			lastAtomWasQuantified = false;
			continue;
		}
		if (ch === "(") {
			if (pattern[i + 1] === "?") {
				const mod = pattern[i + 2];
				if (mod === "=" || mod === "!" || mod === "<") {
					return { ok: false, message: "Lookahead/lookbehind assertions are not allowed in grep regex patterns." };
				}
				if (mod !== ":") {
					return { ok: false, message: "Unsupported group syntax in grep regex pattern." };
				}
				i += 2;
			}
			groupHasQuantifier.push(false);
			groupHasAlternation.push(false);
			lastAtomWasQuantified = false;
			continue;
		}
		if (ch === "|") {
			if (groupHasAlternation.length > 0) {
				groupHasAlternation[groupHasAlternation.length - 1] = true;
			}
			lastAtomWasQuantified = false;
			continue;
		}
		if (ch === ")") {
			if (groupHasQuantifier.length === 0) {
				return { ok: false, message: "Unmatched closing parenthesis in regex pattern." };
			}
			const hadQuant = groupHasQuantifier.pop() ?? false;
			const hadAlt = groupHasAlternation.pop() ?? false;
			const qEnd = readQuantifierEnd(i + 1);
			if (qEnd !== -1) {
				if (hadQuant) {
					return {
						ok: false,
						message:
							"Nested quantifiers are rejected in grep regex patterns to prevent catastrophic backtracking.",
					};
				}
				if (hadAlt) {
					return {
						ok: false,
						message:
							"Quantified alternation groups are rejected in grep regex patterns to prevent catastrophic backtracking.",
					};
				}
				markQuantifier();
				i = qEnd;
				lastAtomWasQuantified = true;
			} else {
				if (hadQuant) markQuantifier();
				lastAtomWasQuantified = false;
			}
			continue;
		}
		const qEnd = readQuantifierEnd(i);
		if (qEnd !== -1) {
			if (lastAtomWasQuantified) {
				return {
					ok: false,
					message: "Stacked quantifiers are rejected in grep regex patterns.",
				};
			}
			// Check unbounded wildcard followed by another unbounded quantifier is handled naturally at line level.
			markQuantifier();
			i = qEnd;
			lastAtomWasQuantified = true;
			continue;
		}
		lastAtomWasQuantified = false;
	}

	if (inClass) {
		return { ok: false, message: "Unterminated character class in regex pattern." };
	}
	if (groupHasQuantifier.length > 0) {
		return { ok: false, message: "Unmatched opening parenthesis in regex pattern." };
	}

	try {
		const flags = ignoreCase ? "i" : "";
		return { ok: true, regex: new RegExp(pattern, flags) };
	} catch (err) {
		return {
			ok: false,
			message: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

interface SearchTargetRoot {
	dir: string;
	baseRoot: string;
}

async function resolveSearchScope(
	rawPath: string | undefined,
	allRoots: readonly string[],
	signal?: AbortSignal,
): Promise<
	| { ok: true; targets: SearchTargetRoot[]; isSingleFile?: { realPath: string; root: string; displayPath: string } }
	| { ok: false; code: string; message: string }
> {
	if (allRoots.length === 0) {
		return { ok: false, code: "NO_ALLOWED_ROOTS", message: "No directory has been granted for searching." };
	}
	const requested = rawPath?.trim() || ".";
	if (requested === "." || requested === "./" || requested === ".\\") {
		return { ok: true, targets: allRoots.map((r) => ({ dir: r, baseRoot: r })) };
	}
	const auth = await resolveAndAuthorizePath(requested, allRoots, signal, { allowRootSelf: true });
	if (!auth.ok) return { ok: false, code: auth.code, message: auth.message };
	try {
		const st = await fs.stat(auth.target.realPath);
		if (st.isFile()) {
			return {
				ok: true,
				targets: [],
				isSingleFile: auth.target,
			};
		}
		if (!st.isDirectory()) {
			return {
				ok: false,
				code: "NOT_REGULAR_FILE",
				message: "Target path is neither a regular file nor a directory.",
			};
		}
	} catch {
		return { ok: false, code: "READ_ERROR", message: "Unable to inspect the requested search path." };
	}
	return { ok: true, targets: [{ dir: auth.target.realPath, baseRoot: auth.target.realPath }] };
}

function normalizePosLimit(value: number | undefined, fallback: number, max: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1) return fallback;
	return Math.min(value, max);
}

/**
 * Create the restricted read-only `glob` tool bound to caller-granted directories.
 */
export function createGlobTool(options: GlobToolOptions): AgentTool<any, GlobDetails> {
	const readOnlyResolved = resolveAllowedRoots(options.readRoots);
	const writeResolved = dedupeRoots(resolveAllowedRoots(options.writeRoots ?? []));
	const allRoots = dedupeRoots([...readOnlyResolved, ...writeResolved]);
	const defaultMaxResults = normalizePosLimit(options.maxResults, DEFAULT_GLOB_MAX_RESULTS, MAX_GLOB_RESULTS);
	const maxVisited = normalizePosLimit(options.maxVisited, DEFAULT_GLOB_MAX_VISITED, 100_000);
	const maxDepth = normalizePosLimit(options.maxDepth, DEFAULT_GLOB_MAX_DEPTH, 50);
	const maxOutputBytes = normalizePosLimit(options.maxOutputBytes, DEFAULT_GLOB_MAX_OUTPUT_BYTES, 128 * 1024);
	const timeoutMs = normalizePosLimit(options.timeoutMs, DEFAULT_GLOB_TIMEOUT_MS, 30_000);

	const parameters = obj({
		pattern: str({
			minLength: 1,
			description:
				"Glob pattern (e.g. '*.md', '**/*.ts', 'docs/*.{pdf,docx}'). Patterns without '/' match basenames in any nested directory.",
		}),
		path: opt(
			str({
				description:
					"Optional directory path inside an authorized directory (omit or '.' to search all granted roots).",
			}),
		),
		maxResults: opt(
			int({
				minimum: 1,
				maximum: MAX_GLOB_RESULTS,
				description: `Maximum matching entries to return (default ${defaultMaxResults}, max ${MAX_GLOB_RESULTS}).`,
			}),
		),
	});

	return {
		name: "glob",
		label: "Glob Files",
		description:
			"Find files and directories matching a glob pattern inside explicitly granted directories (read-only, no shell). Supports '*', '?', '**', '[abc]', and '{a,b}'. Hides sensitive files/dirs, skips symlink escapes, handles CJK/space paths, and reports truncation or unreadable directories clearly.",
		parameters,
		replay: "safe",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			const compiled = buildSafeGlobMatcher(params.pattern);
			if (!compiled.ok) return errorResult(compiled.message, "INVALID_PATTERN");

			const scope = await resolveSearchScope(params.path, allRoots, signal);
			if (!scope.ok) return errorResult(scope.message, scope.code);

			const cap = normalizePosLimit(params.maxResults, defaultMaxResults, MAX_GLOB_RESULTS);
			const deadline = Date.now() + timeoutMs;

			let totalVisited = 0;
			let skippedUnreadable = 0;
			let skippedUnsafe = 0;
			let skippedDepthLimit = 0;
			let truncated = false;
			let truncationReason: GlobTruncationReason | undefined;

			const seenRealDirs = new Set<string>();
			const seenRealEntries = new Set<string>();
			const internal: Array<GlobEntry & { actualPath: string }> = [];

			if (scope.isSingleFile) {
				const f = scope.isSingleFile;
				if (compiled.matcher.match(f.displayPath) || compiled.matcher.match(path.basename(f.realPath))) {
					const st = await fs.stat(f.realPath).catch(() => undefined);
					if (st?.isFile()) {
						const isWritable = findMostSpecificRoot(f.realPath, writeResolved, false) !== undefined;
						internal.push({
							path: f.displayPath,
							rootLabel: path.basename(f.root),
							access: isWritable ? "read-write" : "read-only",
							kind: "file",
							sizeBytes: st.size,
							actualPath: f.realPath,
						});
					}
				}
			} else {
				const queue: Array<{ dir: string; root: string; depth: number }> = scope.targets.map((t) => ({
					dir: t.dir,
					root: t.baseRoot,
					depth: 0,
				}));
				let qIdx = 0;
				while (qIdx < queue.length) {
					if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
					if (Date.now() > deadline) {
						truncated = true;
						truncationReason = "timeout";
						break;
					}
					const { dir, root, depth } = queue[qIdx++];
					const realDirKey = compareKey(dir);
					if (seenRealDirs.has(realDirKey)) continue;
					seenRealDirs.add(realDirKey);

					let dirents: Dirent[];
					try {
						dirents = await fs.readdir(dir, { withFileTypes: true });
					} catch {
						skippedUnreadable++;
						continue;
					}
					dirents.sort((a, b) => a.name.localeCompare(b.name));

					for (const d of dirents) {
						if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
						if (Date.now() > deadline) {
							truncated = true;
							truncationReason = "timeout";
							break;
						}
						totalVisited++;
						if (totalVisited > maxVisited) {
							truncated = true;
							truncationReason = "max_visited";
							break;
						}
						const isDirHint = d.isDirectory();
						if (isDirHint && SKIPPED_DEFAULT_DIRS.has(d.name.toLowerCase())) continue;
						if (isSensitiveSegmentName(d.name, isDirHint)) {
							skippedUnsafe++;
							continue;
						}

						const fullPath = path.join(dir, d.name);
						let realEntry: string;
						try {
							realEntry = await fs.realpath(fullPath);
						} catch {
							skippedUnreadable++;
							continue;
						}
						const entryRoot = findMostSpecificRoot(realEntry, allRoots, false);
						if (!entryRoot) {
							skippedUnsafe++;
							continue;
						}
						const relToAuthRoot = path.relative(entryRoot, realEntry);
						if (isSensitiveRelativePath(relToAuthRoot)) {
							skippedUnsafe++;
							continue;
						}

						let st: Awaited<ReturnType<typeof fs.stat>>;
						try {
							st = await fs.stat(realEntry);
						} catch {
							skippedUnreadable++;
							continue;
						}
						const kind: "file" | "dir" | undefined = st.isDirectory() ? "dir" : st.isFile() ? "file" : undefined;
						if (!kind) continue;

						const realKey = compareKey(realEntry);
						if (seenRealEntries.has(realKey)) continue;
						seenRealEntries.add(realKey);

						const relForMatch = toDisplayRelativePath(realEntry, root);
						const relToDisplayRoot = toDisplayRelativePath(realEntry, entryRoot);
						if (compiled.matcher.match(relForMatch) || compiled.matcher.match(relToDisplayRoot)) {
							if (internal.length >= cap) {
								truncated = true;
								truncationReason = "max_results";
								break;
							}
							const isWritable = findMostSpecificRoot(realEntry, writeResolved, kind === "dir") !== undefined;
							internal.push({
								path: relToDisplayRoot,
								rootLabel: path.basename(entryRoot),
								access: isWritable ? "read-write" : "read-only",
								kind,
								...(kind === "file" ? { sizeBytes: st.size } : {}),
								actualPath: realEntry,
							});
						}

						if (kind === "dir") {
							if (depth + 1 > maxDepth) {
								skippedDepthLimit++;
							} else if (!SKIPPED_DEFAULT_DIRS.has(path.basename(realEntry).toLowerCase())) {
								queue.push({ dir: realEntry, root, depth: depth + 1 });
							}
						}
					}
					if (truncated) break;
				}
			}

			// Multi-root disambiguation when relative paths collide across different authorized roots.
			const counts = new Map<string, number>();
			for (const e of internal) {
				const k = compareKey(e.path);
				counts.set(k, (counts.get(k) ?? 0) + 1);
			}

			const entries: GlobEntry[] = [];
			const lines: string[] = [];
			let outputBytes = 0;
			for (const { actualPath, ...e } of internal) {
				const entry: GlobEntry = {
					...e,
					...((counts.get(compareKey(e.path)) ?? 0) > 1 ? { disambiguatePath: actualPath } : {}),
				};
				const sizePart = entry.sizeBytes !== undefined ? ` (${entry.sizeBytes}B)` : "";
				const disPart = entry.disambiguatePath ? ` path=${entry.disambiguatePath}` : "";
				const line = `- [${entry.access}|${entry.rootLabel}] ${entry.kind}: ${entry.path}${sizePart}${disPart}`;
				const lineBytes = Buffer.byteLength(line, "utf8") + (lines.length > 0 ? 1 : 0);
				if (outputBytes + lineBytes > maxOutputBytes) {
					truncated = true;
					truncationReason = "max_output_bytes";
					break;
				}
				entries.push(entry);
				lines.push(line);
				outputBytes += lineBytes;
			}

			const header = [
				`[glob] pattern=${JSON.stringify(params.pattern)}`,
				`matches=${entries.length}`,
				`visited=${totalVisited}`,
				`truncated=${truncated}`,
				...(truncationReason ? [`reason=${truncationReason}`] : []),
				...(skippedUnreadable > 0 ? [`unreadable=${skippedUnreadable}`] : []),
				...(skippedUnsafe > 0 ? [`skippedUnsafe=${skippedUnsafe}`] : []),
				...(skippedDepthLimit > 0 ? [`skippedDepthLimit=${skippedDepthLimit}`] : []),
			].join(" ");
			const body = lines.length > 0 ? lines.join("\n") : "(no matches)";
			return {
				content: [{ type: "text", text: `${header}\n${body}` }],
				details: {
					ok: true,
					pattern: params.pattern,
					entries,
					totalMatchedReturned: entries.length,
					totalVisited,
					skippedUnreadable,
					skippedUnsafe,
					skippedDepthLimit,
					truncated,
					...(truncationReason ? { truncationReason } : {}),
				},
			};
		},
	};
}

/**
 * Create the restricted read-only `grep` tool bound to caller-granted directories.
 */
export function createGrepTool(options: GrepToolOptions): AgentTool<any, GrepDetails> {
	const readOnlyResolved = resolveAllowedRoots(options.readRoots);
	const writeResolved = dedupeRoots(resolveAllowedRoots(options.writeRoots ?? []));
	const allRoots = dedupeRoots([...readOnlyResolved, ...writeResolved]);
	const defaultMaxMatches = normalizePosLimit(options.maxMatches, DEFAULT_GREP_MAX_MATCHES, MAX_GREP_MATCHES);
	const defaultMaxPerFile = normalizePosLimit(
		options.maxMatchesPerFile,
		DEFAULT_GREP_MAX_MATCHES_PER_FILE,
		MAX_GREP_MATCHES_PER_FILE,
	);
	const maxFileBytes = normalizePosLimit(options.maxFileBytes, DEFAULT_GREP_MAX_FILE_BYTES, 16 * 1024 * 1024);
	const maxFilesScanned = normalizePosLimit(options.maxFilesScanned, DEFAULT_GREP_MAX_FILES_SCANNED, 50_000);
	const maxOutputBytes = normalizePosLimit(options.maxOutputBytes, DEFAULT_GREP_MAX_OUTPUT_BYTES, 128 * 1024);
	const timeoutMs = normalizePosLimit(options.timeoutMs, DEFAULT_GREP_TIMEOUT_MS, 30_000);

	const parameters = obj({
		pattern: str({
			minLength: 1,
			description: "Search pattern. Treated as a literal substring by default (set regex=true for safe regex).",
		}),
		path: opt(
			str({
				description:
					"Optional file or directory path inside an authorized directory (omit or '.' to search all granted roots).",
			}),
		),
		glob: opt(
			str({
				description: "Optional glob filter for files to search (e.g. '*.md', 'docs/**/*.ts').",
			}),
		),
		regex: opt(bool({ description: "Interpret pattern as a restricted safe regular expression (default false)." })),
		ignoreCase: opt(bool({ description: "Case-insensitive matching (default false)." })),
		contextLines: opt(
			int({
				minimum: 0,
				maximum: DEFAULT_GREP_MAX_CONTEXT_LINES,
				description: `Number of context lines before and after each match (0..${DEFAULT_GREP_MAX_CONTEXT_LINES}, default 0).`,
			}),
		),
		maxMatches: opt(
			int({
				minimum: 1,
				maximum: MAX_GREP_MATCHES,
				description: `Maximum total matches to return across all files (default ${defaultMaxMatches}, max ${MAX_GREP_MATCHES}).`,
			}),
		),
		maxMatchesPerFile: opt(
			int({
				minimum: 1,
				maximum: MAX_GREP_MATCHES_PER_FILE,
				description: `Maximum matches to return per file (default ${defaultMaxPerFile}, max ${MAX_GREP_MATCHES_PER_FILE}).`,
			}),
		),
	});

	return {
		name: "grep",
		label: "Grep Content",
		description:
			"Search UTF-8 text files inside explicitly granted directories (read-only, no shell). Literal substring match by default; optional regex mode rejects ReDoS-prone constructs. Returns locatable file:line matches with optional context lines, skips binary/oversized/sensitive/hard-linked files and symlink escapes, and reports truncation/errors clearly.",
		parameters,
		replay: "safe",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			const isRegex = params.regex === true;
			const ignoreCase = params.ignoreCase === true;
			const contextLines = Math.max(
				0,
				Math.min(DEFAULT_GREP_MAX_CONTEXT_LINES, Math.floor(params.contextLines ?? 0)),
			);
			const maxMatches = normalizePosLimit(params.maxMatches, defaultMaxMatches, MAX_GREP_MATCHES);
			const maxPerFile = normalizePosLimit(params.maxMatchesPerFile, defaultMaxPerFile, MAX_GREP_MATCHES_PER_FILE);

			if (typeof params.pattern !== "string" || params.pattern.length === 0) {
				return errorResult("Search pattern must be a non-empty string.", "INVALID_PATTERN");
			}
			if (params.pattern.includes("\0")) {
				return errorResult("Search pattern must not contain NUL bytes.", "INVALID_PATTERN");
			}
			if (!isRegex && params.pattern.length > MAX_GREP_PATTERN_LENGTH) {
				return errorResult(
					`Search pattern exceeds maximum length (${MAX_GREP_PATTERN_LENGTH} chars).`,
					"INVALID_PATTERN",
				);
			}

			let lineMatcher: (line: string) => boolean;
			if (isRegex) {
				const compiledRe = validateSafeRegex(params.pattern, ignoreCase);
				if (!compiledRe.ok) return errorResult(compiledRe.message, "INVALID_PATTERN");
				const re = compiledRe.regex;
				lineMatcher = (line: string) => re.test(line);
			} else {
				const needle = ignoreCase ? params.pattern.toLowerCase() : params.pattern;
				lineMatcher = ignoreCase
					? (line: string) => line.toLowerCase().includes(needle)
					: (line: string) => line.includes(needle);
			}

			let globMatcher: CompiledGlobMatcher | undefined;
			if (params.glob !== undefined && params.glob.trim().length > 0) {
				const g = buildSafeGlobMatcher(params.glob);
				if (!g.ok) return errorResult(g.message, "INVALID_PATTERN");
				globMatcher = g.matcher;
			}

			const scope = await resolveSearchScope(params.path, allRoots, signal);
			if (!scope.ok) return errorResult(scope.message, scope.code);

			const deadline = Date.now() + timeoutMs;
			let filesSearched = 0;
			let totalMatchesReturned = 0;
			let skippedBinary = 0;
			let skippedInvalidUtf8 = 0;
			let skippedTooLarge = 0;
			let skippedUnreadable = 0;
			let skippedUnsafe = 0;
			let skippedLongLines = 0;
			let truncated = false;
			let truncationReason: GrepTruncationReason | undefined;

			interface CandidateFile {
				realPath: string;
				entryRoot: string;
				displayPath: string;
			}

			const filesToSearch: CandidateFile[] = [];
			if (scope.isSingleFile) {
				const f = scope.isSingleFile;
				if (!globMatcher || globMatcher.match(f.displayPath) || globMatcher.match(path.basename(f.realPath))) {
					filesToSearch.push({ realPath: f.realPath, entryRoot: f.root, displayPath: f.displayPath });
				}
			} else {
				const seenRealDirs = new Set<string>();
				const seenRealFiles = new Set<string>();
				const queue: Array<{ dir: string; root: string; depth: number }> = scope.targets.map((t) => ({
					dir: t.dir,
					root: t.baseRoot,
					depth: 0,
				}));
				let qIdx = 0;
				while (qIdx < queue.length) {
					if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
					if (Date.now() > deadline) {
						truncated = true;
						truncationReason = "timeout";
						break;
					}
					const { dir, root, depth } = queue[qIdx++];
					const dirKey = compareKey(dir);
					if (seenRealDirs.has(dirKey)) continue;
					seenRealDirs.add(dirKey);

					let dirents: Dirent[];
					try {
						dirents = await fs.readdir(dir, { withFileTypes: true });
					} catch {
						skippedUnreadable++;
						continue;
					}
					dirents.sort((a, b) => a.name.localeCompare(b.name));

					for (const d of dirents) {
						if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
						if (Date.now() > deadline) {
							truncated = true;
							truncationReason = "timeout";
							break;
						}
						const isDirHint = d.isDirectory();
						if (isDirHint && SKIPPED_DEFAULT_DIRS.has(d.name.toLowerCase())) continue;
						if (isSensitiveSegmentName(d.name, isDirHint)) {
							skippedUnsafe++;
							continue;
						}
						const fullPath = path.join(dir, d.name);
						let realEntry: string;
						try {
							realEntry = await fs.realpath(fullPath);
						} catch {
							skippedUnreadable++;
							continue;
						}
						const entryRoot = findMostSpecificRoot(realEntry, allRoots, false);
						if (!entryRoot) {
							skippedUnsafe++;
							continue;
						}
						const relToAuth = path.relative(entryRoot, realEntry);
						if (isSensitiveRelativePath(relToAuth)) {
							skippedUnsafe++;
							continue;
						}
						let st: Awaited<ReturnType<typeof fs.stat>>;
						try {
							st = await fs.stat(realEntry);
						} catch {
							skippedUnreadable++;
							continue;
						}
						if (st.isDirectory()) {
							if (
								depth + 1 <= DEFAULT_GLOB_MAX_DEPTH &&
								!SKIPPED_DEFAULT_DIRS.has(path.basename(realEntry).toLowerCase())
							) {
								queue.push({ dir: realEntry, root, depth: depth + 1 });
							}
							continue;
						}
						if (!st.isFile()) continue;
						const fileKey = compareKey(realEntry);
						if (seenRealFiles.has(fileKey)) continue;
						seenRealFiles.add(fileKey);

						const displayPath = toDisplayRelativePath(realEntry, entryRoot);
						if (globMatcher) {
							const relSearch = toDisplayRelativePath(realEntry, root);
							if (!globMatcher.match(relSearch) && !globMatcher.match(displayPath)) continue;
						}
						filesToSearch.push({ realPath: realEntry, entryRoot, displayPath });
					}
					if (truncated) break;
				}
			}

			// Precompute collisions across roots for disambiguation.
			const pathCounts = new Map<string, number>();
			for (const f of filesToSearch) {
				const k = compareKey(f.displayPath);
				pathCounts.set(k, (pathCounts.get(k) ?? 0) + 1);
			}

			const results: GrepFileMatch[] = [];
			const renderedBlocks: string[] = [];
			let outputBytes = 0;

			for (const file of filesToSearch) {
				if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
				if (Date.now() > deadline) {
					truncated = true;
					truncationReason = "timeout";
					break;
				}
				if (filesSearched >= maxFilesScanned) {
					truncated = true;
					truncationReason = "max_files_scanned";
					break;
				}
				if (totalMatchesReturned >= maxMatches) {
					truncated = true;
					truncationReason = "max_matches";
					break;
				}

				const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
				let handle: fs.FileHandle | undefined;
				let raw: Buffer;
				try {
					handle = await fs.open(file.realPath, flags);
					const st = await handle.stat();
					if (!st.isFile()) {
						skippedUnsafe++;
						continue;
					}
					if (st.nlink > 1) {
						skippedUnsafe++;
						continue;
					}
					if (st.size > maxFileBytes) {
						skippedTooLarge++;
						continue;
					}
					if (st.size === 0) {
						filesSearched++;
						continue;
					}
					const sniffSize = Math.min(st.size, BINARY_SNIFF_BYTES);
					const sniffBuf = Buffer.allocUnsafe(sniffSize);
					const sniffRead = await handle.read(sniffBuf, 0, sniffSize, 0);
					if (sniffBuf.subarray(0, sniffRead.bytesRead).includes(0)) {
						skippedBinary++;
						continue;
					}
					raw = await handle.readFile();
					if (raw.length > maxFileBytes) {
						skippedTooLarge++;
						continue;
					}
					if (raw.includes(0)) {
						skippedBinary++;
						continue;
					}
				} catch {
					skippedUnreadable++;
					continue;
				} finally {
					await handle?.close().catch(() => {});
				}

				let text: string;
				try {
					text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
				} catch {
					skippedInvalidUtf8++;
					continue;
				}

				filesSearched++;
				const lines = text.split("\n");
				const fileMatchIndices: number[] = [];
				let fileMatchesTruncated = false;
				const remainingGlobal = maxMatches - totalMatchesReturned;
				const fileCap = Math.min(maxPerFile, remainingGlobal);

				for (let idx = 0; idx < lines.length; idx++) {
					if ((idx & 255) === 0) {
						if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
						if (Date.now() > deadline) {
							truncated = true;
							truncationReason = "timeout";
							break;
						}
					}
					const cleanLine = lines[idx].replace(/\r$/, "");
					const candidate = cleanLine.length > 8_192 ? cleanLine.slice(0, 8_192) : cleanLine;
					if (cleanLine.length > 8_192) skippedLongLines++;
					if (lineMatcher(candidate)) {
						if (fileMatchIndices.length >= fileCap) {
							fileMatchesTruncated = true;
							if (fileCap === remainingGlobal) {
								truncated = true;
								truncationReason = "max_matches";
							}
							break;
						}
						fileMatchIndices.push(idx);
					}
				}

				if (fileMatchIndices.length === 0) {
					if (truncated) break;
					continue;
				}

				const isWritable = findMostSpecificRoot(file.realPath, writeResolved, false) !== undefined;
				const needsDisambig = (pathCounts.get(compareKey(file.displayPath)) ?? 0) > 1;
				const matchItems = fileMatchIndices.map((idx) => {
					const cut = truncateLineChars(lines[idx]);
					return {
						line: idx + 1,
						text: cut.text,
						...(cut.truncated ? { truncatedLine: true } : {}),
					};
				});

				const contextItems: GrepContextLine[] = [];
				const blockLines: string[] = [];
				const rootLabel = path.basename(file.entryRoot);
				const labelPrefix = needsDisambig ? `${file.realPath}` : `${file.displayPath}`;
				blockLines.push(
					`## [${isWritable ? "read-write" : "read-only"}|${rootLabel}] ${labelPrefix}${fileMatchesTruncated ? " (file match limit hit)" : ""}`,
				);

				if (contextLines > 0) {
					const included = new Set<number>();
					const matchSet = new Set<number>(fileMatchIndices);
					for (const mi of fileMatchIndices) {
						const start = Math.max(0, mi - contextLines);
						const end = Math.min(lines.length - 1, mi + contextLines);
						for (let j = start; j <= end; j++) included.add(j);
					}
					const sorted = Array.from(included).sort((a, b) => a - b);
					let prev = -2;
					for (const idx of sorted) {
						if (prev >= 0 && idx > prev + 1) blockLines.push("--");
						const isMatch = matchSet.has(idx);
						const cut = truncateLineChars(lines[idx]);
						contextItems.push({
							line: idx + 1,
							text: cut.text,
							isMatch,
							...(cut.truncated ? { truncatedLine: true } : {}),
						});
						blockLines.push(`${idx + 1}${isMatch ? ":" : "-"} ${cut.text}`);
						prev = idx;
					}
				} else {
					for (const m of matchItems) {
						blockLines.push(`${m.line}: ${m.text}`);
					}
				}

				const blockText = blockLines.join("\n");
				const blockBytes = Buffer.byteLength(blockText, "utf8") + (renderedBlocks.length > 0 ? 1 : 0);
				if (outputBytes + blockBytes > maxOutputBytes) {
					if (renderedBlocks.length === 0) {
						const cut = truncateUtf8(blockText, maxOutputBytes);
						renderedBlocks.push(cut.value);
						outputBytes = cut.bytes;
					}
					truncated = true;
					truncationReason = "max_output_bytes";
					break;
				}

				renderedBlocks.push(blockText);
				outputBytes += blockBytes;
				totalMatchesReturned += fileMatchIndices.length;
				results.push({
					path: file.displayPath,
					rootLabel,
					access: isWritable ? "read-write" : "read-only",
					...(needsDisambig ? { disambiguatePath: file.realPath } : {}),
					matches: matchItems,
					...(contextLines > 0 ? { context: contextItems } : {}),
					...(fileMatchesTruncated ? { fileMatchesTruncated: true } : {}),
				});
				if (truncated) break;
			}

			const header = [
				`[grep] pattern=${JSON.stringify(params.pattern)}`,
				`mode=${isRegex ? "regex" : "literal"}`,
				`ignoreCase=${ignoreCase}`,
				`filesSearched=${filesSearched}`,
				`filesMatched=${results.length}`,
				`matches=${totalMatchesReturned}`,
				`truncated=${truncated}`,
				...(truncationReason ? [`reason=${truncationReason}`] : []),
				...(skippedBinary > 0 ? [`skippedBinary=${skippedBinary}`] : []),
				...(skippedInvalidUtf8 > 0 ? [`skippedInvalidUtf8=${skippedInvalidUtf8}`] : []),
				...(skippedTooLarge > 0 ? [`skippedTooLarge=${skippedTooLarge}`] : []),
				...(skippedUnreadable > 0 ? [`skippedUnreadable=${skippedUnreadable}`] : []),
				...(skippedUnsafe > 0 ? [`skippedUnsafe=${skippedUnsafe}`] : []),
				...(skippedLongLines > 0 ? [`skippedLongLines=${skippedLongLines}`] : []),
			].join(" ");
			const body = renderedBlocks.length > 0 ? renderedBlocks.join("\n") : "(no matches)";
			return {
				content: [{ type: "text", text: `${header}\n${body}` }],
				details: {
					ok: true,
					pattern: params.pattern,
					regex: isRegex,
					ignoreCase,
					filesSearched,
					filesMatched: results.length,
					matchesReturned: totalMatchesReturned,
					skippedBinary,
					skippedInvalidUtf8,
					skippedTooLarge,
					skippedUnreadable,
					skippedUnsafe,
					skippedLongLines,
					truncated,
					...(truncationReason ? { truncationReason } : {}),
					results,
				},
			};
		},
	};
}
