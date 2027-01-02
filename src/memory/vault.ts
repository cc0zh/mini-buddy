import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Bm25fIndex, type Bm25fOptions } from "./bm25f.ts";
import {
	isMemoryCategory,
	normalizeMemoryRelativePath,
	parseStructuredMemoryMarkdown,
	serializeStructuredMemory,
	slugifyMemoryName,
} from "./frontmatter.ts";
import { defaultRedactText, detectPromptInjection, sanitizeMemoryField } from "./safety.ts";
import { clipCodePoints } from "./text.ts";
import { tokenizeBilingual } from "./tokenizer.ts";
import {
	type Bm25fSearchHit,
	MEMORY_CATEGORIES,
	type MemoryCategory,
	type StructuredMemoryEntry,
	type StructuredMemoryFrontmatter,
	type StructuredMemoryPointer,
	type StructuredMemoryWriteInput,
} from "./types.ts";

const MAX_TITLE_CHARS = 120;
const MAX_ABSTRACT_CHARS = 240;
const MAX_BODY_CHARS = 8_000;
const MAX_KEYWORDS = 24;
const MAX_ALIASES = 16;
const SYNC_TTL_MS = 250;

export interface StructuredMemoryVaultOptions {
	memoryDir: string;
	readOnly?: boolean;
	now?: () => number;
	redactText?: (text: string, maxChars?: number) => string;
	bm25f?: Bm25fOptions;
	/** Minimum interval in ms between disk sync checks (default: 250). */
	syncCheckTtlMs?: number;
}

export type StructuredUpsertResult =
	| { ok: true; entry: StructuredMemoryEntry; action: "created" | "updated"; redacted: boolean }
	| { ok: false; code: "INVALID_INPUT" | "PROMPT_INJECTION_REJECTED" | "EMPTY_SECRET_REJECTED"; error: string };

function extractAutoKeywords(title: string, body: string, existing: readonly string[] | undefined): string[] {
	const base = Array.from(new Set((existing ?? []).map((s) => s.trim()).filter(Boolean)));
	if (base.length >= 3) return base.slice(0, MAX_KEYWORDS);
	const tokens = Array.from(new Set([...tokenizeBilingual(title), ...tokenizeBilingual(body.slice(0, 300))]));
	for (const tok of tokens) {
		if (base.length >= 10) break;
		if (!base.includes(tok)) base.push(tok);
	}
	return base.slice(0, MAX_KEYWORDS);
}

/**
 * EnsoCode-style structured Markdown + YAML frontmatter memory vault organized across
 * 5 categories (`profile`, `preferences`, `decisions`, `experiences`, `context`) with
 * an in-memory BM25F index over `title`, `keywords`, and `aliases`.
 */
export class StructuredMemoryVault {
	public readonly memoryDir: string;
	private readonly readOnly: boolean;
	private readonly now: () => number;
	private readonly redactText: (text: string, maxChars?: number) => string;
	private readonly index: Bm25fIndex;
	private readonly entriesByPath = new Map<string, StructuredMemoryEntry>();
	private readonly pathByKey = new Map<string, string>();
	private readonly fileMtimes = new Map<string, number>();
	private readonly dirMtimes = new Map<MemoryCategory, number>();
	private readonly syncCheckTtlMs: number;
	private lastSyncCheckAt = 0;

	constructor(options: StructuredMemoryVaultOptions) {
		this.memoryDir = path.resolve(options.memoryDir);
		this.readOnly = options.readOnly === true;
		this.now = options.now ?? Date.now;
		this.redactText = options.redactText ?? defaultRedactText;
		this.syncCheckTtlMs =
			typeof options.syncCheckTtlMs === "number" && Number.isFinite(options.syncCheckTtlMs)
				? Math.max(0, options.syncCheckTtlMs)
				: SYNC_TTL_MS;
		this.index = new Bm25fIndex(options.bm25f);
		if (!this.readOnly) {
			this.ensureCategoryDirs();
		}
		this.reloadFromDisk();
	}

	private ensureCategoryDirs(): void {
		for (const cat of MEMORY_CATEGORIES) {
			fs.mkdirSync(path.join(this.memoryDir, cat), { recursive: true });
		}
	}

	private resolveDiskPath(relativePath: string): string | undefined {
		const norm = normalizeMemoryRelativePath(relativePath);
		if (!norm) return undefined;
		const full = path.resolve(this.memoryDir, norm);
		if (!full.startsWith(`${this.memoryDir}${path.sep}`)) return undefined;
		return full;
	}

