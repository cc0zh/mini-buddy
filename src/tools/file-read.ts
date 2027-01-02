import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import {
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_MAX_IMAGE_DIMENSION,
	DEFAULT_MAX_IMAGE_PIXELS,
	isImageExtension,
	readImageFileAsToolResult,
} from "./file-read-image.ts";
import {
	DEFAULT_MAX_PDF_FILE_BYTES,
	DEFAULT_MAX_PDF_OUTPUT_BYTES,
	isPdfExtension,
	readPdfFileAsToolResult,
} from "./file-read-pdf.ts";
import {
	DEFAULT_MAX_FILE_BYTES,
	type ResolvedAuthorizedTarget,
	resolveAllowedRoots,
	resolveAndAuthorizePath,
	sha256BufferHex,
} from "./path-security.ts";
import { looksLikeListingDisplayLine } from "./run-code/projection.ts";

export { resolveAllowedRoots } from "./path-security.ts";
export {
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_MAX_IMAGE_DIMENSION,
	DEFAULT_MAX_IMAGE_PIXELS,
	DEFAULT_MAX_PDF_FILE_BYTES,
	DEFAULT_MAX_PDF_OUTPUT_BYTES,
};

export const DEFAULT_MAX_OUTPUT_BYTES = 48_000;
export const DEFAULT_MAX_LINES = 600;
export const DEFAULT_MAX_SCAN_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 16_384;

export interface FileReadLimits {
	/** Maximum UTF-8 bytes of file text content returned in a single call. */
	maxOutputBytes?: number;
	/** Maximum number of lines returned in a single call. */
	maxLines?: number;
	/** Maximum bytes scanned from disk in a single call (guards huge files / high startLine). */
	maxScanBytes?: number;
	/** Maximum PDF file size in bytes (default 20 MB). */
	maxPdfFileBytes?: number;
	/** Maximum UTF-8 bytes of PDF text returned in a single call (default 24 KB). */
	maxPdfOutputBytes?: number;
	/** Maximum raw image file size in bytes (default 5 MB). */
	maxImageBytes?: number;
	/** Maximum image width/height in pixels (default 8192). */
	maxImageDimension?: number;
	/** Maximum image pixel count width*height (default 25M). */
	maxImagePixels?: number;
}

export interface FileReadToolOptions {
	/**
	 * Directories explicitly granted by the caller outside the model.
	 * An empty list denies every read.
	 */
	allowedRoots: readonly string[];
	limits?: FileReadLimits;
	/**
	 * Whether the active model accepts native image input blocks (`model.input.includes("image")`).
	 * Defaults to false so unknown models degrade safely to metadata without receiving image/base64 payloads.
	 */
	supportsImage?: boolean | (() => boolean);
}

export type FileReadTruncationReason = "max_lines" | "max_bytes" | "max_scan_bytes";

export interface FileReadDetails {
	ok: boolean;
	kind?: "text" | "pdf" | "image";
	code?: string;
	/** Relative normalized path inside the matched allowed root (only set when authorized). */
	path?: string;
	startLine?: number;
	endLine?: number;
	linesReturned?: number;
	/** Exact UTF-16 code-unit offset where file body starts in `content[0].text` (avoids header regex parsing). */
	bodyStartOffset?: number;
	/** True when text lines in `content[0].text` are prefixed with `<lineNo>| `. */
	lineNumbered?: boolean;
	totalLinesKnown?: number;
	bytesReturned?: number;
	truncated?: boolean;
	truncationReason?: FileReadTruncationReason | "page_window";
	/** True when the last returned line was cut mid-line (not a complete line). */
	partialLine?: boolean;
	/**
	 * True when `file_read` cannot continue cleanly via `startLine`
	 * (e.g. a single line exceeded `maxOutputBytes` or the scan budget was exhausted).
	 */
	cannotContinueByLine?: boolean;
	/**
	 * Next 1-based line to read, set ONLY when the preceding returned lines are complete
	 * and line-based continuation is safe and lossless.
	 */
	nextStartLine?: number;
	/** Exact SHA-256 content version of the full file (when size <= maxFileBytes for patching). */
	version?: string;
	// PDF fields
	totalPages?: number;
	pagesRequested?: string;
	pagesRead?: number[];
	partialPages?: number[];
	unreadRanges?: string[];
	nextPages?: string;
	pageOffset?: number;
	nextPageOffset?: number;
	pageTotalChars?: number;
	noTextDetected?: boolean;
	decodeFailed?: boolean;
	missingCmaps?: string[];
	// Image fields
	mimeType?: string;
	bytes?: number;
	width?: number;
	height?: number;
	imageDelivered?: boolean;
	degradedReason?: "model_no_vision";
	mimeMismatch?: boolean;
}

