import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { type Dirent, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import { parseApplyPatch } from "./apply-patch/parser.ts";
import {
	AmbiguousPatchMatchError,
	type AppliedReplacementSpan,
	applyUpdateChunks,
	decodePatchText,
} from "./apply-patch/text.ts";
import {
	compareKey,
	DEFAULT_MAX_FILE_BYTES,
	findMatchingRoot,
	isSensitiveRelativePath,
	isSensitiveSegmentName,
	readRegularFileForHashOrPatch,
	resolveAllowedRoots,
	resolveAndAuthorizeNewPath,
	resolveAndAuthorizePath,
	sha256BufferHex,
	toDisplayRelativePath,
} from "./path-security.ts";

export const DEFAULT_LIST_MAX_ENTRIES = 100;
export const MAX_LIST_ENTRIES = 200;
const MAX_PATCH_COMPARISONS = 200_000;
const MAX_DIFF_PREVIEW_CHARS = 4_000;
const MAX_APPROVAL_PREVIEW_CHARS = 1_600;

export interface FileListEntry {
	path: string;
	rootLabel: string;
	access: "read-only" | "read-write";
	kind: "file" | "dir";
	sizeBytes?: number;
	disambiguatePath?: string;
	/** Safe path ready to pass directly to `file_read` / `file_list` / `glob` / `grep` (`disambiguatePath ?? path`). */
	readPath?: string;
}

export interface FileListWritableRootSummary {
	label: string;
	state: "no-visible-entries" | "non-empty" | "not-fully-scanned" | "outside-scope";
	visibleEntries?: number;
	/** True when this writable root was within the requested listing scope. */
	inScope: boolean;
	/** Root-level authorization property (creating new files still requires outer `file_write` if granted, approval, and no overwrite). */
	rootWritable: true;
}

export interface FileListDetails {
	ok: boolean;
	code?: string;
	entries?: FileListEntry[];
	truncated?: boolean;
	writableRoots?: FileListWritableRootSummary[];
}

export interface FileWriteDetails {
	ok: boolean;
	code?: string;
	path?: string;
	bytesWritten?: number;
	lineCount?: number;
	version?: string;
	rootLabel?: string;
}

export interface FilePatchDetails {
	ok: boolean;
	code?: string;
	path?: string;
	previousVersion?: string;
	newVersion?: string;
	bytesBefore?: number;
	bytesAfter?: number;
	hunksApplied?: number;
	bomPreserved?: boolean;
	lineEnding?: "\n" | "\r\n" | "\r";
	hadTrailingNewline?: boolean;
	hasTrailingNewline?: boolean;
	trailingNewlinePreserved?: boolean;
	diff?: string;
}

function errorResult<T extends { ok: boolean; code?: string }>(message: string, code: string): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, code } as T,
		isError: true,
	};
}

function countLines(text: string): number {
	if (text.length === 0) return 0;
	const parts = text.split(/\r\n|\r|\n/);
	return text.endsWith("\n") || text.endsWith("\r") ? parts.length - 1 : parts.length;
}

function buildCompactDiff(
	relPath: string,
	beforeText: string,
	afterText: string,
	replacements: readonly AppliedReplacementSpan[],
): string {
	const splitLines = (s: string) => s.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
	const a = splitLines(beforeText);
	const b = splitLines(afterText);
	if (beforeText.replace(/^\uFEFF/, "").endsWith("\n") && a.at(-1) === "") a.pop();
	if (afterText.replace(/^\uFEFF/, "").endsWith("\n") && b.at(-1) === "") b.pop();

	const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
	const ctx = 2;
	let delta = 0;
	for (const rep of replacements) {
		const oldStart = Math.max(0, rep.index - ctx);
		const oldEnd = Math.min(a.length, rep.index + rep.count + ctx);
		const newStart = Math.max(0, rep.index + delta - ctx);
		const newEnd = Math.min(b.length, rep.index + delta + rep.newCount + ctx);
		out.push(`@@ -${oldStart + 1},${oldEnd - oldStart} +${newStart + 1},${newEnd - newStart} @@`);
		for (let i = oldStart; i < rep.index; i++) out.push(` ${a[i]}`);
		for (let i = rep.index; i < rep.index + rep.count; i++) out.push(`-${a[i]}`);
		for (let i = rep.index + delta; i < rep.index + delta + rep.newCount; i++) out.push(`+${b[i]}`);
		for (let i = rep.index + rep.count; i < oldEnd; i++) out.push(` ${a[i]}`);
		delta += rep.newCount - rep.count;
	}

	const joined = out.join("\n");
	if (joined.length <= MAX_DIFF_PREVIEW_CHARS) return joined;
	return `${joined.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n…[diff truncated: ${joined.length - MAX_DIFF_PREVIEW_CHARS} chars]`;
}

