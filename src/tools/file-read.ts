import { constants as fsConstants, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";

export const DEFAULT_MAX_OUTPUT_BYTES = 16_384;
export const DEFAULT_MAX_LINES = 200;
export const DEFAULT_MAX_SCAN_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 16_384;

export interface FileReadLimits {
	/** Maximum UTF-8 bytes of file text content returned in a single call. */
	maxOutputBytes?: number;
	/** Maximum number of lines returned in a single call. */
	maxLines?: number;
	/** Maximum bytes scanned from disk in a single call (guards huge files / high startLine). */
	maxScanBytes?: number;
}

export interface FileReadToolOptions {
	/**
	 * Directories explicitly granted by the caller outside the model.
	 * An empty list denies every read.
	 */
	allowedRoots: readonly string[];
	limits?: FileReadLimits;
}

export type FileReadTruncationReason = "max_lines" | "max_bytes" | "max_scan_bytes";

export interface FileReadDetails {
	ok: boolean;
	code?:
		| "NO_ALLOWED_ROOTS"
		| "INVALID_PATH"
		| "INVALID_RANGE"
		| "OUTSIDE_ALLOWED_ROOT"
		| "SENSITIVE_FILE"
		| "NOT_FOUND"
		| "NOT_REGULAR_FILE"
		| "BINARY_FILE"
		| "INVALID_UTF8"
		| "RANGE_OUT_OF_BOUNDS"
		| "ABORTED"
		| "READ_ERROR";
	/** Relative normalized path inside the matched allowed root (only set when authorized). */
	path?: string;
	startLine?: number;
	endLine?: number;
	linesReturned?: number;
	totalLinesKnown?: number;
	bytesReturned?: number;
	truncated?: boolean;
	truncationReason?: FileReadTruncationReason;
	nextStartLine?: number;
}

const fileReadParameters = obj({
	path: str({
		minLength: 1,
		description: "Path to a plain UTF-8 text file inside an explicitly allowed directory.",
	}),
	startLine: opt(
		int({
			minimum: 1,
			description: "Optional 1-based first line number to read (inclusive).",
		}),
	),
	endLine: opt(
		int({
			minimum: 1,
			description: "Optional 1-based last line number to read (inclusive).",
		}),
	),
});

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const SENSITIVE_DIR_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]);

const SENSITIVE_BASENAME_EXACT = new Set([
	".env",
	".netrc",
	".npmrc",
	".pypirc",
	".pgpass",
	".my.cnf",
	".dockercfg",
	"credentials",
	"credentials.json",
	"application_default_credentials.json",
	"authorized_keys",
	"known_hosts",
	"shadow",
	"passwd",
	"master.key",
	"secret_key_base",
]);

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
	/^\.env\.(?!example$|sample$|template$).+/i,
	/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
	/\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
];

function errorResult(message: string, code: NonNullable<FileReadDetails["code"]>): AgentToolResult<FileReadDetails> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, code },
		isError: true,
	};
}

function normalizePositiveLimit(value: number | undefined, fallback: number, name: string): number {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved <= 0) {
		throw new Error(`Invalid file_read limit ${name}: expected a positive safe integer.`);
	}
	return resolved;
}

/**
 * Resolve and validate explicitly granted directories once at tool construction.
 * Throws if any provided root is blank, contains NUL, does not exist, or is not a directory.
 */
export function resolveAllowedRoots(roots: readonly string[]): string[] {
	const resolved: string[] = [];
	const seen = new Set<string>();
	for (const raw of roots) {
		if (typeof raw !== "string" || raw.trim().length === 0 || raw.includes("\0")) {
			throw new Error("Allowed directory path must be a non-empty string without NUL bytes.");
		}
		if (/^(\\\\|\/\/)/.test(raw)) {
			throw new Error(`Allowed directory must be a local directory path, not a network/device path: "${raw}".`);
		}
		const absolute = path.resolve(raw);
		let real: string;
		try {
			real = realpathSync(absolute);
		} catch {
			throw new Error(`Allowed directory does not exist or is inaccessible: "${raw}".`);
		}
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(real);
		} catch {
			throw new Error(`Allowed directory is inaccessible: "${raw}".`);
		}
		if (!st.isDirectory()) {
			throw new Error(`Allowed path is not a directory: "${raw}".`);
		}
		const key = process.platform === "win32" ? real.toLowerCase() : real;
		if (!seen.has(key)) {
			seen.add(key);
			resolved.push(real);
		}
	}
	return resolved;
}

