import { spawn, spawnSync } from "node:child_process";
import { type Dirent, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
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
export const DEFAULT_GREP_MAX_REGEX_LINE_CHARS = 65_536;
const MAX_LINE_PREVIEW_CHARS = 400;
const MAX_GREP_PATTERN_LENGTH = 200;
const MAX_BRACE_EXPANSIONS = 16;
const MAX_GLOB_PATTERN_LENGTH = 240;
const BINARY_SNIFF_BYTES = 8_192;
const GREP_SCAN_CONCURRENCY = 16;

const SKIPPED_DEFAULT_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	".next",
	"target",
	".venv",
	"__pycache__",
	"coverage",
	".turbo",
]);

let cachedRgAvailable: boolean | undefined;

export function isRipgrepAvailable(): boolean {
	if (cachedRgAvailable !== undefined) return cachedRgAvailable;
	try {
		const res = spawnSync("rg", ["--version"], {
			stdio: "ignore",
			timeout: 2_000,
			windowsHide: true,
		});
		cachedRgAvailable = res.status === 0;
	} catch {
		cachedRgAvailable = false;
	}
	return cachedRgAvailable;
}

export type GlobTruncationReason = "max_results" | "max_visited" | "max_depth" | "max_output_bytes" | "timeout";

export interface GlobEntry {
	path: string;
	rootLabel: string;
	access: "read-only" | "read-write";
	kind: "file" | "dir";
	sizeBytes?: number;
	disambiguatePath?: string;
	/** Safe path ready to pass directly to `file_read` / `glob` / `grep` (`disambiguatePath ?? path`). */
	readPath?: string;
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
	scanComplete?: boolean;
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
	/** Prefer ripgrep (`rg --files`) when available on PATH (default true). Set false to force pure-JS fallback. */
	useRipgrep?: boolean;
}

export type GrepTruncationReason =
	| "max_matches"
	| "max_matches_per_file"
	| "max_files_scanned"
	| "max_visited"
	| "max_depth"
	| "max_line_length"
	| "max_output_bytes"
	| "timeout";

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
	/** Safe path ready to pass directly to `file_read` (`disambiguatePath ?? path`). */
	readPath?: string;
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
	/** Matches discovered in scanned files that could not fit into `maxOutputBytes`. */
	omittedMatches?: number;
	skippedBinary?: number;
	skippedInvalidUtf8?: number;
	skippedTooLarge?: number;
	skippedUnreadable?: number;
	skippedUnsafe?: number;
	skippedDepthLimit?: number;
	skippedLongLines?: number;
	scanComplete?: boolean;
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
	maxVisited?: number;
	maxDepth?: number;
	maxRegexLineChars?: number;
	maxOutputBytes?: number;
	timeoutMs?: number;
	/** Prefer ripgrep (`rg --json`) when available on PATH (default true). Set false to force pure-JS fallback. */
	useRipgrep?: boolean;
}

function errorResult<T extends { ok: boolean; code?: string }>(message: string, code: string): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, code } as T,
		isError: true,
	};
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
 * Rejects backreferences, lookarounds, nested quantifiers, quantified alternations, and oversized patterns.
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
					return {
						ok: false,
						message: "Lookahead/lookbehind assertions are not allowed in grep regex patterns.",
					};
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

interface WalkedEntry {
	realPath: string;
	entryRoot: string;
	searchRoot: string;
	displayPath: string;
	relToSearchRoot: string;
	kind: "file" | "dir";
	sizeBytes: number;
}

interface WalkStats {
	totalVisited: number;
	skippedUnreadable: number;
	skippedUnsafe: number;
	skippedDepthLimit: number;
	aborted: boolean;
	stopReason?: "max_visited" | "timeout";
}

interface GitIgnoreRule {
	baseRelDir: string;
	negate: boolean;
	dirOnly: boolean;
	anchored: boolean;
	segs: (SegmentToken[] | "**")[];
}

function parseGitIgnoreRules(content: string, baseRelDir: string): GitIgnoreRule[] {
	const rules: GitIgnoreRule[] = [];
	const ignoreCase = process.platform === "win32";
	for (const rawLine of content.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		let line = trimmed;
		let negate = false;
		if (line.startsWith("!")) {
			negate = true;
			line = line.slice(1);
		} else if (line.startsWith("\\#") || line.startsWith("\\!")) {
			line = line.slice(1);
		}
		if (!line) continue;
		const dirOnly = line.endsWith("/");
		if (dirOnly) line = line.replace(/\/+$/, "");
		if (!line) continue;
		const anchored = line.startsWith("/") || line.includes("/");
		if (line.startsWith("/")) line = line.slice(1);
		const rawSegs = line.split("/").filter(Boolean);
		if (rawSegs.length === 0) continue;
		const segs: (SegmentToken[] | "**")[] = [];
		for (const s of rawSegs) {
			if (s === "**") {
				if (segs[segs.length - 1] !== "**") segs.push("**");
			} else {
				segs.push(tokenizeGlobSegment(s, ignoreCase));
			}
		}
		rules.push({ baseRelDir, negate, dirOnly, anchored, segs });
	}
	return rules;
}

function isIgnoredByGitIgnore(relFromSearchRoot: string, isDir: boolean, rules: readonly GitIgnoreRule[]): boolean {
	if (rules.length === 0) return false;
	const ignoreCase = process.platform === "win32";
	let ignored = false;
	for (const rule of rules) {
		if (rule.dirOnly && !isDir) continue;
		let rel = relFromSearchRoot;
		if (rule.baseRelDir.length > 0) {
			const prefix = `${rule.baseRelDir}/`;
			if (!rel.startsWith(prefix)) continue;
			rel = rel.slice(prefix.length);
		}
		const pathSegs = rel.split("/").filter(Boolean);
		if (pathSegs.length === 0) continue;
		const matched = rule.anchored
			? matchGlobSegments(rule.segs, pathSegs, ignoreCase)
			: matchGlobSegments(rule.segs, [pathSegs[pathSegs.length - 1]], ignoreCase);
		if (matched) {
			ignored = !rule.negate;
		}
	}
	return ignored;
}