	reloadFromDisk(): void {
		this.entriesByPath.clear();
		this.pathByKey.clear();
		this.fileMtimes.clear();
		this.dirMtimes.clear();
		for (const category of MEMORY_CATEGORIES) {
			const catDir = path.join(this.memoryDir, category);
			let files: string[];
			try {
				this.dirMtimes.set(category, fs.statSync(catDir).mtimeMs);
				files = fs.readdirSync(catDir).filter((f) => f.endsWith(".md"));
			} catch {
				continue;
			}
			files.sort();
			for (const file of files) {
				const rel = `${category}/${file}`;
				const full = this.resolveDiskPath(rel);
				if (!full) continue;
				let raw: string;
				let mtimeMs = 0;
				try {
					const stat = fs.statSync(full);
					mtimeMs = stat.mtimeMs;
					raw = fs.readFileSync(full, "utf8");
				} catch {
					continue;
				}
				const parsed = parseStructuredMemoryMarkdown(raw, rel);
				if (!parsed) continue;
				this.fileMtimes.set(parsed.relativePath, mtimeMs);
				this.entriesByPath.set(parsed.relativePath, parsed);
				if (parsed.frontmatter.key) {
					this.pathByKey.set(parsed.frontmatter.key, parsed.relativePath);
				}
			}
		}
		this.index.rebuild(Array.from(this.entriesByPath.values()));
		this.lastSyncCheckAt = this.now();
	}

	private syncIfChangedOnDisk(force = false): void {
		const nowMs = this.now();
		if (!force && this.syncCheckTtlMs > 0 && nowMs - this.lastSyncCheckAt < this.syncCheckTtlMs) {
			return;
		}
		this.lastSyncCheckAt = nowMs;
		const seenRelPaths = new Set<string>();
		for (const category of MEMORY_CATEGORIES) {
			const catDir = path.join(this.memoryDir, category);
			let files: string[];
			try {
				this.dirMtimes.set(category, fs.statSync(catDir).mtimeMs);
				files = fs.readdirSync(catDir).filter((f) => f.endsWith(".md"));
			} catch {
				this.dirMtimes.delete(category);
				continue;
			}
			for (const file of files) {
				const rel = `${category}/${file}`;
				const full = this.resolveDiskPath(rel);
				if (!full) continue;
				let mtimeMs: number;
				try {
					mtimeMs = fs.statSync(full).mtimeMs;
				} catch {
					continue;
				}
				seenRelPaths.add(rel);
				const prevMtime = this.fileMtimes.get(rel);
				if (prevMtime !== undefined && prevMtime === mtimeMs) {
					continue;
				}
				let raw: string;
				try {
					raw = fs.readFileSync(full, "utf8");
				} catch {
					continue;
				}
				const prevEntry = this.entriesByPath.get(rel);
				if (prevEntry?.frontmatter.key && this.pathByKey.get(prevEntry.frontmatter.key) === rel) {
					this.pathByKey.delete(prevEntry.frontmatter.key);
				}
				const parsed = parseStructuredMemoryMarkdown(raw, rel);
				if (!parsed) {
					this.entriesByPath.delete(rel);
					this.fileMtimes.delete(rel);
					this.index.remove(rel);
					continue;
				}
				this.fileMtimes.set(parsed.relativePath, mtimeMs);
				this.entriesByPath.set(parsed.relativePath, parsed);
				if (parsed.frontmatter.key) {
					this.pathByKey.set(parsed.frontmatter.key, parsed.relativePath);
				}
				this.index.upsert(parsed);
			}
		}
		for (const rel of Array.from(this.fileMtimes.keys())) {
			if (seenRelPaths.has(rel)) continue;
			const prevEntry = this.entriesByPath.get(rel);
			if (prevEntry?.frontmatter.key && this.pathByKey.get(prevEntry.frontmatter.key) === rel) {
				this.pathByKey.delete(prevEntry.frontmatter.key);
			}
			this.entriesByPath.delete(rel);
			this.fileMtimes.delete(rel);
			this.index.remove(rel);
		}
	}