function compareKey(p: string): string {
	return process.platform === "win32" ? p.toLowerCase() : p;
}

function isPathStrictlyInsideRoot(candidatePath: string, rootPath: string): boolean {
	const normCandidate = compareKey(path.resolve(candidatePath));
	const normRoot = compareKey(path.resolve(rootPath));
	if (normCandidate === normRoot) {
		return false;
	}
	const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
	return normCandidate.startsWith(rootWithSep);
}

function toDisplayRelativePath(targetPath: string, rootPath: string): string {
	return path.relative(rootPath, targetPath).split(path.sep).join("/");
}

/**
 * Reject Windows device/UNC paths, ADS streams, drive-relative paths, reserved device names,
 * trailing dots/spaces in segments, and control characters (including NUL).
 */
function hasInvalidPathVariant(rawPath: string): string | undefined {
	if (rawPath.length === 0 || rawPath.trim().length === 0) {
		return "File path must not be empty or whitespace-only.";
	}
	if (/[\x00-\x1f]/.test(rawPath)) {
		return "File path contains control characters or NUL bytes.";
	}
	// Reject UNC / extended-length / device prefixes (\\server, \\?\, \\.\, //server, //?/, //./).
	if (/^(\\\\|\/\/)/.test(rawPath)) {
		return "UNC and Windows device paths are not allowed.";
	}
	// Reject drive-relative paths like "C:secret.txt" (no slash immediately after colon).
	if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
		return "Drive-relative paths are not allowed.";
	}
	// Strip leading valid drive prefix ("C:" on Windows) before checking remaining colons for ADS.
	const withoutDrive = /^[a-zA-Z]:[\\/]/.test(rawPath) ? rawPath.slice(2) : rawPath;
	if (withoutDrive.includes(":")) {
		return "Alternate data streams or colons in path segments are not allowed.";
	}
	const segments = withoutDrive.split(/[\\/]+/);
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") continue;
		if (/[. ]$/.test(seg)) {
			return "Path segments ending with a trailing dot or space are not allowed.";
		}
		if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
			return "Windows reserved device names are not allowed.";
		}
	}
	return undefined;
}

