import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import fsSync, { type Dirent, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { bool, int, map, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import { parseApplyPatch } from "./apply-patch/parser.ts";
import {
	AmbiguousPatchMatchError,
	type AppliedReplacementSpan,
	applyUpdateChunks,
	decodePatchText,
} from "./apply-patch/text.ts";
import type { ApplyPatchOperation } from "./apply-patch/types.ts";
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
const MAX_APPROVAL_PREVIEW_CHARS = 6_000;
const DEFAULT_MAX_CHECKPOINTS = 50;
const DEFAULT_MAX_CHECKPOINT_BYTES = 50 * 1024 * 1024;
const DEFAULT_CREATE_FILE_MODE = 0o644;

export interface CheckpointFileEntry {
	realPath: string;
	displayPath: string;
	root: string;
	existed: boolean;
	content?: Buffer;
	mode?: number;
	/** SHA-256 of the file after the write/patch committed (`undefined` when the op deleted the file). */
	postWriteVersion?: string;
}

export interface FileCheckpoint {
	id: string;
	createdAt: number;
	tool: "file_write" | "file_patch";
	entries: CheckpointFileEntry[];
	totalBytes: number;
}

export interface FileCheckpointRestoreDetails {
	ok: boolean;
	code?: string;
	checkpointId?: string;
	restoredPaths?: string[];
	deletedPaths?: string[];
	conflictPaths?: string[];
}

interface PersistedCheckpointFile {
	id: string;
	createdAt: number;
	tool: "file_write" | "file_patch";
	totalBytes: number;
	entries: Array<{
		realPath: string;
		displayPath: string;
		root: string;
		existed: boolean;
		contentBase64?: string;
		mode?: number;
		postWriteVersion?: string;
	}>;
}

export class FileCheckpointStore {
	private readonly checkpoints: FileCheckpoint[] = [];
	private readonly byId = new Map<string, FileCheckpoint>();
	private readonly fileById = new Map<string, string>();
	private totalBytes = 0;
	private readonly maxCheckpoints: number;
	private readonly maxTotalBytes: number;
	private readonly persistDir?: string;

	constructor(opts?: { maxCheckpoints?: number; maxTotalBytes?: number; persistDir?: string }) {
		this.maxCheckpoints = Math.max(1, opts?.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS);
		this.maxTotalBytes = Math.max(64 * 1024, opts?.maxTotalBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES);
		this.persistDir = opts?.persistDir?.trim() ? path.resolve(opts.persistDir) : undefined;
		if (this.persistDir) {
			this.loadFromDisk();
		}
	}

	record(tool: "file_write" | "file_patch", entries: CheckpointFileEntry[]): string | undefined {
		const copied = entries.map((e) => ({
			...e,
			...(e.content ? { content: Buffer.from(e.content) } : {}),
		}));
		const entryBytes = copied.reduce((acc, e) => acc + (e.content?.length ?? 0), 0);
		if (entryBytes > this.maxTotalBytes) {
			return undefined;
		}
		const id = `chk_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const cp: FileCheckpoint = {
			id,
			createdAt: Date.now(),
			tool,
			entries: copied,
			totalBytes: entryBytes,
		};
		this.checkpoints.push(cp);
		this.byId.set(id, cp);
		this.totalBytes += entryBytes;
		this.persistCheckpoint(cp);
		this.evictIfNeeded();
		return id;
	}

	get(id: string): FileCheckpoint | undefined {
		return this.byId.get(id);
	}

	getLatest(): FileCheckpoint | undefined {
		return this.checkpoints.at(-1);
	}

	list(): readonly FileCheckpoint[] {
		return this.checkpoints;
	}

	private loadFromDisk(): void {
		if (!this.persistDir) return;
		try {
			fsSync.mkdirSync(this.persistDir, { recursive: true });
			const files = fsSync
				.readdirSync(this.persistDir)
				.filter((f) => f.endsWith(".json") && !f.endsWith(".tmp.json"))
				.sort();
			for (const file of files) {
				const fullPath = path.join(this.persistDir, file);
				try {
					const raw = fsSync.readFileSync(fullPath, "utf8");
					const parsed = JSON.parse(raw) as PersistedCheckpointFile;
					if (
						!parsed ||
						typeof parsed.id !== "string" ||
						typeof parsed.createdAt !== "number" ||
						(parsed.tool !== "file_write" && parsed.tool !== "file_patch") ||
						!Array.isArray(parsed.entries)
					) {
						continue;
					}
					const entries: CheckpointFileEntry[] = parsed.entries.map((e) => ({
						realPath: e.realPath,
						displayPath: e.displayPath,
						root: e.root,
						existed: Boolean(e.existed),
						...(typeof e.contentBase64 === "string" ? { content: Buffer.from(e.contentBase64, "base64") } : {}),
						...(typeof e.mode === "number" ? { mode: e.mode } : {}),
						...(typeof e.postWriteVersion === "string" ? { postWriteVersion: e.postWriteVersion } : {}),
					}));
					const entryBytes = entries.reduce((acc, e) => acc + (e.content?.length ?? 0), 0);
					const cp: FileCheckpoint = {
						id: parsed.id,
						createdAt: parsed.createdAt,
						tool: parsed.tool,
						entries,
						totalBytes: entryBytes,
					};
					this.checkpoints.push(cp);
					this.byId.set(cp.id, cp);
					this.fileById.set(cp.id, fullPath);
					this.totalBytes += entryBytes;
				} catch {
					// Skip corrupted checkpoint file without crashing startup.
				}
			}
			this.evictIfNeeded();
		} catch {
			// Best-effort disk persistence; fall back to in-memory only if dir is unavailable.
		}
	}

	private persistCheckpoint(cp: FileCheckpoint): void {
		if (!this.persistDir) return;
		try {
			fsSync.mkdirSync(this.persistDir, { recursive: true });
			const fileName = `${String(cp.createdAt).padStart(15, "0")}_${cp.id}.json`;
			const targetPath = path.join(this.persistDir, fileName);
			const tmpPath = path.join(this.persistDir, `${fileName}.${process.pid}.tmp.json`);
			const payload: PersistedCheckpointFile = {
				id: cp.id,
				createdAt: cp.createdAt,
				tool: cp.tool,
				totalBytes: cp.totalBytes,
				entries: cp.entries.map((e) => ({
					realPath: e.realPath,
					displayPath: e.displayPath,
					root: e.root,
					existed: e.existed,
					...(e.content ? { contentBase64: e.content.toString("base64") } : {}),
					...(e.mode !== undefined ? { mode: e.mode } : {}),
					...(e.postWriteVersion !== undefined ? { postWriteVersion: e.postWriteVersion } : {}),
				})),
			};
			fsSync.writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
			fsSync.renameSync(tmpPath, targetPath);
			this.fileById.set(cp.id, targetPath);
		} catch {
			// Non-fatal: in-memory checkpoint remains available for this process.
		}
	}

	private evictIfNeeded(): void {
		while (
			this.checkpoints.length > 0 &&
			(this.checkpoints.length > this.maxCheckpoints || this.totalBytes > this.maxTotalBytes)
		) {
			const oldest = this.checkpoints.shift();
			if (!oldest) break;
			this.byId.delete(oldest.id);
			this.totalBytes -= oldest.totalBytes;
			const filePath = this.fileById.get(oldest.id);
			if (filePath) {
				this.fileById.delete(oldest.id);
				try {
					fsSync.unlinkSync(filePath);
				} catch {
					// Ignore already-deleted files.
				}
			}
		}
	}
}

async function assertNotSymlinkBeforeRollback(targetPath: string): Promise<void> {
	try {
		const st = await fs.lstat(targetPath);
		if (st.isSymbolicLink()) {
			throw new Error(`Refusing rollback on symlink target "${targetPath}".`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
		throw err;
	}
}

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
	checkpointId?: string;
}

export interface FilePatchOpSummary {
	type: "add" | "update" | "delete" | "move";
	path: string;
	movePath?: string;
	previousVersion?: string;
	newVersion?: string;
	bytesBefore?: number;
	bytesAfter?: number;
	hunksApplied?: number;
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
	checkpointId?: string;
	operations?: FilePatchOpSummary[];
	rolledBack?: boolean;
	rollbackErrors?: Array<{ path: string; error: string }>;
}

function errorResult<T extends { ok: boolean; code?: string }>(
	message: string,
	code: string,
	extra?: Partial<T>,
): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, code, ...extra } as T,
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
	checkpointStore?: FileCheckpointStore;
}

export function createFileWriteTool(options: FileWriteToolOptions): AgentTool<any, FileWriteDetails> {
	const writeRoots = resolveAllowedRoots(options.allowedWriteRoots);
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const checkpointStore = options.checkpointStore;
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
				handle = await fs.open(auth.target.targetPath, openFlags, DEFAULT_CREATE_FILE_MODE);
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
			const checkpointId = checkpointStore?.record("file_write", [
				{
					realPath: auth.target.targetPath,
					displayPath: auth.target.displayPath,
					root: auth.target.root,
					existed: false,
					postWriteVersion: version,
				},
			]);
			const lineCount = countLines(params.content);
			const rootLabel = path.basename(auth.target.root);
			const text = `[file_write] created path=${auth.target.displayPath} root=${rootLabel} bytes=${raw.length} lines=${lineCount} version=${version}${checkpointId ? ` checkpointId=${checkpointId}` : ""}`;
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
					...(checkpointId ? { checkpointId } : {}),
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

async function atomicReplaceWithMode(
	targetRealPath: string,
	buffer: Buffer,
	mode: number,
	beforeRename?: () => Promise<void>,
): Promise<void> {
	const tmpPath = path.join(path.dirname(targetRealPath), `.mb-patch-${randomUUID()}.tmp`);
	let handle: fs.FileHandle | undefined;
	let renamed = false;
	try {
		const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
		handle = await fs.open(tmpPath, flags, 0o600);
		await handle.writeFile(buffer);
		if (process.platform !== "win32") {
			await handle.chmod(mode);
		}
		await handle.sync();
		await handle.close();
		handle = undefined;

		if (beforeRename) {
			await beforeRename();
		}

		await fs.rename(tmpPath, targetRealPath);
		renamed = true;
	} finally {
		await handle?.close().catch(() => {});
		if (!renamed) {
			await fs.unlink(tmpPath).catch(() => {});
		}
	}
}

async function createNewFileWithMode(
	targetPath: string,
	parentRealPath: string,
	buffer: Buffer,
	mode: number,
): Promise<void> {
	await fs.mkdir(parentRealPath, { recursive: true });
	const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: fs.FileHandle | undefined;
	let created = false;
	try {
		handle = await fs.open(targetPath, openFlags, mode);
		created = true;
		await handle.writeFile(buffer);
		if (process.platform !== "win32") {
			await handle.chmod(mode);
		}
		await handle.sync();
		await handle.close();
		handle = undefined;
	} catch (err) {
		await handle?.close().catch(() => {});
		if (created) {
			await fs.unlink(targetPath).catch(() => {});
		}
		throw err;
	}
}

function lookupExpectedVersion(
	opPath: string,
	displayPath: string,
	expectedVersions: Record<string, string> | undefined,
	singleExpectedVersion: string | undefined,
	isSingleOp: boolean,
): string | undefined {
	if (expectedVersions) {
		const opNorm = normalizePatchComparePath(opPath);
		const dispNorm = normalizePatchComparePath(displayPath);
		const baseNorm = path.basename(dispNorm);
		for (const [k, v] of Object.entries(expectedVersions)) {
			const kNorm = normalizePatchComparePath(k);
			const hit =
				process.platform === "win32"
					? kNorm.toLowerCase() === opNorm.toLowerCase() ||
						kNorm.toLowerCase() === dispNorm.toLowerCase() ||
						kNorm.toLowerCase() === baseNorm.toLowerCase()
					: kNorm === opNorm || kNorm === dispNorm || kNorm === baseNorm;
			if (hit && typeof v === "string" && v.trim().length > 0) {
				return v.trim().toLowerCase();
			}
		}
	}
	if (isSingleOp && typeof singleExpectedVersion === "string" && singleExpectedVersion.trim().length > 0) {
		return singleExpectedVersion.trim().toLowerCase();
	}
	return undefined;
}

class PreCommitConflictError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

export interface FilePatchToolOptions {
	allowedWriteRoots: readonly string[];
	maxFileBytes?: number;
	checkpointStore?: FileCheckpointStore;
}

export function createFilePatchTool(options: FilePatchToolOptions): AgentTool<any, FilePatchDetails> {
	const writeRoots = resolveAllowedRoots(options.allowedWriteRoots);
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const checkpointStore = options.checkpointStore;
	const parameters = obj({
		path: opt(
			str({
				minLength: 1,
				description:
					"Optional target file path for single-file Update patches (omit for multi-file Add/Update/Delete/Move patches).",
			}),
		),
		expectedVersion: opt(
			str({
				minLength: 16,
				description:
					"Optional exact SHA-256 content version from file_read for single-file patches (prevents stale overwrites).",
			}),
		),
		expectedVersions: opt(
			map(str({ minLength: 16 }), {
				description:
					"Optional map of file path -> expected SHA-256 version from file_read for multi-file Update/Delete/Move patches.",
			}),
		),
		patch: str({
			minLength: 1,
			description:
				"Codex-style patch supporting one or more Add / Update / Delete / Move operations: *** Begin Patch / (*** Add File: <path> | *** Update File: <path> [*** Move to: <newPath>] | *** Delete File: <path>)+ / *** End Patch.",
		}),
	});

	return {
		name: "file_patch",
		label: "File Patch",
		description:
			"Apply a targeted Codex-style patch (single-file or multi-file Add/Update/Delete/Move) to local UTF-8 text files inside explicitly granted writable directories. Supports expectedVersion (single-file) or expectedVersions (multi-file), preserves POSIX permissions, BOM, and CRLF/LF, records pre-edit checkpoints, and performs best-effort rollback on mid-batch failures.",
		parameters,
		replay: "never",
		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
			if (!params.patch || typeof params.patch !== "string" || params.patch.trim().length === 0) {
				return errorResult("Patch text must not be empty.", "INVALID_PATCH");
			}

			let ops: ApplyPatchOperation[];
			try {
				ops = parseApplyPatch(params.patch);
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error), "INVALID_PATCH");
			}
			if (ops.length === 0) {
				return errorResult("Patch contains no file operations.", "INVALID_PATCH");
			}

			const isSingleUpdate = ops.length === 1 && ops[0].type === "update" && ops[0].movePath === undefined;

			// Fast path preserving exact single-file Update contract (including PATCH_PATH_MISMATCH and full single-file details).
			if (isSingleUpdate) {
				const targetPathArg = params.path?.trim() || ops[0].path;
				const auth = await resolveAndAuthorizePath(targetPathArg, writeRoots, signal);
				if (!auth.ok) return errorResult(auth.message, auth.code);

				const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
				if (!loaded.ok) return errorResult(loaded.message, loaded.code);

				const expected = lookupExpectedVersion(
					ops[0].path,
					auth.target.displayPath,
					params.expectedVersions,
					params.expectedVersion,
					true,
				);
				if (expected && loaded.version !== expected) {
					return errorResult(
						`Version conflict on "${auth.target.displayPath}": expected ${expected}, actual ${loaded.version}. Re-read the latest file before patching.`,
						"VERSION_CONFLICT",
					);
				}

				const prepared = prepareSingleUpdatePatch(params.patch, auth.target.displayPath, targetPathArg, loaded.raw);
				if (!prepared.ok) return errorResult(prepared.message, prepared.code);
				if (prepared.buffer.length > maxFileBytes) {
					return errorResult(
						`Patched file size (${prepared.buffer.length} bytes) exceeds maximum limit (${maxFileBytes} bytes).`,
						"FILE_TOO_LARGE",
					);
				}

				try {
					await atomicReplaceWithMode(auth.target.realPath, prepared.buffer, loaded.mode, async () => {
						const recheck = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
						if (!recheck.ok) {
							throw new PreCommitConflictError(recheck.code, recheck.message);
						}
						if (recheck.version !== loaded.version) {
							throw new PreCommitConflictError(
								"VERSION_CONFLICT",
								`Version conflict on "${auth.target.displayPath}" right before commit: file changed concurrently. Re-read and retry.`,
							);
						}
					});
				} catch (err) {
					if (err instanceof PreCommitConflictError) {
						return errorResult(err.message, err.code);
					}
					return errorResult(
						`Failed to commit patch safely: ${err instanceof Error ? err.message : String(err)}`,
						"WRITE_ERROR",
					);
				}

				const newVersion = sha256BufferHex(prepared.buffer);
				const checkpointId = checkpointStore?.record("file_patch", [
					{
						realPath: auth.target.realPath,
						displayPath: auth.target.displayPath,
						root: auth.target.root,
						existed: true,
						content: loaded.raw,
						mode: loaded.mode,
						postWriteVersion: newVersion,
					},
				]);
				const rootLabel = path.basename(auth.target.root);
				const summary = [
					`[file_patch] updated path=${auth.target.displayPath} hunks=${prepared.hunksApplied}`,
					`prevVersion=${loaded.version} newVersion=${newVersion}`,
					`bytes=${loaded.raw.length}->${prepared.buffer.length}`,
					`bomPreserved=${prepared.meta.bomPreserved}`,
					`trailingNewlinePreserved=${prepared.meta.trailingNewlinePreserved}`,
					...(checkpointId ? [`checkpointId=${checkpointId}`] : []),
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
						...(checkpointId ? { checkpointId } : {}),
					},
				};
			}

			// Multi-file or Add / Delete / Move patch path.
			type PlannedOp =
				| {
						kind: "add";
						targetPath: string;
						parentRealPath: string;
						root: string;
						displayPath: string;
						buffer: Buffer;
						diff: string;
				  }
				| {
						kind: "delete";
						realPath: string;
						root: string;
						displayPath: string;
						origRaw: Buffer;
						origVersion: string;
						origMode: number;
						diff: string;
				  }
				| {
						kind: "update";
						realPath: string;
						root: string;
						displayPath: string;
						origRaw: Buffer;
						origVersion: string;
						origMode: number;
						newBuffer: Buffer;
						hunksApplied: number;
						diff: string;
				  }
				| {
						kind: "move";
						srcRealPath: string;
						srcRoot: string;
						srcDisplayPath: string;
						destTargetPath: string;
						destParentRealPath: string;
						destRoot: string;
						destDisplayPath: string;
						origRaw: Buffer;
						origVersion: string;
						origMode: number;
						newBuffer: Buffer;
						hunksApplied: number;
						diff: string;
				  };

			const planned: PlannedOp[] = [];
			const touchedKeys = new Set<string>();
			const singleOp = ops.length === 1;

			for (const op of ops) {
				if (signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
				if (op.type === "add") {
					const auth = await resolveAndAuthorizeNewPath(op.path, writeRoots, signal);
					if (!auth.ok) return errorResult(auth.message, auth.code);
					const key = compareKey(auth.target.targetPath);
					if (touchedKeys.has(key)) {
						return errorResult(`Duplicate target path "${auth.target.displayPath}" in patch.`, "INVALID_PATCH");
					}
					touchedKeys.add(key);
					if (op.content.includes("\0")) {
						return errorResult(`Binary/NUL content is not allowed in Add File "${op.path}".`, "BINARY_CONTENT");
					}
					const raw = Buffer.from(op.content, "utf8");
					if (!isUtf8(raw)) {
						return errorResult(`Add File "${op.path}" content must be valid UTF-8.`, "INVALID_UTF8");
					}
					if (raw.length > maxFileBytes) {
						return errorResult(
							`Added file "${auth.target.displayPath}" (${raw.length} bytes) exceeds maximum limit (${maxFileBytes} bytes).`,
							"FILE_TOO_LARGE",
						);
					}
					const exists = await fs
						.lstat(auth.target.targetPath)
						.then(() => true)
						.catch(() => false);
					if (exists) {
						return errorResult(
							`Refusing to overwrite existing file "${auth.target.displayPath}" via Add File.`,
							"ALREADY_EXISTS",
						);
					}
					planned.push({
						kind: "add",
						targetPath: auth.target.targetPath,
						parentRealPath: auth.target.parentRealPath,
						root: auth.target.root,
						displayPath: auth.target.displayPath,
						buffer: raw,
						diff: `--- /dev/null\n+++ b/${auth.target.displayPath}\n+(${raw.length} bytes added)`,
					});
					continue;
				}

				if (op.type === "delete") {
					const auth = await resolveAndAuthorizePath(op.path, writeRoots, signal);
					if (!auth.ok) return errorResult(auth.message, auth.code);
					const key = compareKey(auth.target.realPath);
					if (touchedKeys.has(key)) {
						return errorResult(`Duplicate target path "${auth.target.displayPath}" in patch.`, "INVALID_PATCH");
					}
					touchedKeys.add(key);
					const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
					if (!loaded.ok) return errorResult(loaded.message, loaded.code);
					const expected = lookupExpectedVersion(
						op.path,
						auth.target.displayPath,
						params.expectedVersions,
						params.expectedVersion,
						singleOp,
					);
					if (expected && loaded.version !== expected) {
						return errorResult(
							`Version conflict on "${auth.target.displayPath}": expected ${expected}, actual ${loaded.version}.`,
							"VERSION_CONFLICT",
						);
					}
					planned.push({
						kind: "delete",
						realPath: auth.target.realPath,
						root: auth.target.root,
						displayPath: auth.target.displayPath,
						origRaw: loaded.raw,
						origVersion: loaded.version,
						origMode: loaded.mode,
						diff: `--- a/${auth.target.displayPath}\n+++ /dev/null\n-(${loaded.raw.length} bytes deleted)`,
					});
					continue;
				}

				// Update (with or without Move)
				const auth = await resolveAndAuthorizePath(op.path, writeRoots, signal);
				if (!auth.ok) return errorResult(auth.message, auth.code);
				const srcKey = compareKey(auth.target.realPath);
				if (touchedKeys.has(srcKey)) {
					return errorResult(`Duplicate target path "${auth.target.displayPath}" in patch.`, "INVALID_PATCH");
				}
				touchedKeys.add(srcKey);

				const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
				if (!loaded.ok) return errorResult(loaded.message, loaded.code);
				const expected = lookupExpectedVersion(
					op.path,
					auth.target.displayPath,
					params.expectedVersions,
					params.expectedVersion,
					singleOp,
				);
				if (expected && loaded.version !== expected) {
					return errorResult(
						`Version conflict on "${auth.target.displayPath}": expected ${expected}, actual ${loaded.version}.`,
						"VERSION_CONFLICT",
					);
				}

				let newBuffer = loaded.raw;
				let diffText = "";
				try {
					const beforeText = decodePatchText(loaded.raw, auth.target.displayPath);
					const applied = applyUpdateChunks(loaded.raw, auth.target.displayPath, op.chunks, {
						remaining: MAX_PATCH_COMPARISONS,
					});
					if (!op.movePath && applied.buffer.equals(loaded.raw)) {
						return errorResult(`Patch produced no changes to "${auth.target.displayPath}".`, "NO_OP_PATCH");
					}
					if (applied.buffer.length > maxFileBytes) {
						return errorResult(
							`Patched file "${auth.target.displayPath}" (${applied.buffer.length} bytes) exceeds maximum limit (${maxFileBytes} bytes).`,
							"FILE_TOO_LARGE",
						);
					}
					newBuffer = applied.buffer;
					const afterText = decodePatchText(newBuffer, auth.target.displayPath);
					diffText = buildCompactDiff(auth.target.displayPath, beforeText, afterText, applied.replacements);
				} catch (error) {
					if (error instanceof AmbiguousPatchMatchError) {
						return errorResult(error.message, "AMBIGUOUS_MATCH");
					}
					return errorResult(error instanceof Error ? error.message : String(error), "PATCH_FAILED");
				}

				if (op.movePath) {
					const destAuth = await resolveAndAuthorizeNewPath(op.movePath, writeRoots, signal);
					if (!destAuth.ok) return errorResult(destAuth.message, destAuth.code);
					const destKey = compareKey(destAuth.target.targetPath);
					if (destKey !== srcKey) {
						if (touchedKeys.has(destKey)) {
							return errorResult(
								`Duplicate move destination "${destAuth.target.displayPath}" in patch.`,
								"INVALID_PATCH",
							);
						}
						touchedKeys.add(destKey);
						const destExists = await fs
							.lstat(destAuth.target.targetPath)
							.then(() => true)
							.catch(() => false);
						if (destExists) {
							return errorResult(
								`Move destination "${destAuth.target.displayPath}" already exists.`,
								"ALREADY_EXISTS",
							);
						}
					}
					planned.push({
						kind: "move",
						srcRealPath: auth.target.realPath,
						srcRoot: auth.target.root,
						srcDisplayPath: auth.target.displayPath,
						destTargetPath: destAuth.target.targetPath,
						destParentRealPath: destAuth.target.parentRealPath,
						destRoot: destAuth.target.root,
						destDisplayPath: destAuth.target.displayPath,
						origRaw: loaded.raw,
						origVersion: loaded.version,
						origMode: loaded.mode,
						newBuffer,
						hunksApplied: op.chunks.length,
						diff: `rename ${auth.target.displayPath} -> ${destAuth.target.displayPath}\n${diffText}`,
					});
				} else {
					planned.push({
						kind: "update",
						realPath: auth.target.realPath,
						root: auth.target.root,
						displayPath: auth.target.displayPath,
						origRaw: loaded.raw,
						origVersion: loaded.version,
						origMode: loaded.mode,
						newBuffer,
						hunksApplied: op.chunks.length,
						diff: diffText,
					});
				}
			}

			// Commit all planned operations with best-effort rollback on mid-batch failure.
			const undoStack: Array<{ path: string; undo: () => Promise<void> }> = [];
			const checkpointEntries: CheckpointFileEntry[] = [];
			const summaries: FilePatchOpSummary[] = [];
			const diffParts: string[] = [];

			const rollbackApplied = async (): Promise<Array<{ path: string; error: string }>> => {
				const errors: Array<{ path: string; error: string }> = [];
				for (let i = undoStack.length - 1; i >= 0; i--) {
					const step = undoStack[i]!;
					try {
						await step.undo();
					} catch (undoErr) {
						errors.push({
							path: step.path,
							error: undoErr instanceof Error ? undoErr.message : String(undoErr),
						});
					}
				}
				return errors;
			};

			try {
				for (const item of planned) {
					if (item.kind === "add") {
						await createNewFileWithMode(
							item.targetPath,
							item.parentRealPath,
							item.buffer,
							DEFAULT_CREATE_FILE_MODE,
						);
						const addedVersion = sha256BufferHex(item.buffer);
						undoStack.push({
							path: item.displayPath,
							undo: async () => {
								await assertNotSymlinkBeforeRollback(item.targetPath);
								await fs.unlink(item.targetPath).catch((e) => {
									if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
								});
							},
						});
						checkpointEntries.push({
							realPath: item.targetPath,
							displayPath: item.displayPath,
							root: item.root,
							existed: false,
							postWriteVersion: addedVersion,
						});
						summaries.push({
							type: "add",
							path: item.displayPath,
							newVersion: addedVersion,
							bytesBefore: 0,
							bytesAfter: item.buffer.length,
						});
						diffParts.push(item.diff);
					} else if (item.kind === "delete") {
						const recheck = await readRegularFileForHashOrPatch(item.realPath, maxFileBytes);
						if (!recheck.ok) throw new PreCommitConflictError(recheck.code, recheck.message);
						if (recheck.version !== item.origVersion) {
							throw new PreCommitConflictError(
								"VERSION_CONFLICT",
								`Version conflict on "${item.displayPath}" right before delete.`,
							);
						}
						await fs.unlink(item.realPath);
						undoStack.push({
							path: item.displayPath,
							undo: async () => {
								await assertNotSymlinkBeforeRollback(item.realPath);
								await atomicReplaceWithMode(item.realPath, item.origRaw, item.origMode);
							},
						});
						checkpointEntries.push({
							realPath: item.realPath,
							displayPath: item.displayPath,
							root: item.root,
							existed: true,
							content: item.origRaw,
							mode: item.origMode,
						});
						summaries.push({
							type: "delete",
							path: item.displayPath,
							previousVersion: item.origVersion,
							bytesBefore: item.origRaw.length,
							bytesAfter: 0,
						});
						diffParts.push(item.diff);
					} else if (item.kind === "update") {
						await atomicReplaceWithMode(item.realPath, item.newBuffer, item.origMode, async () => {
							const recheck = await readRegularFileForHashOrPatch(item.realPath, maxFileBytes);
							if (!recheck.ok) throw new PreCommitConflictError(recheck.code, recheck.message);
							if (recheck.version !== item.origVersion) {
								throw new PreCommitConflictError(
									"VERSION_CONFLICT",
									`Version conflict on "${item.displayPath}" right before commit.`,
								);
							}
						});
						const updatedVersion = sha256BufferHex(item.newBuffer);
						undoStack.push({
							path: item.displayPath,
							undo: async () => {
								await assertNotSymlinkBeforeRollback(item.realPath);
								await atomicReplaceWithMode(item.realPath, item.origRaw, item.origMode);
							},
						});
						checkpointEntries.push({
							realPath: item.realPath,
							displayPath: item.displayPath,
							root: item.root,
							existed: true,
							content: item.origRaw,
							mode: item.origMode,
							postWriteVersion: updatedVersion,
						});
						summaries.push({
							type: "update",
							path: item.displayPath,
							previousVersion: item.origVersion,
							newVersion: updatedVersion,
							bytesBefore: item.origRaw.length,
							bytesAfter: item.newBuffer.length,
							hunksApplied: item.hunksApplied,
						});
						diffParts.push(item.diff);
					} else {
						// move
						const recheck = await readRegularFileForHashOrPatch(item.srcRealPath, maxFileBytes);
						if (!recheck.ok) throw new PreCommitConflictError(recheck.code, recheck.message);
						if (recheck.version !== item.origVersion) {
							throw new PreCommitConflictError(
								"VERSION_CONFLICT",
								`Version conflict on "${item.srcDisplayPath}" right before move.`,
							);
						}
						const movedVersion = sha256BufferHex(item.newBuffer);
						const samePath = compareKey(item.destTargetPath) === compareKey(item.srcRealPath);
						if (samePath) {
							await atomicReplaceWithMode(item.srcRealPath, item.newBuffer, item.origMode);
							undoStack.push({
								path: item.srcDisplayPath,
								undo: async () => {
									await assertNotSymlinkBeforeRollback(item.srcRealPath);
									await atomicReplaceWithMode(item.srcRealPath, item.origRaw, item.origMode);
								},
							});
						} else {
							await createNewFileWithMode(
								item.destTargetPath,
								item.destParentRealPath,
								item.newBuffer,
								item.origMode,
							);
							try {
								await fs.unlink(item.srcRealPath);
							} catch (unlinkErr) {
								await fs.unlink(item.destTargetPath).catch(() => {});
								throw unlinkErr;
							}
							undoStack.push({
								path: `${item.srcDisplayPath} -> ${item.destDisplayPath}`,
								undo: async () => {
									await assertNotSymlinkBeforeRollback(item.destTargetPath);
									await fs.unlink(item.destTargetPath).catch((e) => {
										if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
									});
									await assertNotSymlinkBeforeRollback(item.srcRealPath);
									await atomicReplaceWithMode(item.srcRealPath, item.origRaw, item.origMode);
								},
							});
						}
						checkpointEntries.push({
							realPath: item.srcRealPath,
							displayPath: item.srcDisplayPath,
							root: item.srcRoot,
							existed: true,
							content: item.origRaw,
							mode: item.origMode,
							...(samePath ? { postWriteVersion: movedVersion } : {}),
						});
						if (!samePath) {
							checkpointEntries.push({
								realPath: item.destTargetPath,
								displayPath: item.destDisplayPath,
								root: item.destRoot,
								existed: false,
								postWriteVersion: movedVersion,
							});
						}
						summaries.push({
							type: "move",
							path: item.srcDisplayPath,
							movePath: item.destDisplayPath,
							previousVersion: item.origVersion,
							newVersion: movedVersion,
							bytesBefore: item.origRaw.length,
							bytesAfter: item.newBuffer.length,
							hunksApplied: item.hunksApplied,
						});
						diffParts.push(item.diff);
					}
				}
			} catch (err) {
				const hadApplied = undoStack.length > 0;
				const rollbackErrors = await rollbackApplied();
				if (rollbackErrors.length > 0) {
					const failedDesc = rollbackErrors.map((e) => `${e.path}: ${e.error}`).join("; ");
					return errorResult<FilePatchDetails>(
						`Failed to commit multi-file patch AND partial rollback failed for [${failedDesc}]: ${err instanceof Error ? err.message : String(err)}`,
						"PATCH_ROLLBACK_PARTIAL_FAILURE",
						{ rolledBack: false, rollbackErrors },
					);
				}
				if (err instanceof PreCommitConflictError) {
					return errorResult<FilePatchDetails>(err.message, err.code, { rolledBack: hadApplied });
				}
				const errCode = (err as NodeJS.ErrnoException)?.code === "EEXIST" ? "ALREADY_EXISTS" : "WRITE_ERROR";
				return errorResult<FilePatchDetails>(
					`Failed to commit multi-file patch (${hadApplied ? "rolled back previous changes" : "no files modified"}): ${err instanceof Error ? err.message : String(err)}`,
					errCode,
					{ rolledBack: hadApplied },
				);
			}

			const checkpointId = checkpointStore?.record("file_patch", checkpointEntries);
			const combinedDiffRaw = diffParts.join("\n");
			const combinedDiff =
				combinedDiffRaw.length <= MAX_DIFF_PREVIEW_CHARS
					? combinedDiffRaw
					: `${combinedDiffRaw.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n…[diff truncated: ${combinedDiffRaw.length - MAX_DIFF_PREVIEW_CHARS} chars]`;
			const opDesc = summaries
				.map((s) => (s.type === "move" ? `move:${s.path}->${s.movePath}` : `${s.type}:${s.path}`))
				.join(", ");
			const summary = `[file_patch] applied ops=${summaries.length} (${opDesc})${checkpointId ? ` checkpointId=${checkpointId}` : ""}`;
			return {
				content: [{ type: "text", text: `${summary}\n${combinedDiff}` }],
				details: {
					ok: true,
					...(summaries.length === 1 ? { path: summaries[0].movePath ?? summaries[0].path } : {}),
					operations: summaries,
					diff: combinedDiff,
					...(checkpointId ? { checkpointId } : {}),
				},
			};
		},
	};
}

export interface FileCheckpointRestoreToolOptions {
	allowedWriteRoots: readonly string[];
	checkpointStore: FileCheckpointStore;
}

async function authorizeCheckpointRestoreTarget(
	entry: CheckpointFileEntry,
	writeRoots: readonly string[],
): Promise<{ ok: true; currentVersion?: string; exists: boolean } | { ok: false; code: string; message: string }> {
	const matched = findMatchingRoot(entry.realPath, writeRoots, false);
	if (!matched || isSensitiveRelativePath(path.relative(matched, entry.realPath))) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: `Checkpoint entry "${entry.displayPath}" is outside authorized writable roots.`,
		};
	}

	// Verify nearest existing ancestor resolves inside writeRoots (defends against parent symlink swaps).
	let cur = path.dirname(entry.realPath);
	let ancestorReal: string | undefined;
	let ancestorPath: string | undefined;
	while (true) {
		try {
			ancestorReal = await fs.realpath(cur);
			ancestorPath = cur;
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
				return {
					ok: false,
					code: "OUTSIDE_ALLOWED_ROOT",
					message: `Unable to verify parent directory for "${entry.displayPath}".`,
				};
			}
			const parent = path.dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
	}
	if (!ancestorReal || !ancestorPath) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: `Parent directory for "${entry.displayPath}" is inaccessible.`,
		};
	}
	const ancRoot = findMatchingRoot(ancestorReal, writeRoots, true);
	if (!ancRoot) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: `Parent directory for "${entry.displayPath}" resolves outside authorized writable roots.`,
		};
	}
	const reconstructed = path.join(ancestorReal, path.relative(ancestorPath, entry.realPath));
	const recRoot = findMatchingRoot(reconstructed, writeRoots, false);
	if (!recRoot || isSensitiveRelativePath(path.relative(recRoot, reconstructed))) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: `Resolved target "${entry.displayPath}" is outside authorized writable roots or sensitive.`,
		};
	}

	try {
		const lst = await fs.lstat(entry.realPath);
		if (lst.isSymbolicLink()) {
			return {
				ok: false,
				code: "OUTSIDE_ALLOWED_ROOT",
				message: `Refusing to restore over symbolic link at "${entry.displayPath}".`,
			};
		}
		if (!lst.isFile()) {
			return {
				ok: false,
				code: "RESTORE_ERROR",
				message: `Target "${entry.displayPath}" is not a regular file.`,
			};
		}
		const loaded = await readRegularFileForHashOrPatch(entry.realPath, DEFAULT_MAX_FILE_BYTES);
		if (!loaded.ok) {
			return { ok: false, code: loaded.code, message: loaded.message };
		}
		return { ok: true, exists: true, currentVersion: loaded.version };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { ok: true, exists: false };
		}
		return {
			ok: false,
			code: "RESTORE_ERROR",
			message: `Failed to inspect "${entry.displayPath}": ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

export async function restoreFileCheckpoint(options: {
	allowedWriteRoots: readonly string[];
	checkpointStore: FileCheckpointStore;
	checkpointId?: string;
	force?: boolean;
	signal?: AbortSignal;
}): Promise<AgentToolResult<FileCheckpointRestoreDetails>> {
	if (options.signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
	const writeRoots = resolveAllowedRoots(options.allowedWriteRoots);
	if (writeRoots.length === 0) {
		return errorResult("No writable directory was granted.", "NO_ALLOWED_ROOTS");
	}
	const cp = options.checkpointId
		? options.checkpointStore.get(options.checkpointId.trim())
		: options.checkpointStore.getLatest();
	if (!cp) {
		return errorResult(
			options.checkpointId
				? `Checkpoint "${options.checkpointId}" not found.`
				: "No file checkpoints available to restore.",
			"CHECKPOINT_NOT_FOUND",
		);
	}

	const force = options.force === true;
	const conflictPaths: string[] = [];
	for (const entry of cp.entries) {
		if (options.signal?.aborted) return errorResult("Operation aborted.", "ABORTED");
		const check = await authorizeCheckpointRestoreTarget(entry, writeRoots);
		if (!check.ok) {
			return errorResult(check.message, check.code);
		}
		if (!force) {
			if (entry.postWriteVersion !== undefined) {
				if (!check.exists || check.currentVersion !== entry.postWriteVersion) {
					conflictPaths.push(entry.displayPath);
				}
			} else if (check.exists) {
				conflictPaths.push(entry.displayPath);
			}
		}
	}
	if (conflictPaths.length > 0) {
		return errorResult<FileCheckpointRestoreDetails>(
			`Refusing to overwrite externally modified file(s): ${conflictPaths.join(", ")}. Re-read or pass force=true to override.`,
			"CHECKPOINT_CONFLICT",
			{ checkpointId: cp.id, conflictPaths },
		);
	}

	const restoredPaths: string[] = [];
	const deletedPaths: string[] = [];
	const restoreUndoStack: Array<{ undo: () => Promise<void> }> = [];
	const rollbackRestore = async () => {
		for (let i = restoreUndoStack.length - 1; i >= 0; i--) {
			try {
				await restoreUndoStack[i]!.undo();
			} catch {
				// Best-effort rollback on mid-restore failure/abort.
			}
		}
	};
	try {
		for (const entry of cp.entries) {
			if (options.signal?.aborted) {
				await rollbackRestore();
				return errorResult("Operation aborted.", "ABORTED");
			}
			// Snapshot current disk state right before mutating so we can roll back on mid-loop failure.
			let prevExists = false;
			let prevContent: Buffer | undefined;
			let prevMode: number | undefined;
			try {
				const st = await fs.lstat(entry.realPath);
				if (st.isSymbolicLink()) {
					throw new Error(`Refusing to restore over symlink "${entry.displayPath}".`);
				}
				if (st.isFile()) {
					prevExists = true;
					prevContent = await fs.readFile(entry.realPath);
					prevMode = st.mode & 0o777;
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
			}
			if (entry.existed && entry.content !== undefined) {
				await fs.mkdir(path.dirname(entry.realPath), { recursive: true });
				await atomicReplaceWithMode(entry.realPath, entry.content, entry.mode ?? DEFAULT_CREATE_FILE_MODE);
				restoredPaths.push(entry.displayPath);
			} else {
				await fs.unlink(entry.realPath).catch((err) => {
					if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
				});
				deletedPaths.push(entry.displayPath);
			}
			restoreUndoStack.push({
				undo: async () => {
					await assertNotSymlinkBeforeRollback(entry.realPath);
					if (prevExists && prevContent !== undefined) {
						await atomicReplaceWithMode(entry.realPath, prevContent, prevMode ?? DEFAULT_CREATE_FILE_MODE);
					} else {
						await fs.unlink(entry.realPath).catch((e) => {
							if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
						});
					}
				},
			});
		}
	} catch (err) {
		await rollbackRestore();
		return errorResult(
			`Failed to restore checkpoint "${cp.id}": ${err instanceof Error ? err.message : String(err)}`,
			"RESTORE_ERROR",
		);
	}

	const text = `[file_checkpoint_restore] checkpointId=${cp.id} restored=${restoredPaths.length} deleted=${deletedPaths.length}`;
	return {
		content: [{ type: "text", text }],
		details: {
			ok: true,
			checkpointId: cp.id,
			restoredPaths,
			deletedPaths,
		},
	};
}

export function createFileCheckpointRestoreTool(
	options: FileCheckpointRestoreToolOptions,
): AgentTool<any, FileCheckpointRestoreDetails> {
	const writeRoots = resolveAllowedRoots(options.allowedWriteRoots);
	const parameters = obj({
		checkpointId: opt(
			str({
				minLength: 1,
				description:
					"Optional checkpoint ID returned by file_write or file_patch. Omit to restore the most recent checkpoint.",
			}),
		),
		force: opt(
			bool({
				description:
					"Set to true to overwrite files that were modified externally after the checkpoint was recorded (default false).",
			}),
		),
	});

	return {
		name: "file_checkpoint_restore",
		label: "Restore File Checkpoint",
		description:
			"Restore files to their exact pre-edit state from a checkpoint recorded by file_write or file_patch (restores original content and POSIX permissions, or deletes newly created files; detects external modifications unless force=true).",
		parameters,
		replay: "never",
		async execute(_toolCallId, params, signal) {
			return restoreFileCheckpoint({
				allowedWriteRoots: writeRoots,
				checkpointStore: options.checkpointStore,
				checkpointId: params.checkpointId,
				force: params.force,
				signal,
			});
		},
	};
}

export function createFilePatchVersionGetter(
	allowedWriteRoots: readonly string[],
	maxFileBytes = DEFAULT_MAX_FILE_BYTES,
) {
	const writeRoots = resolveAllowedRoots(allowedWriteRoots);
	return async (args: unknown): Promise<string | undefined> => {
		const a = (args ?? {}) as { path?: unknown; patch?: unknown };
		if (typeof a.patch === "string" && a.patch.trim().length > 0) {
			try {
				const ops = parseApplyPatch(a.patch);
				if (ops.length === 1 && ops[0]!.type === "update" && !ops[0]!.movePath) {
					const singlePath = typeof a.path === "string" && a.path.trim().length > 0 ? a.path : ops[0]!.path;
					const auth = await resolveAndAuthorizePath(singlePath, writeRoots);
					if (!auth.ok) return undefined;
					const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
					return loaded.ok ? loaded.version : undefined;
				}
				const versions: string[] = [];
				for (const op of ops) {
					if (op.type === "add") {
						const newAuth = await resolveAndAuthorizeNewPath(op.path, writeRoots);
						if (!newAuth.ok) return undefined;
						const exists = await fs
							.lstat(newAuth.target.targetPath)
							.then(() => true)
							.catch(() => false);
						versions.push(`add:${newAuth.target.displayPath}:${exists ? "exists" : "absent"}`);
						continue;
					}
					const auth = await resolveAndAuthorizePath(op.path, writeRoots);
					if (!auth.ok) return undefined;
					const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
					if (!loaded.ok) return undefined;
					versions.push(`${op.type}:${auth.target.displayPath}:${loaded.version}`);
					if (op.type === "update" && op.movePath) {
						const destAuth = await resolveAndAuthorizeNewPath(op.movePath, writeRoots);
						if (!destAuth.ok) return undefined;
						const destExists = await fs
							.lstat(destAuth.target.targetPath)
							.then(() => true)
							.catch(() => false);
						versions.push(`move:${destAuth.target.displayPath}:${destExists ? "exists" : "absent"}`);
					}
				}
				return versions.length > 0 ? sha256BufferHex(Buffer.from(versions.join("\n"), "utf8")) : undefined;
			} catch {
				// Fall through to single-path fallback when patch cannot be parsed.
			}
		}
		if (typeof a.path === "string" && a.path.trim().length > 0) {
			const auth = await resolveAndAuthorizePath(a.path, writeRoots);
			if (!auth.ok) return undefined;
			const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
			return loaded.ok ? loaded.version : undefined;
		}
		return undefined;
	};
}

export function createFilePatchApprovalDescriber(
	allowedWriteRoots: readonly string[],
	maxFileBytes = DEFAULT_MAX_FILE_BYTES,
) {
	const writeRoots = resolveAllowedRoots(allowedWriteRoots);
	return async (args: unknown): Promise<string> => {
		const a = (args ?? {}) as {
			path?: unknown;
			expectedVersion?: unknown;
			expectedVersions?: unknown;
			patch?: unknown;
		};
		const p = typeof a.path === "string" && a.path.trim().length > 0 ? a.path.trim() : undefined;
		const expected =
			typeof a.expectedVersion === "string" && a.expectedVersion.trim().length > 0
				? a.expectedVersion.trim()
				: undefined;
		const expectedVersionsMap: Record<string, string> = {};
		if (a.expectedVersions && typeof a.expectedVersions === "object" && !Array.isArray(a.expectedVersions)) {
			for (const [k, v] of Object.entries(a.expectedVersions as Record<string, unknown>)) {
				if (typeof v === "string" && v.trim().length > 0) {
					expectedVersionsMap[k] = v.trim();
				}
			}
		}
		const rawPatch = typeof a.patch === "string" ? a.patch : "";
		if (p) {
			const auth = await resolveAndAuthorizePath(p, writeRoots);
			if (!auth.ok) {
				return `Approve file_patch on ${p} (BLOCKED: ${auth.code} - ${auth.message})`;
			}
			const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
			if (!loaded.ok) {
				return `Approve file_patch on ${auth.target.displayPath} (BLOCKED: ${loaded.code})`;
			}
			const prepared = prepareSingleUpdatePatch(rawPatch, auth.target.displayPath, p, loaded.raw);
			if (prepared.ok) {
				const versionNote =
					expected === undefined
						? `version=${loaded.version.slice(0, 12)}…`
						: loaded.version === expected.toLowerCase()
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
			}
		}
		try {
			const ops = parseApplyPatch(rawPatch);
			const summaryParts: string[] = [];
			const diffParts: string[] = [];
			const issues: string[] = [];
			let hasVersionMismatch = false;
			let hasBlocked = false;

			for (const op of ops) {
				summaryParts.push(
					op.type === "update" && op.movePath ? `move ${op.path} -> ${op.movePath}` : `${op.type} ${op.path}`,
				);
				if (op.type === "add") {
					const auth = await resolveAndAuthorizeNewPath(op.path, writeRoots);
					if (!auth.ok) {
						hasBlocked = true;
						issues.push(`BLOCKED ${op.path}: ${auth.code}`);
						continue;
					}
					const addLines = op.content.length > 0 ? op.content.replace(/\r?\n$/, "").split(/\r?\n/) : [];
					diffParts.push(
						[
							`--- /dev/null`,
							`+++ b/${auth.target.displayPath}`,
							`@@ -0,0 +1,${addLines.length} @@`,
							...addLines.map((l) => `+${l}`),
						].join("\n"),
					);
				} else if (op.type === "delete") {
					const auth = await resolveAndAuthorizePath(op.path, writeRoots);
					if (!auth.ok) {
						hasBlocked = true;
						issues.push(`BLOCKED ${op.path}: ${auth.code}`);
						continue;
					}
					const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
					if (!loaded.ok) {
						hasBlocked = true;
						issues.push(`BLOCKED ${auth.target.displayPath}: ${loaded.code}`);
						continue;
					}
					const expVer = expectedVersionsMap[op.path] ?? expectedVersionsMap[auth.target.displayPath];
					if (expVer && loaded.version !== expVer.toLowerCase()) {
						hasVersionMismatch = true;
						issues.push(`VERSION MISMATCH ${auth.target.displayPath}`);
					}
					const beforeText = decodePatchText(loaded.raw, auth.target.displayPath);
					const delLines = beforeText.length > 0 ? beforeText.replace(/\r?\n$/, "").split(/\r?\n/) : [];
					diffParts.push(
						[
							`--- a/${auth.target.displayPath}`,
							`+++ /dev/null`,
							`@@ -1,${delLines.length} +0,0 @@`,
							...delLines.map((l: string) => `-${l}`),
						].join("\n"),
					);
				} else {
					const auth = await resolveAndAuthorizePath(op.path, writeRoots);
					if (!auth.ok) {
						hasBlocked = true;
						issues.push(`BLOCKED ${op.path}: ${auth.code}`);
						continue;
					}
					const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, maxFileBytes);
					if (!loaded.ok) {
						hasBlocked = true;
						issues.push(`BLOCKED ${auth.target.displayPath}: ${loaded.code}`);
						continue;
					}
					const expVer = expectedVersionsMap[op.path] ?? expectedVersionsMap[auth.target.displayPath];
					if (expVer && loaded.version !== expVer.toLowerCase()) {
						hasVersionMismatch = true;
						issues.push(`VERSION MISMATCH ${auth.target.displayPath}`);
					}
					let destDisplay = auth.target.displayPath;
					if (op.movePath) {
						const moveAuth = await resolveAndAuthorizeNewPath(op.movePath, writeRoots);
						if (!moveAuth.ok) {
							hasBlocked = true;
							issues.push(`BLOCKED ${op.movePath}: ${moveAuth.code}`);
							continue;
						}
						destDisplay = moveAuth.target.displayPath;
					}
					try {
						const beforeText = decodePatchText(loaded.raw, auth.target.displayPath);
						const applied = applyUpdateChunks(loaded.raw, auth.target.displayPath, op.chunks, {
							remaining: MAX_PATCH_COMPARISONS,
						});
						const afterText = decodePatchText(applied.buffer, destDisplay);
						const diffText = buildCompactDiff(
							auth.target.displayPath,
							beforeText,
							afterText,
							applied.replacements,
						);
						diffParts.push(
							destDisplay !== auth.target.displayPath
								? diffText.replace(`+++ b/${auth.target.displayPath}`, `+++ b/${destDisplay}`)
								: diffText,
						);
					} catch (applyErr) {
						hasBlocked = true;
						issues.push(
							`WILL FAIL ${auth.target.displayPath}: ${applyErr instanceof Error ? applyErr.message : String(applyErr)}`,
						);
					}
				}
			}

			const summary = summaryParts.join(", ");
			const statusTag = hasVersionMismatch
				? ", VERSION MISMATCH"
				: hasBlocked
					? `, BLOCKED: ${issues.join("; ")}`
					: "";
			const bodySource = diffParts.length > 0 ? diffParts.join("\n") : rawPatch;
			const preview =
				bodySource.length <= MAX_APPROVAL_PREVIEW_CHARS
					? bodySource
					: `${bodySource.slice(0, MAX_APPROVAL_PREVIEW_CHARS)}\n…[diff truncated]`;
			return [`Approve file_patch (${ops.length} op(s): ${summary}${statusTag}):`, preview].join("\n");
		} catch (error) {
			return `Approve file_patch (INVALID_PATCH: ${error instanceof Error ? error.message : String(error)})`;
		}
	};
}