	private writeEntryToDisk(entry: StructuredMemoryEntry): void {
		if (this.readOnly) throw new Error("StructuredMemoryVault is read-only.");
		this.ensureCategoryDirs();
		const full = this.resolveDiskPath(entry.relativePath);
		if (!full) throw new Error(`Invalid memory path: ${entry.relativePath}`);
		const markdown = serializeStructuredMemory(entry.frontmatter, entry.body);
		const tmp = `${full}.${process.pid}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(tmp, markdown, "utf8");
			fs.renameSync(tmp, full);
		} catch (err) {
			try {
				fs.unlinkSync(tmp);
			} catch {
				// Best-effort cleanup of temp file.
			}
			throw err;
		}
		try {
			this.fileMtimes.set(entry.relativePath, fs.statSync(full).mtimeMs);
			this.dirMtimes.set(entry.category, fs.statSync(path.join(this.memoryDir, entry.category)).mtimeMs);
		} catch {
			// Best-effort mtime tracking.
		}
	}

	upsertEntry(input: StructuredMemoryWriteInput): StructuredUpsertResult {
		if (this.readOnly) throw new Error("StructuredMemoryVault is read-only.");
		this.syncIfChangedOnDisk(true);
		if (!isMemoryCategory(input.category)) {
			return { ok: false, code: "INVALID_INPUT", error: `Unsupported memory category: ${String(input.category)}` };
		}

		const titleCheck = sanitizeMemoryField(input.title, MAX_TITLE_CHARS, this.redactText);
		const bodyCheck = sanitizeMemoryField(input.body, MAX_BODY_CHARS, this.redactText);
		const abstractRaw =
			input.abstract?.trim() ||
			clipCodePoints(bodyCheck.value, 140, { normalizeWhitespace: true, countEllipsis: true }).text;
		const abstractCheck = sanitizeMemoryField(abstractRaw, MAX_ABSTRACT_CHARS, this.redactText);

		if (!titleCheck.value || !bodyCheck.value) {
			return { ok: false, code: "INVALID_INPUT", error: "Both title and body must be non-empty." };
		}
		if (titleCheck.emptyAfterRedaction || bodyCheck.emptyAfterRedaction) {
			return {
				ok: false,
				code: "EMPTY_SECRET_REJECTED",
				error: "Refused to store memory containing only redacted secret/credential material.",
			};
		}

		const combinedForScan = [
			titleCheck.value,
			abstractCheck.value,
			bodyCheck.value,
			...(input.keywords ?? []),
			...(input.aliases ?? []),
		].join("\n");
		const scan = detectPromptInjection(combinedForScan);
		if (!scan.safe) {
			return {
				ok: false,
				code: "PROMPT_INJECTION_REJECTED",
				error: `Refused to store memory matching prompt-injection guard (${scan.matchedRule}).`,
			};
		}

		const keywords = extractAutoKeywords(titleCheck.value, bodyCheck.value, input.keywords)
			.map((k) =>
				this.redactText(k, 60)
					.replace(/\[REDACTED\]/g, "")
					.trim(),
			)
			.filter(Boolean)
			.slice(0, MAX_KEYWORDS);
		const aliases = Array.from(
			new Set(
				(input.aliases ?? [])
					.map((a) =>
						this.redactText(a.trim(), 80)
							.replace(/\[REDACTED\]/g, "")
							.trim(),
					)
					.filter(Boolean),
			),
		).slice(0, MAX_ALIASES);

		const existingPathByKey = input.key ? this.pathByKey.get(input.key) : undefined;
		const baseSlug = slugifyMemoryName(input.slug ?? input.key?.split("/").pop() ?? titleCheck.value);
		let targetRelativePath = existingPathByKey ?? `${input.category}/${baseSlug}.md`;
		if (!existingPathByKey && !input.slug) {
			const isCollision = (candidatePath: string): boolean => {
				const occ = this.entriesByPath.get(candidatePath);
				if (!occ) return false;
				if (input.key) {
					return occ.frontmatter.key !== input.key;
				}
				return occ.frontmatter.title.trim().toLowerCase() !== titleCheck.value.trim().toLowerCase();
			};
			if (isCollision(targetRelativePath)) {
				let suffix = 2;
				while (isCollision(`${input.category}/${baseSlug}-${suffix}.md`)) {
					suffix++;
				}
				targetRelativePath = `${input.category}/${baseSlug}-${suffix}.md`;
			}
		}
		const normalizedPath = normalizeMemoryRelativePath(targetRelativePath);
		if (!normalizedPath) {
			return { ok: false, code: "INVALID_INPUT", error: `Invalid target memory path: ${targetRelativePath}` };
		}

		const existing = this.entriesByPath.get(normalizedPath);
		const nowIso = new Date(this.now()).toISOString();
		const frontmatter: StructuredMemoryFrontmatter = {
			title: titleCheck.value,
			abstract: abstractCheck.value || titleCheck.value,
			keywords,
			aliases,
			source: input.source.trim() || "unknown",
			status: input.status ?? "active",
			...(input.supersededBy ? { supersededBy: input.supersededBy } : {}),
			verifiedAt: input.verifiedAt ?? nowIso,
			createdAt: existing?.frontmatter.createdAt ?? nowIso,
			updatedAt: nowIso,
			...(input.key ? { key: input.key } : existing?.frontmatter.key ? { key: existing.frontmatter.key } : {}),
			...(input.pinned !== undefined
				? { pinned: input.pinned }
				: existing?.frontmatter.pinned !== undefined
					? { pinned: existing.frontmatter.pinned }
					: {}),
			version: input.version ?? (existing?.frontmatter.version ? existing.frontmatter.version + 1 : 1),
		};

		const [cat, filename] = normalizedPath.split("/") as [MemoryCategory, string];
		const entry: StructuredMemoryEntry = {
			relativePath: normalizedPath,
			category: cat,
			slug: filename.slice(0, -3),
			frontmatter,
			body: bodyCheck.value,
		};

		this.writeEntryToDisk(entry);
		this.entriesByPath.set(entry.relativePath, entry);
		if (entry.frontmatter.key) {
			this.pathByKey.set(entry.frontmatter.key, entry.relativePath);
		}
		this.index.upsert(entry);

		return {
			ok: true,
			entry,
			action: existing ? "updated" : "created",
			redacted: titleCheck.redacted || bodyCheck.redacted || abstractCheck.redacted,
		};
	}

	deprecateEntry(relativePathOrKey: string, supersededBy?: string): StructuredMemoryEntry | undefined {
		if (this.readOnly) throw new Error("StructuredMemoryVault is read-only.");
		this.syncIfChangedOnDisk(true);
		const target = this.readByPathOrKey(relativePathOrKey);
		if (!target) return undefined;
		const nowIso = new Date(this.now()).toISOString();
		const updated: StructuredMemoryEntry = {
			...target,
			frontmatter: {
				...target.frontmatter,
				status: "deprecated",
				...(supersededBy ? { supersededBy } : {}),
				updatedAt: nowIso,
			},
		};
		this.writeEntryToDisk(updated);
		this.entriesByPath.set(updated.relativePath, updated);
		this.index.remove(updated.relativePath);
		return updated;
	}

	deleteByPath(relativePath: string): boolean {
		if (this.readOnly) throw new Error("StructuredMemoryVault is read-only.");
		this.syncIfChangedOnDisk(true);
		const norm = normalizeMemoryRelativePath(relativePath);
		if (!norm) return false;
		const existing = this.entriesByPath.get(norm);
		if (!existing) return false;
		const full = this.resolveDiskPath(norm);
		if (full) {
			try {
				fs.unlinkSync(full);
			} catch {
				// already gone
			}
		}
		this.entriesByPath.delete(norm);
		if (existing.frontmatter.key && this.pathByKey.get(existing.frontmatter.key) === norm) {
			this.pathByKey.delete(existing.frontmatter.key);
		}
		this.fileMtimes.delete(norm);
		this.index.remove(norm);
		return true;
	}

	deleteByKey(key: string): boolean {
		if (this.readOnly) throw new Error("StructuredMemoryVault is read-only.");
		this.syncIfChangedOnDisk(true);
		const rel = this.pathByKey.get(key);
		if (!rel) return false;
		return this.deleteByPath(rel);
	}

	readByPath(relativePath: string): StructuredMemoryEntry | undefined {
		this.syncIfChangedOnDisk();
		const norm = normalizeMemoryRelativePath(relativePath);
		if (!norm) return undefined;
		return this.entriesByPath.get(norm);
	}

	readByKey(key: string): StructuredMemoryEntry | undefined {
		this.syncIfChangedOnDisk();
		const rel = this.pathByKey.get(key);
		return rel ? this.entriesByPath.get(rel) : undefined;
	}

	readByPathOrKey(pathOrKey: string): StructuredMemoryEntry | undefined {
		return this.readByPath(pathOrKey) ?? this.readByKey(pathOrKey);
	}

	listEntries(options?: {
		category?: MemoryCategory;
		includeDeprecated?: boolean;
		limit?: number;
	}): StructuredMemoryEntry[] {
		this.syncIfChangedOnDisk();
		const includeDeprecated = options?.includeDeprecated === true;
		const out = Array.from(this.entriesByPath.values()).filter((e) => {
			if (!includeDeprecated && e.frontmatter.status !== "active") return false;
			if (options?.category && e.category !== options.category) return false;
			return true;
		});
		out.sort((a, b) => b.frontmatter.updatedAt.localeCompare(a.frontmatter.updatedAt));
		return options?.limit ? out.slice(0, options.limit) : out;
	}

	searchBm25f(
		query: string,
		options?: { category?: MemoryCategory; limit?: number; minScore?: number; skipFillers?: boolean },
	): Bm25fSearchHit[] {
		this.syncIfChangedOnDisk();
		return this.index.search(query, options);
	}

	recallPointers(
		query: string,
		options?: { category?: MemoryCategory; limit?: number; skipFillers?: boolean },
	): StructuredMemoryPointer[] {
		this.syncIfChangedOnDisk();
		const hits = this.index.search(query, {
			category: options?.category,
			limit: options?.limit ?? 6,
			skipFillers: options?.skipFillers ?? true,
		});
		return hits.map((h) => ({
			relativePath: h.relativePath,
			category: h.category,
			title: h.title,
			abstract: h.abstract,
			score: h.score,
			...(h.key ? { key: h.key } : {}),
			updatedAt: h.updatedAt,
		}));
	}
}