const fileReadParameters = obj({
	path: str({
		minLength: 1,
		description:
			"Path to a UTF-8 text file, PDF (.pdf), or image (.png/.jpg/.jpeg/.gif/.webp) inside an explicitly allowed directory.",
	}),
	startLine: opt(
		int({
			minimum: 1,
			description: "Optional 1-based first line number to read (inclusive; text files only).",
		}),
	),
	endLine: opt(
		int({
			minimum: 1,
			description: "Optional 1-based last line number to read (inclusive; text files only).",
		}),
	),
	pages: opt(
		str({
			minLength: 1,
			description:
				"Optional 1-based page range for PDF files only, e.g. '1', '1-5', or '5-' (max 20 pages per call).",
		}),
	),
	pageOffset: opt(
		int({
			minimum: 0,
			description:
				"Optional 0-based Unicode code-point offset inside the first requested PDF page (used to resume a truncated page via nextPageOffset).",
		}),
	),
});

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
 * Truncate a UTF-8 string to at most `maxBytes` without splitting multi-byte codepoints
 * or UTF-16 surrogate pairs.
 */
function truncateUtf8(text: string, maxBytes: number): { value: string; bytes: number } {
	if (maxBytes <= 0) {
		return { value: "", bytes: 0 };
	}
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) {
		return { value: text, bytes: buf.byteLength };
	}
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end--;
	}
	const slice = buf.subarray(0, end);
	return { value: slice.toString("utf8"), bytes: slice.byteLength };
}

type ReadStopState =
	| { kind: "eof" }
	| { kind: "end_line"; nextStartLine: number }
	| { kind: "max_lines"; nextStartLine: number }
	| { kind: "max_bytes_before_line"; nextStartLine: number }
	| { kind: "max_bytes_mid_line" }
	| { kind: "max_scan_bytes"; partialLine: boolean };