async function readGitIgnoreFile(filePath: string): Promise<string | undefined> {
	try {
		const st = await fs.stat(filePath);
		if (!st.isFile() || st.size > 256 * 1024) return undefined;
		return await fs.readFile(filePath, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Shared bounded BFS directory walker used by pure-JS `glob` and `grep`.
 * Enforces realpath containment, sensitive path filtering, `.gitignore` rules,
 * symlink-loop dedupe, depth/visit caps, wall-clock deadline, and AbortSignal uniformly.
 * Skips redundant `realpath`/`stat` syscalls on non-symlink dirents.
 */
async function walkAuthorizedEntries(
	targets: readonly SearchTargetRoot[],
	allRoots: readonly string[],
	opts: {
		maxVisited: number;
		maxDepth: number;
		deadline: number;
		signal?: AbortSignal;
		needFileSize?: boolean;
		onEntry: (entry: WalkedEntry) => boolean; // return false to stop early
	},
): Promise<WalkStats> {
	const stats: WalkStats = {
		totalVisited: 0,
		skippedUnreadable: 0,
		skippedUnsafe: 0,
		skippedDepthLimit: 0,
		aborted: false,
	};
	const needFileSize = opts.needFileSize !== false;
	const seenRealDirs = new Set<string>();
	const seenRealEntries = new Set<string>();
	const queue: Array<{ dir: string; root: string; depth: number; rules: GitIgnoreRule[] }> = targets.map((t) => ({
		dir: t.dir,
		root: t.baseRoot,
		depth: 0,
		rules: [],
	}));

	let qIdx = 0;
	while (qIdx < queue.length) {
		if (opts.signal?.aborted) {
			stats.aborted = true;
			return stats;
		}
		if (Date.now() > opts.deadline) {
			stats.stopReason = "timeout";
			return stats;
		}
		const { dir, root, depth, rules: parentRules } = queue[qIdx++];
		const realDirKey = compareKey(dir);
		if (seenRealDirs.has(realDirKey)) continue;
		seenRealDirs.add(realDirKey);

		let dirents: Dirent[];
		try {
			dirents = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			stats.skippedUnreadable++;
			continue;
		}
		dirents.sort((a, b) => a.name.localeCompare(b.name));

		// Load `.gitignore` (and `.git/info/exclude` at root) if present.
		let activeRules = parentRules;
		const dirRelToRoot = toDisplayRelativePath(dir, root);
		if (depth === 0) {
			const excludeText = await readGitIgnoreFile(path.join(dir, ".git", "info", "exclude"));
			if (excludeText) {
				activeRules = [...activeRules, ...parseGitIgnoreRules(excludeText, "")];
			}
		}
		if (dirents.some((d) => d.name === ".gitignore" && !d.isDirectory())) {
			const giText = await readGitIgnoreFile(path.join(dir, ".gitignore"));
			if (giText) {
				activeRules = [...activeRules, ...parseGitIgnoreRules(giText, dirRelToRoot)];
			}
		}

		const dirRoot = findMostSpecificRoot(dir, allRoots, true);

		for (const d of dirents) {
			if (opts.signal?.aborted) {
				stats.aborted = true;
				return stats;
			}
			if (Date.now() > opts.deadline) {
				stats.stopReason = "timeout";
				return stats;
			}
			stats.totalVisited++;
			if (stats.totalVisited > opts.maxVisited) {
				stats.stopReason = "max_visited";
				return stats;
			}

			const isSymlink = d.isSymbolicLink();
			const isDirHint = d.isDirectory();
			if (isDirHint && SKIPPED_DEFAULT_DIRS.has(d.name.toLowerCase())) continue;
			if (isSensitiveSegmentName(d.name, isDirHint)) {
				stats.skippedUnsafe++;
				continue;
			}

			const fullPath = path.join(dir, d.name);
			let realEntry: string;
			let entryRoot: string | undefined;
			let kind: "file" | "dir" | undefined;
			let sizeBytes = 0;

			if (!isSymlink) {
				// Parent `dir` is already a verified realpath inside `allRoots`, so `fullPath` is real.
				realEntry = fullPath;
				entryRoot = dirRoot ?? findMostSpecificRoot(realEntry, allRoots, false);
				if (!entryRoot) {
					stats.skippedUnsafe++;
					continue;
				}
				const relToAuthRoot = path.relative(entryRoot, realEntry);
				if (isSensitiveRelativePath(relToAuthRoot)) {
					stats.skippedUnsafe++;
					continue;
				}
				if (isDirHint) {
					kind = "dir";
				} else if (d.isFile()) {
					kind = "file";
					if (needFileSize) {
						try {
							const st = await fs.stat(realEntry);
							sizeBytes = st.size;
						} catch {
							stats.skippedUnreadable++;
							continue;
						}
					}
				} else {
					try {
						const st = await fs.stat(realEntry);
						kind = st.isDirectory() ? "dir" : st.isFile() ? "file" : undefined;
						sizeBytes = st.size;
					} catch {
						stats.skippedUnreadable++;
						continue;
					}
				}
			} else {
				try {
					realEntry = await fs.realpath(fullPath);
				} catch {
					stats.skippedUnreadable++;
					continue;
				}
				entryRoot = findMostSpecificRoot(realEntry, allRoots, false);
				if (!entryRoot) {
					stats.skippedUnsafe++;
					continue;
				}
				const relToAuthRoot = path.relative(entryRoot, realEntry);
				if (isSensitiveRelativePath(relToAuthRoot)) {
					stats.skippedUnsafe++;
					continue;
				}
				try {
					const st = await fs.stat(realEntry);
					kind = st.isDirectory() ? "dir" : st.isFile() ? "file" : undefined;
					sizeBytes = st.size;
				} catch {
					stats.skippedUnreadable++;
					continue;
				}
			}
			if (!kind) continue;

			const relToSearchRoot = toDisplayRelativePath(realEntry, root);
			if (isIgnoredByGitIgnore(relToSearchRoot, kind === "dir", activeRules)) {
				continue;
			}

			const realKey = compareKey(realEntry);
			if (seenRealEntries.has(realKey)) continue;
			seenRealEntries.add(realKey);

			const entry: WalkedEntry = {
				realPath: realEntry,
				entryRoot,
				searchRoot: root,
				displayPath: toDisplayRelativePath(realEntry, entryRoot),
				relToSearchRoot,
				kind,
				sizeBytes,
			};
			if (opts.onEntry(entry) === false) {
				return stats;
			}

			if (kind === "dir" && !SKIPPED_DEFAULT_DIRS.has(path.basename(realEntry).toLowerCase())) {
				if (depth + 1 > opts.maxDepth) {
					stats.skippedDepthLimit++;
				} else {
					queue.push({ dir: realEntry, root, depth: depth + 1, rules: activeRules });
				}
			}
		}
	}

	return stats;
}

const RG_DEFAULT_IGNORE_GLOBS: readonly string[] = Array.from(SKIPPED_DEFAULT_DIRS).map((d) => `!${d}/**`);

function normalizeRgRelPath(raw: string): string {
	return raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function pathSegmentDepth(relPosix: string): number {
	const parts = relPosix.split("/").filter(Boolean);
	return Math.max(0, parts.length - 1);
}

async function runRgGlob(
	targets: readonly SearchTargetRoot[],
	allRoots: readonly string[],
	writeResolved: readonly string[],
	compiled: CompiledGlobMatcher,
	opts: {
		cap: number;
		maxVisited: number;
		maxDepth: number;
		deadline: number;
		signal?: AbortSignal;
	},
): Promise<{
	aborted: boolean;
	failed: boolean;
	internal: Array<GlobEntry & { actualPath: string }>;
	totalVisited: number;
	skippedUnsafe: number;
	skippedDepthLimit: number;
	truncated: boolean;
	truncationReason?: GlobTruncationReason;
}> {
	const internal: Array<GlobEntry & { actualPath: string }> = [];
	const seenReal = new Set<string>();
	let totalVisited = 0;
	let skippedUnsafe = 0;
	let skippedDepthLimit = 0;
	let truncated = false;
	let truncationReason: GlobTruncationReason | undefined;
	let aborted = false;
	let failed = false;

	const RG_SENSITIVE_GLOBS = [
		"!.env",
		"!.env.*",
		"!**/.env",
		"!**/.env.*",
		"!**/.git/**",
		"!**/.ssh/**",
		"!**/.aws/**",
		"!**/.gnupg/**",
		"!**/*.pem",
		"!**/*.key",
		"!**/*.p12",
		"!**/*.pfx",
	];

	for (const target of targets) {
		if (opts.signal?.aborted) {
			aborted = true;
			break;
		}
		const remainingMs = opts.deadline - Date.now();
		if (remainingMs <= 0) {
			truncated = true;
			truncationReason = truncationReason ?? "timeout";
			break;
		}

		const args = ["--files", "--no-messages", "--color=never", "--no-require-git", "--hidden"];
		for (const g of RG_DEFAULT_IGNORE_GLOBS) {
			args.push("--glob", g);
		}
		for (const g of RG_SENSITIVE_GLOBS) {
			args.push("--glob", g);
		}
		for (const p of compiled.patterns) {
			if (!p.startsWith("!")) {
				args.push("--glob", p);
			}
		}
		args.push(".");

		const relPaths: string[] = [];
		let timedOut = false;
		let killedEarly = false;
		let spawnErrored = false;
		let exitCode: number | null = 0;
		await new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				resolve();
			};
			const child = spawn("rg", args, {
				cwd: target.dir,
				shell: false,
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
			});
			const onAbort = () => {
				aborted = true;
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
				done();
			};
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(
				() => {
					timedOut = true;
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
					done();
				},
				Math.max(50, remainingMs),
			);
			timer.unref?.();

			const decoder = new StringDecoder("utf8");
			let leftover = "";
			child.stdout?.on("data", (chunk: Buffer) => {
				const text = leftover + decoder.write(chunk);
				let start = 0;
				let nl = text.indexOf("\n", start);
				while (nl !== -1) {
					let end = nl;
					if (end > start && text.charCodeAt(end - 1) === 13) end--;
					if (end > start) {
						relPaths.push(normalizeRgRelPath(text.slice(start, end)));
						if (relPaths.length > opts.maxVisited + 64) {
							killedEarly = true;
							try {
								child.kill("SIGKILL");
							} catch {
								// ignore
							}
							leftover = "";
							return;
						}
					}
					start = nl + 1;
					nl = text.indexOf("\n", start);
				}
				leftover = start < text.length ? text.slice(start) : "";
			});
			child.once("error", () => {
				spawnErrored = true;
				done();
			});
			child.once("close", (code) => {
				exitCode = code;
				const tail = (leftover + decoder.end()).replace(/\r$/, "").trim();
				if (tail.length > 0) relPaths.push(normalizeRgRelPath(tail));
				done();
			});
		});

		if (aborted) break;
		if (spawnErrored || (!timedOut && !killedEarly && exitCode !== null && exitCode >= 2)) {
			failed = true;
			break;
		}
		if (timedOut) {
			truncated = true;
			truncationReason = truncationReason ?? "timeout";
		}

		relPaths.sort((a, b) => a.localeCompare(b));
		const matchedCandidates: Array<{ absPath: string; displayPath: string; entryRoot: string }> = [];
		for (const rel of relPaths) {
			totalVisited++;
			if (totalVisited > opts.maxVisited) {
				truncated = true;
				truncationReason = truncationReason ?? "max_visited";
				break;
			}
			const absPath = path.resolve(target.dir, rel);
			const entryRoot = findMostSpecificRoot(absPath, allRoots, false);
			if (!entryRoot) {
				skippedUnsafe++;
				continue;
			}
			const relToAuthRoot = path.relative(entryRoot, absPath);
			if (isSensitiveRelativePath(relToAuthRoot)) {
				skippedUnsafe++;
				continue;
			}
			const depth = pathSegmentDepth(rel);
			if (depth > opts.maxDepth) {
				skippedDepthLimit++;
				continue;
			}
			const realKey = compareKey(absPath);
			if (seenReal.has(realKey)) continue;
			seenReal.add(realKey);

			const displayPath = toDisplayRelativePath(absPath, entryRoot);
			if (!compiled.match(rel) && !compiled.match(displayPath)) continue;

			if (internal.length + matchedCandidates.length >= opts.cap) {
				truncated = true;
				truncationReason = "max_results";
				break;
			}
			matchedCandidates.push({ absPath, displayPath, entryRoot });
		}

		// Stat matched candidates in bounded concurrent batches of 16.
		for (let i = 0; i < matchedCandidates.length; i += GREP_SCAN_CONCURRENCY) {
			const batch = matchedCandidates.slice(i, i + GREP_SCAN_CONCURRENCY);
			const stats = await Promise.all(batch.map((c) => fs.stat(c.absPath).catch(() => undefined)));
			for (let j = 0; j < batch.length; j++) {
				const st = stats[j];
				if (!st?.isFile()) continue;
				const c = batch[j]!;
				const isWritable = findMostSpecificRoot(c.absPath, writeResolved, false) !== undefined;
				internal.push({
					path: c.displayPath,
					rootLabel: path.basename(c.entryRoot),
					access: isWritable ? "read-write" : "read-only",
					kind: "file",
					sizeBytes: st.size,
					actualPath: c.absPath,
				});
			}
		}
		if (
			truncated &&
			(truncationReason === "max_results" || truncationReason === "max_visited" || truncationReason === "timeout")
		) {
			break;
		}
	}

	if (skippedDepthLimit > 0) {
		truncated = true;
		truncationReason = truncationReason ?? "max_depth";
	}
	return { aborted, failed, internal, totalVisited, skippedUnsafe, skippedDepthLimit, truncated, truncationReason };
}

interface RgMatchedFile {
	realPath: string;
	entryRoot: string;
	displayPath: string;
	matchLines: Array<{ line: number; text: string }>;
	contextLines: Array<{ line: number; text: string; isMatch: boolean }>;
	fileMatchesTruncated: boolean;
}

async function runRgGrep(
	targets: readonly SearchTargetRoot[],
	singleFile: { realPath: string; root: string; displayPath: string } | undefined,
	allRoots: readonly string[],
	opts: {
		pattern: string;
		isRegex: boolean;
		ignoreCase: boolean;
		multiline: boolean;
		contextLines: number;
		globMatcher?: CompiledGlobMatcher;
		maxMatches: number;
		maxPerFile: number;
		maxFileBytes: number;
		maxFilesScanned: number;
		maxDepth: number;
		maxRegexLineChars: number;
		deadline: number;
		signal?: AbortSignal;
	},
): Promise<{
	aborted: boolean;
	failed: boolean;
	filesSearched: number;
	matchedFiles: RgMatchedFile[];
	skippedUnsafe: number;
	skippedDepthLimit: number;
	skippedLongLines: number;
	truncated: boolean;
	truncationReason?: GrepTruncationReason;
}> {
	const matchedFiles: RgMatchedFile[] = [];
	const seenReal = new Set<string>();
	let filesSearched = 0;
	let totalMatches = 0;
	let skippedUnsafe = 0;
	let skippedDepthLimit = 0;
	let skippedLongLines = 0;
	let truncated = false;
	let truncationReason: GrepTruncationReason | undefined;
	let aborted = false;
	let failed = false;

	const RG_SENSITIVE_GLOBS = [
		"!.env",
		"!.env.*",
		"!**/.env",
		"!**/.env.*",
		"!**/.git/**",
		"!**/.ssh/**",
		"!**/.aws/**",
		"!**/.gnupg/**",
		"!**/*.pem",
		"!**/*.key",
		"!**/*.p12",
		"!**/*.pfx",
	];

	const runOne = async (cwd: string, targetArg: string, isSingle: boolean) => {
		if (opts.signal?.aborted) {
			aborted = true;
			return;
		}
		const remainingMs = opts.deadline - Date.now();
		if (remainingMs <= 0) {
			truncated = true;
			truncationReason = truncationReason ?? "timeout";
			return;
		}

		const args = [
			"--json",
			"--no-messages",
			"--color=never",
			"--no-require-git",
			"--hidden",
			"--max-filesize",
			String(opts.maxFileBytes),
			"--max-count",
			String(opts.maxPerFile + 1),
		];
		if (!opts.isRegex) args.push("-F");
		if (opts.ignoreCase) args.push("-i");
		if (opts.multiline) args.push("-U");
		if (opts.contextLines > 0) args.push("-C", String(opts.contextLines));
		if (!isSingle) {
			for (const g of RG_DEFAULT_IGNORE_GLOBS) {
				args.push("--glob", g);
			}
			for (const g of RG_SENSITIVE_GLOBS) {
				args.push("--glob", g);
			}
			if (opts.globMatcher) {
				for (const p of opts.globMatcher.patterns) {
					if (!p.startsWith("!")) {
						args.push("--glob", p);
					}
				}
			}
		}
		args.push("--", opts.pattern, targetArg);

		type FileAcc = {
			realPath: string;
			entryRoot: string;
			displayPath: string;
			skip: boolean;
			matches: Array<{ line: number; text: string }>;
			context: Array<{ line: number; text: string; isMatch: boolean }>;
			fileMatchesTruncated: boolean;
		};
		const byPath = new Map<string, FileAcc>();
		let timedOut = false;
		let killedEarly = false;
		let spawnErrored = false;
		let exitCode: number | null = 0;

		await new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				resolve();
			};
			const child = spawn("rg", args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
			});
			const killChild = () => {
				killedEarly = true;
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			};
			const onAbort = () => {
				aborted = true;
				killChild();
				done();
			};
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(
				() => {
					timedOut = true;
					killChild();
					done();
				},
				Math.max(50, remainingMs),
			);
			timer.unref?.();

			const processJsonLine = (rawLine: string) => {
				if (!rawLine.trim()) return;
				let evt: any;
				try {
					evt = JSON.parse(rawLine);
				} catch {
					return;
				}
				if (evt.type === "summary") {
					const searched = evt.data?.stats?.searches;
					if (typeof searched === "number" && Number.isFinite(searched)) {
						filesSearched += searched;
					}
					return;
				}
				const pathText: string | undefined = evt.data?.path?.text;
				if (!pathText) return;
				const absPath = isSingle ? targetArg : path.resolve(cwd, normalizeRgRelPath(pathText));
				const key = compareKey(absPath);

				if (evt.type === "begin") {
					const entryRoot = findMostSpecificRoot(absPath, allRoots, false);
					if (!entryRoot) {
						skippedUnsafe++;
						byPath.set(key, {
							realPath: absPath,
							entryRoot: "",
							displayPath: "",
							skip: true,
							matches: [],
							context: [],
							fileMatchesTruncated: false,
						});
						return;
					}
					const relToAuthRoot = path.relative(entryRoot, absPath);
					if (isSensitiveRelativePath(relToAuthRoot)) {
						skippedUnsafe++;
						byPath.set(key, {
							realPath: absPath,
							entryRoot,
							displayPath: "",
							skip: true,
							matches: [],
							context: [],
							fileMatchesTruncated: false,
						});
						return;
					}
					const relToSearch = normalizeRgRelPath(pathText);
					if (!isSingle && pathSegmentDepth(relToSearch) > opts.maxDepth) {
						skippedDepthLimit++;
						byPath.set(key, {
							realPath: absPath,
							entryRoot,
							displayPath: "",
							skip: true,
							matches: [],
							context: [],
							fileMatchesTruncated: false,
						});
						return;
					}
					const displayPath = toDisplayRelativePath(absPath, entryRoot);
					if (
						opts.globMatcher &&
						!opts.globMatcher.match(relToSearch) &&
						!opts.globMatcher.match(displayPath) &&
						!opts.globMatcher.match(path.basename(absPath))
					) {
						byPath.set(key, {
							realPath: absPath,
							entryRoot,
							displayPath,
							skip: true,
							matches: [],
							context: [],
							fileMatchesTruncated: false,
						});
						return;
					}
					if (seenReal.has(key)) {
						byPath.set(key, {
							realPath: absPath,
							entryRoot,
							displayPath,
							skip: true,
							matches: [],
							context: [],
							fileMatchesTruncated: false,
						});
						return;
					}
					if (seenReal.size >= opts.maxFilesScanned) {
						truncated = true;
						truncationReason = truncationReason ?? "max_files_scanned";
						killChild();
						return;
					}
					seenReal.add(key);
					byPath.set(key, {
						realPath: absPath,
						entryRoot,
						displayPath,
						skip: false,
						matches: [],
						context: [],
						fileMatchesTruncated: false,
					});
					return;
				}

				const acc = byPath.get(key);
				if (!acc || acc.skip) return;

				if (evt.type === "match") {
					const lineNo = typeof evt.data?.line_number === "number" ? evt.data.line_number : 1;
					const lineText = String(evt.data?.lines?.text ?? "").replace(/\r?\n$/, "");
					if (opts.isRegex && lineText.length > opts.maxRegexLineChars) {
						const submatches: Array<{ start?: number }> = Array.isArray(evt.data?.submatches)
							? evt.data.submatches
							: [];
						const withinLimit = submatches.some(
							(sm) => typeof sm.start === "number" && sm.start < opts.maxRegexLineChars,
						);
						if (!withinLimit) {
							skippedLongLines++;
							truncated = true;
							truncationReason = truncationReason ?? "max_line_length";
							return;
						}
					}
					if (acc.matches.length >= opts.maxPerFile) {
						acc.fileMatchesTruncated = true;
						truncated = true;
						truncationReason = truncationReason ?? "max_matches_per_file";
						return;
					}
					if (totalMatches >= opts.maxMatches) {
						truncated = true;
						truncationReason = truncationReason ?? "max_matches";
						killChild();
						return;
					}
					acc.matches.push({ line: lineNo, text: lineText });
					if (opts.contextLines > 0) {
						acc.context.push({ line: lineNo, text: lineText, isMatch: true });
					}
					totalMatches++;
				} else if (evt.type === "context" && opts.contextLines > 0) {
					const lineNo = typeof evt.data?.line_number === "number" ? evt.data.line_number : 1;
					const lineText = String(evt.data?.lines?.text ?? "").replace(/\r?\n$/, "");
					acc.context.push({ line: lineNo, text: lineText, isMatch: false });
				}
			};

			const decoder = new StringDecoder("utf8");
			let leftover = "";
			child.stdout?.on("data", (chunk: Buffer) => {
				const text = leftover + decoder.write(chunk);
				let start = 0;
				let nl = text.indexOf("\n", start);
				while (nl !== -1) {
					processJsonLine(text.slice(start, nl));
					start = nl + 1;
					nl = text.indexOf("\n", start);
				}
				leftover = start < text.length ? text.slice(start) : "";
			});
			child.once("error", () => {
				spawnErrored = true;
				done();
			});
			child.once("close", (code) => {
				exitCode = code;
				const tail = leftover + decoder.end();
				if (tail.trim().length > 0) processJsonLine(tail);
				done();
			});
		});

		if (spawnErrored || (!aborted && !timedOut && !killedEarly && exitCode !== null && exitCode >= 2)) {
			failed = true;
			return;
		}
		if (timedOut) {
			truncated = true;
			truncationReason = truncationReason ?? "timeout";
		}

		const collected = Array.from(byPath.values())
			.filter((a) => !a.skip && a.matches.length > 0)
			.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
		for (const acc of collected) {
			matchedFiles.push({
				realPath: acc.realPath,
				entryRoot: acc.entryRoot,
				displayPath: acc.displayPath,
				matchLines: acc.matches,
				contextLines: acc.context,
				fileMatchesTruncated: acc.fileMatchesTruncated,
			});
		}
	};

	if (singleFile) {
		await runOne(path.dirname(singleFile.realPath), singleFile.realPath, true);
	} else {
		for (const t of targets) {
			await runOne(t.dir, ".", false);
			if (aborted || (truncated && (truncationReason === "max_matches" || truncationReason === "timeout"))) {
				break;
			}
		}
	}

	if (skippedDepthLimit > 0) {
		truncated = true;
		truncationReason = truncationReason ?? "max_depth";
	}
	return {
		aborted,
		failed,
		filesSearched,
		matchedFiles,
		skippedUnsafe,
		skippedDepthLimit,
		skippedLongLines,
		truncated,
		truncationReason,
	};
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
	const useRipgrep = options.useRipgrep !== false;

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
			"Find files and directories matching a glob pattern inside explicitly granted directories (read-only, no shell). Supports '*', '?', '**', '[abc]', and '{a,b}'. Hides sensitive files/dirs, skips symlink escapes, handles CJK/space paths, and reports truncation or unreadable directories truthfully.",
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
			const internal: Array<GlobEntry & { actualPath: string }> = [];

			const patternMatchesOnlyFiles = compiled.matcher.patterns.every((p) => /\.[A-Za-z0-9_-]+$/.test(p.trim()));
			let usedRgGlob = false;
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
			} else if (useRipgrep && patternMatchesOnlyFiles && isRipgrepAvailable()) {
				const rgRes = await runRgGlob(scope.targets, allRoots, writeResolved, compiled.matcher, {
					cap,
					maxVisited,
					maxDepth,
					deadline,
					signal,
				});
				if (rgRes.aborted) return errorResult("Operation aborted.", "ABORTED");
				if (!rgRes.failed) {
					usedRgGlob = true;
					internal.push(...rgRes.internal);
					totalVisited = rgRes.totalVisited;
					skippedUnsafe = rgRes.skippedUnsafe;
					skippedDepthLimit = rgRes.skippedDepthLimit;
					if (rgRes.truncated) {
						truncated = true;
						truncationReason = rgRes.truncationReason;
					}
				}
			}
			if (!scope.isSingleFile && !usedRgGlob) {
				const walkStats = await walkAuthorizedEntries(scope.targets, allRoots, {
					maxVisited,
					maxDepth,
					deadline,
					signal,
					onEntry(entry) {
						if (compiled.matcher.match(entry.relToSearchRoot) || compiled.matcher.match(entry.displayPath)) {
							if (internal.length >= cap) {
								truncated = true;
								truncationReason = "max_results";
								return false;
							}
							const isWritable =
								findMostSpecificRoot(entry.realPath, writeResolved, entry.kind === "dir") !== undefined;
							internal.push({
								path: entry.displayPath,
								rootLabel: path.basename(entry.entryRoot),
								access: isWritable ? "read-write" : "read-only",
								kind: entry.kind,
								...(entry.kind === "file" ? { sizeBytes: entry.sizeBytes } : {}),
								actualPath: entry.realPath,
							});
						}
						return true;
					},
				});
				if (walkStats.aborted) return errorResult("Operation aborted.", "ABORTED");
				totalVisited = walkStats.totalVisited;
				skippedUnreadable = walkStats.skippedUnreadable;
				skippedUnsafe = walkStats.skippedUnsafe;
				skippedDepthLimit = walkStats.skippedDepthLimit;
				if (walkStats.stopReason) {
					truncated = true;
					truncationReason = truncationReason ?? walkStats.stopReason;
				}
				if (skippedDepthLimit > 0) {
					truncated = true;
					truncationReason = truncationReason ?? "max_depth";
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
				const needsDisambig = (counts.get(compareKey(e.path)) ?? 0) > 1;
				const entry: GlobEntry = {
					...e,
					...(needsDisambig ? { disambiguatePath: actualPath } : {}),
					readPath: needsDisambig ? actualPath : e.path,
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

			const scanComplete = !truncated && skippedUnreadable === 0;
			const header = [
				`[glob] pattern=${JSON.stringify(params.pattern)}`,
				`matches=${entries.length}`,
				`visited=${totalVisited}`,
				`scanComplete=${scanComplete}`,
				`truncated=${truncated}`,
				...(truncationReason ? [`reason=${truncationReason}`] : []),
				...(skippedUnreadable > 0 ? [`unreadable=${skippedUnreadable}`] : []),
				...(skippedUnsafe > 0 ? [`skippedUnsafe=${skippedUnsafe}`] : []),
				...(skippedDepthLimit > 0 ? [`skippedDepthLimit=${skippedDepthLimit}`] : []),
			].join(" ");
			let body: string;
			if (lines.length > 0) {
				body = lines.join("\n");
			} else if (scanComplete) {
				body = "(no matches)";
			} else if (internal.length > 0 && truncationReason === "max_output_bytes") {
				body = `(matches found but output omitted: first entry exceeds maxOutputBytes=${maxOutputBytes})`;
			} else {
				const notes: string[] = [];
				if (truncationReason) notes.push(truncationReason);
				if (skippedDepthLimit > 0) notes.push(`skippedDepthLimit=${skippedDepthLimit}`);
				if (skippedUnreadable > 0) notes.push(`unreadable=${skippedUnreadable}`);
				body = `(no matches in scanned subset; scan incomplete: ${notes.join(", ")})`;
			}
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
					scanComplete,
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
	const maxVisited = normalizePosLimit(options.maxVisited, DEFAULT_GLOB_MAX_VISITED, 100_000);
	const maxDepth = normalizePosLimit(options.maxDepth, DEFAULT_GLOB_MAX_DEPTH, 50);
	const maxRegexLineChars = normalizePosLimit(
		options.maxRegexLineChars,
		DEFAULT_GREP_MAX_REGEX_LINE_CHARS,
		256 * 1024,
	);
	const maxOutputBytes = normalizePosLimit(options.maxOutputBytes, DEFAULT_GREP_MAX_OUTPUT_BYTES, 128 * 1024);
	const timeoutMs = normalizePosLimit(options.timeoutMs, DEFAULT_GREP_TIMEOUT_MS, 30_000);
	const useRipgrep = options.useRipgrep !== false;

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
		multiline: opt(bool({ description: "Allow pattern to match across multiple lines (default false)." })),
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
			"Search UTF-8 text files inside explicitly granted directories (read-only). Uses ripgrep (`rg --json`) when available with `.gitignore`-aware pure-JS fallback. Literal substring match scans full lines losslessly; optional regex/multiline modes reject ReDoS-prone constructs and bound extreme line lengths truthfully. Returns locatable file:line matches with optional context lines, skips binary/oversized/sensitive files and symlink escapes, and keeps visible output, details, and scan completeness consistent.",
		parameters,
		replay: "safe",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			const isRegex = params.regex === true;
			const ignoreCase = params.ignoreCase === true;
			const multiline = params.multiline === true;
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
			let omittedMatches = 0;
			let skippedBinary = 0;
			let skippedInvalidUtf8 = 0;
			let skippedTooLarge = 0;
			let skippedUnreadable = 0;
			let skippedUnsafe = 0;
			let skippedDepthLimit = 0;
			let skippedLongLines = 0;
			let truncated = false;
			let truncationReason: GrepTruncationReason | undefined;

			interface CandidateFile {
				realPath: string;
				entryRoot: string;
				displayPath: string;
			}

			const results: GrepFileMatch[] = [];
			const renderedBlocks: string[] = [];
			let outputBytes = 0;
			let firstOmittedHint: string | undefined;

			const appendMatchedFile = (mf: RgMatchedFile, pathCounts: Map<string, number>): boolean => {
				const isWritable = findMostSpecificRoot(mf.realPath, writeResolved, false) !== undefined;
				const needsDisambig = (pathCounts.get(compareKey(mf.displayPath)) ?? 0) > 1;
				const matchItems = mf.matchLines.map((m) => {
					const cut = truncateLineChars(m.text);
					return {
						line: m.line,
						text: cut.text,
						...(cut.truncated ? { truncatedLine: true } : {}),
					};
				});
				const contextItems: GrepContextLine[] = [];
				const blockLines: string[] = [];
				const rootLabel = path.basename(mf.entryRoot);
				const labelPrefix = needsDisambig ? `${mf.realPath}` : `${mf.displayPath}`;
				blockLines.push(
					`## [${isWritable ? "read-write" : "read-only"}|${rootLabel}] ${labelPrefix}${mf.fileMatchesTruncated ? " (file match limit hit)" : ""}`,
				);
				if (contextLines > 0 && mf.contextLines.length > 0) {
					const sortedCtx = [...mf.contextLines].sort((a, b) => a.line - b.line);
					const dedupCtx: typeof sortedCtx = [];
					for (const item of sortedCtx) {
						const prev = dedupCtx.at(-1);
						if (prev && prev.line === item.line) {
							if (item.isMatch) prev.isMatch = true;
							continue;
						}
						dedupCtx.push({ ...item });
					}
					let prevLine = -2;
					for (const item of dedupCtx) {
						if (prevLine >= 0 && item.line > prevLine + 1) blockLines.push("--");
						const cut = truncateLineChars(item.text);
						contextItems.push({
							line: item.line,
							text: cut.text,
							isMatch: item.isMatch,
							...(cut.truncated ? { truncatedLine: true } : {}),
						});
						blockLines.push(`${item.line}${item.isMatch ? ":" : "-"} ${cut.text}`);
						prevLine = item.line;
					}
				} else {
					for (const m of matchItems) {
						blockLines.push(`${m.line}: ${m.text}`);
					}
				}

				const blockText = blockLines.join("\n");
				const blockBytes = Buffer.byteLength(blockText, "utf8") + (renderedBlocks.length > 0 ? 1 : 0);
				if (outputBytes + blockBytes > maxOutputBytes) {
					omittedMatches += matchItems.length;
					const hintPath = needsDisambig ? mf.realPath : mf.displayPath;
					firstOmittedHint = firstOmittedHint ?? `${hintPath}:${matchItems[0]?.line ?? 1}`;
					truncated = true;
					truncationReason = "max_output_bytes";
					return false;
				}
				renderedBlocks.push(blockText);
				outputBytes += blockBytes;
				totalMatchesReturned += matchItems.length;
				results.push({
					path: mf.displayPath,
					rootLabel,
					access: isWritable ? "read-write" : "read-only",
					...(needsDisambig ? { disambiguatePath: mf.realPath } : {}),
					readPath: needsDisambig ? mf.realPath : mf.displayPath,
					matches: matchItems,
					...(contextLines > 0 ? { context: contextItems } : {}),
					...(mf.fileMatchesTruncated ? { fileMatchesTruncated: true } : {}),
				});
				return true;
			};

			let usedRgGrep = false;
			if (useRipgrep && isRipgrepAvailable()) {
				const rgRes = await runRgGrep(scope.targets, scope.isSingleFile, allRoots, {
					pattern: params.pattern,
					isRegex,
					ignoreCase,
					multiline,
					contextLines,
					globMatcher,
					maxMatches,
					maxPerFile,
					maxFileBytes,
					maxFilesScanned,
					maxDepth,
					maxRegexLineChars,
					deadline,
					signal,
				});
				if (rgRes.aborted) return errorResult("Operation aborted.", "ABORTED");
				if (!rgRes.failed) {
					usedRgGrep = true;
					filesSearched = rgRes.filesSearched;
					skippedUnsafe += rgRes.skippedUnsafe;
					skippedDepthLimit += rgRes.skippedDepthLimit;
					skippedLongLines += rgRes.skippedLongLines;
					if (rgRes.truncated) {
						truncated = true;
						truncationReason = rgRes.truncationReason;
					}
					const pathCounts = new Map<string, number>();
					for (const mf of rgRes.matchedFiles) {
						const k = compareKey(mf.displayPath);
						pathCounts.set(k, (pathCounts.get(k) ?? 0) + 1);
					}
					for (const mf of rgRes.matchedFiles) {
						if (!appendMatchedFile(mf, pathCounts)) break;
					}
				}
			}
			if (!usedRgGrep) {
				const filesToSearch: CandidateFile[] = [];
				if (scope.isSingleFile) {
					const f = scope.isSingleFile;
					if (!globMatcher || globMatcher.match(f.displayPath) || globMatcher.match(path.basename(f.realPath))) {
						filesToSearch.push({ realPath: f.realPath, entryRoot: f.root, displayPath: f.displayPath });
					}
				} else {
					const walkStats = await walkAuthorizedEntries(scope.targets, allRoots, {
						maxVisited,
						maxDepth,
						deadline,
						signal,
						needFileSize: false,
						onEntry(entry) {
							if (entry.kind !== "file") return true;
							if (
								globMatcher &&
								!globMatcher.match(entry.relToSearchRoot) &&
								!globMatcher.match(entry.displayPath)
							) {
								return true;
							}
							filesToSearch.push({
								realPath: entry.realPath,
								entryRoot: entry.entryRoot,
								displayPath: entry.displayPath,
							});
							return true;
						},
					});
					if (walkStats.aborted) return errorResult("Operation aborted.", "ABORTED");
					skippedUnreadable += walkStats.skippedUnreadable;
					skippedUnsafe += walkStats.skippedUnsafe;
					skippedDepthLimit += walkStats.skippedDepthLimit;
					if (walkStats.stopReason) {
						truncated = true;
						truncationReason = truncationReason ?? walkStats.stopReason;
					}
					if (skippedDepthLimit > 0) {
						truncated = true;
						truncationReason = truncationReason ?? "max_depth";
					}
				}

				const pathCounts = new Map<string, number>();
				for (const f of filesToSearch) {
					const k = compareKey(f.displayPath);
					pathCounts.set(k, (pathCounts.get(k) ?? 0) + 1);
				}

				type FileScanOutcome =
					| { status: "skip"; reason: "unsafe" | "too_large" | "binary" | "unreadable" | "invalid_utf8" | "empty" }
					| {
							status: "scanned";
							file: CandidateFile;
							lines: string[];
							matchIndices: number[];
							fileMatchesTruncated: boolean;
							longLinesCount: number;
							timedOut: boolean;
					  };

				const scanOneFile = async (file: CandidateFile): Promise<FileScanOutcome> => {
					const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
					let handle: fs.FileHandle | undefined;
					let raw: Buffer;
					try {
						handle = await fs.open(file.realPath, flags);
						const st = await handle.stat();
						if (!st.isFile()) return { status: "skip", reason: "unsafe" };
						if (st.size > maxFileBytes) return { status: "skip", reason: "too_large" };
						if (st.size === 0) return { status: "skip", reason: "empty" };
						const sniffSize = Math.min(st.size, BINARY_SNIFF_BYTES);
						const sniffBuf = Buffer.allocUnsafe(sniffSize);
						const sniffRead = await handle.read(sniffBuf, 0, sniffSize, 0);
						const sniffSlice = sniffBuf.subarray(0, sniffRead.bytesRead);
						if (sniffSlice.includes(0)) {
							return { status: "skip", reason: "binary" };
						}
						if (st.size <= BINARY_SNIFF_BYTES || sniffRead.bytesRead < sniffSize) {
							raw = sniffSlice;
						} else {
							const restLen = st.size - sniffRead.bytesRead;
							const fullBuf = Buffer.allocUnsafe(st.size);
							sniffSlice.copy(fullBuf, 0);
							let offset = sniffRead.bytesRead;
							let remaining = restLen;
							while (remaining > 0) {
								const r = await handle.read(fullBuf, offset, remaining, offset);
								if (r.bytesRead === 0) break;
								offset += r.bytesRead;
								remaining -= r.bytesRead;
							}
							raw = offset === st.size ? fullBuf : fullBuf.subarray(0, offset);
							if (raw.length > maxFileBytes) return { status: "skip", reason: "too_large" };
							if (raw.subarray(sniffRead.bytesRead).includes(0)) {
								return { status: "skip", reason: "binary" };
							}
						}
					} catch {
						return { status: "skip", reason: "unreadable" };
					} finally {
						await handle?.close().catch(() => {});
					}

					let text: string;
					try {
						text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
					} catch {
						return { status: "skip", reason: "invalid_utf8" };
					}

					const lines = text.split("\n");
					const matchIndices: number[] = [];
					let fileMatchesTruncated = false;
					let longLinesCount = 0;
					let timedOut = false;

					if (multiline) {
						const re = isRegex
							? validateSafeRegex(params.pattern, ignoreCase)
							: {
									ok: true as const,
									regex: new RegExp(
										params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
										ignoreCase ? "ig" : "g",
									),
								};
						if (re.ok) {
							const lineStarts: number[] = [0];
							for (let pos = text.indexOf("\n"); pos !== -1; pos = text.indexOf("\n", pos + 1)) {
								lineStarts.push(pos + 1);
							}
							const findLineIdx = (offset: number): number => {
								let lo = 0;
								let hi = lineStarts.length - 1;
								while (lo < hi) {
									const mid = (lo + hi + 1) >> 1;
									if (lineStarts[mid]! <= offset) lo = mid;
									else hi = mid - 1;
								}
								return lo;
							};
							const globalRe = new RegExp(re.regex.source, `${re.regex.flags.includes("i") ? "i" : ""}gm`);
							let m = globalRe.exec(text);
							while (m !== null) {
								if (m[0].length === 0) {
									globalRe.lastIndex++;
									m = globalRe.exec(text);
									continue;
								}
								const lineIdx = findLineIdx(m.index);
								if (matchIndices.at(-1) !== lineIdx) {
									if (matchIndices.length >= maxPerFile) {
										fileMatchesTruncated = true;
										break;
									}
									matchIndices.push(lineIdx);
								}
								m = globalRe.exec(text);
							}
						}
					} else {
						for (let idx = 0; idx < lines.length; idx++) {
							if ((idx & 255) === 0 && Date.now() > deadline) {
								timedOut = true;
								break;
							}
							const cleanLine = lines[idx].replace(/\r$/, "");
							let candidate = cleanLine;
							if (isRegex && cleanLine.length > maxRegexLineChars) {
								candidate = cleanLine.slice(0, maxRegexLineChars);
								longLinesCount++;
							}
							if (lineMatcher(candidate)) {
								if (matchIndices.length >= maxPerFile) {
									fileMatchesTruncated = true;
									break;
								}
								matchIndices.push(idx);
							}
						}
					}
					return { status: "scanned", file, lines, matchIndices, fileMatchesTruncated, longLinesCount, timedOut };
				};

				// Process candidate files in bounded concurrent batches of GREP_SCAN_CONCURRENCY (16),
				// committing results in deterministic original order.
				let stopped = false;
				for (
					let batchStart = 0;
					batchStart < filesToSearch.length && !stopped;
					batchStart += GREP_SCAN_CONCURRENCY
				) {
					if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
					if (Date.now() > deadline) {
						truncated = true;
						truncationReason = "timeout";
						break;
					}
					const remainingBudget = maxFilesScanned - filesSearched;
					if (remainingBudget <= 0) {
						truncated = true;
						truncationReason = "max_files_scanned";
						break;
					}
					const batchSize = Math.min(GREP_SCAN_CONCURRENCY, filesToSearch.length - batchStart);
					const batch = filesToSearch.slice(batchStart, batchStart + batchSize);
					const outcomes = await Promise.all(batch.map((f) => scanOneFile(f)));

					for (const outcome of outcomes) {
						if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
						if (filesSearched >= maxFilesScanned) {
							truncated = true;
							truncationReason = "max_files_scanned";
							stopped = true;
							break;
						}
						if (totalMatchesReturned + omittedMatches >= maxMatches) {
							truncated = true;
							truncationReason = truncationReason ?? "max_matches";
							stopped = true;
							break;
						}
						if (outcome.status === "skip") {
							if (outcome.reason === "unsafe") skippedUnsafe++;
							else if (outcome.reason === "too_large") skippedTooLarge++;
							else if (outcome.reason === "binary") skippedBinary++;
							else if (outcome.reason === "unreadable") skippedUnreadable++;
							else if (outcome.reason === "invalid_utf8") skippedInvalidUtf8++;
							else if (outcome.reason === "empty") filesSearched++;
							continue;
						}

						filesSearched++;
						if (outcome.longLinesCount > 0) {
							skippedLongLines += outcome.longLinesCount;
							truncated = true;
							truncationReason = truncationReason ?? "max_line_length";
						}
						if (outcome.timedOut) {
							truncated = true;
							truncationReason = "timeout";
						}

						const remainingGlobal = maxMatches - (totalMatchesReturned + omittedMatches);
						let fileMatchIndices = outcome.matchIndices;
						let fileMatchesTruncated = outcome.fileMatchesTruncated;
						if (fileMatchIndices.length > remainingGlobal) {
							fileMatchIndices = fileMatchIndices.slice(0, remainingGlobal);
							fileMatchesTruncated = true;
							truncated = true;
							truncationReason = truncationReason ?? "max_matches";
						} else if (fileMatchesTruncated) {
							truncated = true;
							truncationReason =
								truncationReason ?? (remainingGlobal <= maxPerFile ? "max_matches" : "max_matches_per_file");
						}

						if (fileMatchIndices.length === 0) {
							if (outcome.timedOut) {
								stopped = true;
								break;
							}
							continue;
						}

						const ctxItems: Array<{ line: number; text: string; isMatch: boolean }> = [];
						if (contextLines > 0) {
							const included = new Set<number>();
							const matchSet = new Set<number>(fileMatchIndices);
							for (const mi of fileMatchIndices) {
								const start = Math.max(0, mi - contextLines);
								const end = Math.min(outcome.lines.length - 1, mi + contextLines);
								for (let j = start; j <= end; j++) included.add(j);
							}
							for (const idx of Array.from(included).sort((a, b) => a - b)) {
								ctxItems.push({
									line: idx + 1,
									text: outcome.lines[idx],
									isMatch: matchSet.has(idx),
								});
							}
						}
						const mf: RgMatchedFile = {
							realPath: outcome.file.realPath,
							entryRoot: outcome.file.entryRoot,
							displayPath: outcome.file.displayPath,
							matchLines: fileMatchIndices.map((idx) => ({ line: idx + 1, text: outcome.lines[idx] })),
							contextLines: ctxItems,
							fileMatchesTruncated,
						};
						if (!appendMatchedFile(mf, pathCounts)) {
							stopped = true;
							break;
						}
						if (outcome.timedOut) {
							stopped = true;
							break;
						}
					}
				}
			}

			// Binary files are expected non-text skips; incomplete scan reflects missed/unreadable/capped text scope.
			const scanComplete =
				!truncated &&
				skippedUnreadable === 0 &&
				skippedTooLarge === 0 &&
				skippedInvalidUtf8 === 0 &&
				skippedDepthLimit === 0 &&
				skippedLongLines === 0 &&
				omittedMatches === 0;

			const header = [
				`[grep] pattern=${JSON.stringify(params.pattern)}`,
				`mode=${isRegex ? "regex" : "literal"}`,
				`ignoreCase=${ignoreCase}`,
				`filesSearched=${filesSearched}`,
				`filesMatched=${results.length}`,
				`matches=${totalMatchesReturned}`,
				...(omittedMatches > 0 ? [`omittedMatches=${omittedMatches}`] : []),
				`scanComplete=${scanComplete}`,
				`truncated=${truncated}`,
				...(truncationReason ? [`reason=${truncationReason}`] : []),
				...(skippedBinary > 0 ? [`skippedBinary=${skippedBinary}`] : []),
				...(skippedInvalidUtf8 > 0 ? [`skippedInvalidUtf8=${skippedInvalidUtf8}`] : []),
				...(skippedTooLarge > 0 ? [`skippedTooLarge=${skippedTooLarge}`] : []),
				...(skippedUnreadable > 0 ? [`skippedUnreadable=${skippedUnreadable}`] : []),
				...(skippedUnsafe > 0 ? [`skippedUnsafe=${skippedUnsafe}`] : []),
				...(skippedDepthLimit > 0 ? [`skippedDepthLimit=${skippedDepthLimit}`] : []),
				...(skippedLongLines > 0 ? [`skippedLongLines=${skippedLongLines}`] : []),
			].join(" ");

			let body: string;
			if (renderedBlocks.length > 0) {
				body = renderedBlocks.join("\n");
				if (omittedMatches > 0 && firstOmittedHint) {
					body += `\n…[output truncated at maxOutputBytes=${maxOutputBytes}; ${omittedMatches} matched line(s) omitted starting at ${firstOmittedHint}]`;
				}
			} else if (omittedMatches > 0) {
				const hint = firstOmittedHint ? ` (first match at ${firstOmittedHint})` : "";
				body = `(matches found but output omitted: first match block exceeds maxOutputBytes=${maxOutputBytes}${hint}; narrow path/pattern or raise maxOutputBytes)`;
			} else if (scanComplete) {
				body = "(no matches)";
			} else {
				const notes: string[] = [];
				if (truncationReason) notes.push(truncationReason);
				if (skippedDepthLimit > 0) notes.push(`skippedDepthLimit=${skippedDepthLimit}`);
				if (skippedLongLines > 0) notes.push(`skippedLongLines=${skippedLongLines}`);
				if (skippedTooLarge > 0) notes.push(`skippedTooLarge=${skippedTooLarge}`);
				if (skippedInvalidUtf8 > 0) notes.push(`skippedInvalidUtf8=${skippedInvalidUtf8}`);
				if (skippedUnreadable > 0) notes.push(`unreadable=${skippedUnreadable}`);
				body = `(no matches in scanned subset; scan incomplete: ${notes.join(", ")})`;
			}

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
					...(omittedMatches > 0 ? { omittedMatches } : {}),
					skippedBinary,
					skippedInvalidUtf8,
					skippedTooLarge,
					skippedUnreadable,
					skippedUnsafe,
					skippedDepthLimit,
					skippedLongLines,
					scanComplete,
					truncated,
					...(truncationReason ? { truncationReason } : {}),
					results,
				},
			};
		},
	};
}