function isSensitiveRelativePath(relativePath: string): boolean {
	const segments = relativePath.split(/[\\/]+/).filter(Boolean);
	if (segments.length === 0) return false;
	for (let i = 0; i < segments.length - 1; i++) {
		if (SENSITIVE_DIR_SEGMENTS.has(segments[i].toLowerCase())) {
			return true;
		}
	}
	const base = segments[segments.length - 1].toLowerCase();
	if (SENSITIVE_BASENAME_EXACT.has(base)) {
		return true;
	}
	return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

function findMatchingRoot(targetPath: string, roots: readonly string[]): string | undefined {
	for (const root of roots) {
		if (isPathStrictlyInsideRoot(targetPath, root)) {
			return root;
		}
	}
	return undefined;
}

function isWindowsAbsolutePath(rawPath: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(rawPath);
}

interface ResolvedAuthorizedTarget {
	realPath: string;
	root: string;
	displayPath: string;
}

async function resolveAndAuthorizePath(
	rawPath: string,
	allowedRoots: readonly string[],
	signal?: AbortSignal,
): Promise<{ ok: true; target: ResolvedAuthorizedTarget } | { ok: false; result: AgentToolResult<FileReadDetails> }> {
	if (signal?.aborted) {
		return { ok: false, result: errorResult("Operation aborted.", "ABORTED") };
	}
	if (allowedRoots.length === 0) {
		return {
			ok: false,
			result: errorResult("File reading is disabled because no allowed directory was granted.", "NO_ALLOWED_ROOTS"),
		};
	}

	const invalidReason = hasInvalidPathVariant(rawPath);
	if (invalidReason) {
		return { ok: false, result: errorResult(invalidReason, "INVALID_PATH") };
	}

	// On Windows, treat leading slash without drive (e.g. "\Windows\System32") as outside any root.
	const isAbsolute =
		path.isAbsolute(rawPath) || isWindowsAbsolutePath(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\");

	const candidates: Array<{ candidate: string; root: string }> = [];
	if (isAbsolute) {
		const absolute = path.resolve(rawPath);
		const matchedRoot = findMatchingRoot(absolute, allowedRoots);
		if (!matchedRoot) {
			return {
				ok: false,
				result: errorResult("Access denied: path is outside the allowed directory.", "OUTSIDE_ALLOWED_ROOT"),
			};
		}
		candidates.push({ candidate: absolute, root: matchedRoot });
	} else {
		for (const root of allowedRoots) {
			const candidate = path.resolve(root, rawPath);
			if (!isPathStrictlyInsideRoot(candidate, root)) {
				continue;
			}
			candidates.push({ candidate, root });
		}
		if (candidates.length === 0) {
			return {
				ok: false,
				result: errorResult("Access denied: path escapes the allowed directory.", "OUTSIDE_ALLOWED_ROOT"),
			};
		}
	}

	// Reject obviously sensitive requested paths before touching disk metadata.
	for (const { candidate, root } of candidates) {
		if (isSensitiveRelativePath(path.relative(root, candidate))) {
			return {
				ok: false,
				result: errorResult(
					"Access denied: reading potential credential or secret files is blocked.",
					"SENSITIVE_FILE",
				),
			};
		}
	}

	const existing: ResolvedAuthorizedTarget[] = [];
	let sawOutsideRealpath = false;
	let sawSensitiveRealpath = false;

	for (const { candidate } of candidates) {
		if (signal?.aborted) {
			return { ok: false, result: errorResult("Operation aborted.", "ABORTED") };
		}
		let realPath: string;
		try {
			realPath = await fs.realpath(candidate);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				continue;
			}
			if (code === "EACCES" || code === "EPERM") {
				sawOutsideRealpath = true;
				continue;
			}
			return {
				ok: false,
				result: errorResult("Unable to access the requested file within the allowed directory.", "READ_ERROR"),
			};
		}

		const realRoot = findMatchingRoot(realPath, allowedRoots);
		if (!realRoot) {
			// Symlink or NTFS junction resolves outside allowed roots — never leak target path or existence.
			sawOutsideRealpath = true;
			continue;
		}
		const rel = path.relative(realRoot, realPath);
		if (isSensitiveRelativePath(rel)) {
			sawSensitiveRealpath = true;
			continue;
		}
		existing.push({
			realPath,
			root: realRoot,
			displayPath: toDisplayRelativePath(realPath, realRoot),
		});
	}

	if (sawOutsideRealpath && existing.length === 0) {
		return {
			ok: false,
			result: errorResult("Access denied: path resolves outside the allowed directory.", "OUTSIDE_ALLOWED_ROOT"),
		};
	}
	if (sawSensitiveRealpath && existing.length === 0) {
		return {
			ok: false,
			result: errorResult(
				"Access denied: reading potential credential or secret files is blocked.",
				"SENSITIVE_FILE",
			),
		};
	}
	if (existing.length === 0) {
		return {
			ok: false,
			result: errorResult("File not found within the allowed directory.", "NOT_FOUND"),
		};
	}
	if (existing.length > 1) {
		return {
			ok: false,
			result: errorResult(
				"Ambiguous relative path matches multiple allowed directories. Specify an explicit path.",
				"INVALID_PATH",
			),
		};
	}

	return { ok: true, target: existing[0] };
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` without splitting multi-byte codepoints
 * or UTF-16 surrogate pairs.
 */
function truncateUtf8(text: string, maxBytes: number): { value: string; bytes: number; truncated: boolean } {
	if (maxBytes <= 0) {
		return { value: "", bytes: 0, truncated: text.length > 0 };
	}
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) {
		return { value: text, bytes: buf.byteLength, truncated: false };
	}
	let end = maxBytes;
	// Back up off any UTF-8 continuation bytes (0b10xxxxxx).
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end--;
	}
	const slice = buf.subarray(0, end);
	return { value: slice.toString("utf8"), bytes: slice.byteLength, truncated: true };
}

async function readBoundedTextFile(
	target: ResolvedAuthorizedTarget,
	startLine: number,
	endLine: number | undefined,
	limits: Required<FileReadLimits>,
	signal?: AbortSignal,
): Promise<AgentToolResult<FileReadDetails>> {
	const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: fs.FileHandle | undefined;
	try {
		if (signal?.aborted) {
			return errorResult("Operation aborted.", "ABORTED");
		}
		handle = await fs.open(target.realPath, openFlags);
		const st = await handle.stat();
		if (!st.isFile()) {
			return errorResult("Requested path is not a regular text file.", "NOT_REGULAR_FILE");
		}

		// Re-check canonical path? We already resolved symlinks/junctions to realPath and passed O_NOFOLLOW.
		if (st.size === 0) {
			return {
				content: [
					{
						type: "text",
						text: `[file_read] path=${target.displayPath} lines=0-0 totalLines=0 truncated=false\n(empty file)`,
					},
				],
				details: {
					ok: true,
					path: target.displayPath,
					startLine: 0,
					endLine: 0,
					linesReturned: 0,
					totalLinesKnown: 0,
					bytesReturned: 0,
					truncated: false,
				},
			};
		}

		const decoder = new TextDecoder("utf-8", { fatal: true });
		const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limits.maxScanBytes));
		let position = 0;
		let bytesScanned = 0;
		let currentLineNo = 1;
		let lineBuffer = "";
		let outputBytes = 0;
		const lines: string[] = [];
		let lastReturnedLine = 0;
		let truncated = false;
		let truncationReason: FileReadTruncationReason | undefined;
		let nextStartLine: number | undefined;
		let reachedEof = false;
		let sawAnyNewlineTerminated = false;

		const appendLine = (rawLine: string, lineNo: number, hasMoreAfter: boolean): boolean => {
			if (lineNo < startLine) return true;
			if (endLine !== undefined && lineNo > endLine) {
				truncated = true;
				truncationReason = undefined;
				nextStartLine = lineNo;
				return false;
			}
			if (lines.length >= limits.maxLines) {
				truncated = true;
				truncationReason = "max_lines";
				nextStartLine = lineNo;
				return false;
			}
			const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			const separatorBytes = lines.length > 0 ? 1 : 0;
			const lineBytes = Buffer.byteLength(cleanLine, "utf8");
			if (outputBytes + separatorBytes + lineBytes > limits.maxOutputBytes) {
				if (lines.length === 0) {
					// Single line exceeds maxOutputBytes: emit a valid UTF-8 prefix and mark truncated.
					const cut = truncateUtf8(cleanLine, limits.maxOutputBytes);
					lines.push(cut.value);
					outputBytes += cut.bytes;
					lastReturnedLine = lineNo;
					truncated = true;
					truncationReason = "max_bytes";
					nextStartLine = hasMoreAfter ? lineNo + 1 : undefined;
				} else {
					truncated = true;
					truncationReason = "max_bytes";
					nextStartLine = lineNo;
				}
				return false;
			}
			lines.push(cleanLine);
			outputBytes += separatorBytes + lineBytes;
			lastReturnedLine = lineNo;
			return true;
		};

		let stoppedEarly = false;
		let stoppedByEndLine = false;

		while (!stoppedEarly) {
			if (signal?.aborted) {
				return errorResult("Operation aborted.", "ABORTED");
			}
			const remainingScan = limits.maxScanBytes - bytesScanned;
			if (remainingScan <= 0) {
				truncated = true;
				truncationReason = "max_scan_bytes";
				if (lines.length === 0 && currentLineNo >= startLine && lineBuffer.length > 0) {
					const cleanPrefix = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
					const cut = truncateUtf8(cleanPrefix, limits.maxOutputBytes);
					lines.push(cut.value);
					outputBytes = cut.bytes;
					lastReturnedLine = currentLineNo;
				}
				nextStartLine = lines.length > 0 ? lastReturnedLine + 1 : startLine;
				break;
			}
			const toRead = Math.min(buffer.length, remainingScan);
			const { bytesRead } = await handle.read(buffer, 0, toRead, position);
			if (bytesRead === 0) {
				reachedEof = true;
				break;
			}

			const chunk = buffer.subarray(0, bytesRead);
			if (chunk.includes(0)) {
				return errorResult("Binary content detected; file_read only supports plain UTF-8 text.", "BINARY_FILE");
			}
			let decoded: string;
			try {
				decoded = decoder.decode(chunk, { stream: true });
			} catch {
				return errorResult("File is not valid UTF-8 plain text.", "INVALID_UTF8");
			}

			position += bytesRead;
			bytesScanned += bytesRead;
			lineBuffer += decoded;

			let newlineIndex = lineBuffer.indexOf("\n");
			while (newlineIndex !== -1) {
				sawAnyNewlineTerminated = true;
				const line = lineBuffer.slice(0, newlineIndex);
				lineBuffer = lineBuffer.slice(newlineIndex + 1);
				const hasMoreAfter = lineBuffer.length > 0 || position < st.size;
				if (!appendLine(line, currentLineNo, hasMoreAfter)) {
					if (endLine !== undefined && currentLineNo > endLine) {
						stoppedByEndLine = true;
					}
					stoppedEarly = true;
					break;
				}
				currentLineNo++;
				if (endLine !== undefined && currentLineNo > endLine) {
					// We have emitted up to endLine; check if file still has more content.
					if (lineBuffer.length > 0 || position < st.size) {
						stoppedByEndLine = true;
						truncated = true;
						nextStartLine = currentLineNo;
					} else {
						reachedEof = true;
					}
					stoppedEarly = true;
					break;
				}
				newlineIndex = lineBuffer.indexOf("\n");
			}

			// Guard single enormous line buffer when we haven't seen a newline yet.
			if (!stoppedEarly && lineBuffer.length > 0 && currentLineNo >= startLine) {
				const maxBufferedChars = limits.maxOutputBytes + 4;
				if (Buffer.byteLength(lineBuffer, "utf8") > maxBufferedChars) {
					const cleanPrefix = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
					if (lines.length === 0) {
						const cut = truncateUtf8(cleanPrefix, limits.maxOutputBytes);
						lines.push(cut.value);
						outputBytes = cut.bytes;
						lastReturnedLine = currentLineNo;
					}
					truncated = true;
					truncationReason = "max_bytes";
					nextStartLine = position < st.size ? currentLineNo + 1 : undefined;
					stoppedEarly = true;
				}
			}
		}

		if (reachedEof) {
			let tail: string;
			try {
				tail = decoder.decode();
			} catch {
				return errorResult("File is not valid UTF-8 plain text.", "INVALID_UTF8");
			}
			lineBuffer += tail;
			if (lineBuffer.length > 0) {
				appendLine(lineBuffer, currentLineNo, false);
				currentLineNo++;
			} else if (!sawAnyNewlineTerminated) {
				// Already handled empty file above.
			}
		}

		const totalLinesKnown = reachedEof ? currentLineNo - 1 : undefined;
		if (lines.length === 0 && reachedEof && totalLinesKnown !== undefined && startLine > totalLinesKnown) {
			return errorResult(
				`Invalid line range: startLine (${startLine}) exceeds total lines (${totalLinesKnown}).`,
				"RANGE_OUT_OF_BOUNDS",
			);
		}
		if (lines.length === 0 && !reachedEof && truncationReason === "max_scan_bytes") {
			return {
				content: [
					{
						type: "text",
						text: `[file_read] path=${target.displayPath} lines=none truncated=true reason=max_scan_bytes maxScanBytes=${limits.maxScanBytes}`,
					},
				],
				details: {
					ok: true,
					path: target.displayPath,
					startLine,
					endLine,
					linesReturned: 0,
					bytesReturned: 0,
					truncated: true,
					truncationReason: "max_scan_bytes",
					nextStartLine,
				},
			};
		}

		// When stopped strictly because the requested endLine was satisfied, distinguish
		// caller-bounded range from limit-driven truncation in the header.
		const effectiveTruncated = stoppedByEndLine ? false : truncated;
		const headerParts = [
			`[file_read] path=${target.displayPath}`,
			`lines=${lastReturnedLine > 0 ? `${startLine}-${lastReturnedLine}` : "0-0"}`,
			...(totalLinesKnown !== undefined ? [`totalLines=${totalLinesKnown}`] : []),
			`truncated=${effectiveTruncated}`,
			...(effectiveTruncated && truncationReason ? [`reason=${truncationReason}`] : []),
			...(effectiveTruncated && nextStartLine !== undefined ? [`nextStartLine=${nextStartLine}`] : []),
			...(stoppedByEndLine && nextStartLine !== undefined ? [`hasMore=true nextStartLine=${nextStartLine}`] : []),
		];

		const body = lines.join("\n");
		const text = body.length > 0 ? `${headerParts.join(" ")}\n${body}` : headerParts.join(" ");

		return {
			content: [{ type: "text", text }],
			details: {
				ok: true,
				path: target.displayPath,
				startLine: lastReturnedLine > 0 ? startLine : 0,
				endLine: lastReturnedLine,
				linesReturned: lines.length,
				...(totalLinesKnown !== undefined ? { totalLinesKnown } : {}),
				bytesReturned: outputBytes,
				truncated: effectiveTruncated,
				...(effectiveTruncated && truncationReason ? { truncationReason } : {}),
				...(nextStartLine !== undefined ? { nextStartLine } : {}),
			},
		};
	} catch (err) {
		if (signal?.aborted) {
			return errorResult("Operation aborted.", "ABORTED");
		}
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return errorResult("File not found within the allowed directory.", "NOT_FOUND");
		}
		if (code === "ELOOP") {
			return errorResult("Access denied: symbolic link target rejected.", "OUTSIDE_ALLOWED_ROOT");
		}
		if (code === "EISDIR") {
			return errorResult("Requested path is a directory, not a regular text file.", "NOT_REGULAR_FILE");
		}
		if (code === "EACCES" || code === "EPERM") {
			return errorResult("Access denied while opening the file.", "OUTSIDE_ALLOWED_ROOT");
		}
		return errorResult("Failed to read file safely.", "READ_ERROR");
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Create the restricted read-only `file_read` tool bound to caller-granted directories.
 */
export function createFileReadTool(
	options: FileReadToolOptions,
): AgentTool<typeof fileReadParameters, FileReadDetails> {
	const allowedRoots = resolveAllowedRoots(options.allowedRoots);
	const limits: Required<FileReadLimits> = {
		maxOutputBytes: normalizePositiveLimit(
			options.limits?.maxOutputBytes,
			DEFAULT_MAX_OUTPUT_BYTES,
			"maxOutputBytes",
		),
		maxLines: normalizePositiveLimit(options.limits?.maxLines, DEFAULT_MAX_LINES, "maxLines"),
		maxScanBytes: normalizePositiveLimit(options.limits?.maxScanBytes, DEFAULT_MAX_SCAN_BYTES, "maxScanBytes"),
	};

	return {
		name: "file_read",
		label: "File Read",
		description:
			"Read a plain UTF-8 text file inside an explicitly allowed directory. Supports optional 1-based startLine and endLine. Output is bounded and reports truncation clearly. Rejects directories outside the allowed scope, symlinks/junctions escaping scope, binary files, and sensitive credential files.",
		parameters: fileReadParameters,
		replay: "safe",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) {
				return errorResult("Operation aborted.", "ABORTED");
			}
			const startLine = params.startLine ?? 1;
			const endLine = params.endLine;
			if (!Number.isSafeInteger(startLine) || startLine < 1) {
				return errorResult("Invalid line range: startLine must be a positive integer.", "INVALID_RANGE");
			}
			if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < 1)) {
				return errorResult("Invalid line range: endLine must be a positive integer.", "INVALID_RANGE");
			}
			if (endLine !== undefined && endLine < startLine) {
				return errorResult(
					`Invalid line range: endLine (${endLine}) must be greater than or equal to startLine (${startLine}).`,
					"INVALID_RANGE",
				);
			}

			const auth = await resolveAndAuthorizePath(params.path, allowedRoots, signal);
			if (!auth.ok) {
				return auth.result;
			}
			return readBoundedTextFile(auth.target, startLine, endLine, limits, signal);
		},
	};
}