async function readBoundedTextFile(
	target: ResolvedAuthorizedTarget,
	startLine: number,
	endLine: number | undefined,
	limits: { maxOutputBytes: number; maxLines: number; maxScanBytes: number },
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

		if (st.size === 0) {
			const emptyVersion = sha256BufferHex(Buffer.alloc(0));
			const text = `[file_read] path=${target.displayPath} lines=0-0 totalLines=0 truncated=false version=${emptyVersion}\n(empty file)`;
			return {
				content: [
					{
						type: "text",
						text,
					},
				],
				details: {
					ok: true,
					path: target.displayPath,
					startLine: 0,
					endLine: 0,
					linesReturned: 0,
					bodyStartOffset: text.length,
					totalLinesKnown: 0,
					bytesReturned: 0,
					truncated: false,
					version: emptyVersion,
				},
			};
		}

		const decoder = new TextDecoder("utf-8", { fatal: true });
		const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limits.maxScanBytes));
		const shouldHash = st.size <= DEFAULT_MAX_FILE_BYTES;
		const hasher = shouldHash ? createHash("sha256") : undefined;
		let hashedBytes = 0;
		let reachedPhysicalEof = false;
		let hashOverflowed = false;
		let position = 0;
		let bytesScanned = 0;
		let currentLineNo = 1;
		let lineBuffer = "";
		let outputBytes = 0;
		const lines: string[] = [];
		let lastReturnedLine = 0;
		let stop: ReadStopState | undefined;

		const emitCompleteLine = (rawLine: string, lineNo: number): ReadStopState | undefined => {
			if (lineNo < startLine) return undefined;
			if (lines.length >= limits.maxLines) {
				return { kind: "max_lines", nextStartLine: lineNo };
			}
			const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			const separatorBytes = lines.length > 0 ? 1 : 0;
			const lineBytes = Buffer.byteLength(cleanLine, "utf8");
			if (outputBytes + separatorBytes + lineBytes > limits.maxOutputBytes) {
				if (lines.length === 0) {
					const cut = truncateUtf8(cleanLine, limits.maxOutputBytes);
					lines.push(cut.value);
					outputBytes = cut.bytes;
					lastReturnedLine = lineNo;
					return { kind: "max_bytes_mid_line" };
				}
				return { kind: "max_bytes_before_line", nextStartLine: lineNo };
			}
			lines.push(cleanLine);
			outputBytes += separatorBytes + lineBytes;
			lastReturnedLine = lineNo;
			return undefined;
		};

		while (!stop) {
			if (signal?.aborted) {
				return errorResult("Operation aborted.", "ABORTED");
			}
			const remainingScan = limits.maxScanBytes - bytesScanned;
			if (remainingScan <= 0) {
				let partialLine = false;
				if (lines.length === 0 && currentLineNo >= startLine && lineBuffer.length > 0) {
					const cleanPrefix = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
					const cut = truncateUtf8(cleanPrefix, limits.maxOutputBytes);
					lines.push(cut.value);
					outputBytes = cut.bytes;
					lastReturnedLine = currentLineNo;
					partialLine = true;
				}
				stop = { kind: "max_scan_bytes", partialLine };
				break;
			}
			const toRead = Math.min(buffer.length, remainingScan);
			const { bytesRead } = await handle.read(buffer, 0, toRead, position);
			if (bytesRead === 0) {
				reachedPhysicalEof = true;
				let tail: string;
				try {
					tail = decoder.decode();
				} catch {
					return errorResult("File is not valid UTF-8 plain text.", "INVALID_UTF8");
				}
				lineBuffer += tail;
				if (lineBuffer.length > 0) {
					stop = emitCompleteLine(lineBuffer, currentLineNo);
					if (!stop) {
						currentLineNo++;
						stop = { kind: "eof" };
					}
				} else {
					stop = { kind: "eof" };
				}
				break;
			}

			const chunk = buffer.subarray(0, bytesRead);
			if (hasher && !hashOverflowed) {
				hashedBytes += bytesRead;
				if (hashedBytes > DEFAULT_MAX_FILE_BYTES) {
					hashOverflowed = true;
				} else {
					hasher.update(chunk);
				}
			}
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
				const rawLine = lineBuffer.slice(0, newlineIndex);
				lineBuffer = lineBuffer.slice(newlineIndex + 1);
				stop = emitCompleteLine(rawLine, currentLineNo);
				if (stop) break;
				currentLineNo++;
				if (endLine !== undefined && currentLineNo > endLine) {
					stop =
						lineBuffer.length > 0 || position < st.size
							? { kind: "end_line", nextStartLine: currentLineNo }
							: { kind: "eof" };
					break;
				}
				newlineIndex = lineBuffer.indexOf("\n");
			}

			// Guard an unterminated line that already exceeds `maxOutputBytes`.
			if (!stop && currentLineNo >= startLine && Buffer.byteLength(lineBuffer, "utf8") > limits.maxOutputBytes + 4) {
				if (lines.length === 0) {
					const cleanPrefix = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
					const cut = truncateUtf8(cleanPrefix, limits.maxOutputBytes);
					lines.push(cut.value);
					outputBytes = cut.bytes;
					lastReturnedLine = currentLineNo;
					stop = { kind: "max_bytes_mid_line" };
				} else {
					stop = { kind: "max_bytes_before_line", nextStartLine: currentLineNo };
				}
			}
		}

		const finalStop: ReadStopState = stop ?? { kind: "eof" };
		const totalLinesKnown = finalStop.kind === "eof" ? currentLineNo - 1 : undefined;
		if (
			lines.length === 0 &&
			finalStop.kind === "eof" &&
			totalLinesKnown !== undefined &&
			startLine > totalLinesKnown
		) {
			return errorResult(
				`Invalid line range: startLine (${startLine}) exceeds total lines (${totalLinesKnown}).`,
				"RANGE_OUT_OF_BOUNDS",
			);
		}

		const truncated = finalStop.kind !== "eof" && finalStop.kind !== "end_line";
		const truncationReason: FileReadTruncationReason | undefined =
			finalStop.kind === "max_lines"
				? "max_lines"
				: finalStop.kind === "max_bytes_before_line" || finalStop.kind === "max_bytes_mid_line"
					? "max_bytes"
					: finalStop.kind === "max_scan_bytes"
						? "max_scan_bytes"
						: undefined;
		const partialLine =
			finalStop.kind === "max_bytes_mid_line" || (finalStop.kind === "max_scan_bytes" && finalStop.partialLine);
		const cannotContinueByLine = finalStop.kind === "max_bytes_mid_line" || finalStop.kind === "max_scan_bytes";
		const nextStartLine =
			finalStop.kind === "end_line" || finalStop.kind === "max_lines" || finalStop.kind === "max_bytes_before_line"
				? finalStop.nextStartLine
				: undefined;

		const lineSpan = lastReturnedLine > 0 ? `${startLine}-${lastReturnedLine}` : "none";
		let version: string | undefined;
		if (hasher && !hashOverflowed) {
			if (!reachedPhysicalEof) {
				const tailBuf = Buffer.allocUnsafe(64 * 1024);
				let tailPos = position;
				while (true) {
					const { bytesRead } = await handle.read(tailBuf, 0, tailBuf.length, tailPos);
					if (bytesRead === 0) {
						reachedPhysicalEof = true;
						break;
					}
					tailPos += bytesRead;
					hashedBytes += bytesRead;
					if (hashedBytes > DEFAULT_MAX_FILE_BYTES) {
						hashOverflowed = true;
						break;
					}
					hasher.update(tailBuf.subarray(0, bytesRead));
				}
			}
			if (reachedPhysicalEof && !hashOverflowed) {
				version = hasher.digest("hex");
			}
		}
		const headerParts = [
			`[file_read] path=${target.displayPath}`,
			`lines=${lineSpan}`,
			...(totalLinesKnown !== undefined ? [`totalLines=${totalLinesKnown}`] : []),
			`truncated=${truncated}`,
			...(truncationReason ? [`reason=${truncationReason}`] : []),
			...(partialLine ? ["partialLine=true"] : []),
			...(cannotContinueByLine ? ["cannotContinueByLine=true"] : []),
			...(truncated && nextStartLine !== undefined ? [`nextStartLine=${nextStartLine}`] : []),
			...(finalStop.kind === "end_line" ? [`hasMore=true nextStartLine=${finalStop.nextStartLine}`] : []),
			...(version ? [`version=${version}`] : []),
		];

		const header = headerParts.join(" ");
		const body = lines.map((line, idx) => `${startLine + idx}| ${line}`).join("\n");
		const text = body.length > 0 ? `${header}\n${body}` : header;
		const bodyStartOffset = body.length > 0 ? header.length + 1 : text.length;

		return {
			content: [{ type: "text", text }],
			details: {
				ok: true,
				path: target.displayPath,
				startLine: lastReturnedLine > 0 ? startLine : 0,
				endLine: lastReturnedLine,
				linesReturned: lines.length,
				bodyStartOffset,
				...(lines.length > 0 ? { lineNumbered: true } : {}),
				...(totalLinesKnown !== undefined ? { totalLinesKnown } : {}),
				bytesReturned: outputBytes,
				truncated,
				...(truncationReason ? { truncationReason } : {}),
				...(partialLine ? { partialLine } : {}),
				...(cannotContinueByLine ? { cannotContinueByLine } : {}),
				...(nextStartLine !== undefined ? { nextStartLine } : {}),
				...(version ? { version } : {}),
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
	const textLimits = {
		maxOutputBytes: normalizePositiveLimit(
			options.limits?.maxOutputBytes,
			DEFAULT_MAX_OUTPUT_BYTES,
			"maxOutputBytes",
		),
		maxLines: normalizePositiveLimit(options.limits?.maxLines, DEFAULT_MAX_LINES, "maxLines"),
		maxScanBytes: normalizePositiveLimit(options.limits?.maxScanBytes, DEFAULT_MAX_SCAN_BYTES, "maxScanBytes"),
	};
	const maxPdfFileBytes = normalizePositiveLimit(
		options.limits?.maxPdfFileBytes,
		DEFAULT_MAX_PDF_FILE_BYTES,
		"maxPdfFileBytes",
	);
	const maxPdfOutputBytes = normalizePositiveLimit(
		options.limits?.maxPdfOutputBytes,
		DEFAULT_MAX_PDF_OUTPUT_BYTES,
		"maxPdfOutputBytes",
	);
	const maxImageBytes = normalizePositiveLimit(
		options.limits?.maxImageBytes,
		DEFAULT_MAX_IMAGE_BYTES,
		"maxImageBytes",
	);
	const maxImageDimension = normalizePositiveLimit(
		options.limits?.maxImageDimension,
		DEFAULT_MAX_IMAGE_DIMENSION,
		"maxImageDimension",
	);
	const maxImagePixels = normalizePositiveLimit(
		options.limits?.maxImagePixels,
		DEFAULT_MAX_IMAGE_PIXELS,
		"maxImagePixels",
	);
	const resolveSupportsImage = () =>
		typeof options.supportsImage === "function" ? options.supportsImage() : options.supportsImage === true;

	return {
		name: "file_read",
		label: "File Read",
		description:
			"Read a UTF-8 text file (formatted with `<lineNo>| ` line numbers), PDF (.pdf, paginated text extraction via optional 'pages' like '1-5'), or common image (.png/.jpg/.jpeg/.gif/.webp) inside an explicitly allowed directory. Images are passed natively to vision-capable models and safely degrade to metadata on text-only models. Text reads preserve exact version hashes for file_patch. Rejects out-of-scope paths, symlink escapes, and sensitive credential files.",
		parameters: fileReadParameters,
		replay: "safe",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) {
				return errorResult("Operation aborted.", "ABORTED");
			}
			const auth = await resolveAndAuthorizePath(params.path, allowedRoots, signal);
			if (!auth.ok) {
				const msg =
					(auth.code === "INVALID_PATH" || auth.code === "NOT_FOUND") && looksLikeListingDisplayLine(params.path)
						? `${auth.message} If you intended to read an entry from glob/file_list/grep, pass its structured readPath (in run_code: r.data.paths[i] or r.details.entries[i].readPath) instead of parsing display text.`
						: auth.message;
				return errorResult(msg, auth.code);
			}

			if (isPdfExtension(auth.target.realPath)) {
				const pdfRes = await readPdfFileAsToolResult({
					target: auth.target,
					pages: params.pages,
					pageOffset: params.pageOffset,
					maxFileBytes: maxPdfFileBytes,
					maxOutputBytes: maxPdfOutputBytes,
					signal,
				});
				return pdfRes as AgentToolResult<FileReadDetails>;
			}

			if (isImageExtension(auth.target.realPath)) {
				const imgRes = await readImageFileAsToolResult({
					target: auth.target,
					supportsImage: resolveSupportsImage(),
					maxImageBytes,
					maxDimension: maxImageDimension,
					maxPixels: maxImagePixels,
					signal,
				});
				return imgRes as AgentToolResult<FileReadDetails>;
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

			return readBoundedTextFile(auth.target, startLine, endLine, textLimits, signal);
		},
	};
}