function normalizePatchComparePath(p: string): string {
	return p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function prepareSingleUpdatePatch(rawPatch: string, targetDisplayPath: string, requestedPath: string, rawFile: Buffer) {
	if (!rawPatch || rawPatch.trim().length === 0) {
		return { ok: false as const, code: "INVALID_PATCH", message: "Patch text must not be empty." };
	}
	let ops: ReturnType<typeof parseApplyPatch>;
	try {
		ops = parseApplyPatch(rawPatch);
	} catch (error) {
		return {
			ok: false as const,
			code: "INVALID_PATCH",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	if (ops.length !== 1) {
		return {
			ok: false as const,
			code: "UNSUPPORTED_PATCH",
			message: `file_patch supports exactly one '*** Update File:' operation per call (got ${ops.length}).`,
		};
	}
	const op = ops[0];
	if (op.type !== "update") {
		return {
			ok: false as const,
			code: "UNSUPPORTED_PATCH",
			message: `file_patch supports only '*** Update File:' operations; '${op.type}' is rejected (use file_write for new files).`,
		};
	}
	if (op.movePath !== undefined) {
		return {
			ok: false as const,
			code: "UNSUPPORTED_PATCH",
			message: "'*** Move to:' is not supported in file_patch.",
		};
	}

	const patchPathNorm = normalizePatchComparePath(op.path);
	const displayNorm = normalizePatchComparePath(targetDisplayPath);
	const reqNorm = normalizePatchComparePath(requestedPath);
	const match =
		process.platform === "win32"
			? patchPathNorm.toLowerCase() === displayNorm.toLowerCase() ||
				patchPathNorm.toLowerCase() === reqNorm.toLowerCase() ||
				patchPathNorm.toLowerCase() === path.basename(displayNorm).toLowerCase()
			: patchPathNorm === displayNorm || patchPathNorm === reqNorm || patchPathNorm === path.basename(displayNorm);
	if (!match) {
		return {
			ok: false as const,
			code: "PATCH_PATH_MISMATCH",
			message: `Patch header path '${op.path}' does not match target path '${targetDisplayPath}'.`,
		};
	}

	try {
		const beforeText = decodePatchText(rawFile, targetDisplayPath);
		const applied = applyUpdateChunks(rawFile, targetDisplayPath, op.chunks, {
			remaining: MAX_PATCH_COMPARISONS,
		});
		if (applied.buffer.equals(rawFile)) {
			return {
				ok: false as const,
				code: "NO_OP_PATCH",
				message: "Patch produced no changes to the target file.",
			};
		}
		const afterText = decodePatchText(applied.buffer, targetDisplayPath);
		const diff = buildCompactDiff(targetDisplayPath, beforeText, afterText, applied.replacements);
		return {
			ok: true as const,
			buffer: applied.buffer,
			meta: applied.meta,
			hunksApplied: op.chunks.length,
			diff,
		};
	} catch (error) {
		if (error instanceof AmbiguousPatchMatchError) {
			return { ok: false as const, code: "AMBIGUOUS_MATCH", message: error.message };
		}
		return {
			ok: false as const,
			code: "PATCH_FAILED",
			message: error instanceof Error ? error.message : String(error),
		};
	}
}

export interface FileListToolOptions {
	readRoots: readonly string[];
	writeRoots?: readonly string[];
	maxEntries?: number;
}

export function createFileListTool(options: FileListToolOptions): AgentTool<any, FileListDetails> {
	const readOnlyResolved = resolveAllowedRoots(options.readRoots);
	const writeResolvedRaw = resolveAllowedRoots(options.writeRoots ?? []);
	const writeResolved: string[] = [];
	const writeSeen = new Set<string>();
	for (const r of writeResolvedRaw) {
		const k = compareKey(r);
		if (!writeSeen.has(k)) {
			writeSeen.add(k);
			writeResolved.push(r);
		}
	}
	const readOnlyBasenames = new Set(readOnlyResolved.map((r) => compareKey(path.basename(r))));
	const writeBaseCounts = new Map<string, number>();
	for (const r of writeResolved) {
		const baseKey = compareKey(path.basename(r));
		writeBaseCounts.set(baseKey, (writeBaseCounts.get(baseKey) ?? 0) + 1);
	}
	const writeBaseSeen = new Map<string, number>();
	const writeRootLabels = new Map<string, string>();
	for (const r of writeResolved) {
		const base = path.basename(r);
		const baseKey = compareKey(base);
		const total = writeBaseCounts.get(baseKey) ?? 1;
		const collidesReadOnly = readOnlyBasenames.has(baseKey);
		if (total > 1) {
			const idx = (writeBaseSeen.get(baseKey) ?? 0) + 1;
			writeBaseSeen.set(baseKey, idx);
			writeRootLabels.set(compareKey(r), collidesReadOnly ? `${base}#rw${idx}` : `${base}#${idx}`);
		} else {
			writeRootLabels.set(compareKey(r), collidesReadOnly ? `${base}#rw` : base);
		}
	}
	const allRoots: string[] = [];
	const seen = new Set<string>();
	for (const r of [...readOnlyResolved, ...writeResolved]) {
		const k = compareKey(r);
		if (!seen.has(k)) {
			seen.add(k);
			allRoots.push(r);
		}
	}
	const defaultMax = Math.max(
		1,
		Math.min(MAX_LIST_ENTRIES, Math.floor(options.maxEntries ?? DEFAULT_LIST_MAX_ENTRIES)),
	);

	const parameters = obj({
		path: opt(
			str({
				description:
					"Optional relative directory path inside an authorized directory (omit or pass '.' to list authorized roots).",
			}),
		),
		maxEntries: opt(int({ minimum: 1, maximum: MAX_LIST_ENTRIES, description: "Optional max entries to return." })),
	});

	return {
		name: "file_list",
		label: "File List",
		description:
			"List files and subdirectories inside explicitly granted directories (read-only). Hides sensitive credential files and never escapes granted roots. Shows whether each entry is read-only or read-write.",
		parameters,
		replay: "safe",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			if (allRoots.length === 0) {
				return errorResult("No directory has been granted for listing.", "NO_ALLOWED_ROOTS");
			}
			const cap = Math.max(1, Math.min(MAX_LIST_ENTRIES, params.maxEntries ?? defaultMax));
			const requested = params.path?.trim() || ".";
			const targetDirs: string[] = [];

			if (requested === "." || requested === "./" || requested === ".\\") {
				targetDirs.push(...allRoots);
			} else {
				const auth = await resolveAndAuthorizePath(requested, allRoots, signal, { allowRootSelf: true });
				if (!auth.ok) return errorResult(auth.message, auth.code);
				targetDirs.push(auth.target.realPath);
			}

			const findMostSpecificRoot = (
				target: string,
				roots: readonly string[],
				allowRootSelf: boolean,
			): string | undefined => {
				let best: string | undefined;
				for (const root of roots) {
					const matched = findMatchingRoot(target, [root], allowRootSelf);
					if (matched && (!best || matched.length > best.length)) {
						best = matched;
					}
				}
				return best;
			};

			const internalEntries: Array<FileListEntry & { actualPath: string }> = [];
			const seenRealPaths = new Set<string>();
			const fullyScannedWriteRoots = new Set<string>();
			const visibleByWriteRoot = new Map<string, number>();
			const skippedNonSensitiveByWriteRoot = new Set<string>();
			const requestedIsRoot = requested === "." || requested === "./" || requested === ".\\";
			let truncated = false;
			for (const dir of targetDirs) {
				if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
				const dirRoot = findMostSpecificRoot(dir, allRoots, true);
				if (!dirRoot) continue;
				const dirWriteKey = compareKey(dir);
				const dirIsWriteRoot = writeSeen.has(dirWriteKey);
				const dirInWriteScope = findMostSpecificRoot(dir, writeResolved, true) !== undefined;
				let dirents: Dirent[];
				try {
					dirents = await fs.readdir(dir, { withFileTypes: true });
				} catch {
					return errorResult("Unable to list the requested directory.", "READ_ERROR");
				}
				dirents.sort((a, b) => a.name.localeCompare(b.name));
				let hitCapInDir = false;
				for (const d of dirents) {
					// Privacy: never reveal existence of hidden sensitive files via incomplete-scan state.
					if (isSensitiveSegmentName(d.name, d.isDirectory())) continue;
					const fullPath = path.join(dir, d.name);
					// Never expose symlink targets pointing outside granted roots or sensitive paths.
					let realEntry: string;
					try {
						realEntry = await fs.realpath(fullPath);
					} catch {
						if (dirInWriteScope) skippedNonSensitiveByWriteRoot.add(dirWriteKey);
						continue;
					}
					const entryRoot = findMostSpecificRoot(realEntry, allRoots, false);
					if (!entryRoot) continue;
					const relReal = path.relative(entryRoot, realEntry);
					if (isSensitiveRelativePath(relReal)) continue;

					// Deduplicate when a nested writable root is also traversed directly as a root dir.
					const realKey = compareKey(realEntry);
					if (seenRealPaths.has(realKey)) continue;
					seenRealPaths.add(realKey);

					let kind: "file" | "dir";
					let sizeBytes: number | undefined;
					try {
						const st = await fs.stat(realEntry);
						if (st.isDirectory()) {
							kind = "dir";
						} else if (st.isFile()) {
							kind = "file";
							sizeBytes = st.size;
						} else {
							continue;
						}
					} catch {
						if (dirInWriteScope) skippedNonSensitiveByWriteRoot.add(dirWriteKey);
						continue;
					}
					if (internalEntries.length >= cap) {
						truncated = true;
						hitCapInDir = true;
						break;
					}
					// Access label matches actual write authorization: inside ANY granted write root (including root itself for dir).
					const isWritable = findMostSpecificRoot(realEntry, writeResolved, kind === "dir") !== undefined;
					if (dirIsWriteRoot) {
						visibleByWriteRoot.set(dirWriteKey, (visibleByWriteRoot.get(dirWriteKey) ?? 0) + 1);
					}
					const access: "read-only" | "read-write" = isWritable ? "read-write" : "read-only";
					const displayRoot = findMostSpecificRoot(realEntry, allRoots, kind === "dir") ?? dirRoot;
					const rootLabel = writeRootLabels.get(compareKey(displayRoot)) ?? path.basename(displayRoot);
					const displayPath = toDisplayRelativePath(realEntry, displayRoot) || path.basename(realEntry);
					internalEntries.push({
						path: displayPath,
						rootLabel,
						access,
						kind,
						actualPath: realEntry,
						...(sizeBytes !== undefined ? { sizeBytes } : {}),
					});
				}
				if (dirIsWriteRoot && !hitCapInDir && !skippedNonSensitiveByWriteRoot.has(dirWriteKey)) {
					fullyScannedWriteRoots.add(dirWriteKey);
				}
				if (truncated) break;
			}

			// Flag colliding relative paths across multiple roots with each entry's OWN exact real absolute path.
			const counts = new Map<string, number>();
			for (const e of internalEntries) {
				const k = compareKey(e.path);
				counts.set(k, (counts.get(k) ?? 0) + 1);
			}
			const rawEntries: FileListEntry[] = internalEntries.map(({ actualPath, ...e }) => {
				const needsDisambig = (counts.get(compareKey(e.path)) ?? 0) > 1;
				return {
					...e,
					...(needsDisambig ? { disambiguatePath: actualPath } : {}),
					readPath: needsDisambig ? actualPath : e.path,
				};
			});

			const writableRootsSummary: FileListWritableRootSummary[] = writeResolved.map((r) => {
				const k = compareKey(r);
				const label = writeRootLabels.get(k) ?? path.basename(r);
				if (!requestedIsRoot) {
					const targetInRoot =
						targetDirs.length === 1 && findMostSpecificRoot(targetDirs[0], [r], true) !== undefined;
					if (!targetInRoot) {
						return { label, state: "outside-scope", inScope: false, rootWritable: true };
					}
					if (truncated || skippedNonSensitiveByWriteRoot.has(compareKey(targetDirs[0]))) {
						return {
							label,
							state: "not-fully-scanned",
							visibleEntries: rawEntries.length,
							inScope: true,
							rootWritable: true,
						};
					}
					return rawEntries.length === 0
						? { label, state: "no-visible-entries", visibleEntries: 0, inScope: true, rootWritable: true }
						: {
								label,
								state: "non-empty",
								visibleEntries: rawEntries.length,
								inScope: true,
								rootWritable: true,
							};
				}
				if (!fullyScannedWriteRoots.has(k)) {
					return { label, state: "not-fully-scanned", inScope: true, rootWritable: true };
				}
				const count = visibleByWriteRoot.get(k) ?? 0;
				return count === 0
					? { label, state: "no-visible-entries", visibleEntries: 0, inScope: true, rootWritable: true }
					: { label, state: "non-empty", visibleEntries: count, inScope: true, rootWritable: true };
			});

			const formatWritableRoot = (w: FileListWritableRootSummary): string => {
				const safeLabel = JSON.stringify(w.label);
				if (w.state === "no-visible-entries") return `${safeLabel} (0 visible entries)`;
				if (w.state === "non-empty") return `${safeLabel} (${w.visibleEntries} visible)`;
				if (w.state === "outside-scope") return `${safeLabel} (outside scope)`;
				return `${safeLabel} (scan incomplete)`;
			};

			let writableHeader: string;
			if (writeResolved.length === 0) {
				writableHeader = "writableRoots=0 (no writable directory granted; read-only only)";
			} else if (requestedIsRoot) {
				const desc = writableRootsSummary.map(formatWritableRoot);
				writableHeader = `writableRoots=${writeResolved.length} (authorized writable=[${desc.join(", ")}]; create-only requests require outer file_write if granted, approval, refuse overwrite)`;
			} else {
				const targetIsWritable =
					targetDirs.length === 1 && findMostSpecificRoot(targetDirs[0], writeResolved, true) !== undefined;
				if (targetIsWritable) {
					const inScope = writableRootsSummary.find((w) => w.inScope);
					const stateText =
						inScope?.state === "not-fully-scanned"
							? "scan incomplete"
							: inScope?.state === "no-visible-entries"
								? "0 visible entries"
								: `${rawEntries.length} visible`;
					writableHeader = `writableRoots=${writeResolved.length} (scope=read-write (${stateText}); create-only requests require outer file_write if granted, approval, refuse overwrite)`;
				} else {
					const labels = writableRootsSummary.map((w) => JSON.stringify(w.label));
					writableHeader = `writableRoots=${writeResolved.length} (scope=read-only; authorized writable root(s) [${labels.join(", ")}] outside current path; create-only requests require outer file_write if granted, approval, refuse overwrite)`;
				}
			}

			const header = `[file_list] entries=${rawEntries.length} truncated=${truncated} ${writableHeader}`;
			const lines = rawEntries.map((e) => {
				const size = e.sizeBytes !== undefined ? ` (${e.sizeBytes}B)` : "";
				const dis = e.disambiguatePath ? ` path=${e.disambiguatePath}` : "";
				return `- [${e.access}|${e.rootLabel}] ${e.kind}: ${e.path}${size}${dis}`;
			});
			return {
				content: [
					{
						type: "text",
						text: lines.length > 0 ? `${header}\n${lines.join("\n")}` : `${header}\n(no visible entries)`,
					},
				],
				details: { ok: true, entries: rawEntries, truncated, writableRoots: writableRootsSummary },
			};
		},
	};
}

export interface FileWriteToolOptions {
	allowedWriteRoots: readonly string[];
	maxFileBytes?: number;
}

export function createFileWriteTool(options: FileWriteToolOptions): AgentTool<any, FileWriteDetails> {
	const writeRoots = resolveAllowedRoots(options.allowedWriteRoots);
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const parameters = obj({
		path: str({
			minLength: 1,
			description:
				"New file path strictly inside an explicitly granted writable directory. Relative paths resolve directly inside that writable directory.",
		}),
		content: str({ description: "Plain UTF-8 text content for the new file." }),
	});

	return {
		name: "file_write",
		label: "File Write (Create Only)",
		description:
			"Create a NEW plain UTF-8 text file inside an explicitly granted writable directory. Strictly refuses to overwrite existing files (use file_patch for edits). Read-only directories cannot be written.",
		parameters,
		replay: "never",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			if (typeof params.content !== "string") {
				return errorResult("File content must be a string.", "INVALID_CONTENT");
			}
			if (params.content.includes("\0")) {
				return errorResult("Binary/NUL content is not allowed in file_write.", "BINARY_CONTENT");
			}
			const raw = Buffer.from(params.content, "utf8");
			if (!isUtf8(raw)) {
				return errorResult("Content must be valid UTF-8.", "INVALID_UTF8");
			}
			if (raw.length > maxFileBytes) {
				return errorResult(
					`Content size (${raw.length} bytes) exceeds maximum limit (${maxFileBytes} bytes).`,
					"FILE_TOO_LARGE",
				);
			}

			const auth = await resolveAndAuthorizeNewPath(params.path, writeRoots, signal);
			if (!auth.ok) return errorResult(auth.message, auth.code);

			// Create target parent subdirectories strictly inside writable root if missing.
			try {
				await fs.mkdir(auth.target.parentRealPath, { recursive: true });
			} catch {
				return errorResult("Failed to prepare parent directory inside writable scope.", "WRITE_ERROR");
			}

			// Atomic exclusive create (`O_CREAT | O_EXCL`): kernel guarantees zero overwrite even under races.
			const openFlags =
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
			let handle: fs.FileHandle | undefined;
			let created = false;
			try {
				handle = await fs.open(auth.target.targetPath, openFlags, 0o600);
				created = true;
				await handle.writeFile(raw);
				await handle.sync();
				await handle.close();
				handle = undefined;
			} catch (err) {
				await handle?.close().catch(() => {});
				const code = (err as NodeJS.ErrnoException)?.code;
				if (created) {
					await fs.unlink(auth.target.targetPath).catch(() => {});
				}
				if (code === "EEXIST") {
					return errorResult(
						`Refusing to overwrite existing file "${auth.target.displayPath}". Use file_read + file_patch for edits.`,
						"ALREADY_EXISTS",
					);
				}
				if (code === "ELOOP") {
					return errorResult("Access denied: symbolic link target rejected.", "OUTSIDE_ALLOWED_ROOT");
				}
				return errorResult("Failed to create file safely.", "WRITE_ERROR");
			}

			const version = sha256BufferHex(raw);
			const lineCount = countLines(params.content);
			const rootLabel = path.basename(auth.target.root);
			const text = `[file_write] created path=${auth.target.displayPath} root=${rootLabel} bytes=${raw.length} lines=${lineCount} version=${version}`;
			return {
				content: [{ type: "text", text }],
				details: {
					ok: true,
					path: auth.target.displayPath,
					bytesWritten: raw.length,
					lineCount,
					version,
					rootLabel,
					rootPath: auth.target.root,
				},
			};
		},
	};
}

export function describeFileWriteApproval(args: unknown): string {
	const a = (args ?? {}) as { path?: unknown; content?: unknown };
	const target = typeof a.path === "string" ? a.path : "<unknown>";
	const content = typeof a.content === "string" ? a.content : "";
	const bytes = Buffer.byteLength(content, "utf8");
	const preview =
		content.length <= MAX_APPROVAL_PREVIEW_CHARS
			? content
			: `${content.slice(0, MAX_APPROVAL_PREVIEW_CHARS)}\n…[truncated ${content.length - MAX_APPROVAL_PREVIEW_CHARS} chars]`;
	return [
		`Approve CREATE-ONLY file_write (refuses overwrite):`,
		`Target: ${target} (${bytes} bytes)`,
		`--- preview ---`,
		preview,
	].join("\n");
}

export interface FilePatchToolOptions {
	allowedWriteRoots: readonly string[];
	maxFileBytes?: number;
}

export function createFilePatchTool(options: FilePatchToolOptions): AgentTool<any, FilePatchDetails> {
	const writeRoots = resolveAllowedRoots(options.allowedWriteRoots);
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const parameters = obj({
		path: str({
			minLength: 1,
			description: "Existing plain UTF-8 text file path strictly inside a granted writable directory.",
		}),
		expectedVersion: str({
			minLength: 16,
			description: "Exact SHA-256 content version returned by the latest file_read (prevents stale overwrites).",
		}),
		patch: str({
			minLength: 1,
			description:
				"Codex-style single-file update patch: *** Begin Patch / *** Update File: <path> / ... / *** End Patch. Only Update is supported (no Add/Delete/Move).",
		}),
	});

	return {
		name: "file_patch",
		label: "File Patch (Update Only)",
		description:
			"Apply a targeted Codex-style Update patch to ONE existing local UTF-8 text file inside an explicitly granted writable directory. Requires expectedVersion from the latest file_read. Rejects ambiguous matches, version conflicts, Add/Delete/Move operations, and preserves BOM, CRLF/LF, and original trailing newline.",
		parameters,
		replay: "never",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			const auth = await resolveAndAuthorizePath(params.path, writeRoots, signal);
			if (!auth.ok) return errorResult(auth.message, auth.code);

			const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
			if (!loaded.ok) return errorResult(loaded.message, loaded.code);

			if (loaded.version !== params.expectedVersion.trim().toLowerCase()) {
				return errorResult(
					`Version conflict on "${auth.target.displayPath}": expected ${params.expectedVersion}, actual ${loaded.version}. Re-read the latest file before patching.`,
					"VERSION_CONFLICT",
				);
			}

			const prepared = prepareSingleUpdatePatch(params.patch, auth.target.displayPath, params.path, loaded.raw);
			if (!prepared.ok) return errorResult(prepared.message, prepared.code);
			if (prepared.buffer.length > maxFileBytes) {
				return errorResult(
					`Patched file size (${prepared.buffer.length} bytes) exceeds maximum limit (${maxFileBytes} bytes).`,
					"FILE_TOO_LARGE",
				);
			}

			// Atomic same-directory temp file -> sync -> final version re-check -> rename -> guaranteed cleanup.
			const tmpPath = path.join(path.dirname(auth.target.realPath), `.mb-patch-${randomUUID()}.tmp`);
			let handle: fs.FileHandle | undefined;
			let renamed = false;
			try {
				const flags =
					fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
				handle = await fs.open(tmpPath, flags, 0o600);
				await handle.writeFile(prepared.buffer);
				await handle.sync();
				await handle.close();
				handle = undefined;

				const recheck = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
				if (!recheck.ok) return errorResult(recheck.message, recheck.code);
				if (recheck.version !== loaded.version) {
					return errorResult(
						`Version conflict on "${auth.target.displayPath}" right before commit: file changed concurrently. Re-read and retry.`,
						"VERSION_CONFLICT",
					);
				}

				await fs.rename(tmpPath, auth.target.realPath);
				renamed = true;
			} catch (err) {
				await handle?.close().catch(() => {});
				return errorResult(
					`Failed to commit patch safely: ${err instanceof Error ? err.message : String(err)}`,
					"WRITE_ERROR",
				);
			} finally {
				await handle?.close().catch(() => {});
				if (!renamed) {
					await fs.unlink(tmpPath).catch(() => {});
				}
			}

			const newVersion = sha256BufferHex(prepared.buffer);
			const rootLabel = path.basename(auth.target.root);
			const summary = [
				`[file_patch] updated path=${auth.target.displayPath} hunks=${prepared.hunksApplied}`,
				`prevVersion=${loaded.version} newVersion=${newVersion}`,
				`bytes=${loaded.raw.length}->${prepared.buffer.length}`,
				`bomPreserved=${prepared.meta.bomPreserved}`,
				`trailingNewlinePreserved=${prepared.meta.trailingNewlinePreserved}`,
			].join(" ");
			return {
				content: [{ type: "text", text: `${summary}\n${prepared.diff}` }],
				details: {
					ok: true,
					path: auth.target.displayPath,
					rootLabel,
					rootPath: auth.target.root,
					previousVersion: loaded.version,
					newVersion,
					bytesBefore: loaded.raw.length,
					bytesAfter: prepared.buffer.length,
					hunksApplied: prepared.hunksApplied,
					bomPreserved: prepared.meta.bomPreserved,
					lineEnding: prepared.meta.lineEnding,
					hadTrailingNewline: prepared.meta.hadTrailingNewline,
					hasTrailingNewline: prepared.meta.hasTrailingNewline,
					trailingNewlinePreserved: prepared.meta.trailingNewlinePreserved,
					diff: prepared.diff,
				},
			};
		},
	};
}

export function createFilePatchVersionGetter(
	allowedWriteRoots: readonly string[],
	maxFileBytes = DEFAULT_MAX_FILE_BYTES,
) {
	const writeRoots = resolveAllowedRoots(allowedWriteRoots);
	return async (args: unknown): Promise<string | undefined> => {
		const a = (args ?? {}) as { path?: unknown };
		if (typeof a.path !== "string") return undefined;
		const auth = await resolveAndAuthorizePath(a.path, writeRoots);
		if (!auth.ok) return undefined;
		const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
		return loaded.ok ? loaded.version : undefined;
	};
}

export function createFilePatchApprovalDescriber(
	allowedWriteRoots: readonly string[],
	maxFileBytes = DEFAULT_MAX_FILE_BYTES,
) {
	const writeRoots = resolveAllowedRoots(allowedWriteRoots);
	return async (args: unknown): Promise<string> => {
		const a = (args ?? {}) as { path?: unknown; expectedVersion?: unknown; patch?: unknown };
		const p = typeof a.path === "string" ? a.path : "<unknown>";
		const expected = typeof a.expectedVersion === "string" ? a.expectedVersion : "<missing>";
		const rawPatch = typeof a.patch === "string" ? a.patch : "";
		if (typeof a.path !== "string") {
			return `Approve file_patch (invalid target path)`;
		}
		const auth = await resolveAndAuthorizePath(a.path, writeRoots);
		if (!auth.ok) {
			return `Approve file_patch on ${p} (BLOCKED: ${auth.code} - ${auth.message})`;
		}
		const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
		if (!loaded.ok) {
			return `Approve file_patch on ${auth.target.displayPath} (BLOCKED: ${loaded.code})`;
		}
		const prepared = prepareSingleUpdatePatch(rawPatch, auth.target.displayPath, a.path, loaded.raw);
		if (!prepared.ok) {
			return `Approve file_patch on ${auth.target.displayPath} (WILL FAIL: ${prepared.code} - ${prepared.message})`;
		}
		const versionNote =
			loaded.version === expected.trim().toLowerCase()
				? `version=${loaded.version.slice(0, 12)}… (matches)`
				: `VERSION MISMATCH expected=${expected.slice(0, 12)}… actual=${loaded.version.slice(0, 12)}…`;
		const diff =
			prepared.diff.length <= MAX_APPROVAL_PREVIEW_CHARS
				? prepared.diff
				: `${prepared.diff.slice(0, MAX_APPROVAL_PREVIEW_CHARS)}\n…[diff truncated]`;
		return [
			`Approve file_patch on ${auth.target.displayPath} (${versionNote}, hunks=${prepared.hunksApplied}):`,
			diff,
		].join("\n");
	};
}
