import path from "node:path";
import YAML from "yaml";
import {
	MEMORY_CATEGORIES,
	type MemoryCategory,
	type StructuredMemoryEntry,
	type StructuredMemoryFrontmatter,
	type StructuredMemoryStatus,
} from "./types.ts";

const CATEGORY_SET = new Set<string>(MEMORY_CATEGORIES);

export function isMemoryCategory(value: unknown): value is MemoryCategory {
	return typeof value === "string" && CATEGORY_SET.has(value);
}

/**
 * Convert a title or key into a safe, deterministic filesystem slug (ASCII + CJK safe, no path separators).
 */
export function slugifyMemoryName(input: string, fallback = "entry"): string {
	const cleaned = input
		.trim()
		.toLowerCase()
		.replace(/[\\/]+/g, "-")
		.replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-_.]+|[-_.]+$/g, "");
	const clipped = Array.from(cleaned).slice(0, 64).join("");
	return clipped || fallback;
}

export function normalizeMemoryRelativePath(raw: string): string | undefined {
	const posix = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
	if (!posix || posix.includes("\0") || posix.includes("..")) return undefined;
	const parts = posix.split("/").filter(Boolean);
	if (parts.length !== 2) return undefined;
	const [category, filename] = parts;
	if (!isMemoryCategory(category)) return undefined;
	if (!filename || !filename.endsWith(".md") || filename === ".md") return undefined;
	if (/[/\\]/.test(filename)) return undefined;
	const normalized = `${category}/${filename}`;
	if (path.posix.normalize(normalized) !== normalized) return undefined;
	return normalized;
}

function normalizeStringArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return Array.from(new Set(value.map((v) => String(v).trim()).filter(Boolean)));
	}
	if (typeof value === "string" && value.trim()) {
		return Array.from(
			new Set(
				value
					.split(/[,，]+/)
					.map((v) => v.trim())
					.filter(Boolean),
			),
		);
	}
	return [];
}

function trimNonEmpty(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed || undefined;
}

/**
 * Serialize a structured memory entry into Markdown with YAML frontmatter.
 */
export function serializeStructuredMemory(frontmatter: StructuredMemoryFrontmatter, body: string): string {
	const doc: Record<string, unknown> = {
		title: frontmatter.title,
		abstract: frontmatter.abstract,
		keywords: frontmatter.keywords,
		aliases: frontmatter.aliases,
		source: frontmatter.source,
		status: frontmatter.status === "deprecated" ? "deprecated" : "active",
		...(frontmatter.supersededBy ? { supersededBy: frontmatter.supersededBy } : {}),
		...(frontmatter.verifiedAt ? { verifiedAt: frontmatter.verifiedAt } : {}),
		createdAt: frontmatter.createdAt,
		updatedAt: frontmatter.updatedAt,
		...(frontmatter.key ? { key: frontmatter.key } : {}),
		...(frontmatter.pinned !== undefined ? { pinned: Boolean(frontmatter.pinned) } : {}),
		...(frontmatter.version !== undefined ? { version: Math.max(1, Math.floor(frontmatter.version)) } : {}),
	};
	const yamlBlock = YAML.stringify(doc, { lineWidth: 0 }).trimEnd();
	const cleanBody = body.replace(/\r\n/g, "\n").trim();
	return cleanBody ? `---\n${yamlBlock}\n---\n\n${cleanBody}\n` : `---\n${yamlBlock}\n---\n`;
}

/**
 * Parse a Markdown file with YAML frontmatter into a `StructuredMemoryEntry`.
 */
export function parseStructuredMemoryMarkdown(
	markdown: string,
	relativePath: string,
): StructuredMemoryEntry | undefined {
	const normalizedPath = normalizeMemoryRelativePath(relativePath);
	if (!normalizedPath) return undefined;
	const [category, filename] = normalizedPath.split("/") as [MemoryCategory, string];
	const slug = filename.slice(0, -3);

	const normalizedText = markdown.replace(/\r\n/g, "\n");
	if (!normalizedText.startsWith("---\n")) return undefined;
	const endMarker = normalizedText.indexOf("\n---", 4);
	if (endMarker < 0) return undefined;

	const fmBlock = normalizedText.slice(4, endMarker);
	let bodyStart = endMarker + 4;
	if (normalizedText[bodyStart] === "\n") bodyStart++;
	const body = normalizedText.slice(bodyStart).trim();

	let parsed: unknown;
	try {
		parsed = YAML.parse(fmBlock);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const data = parsed as Record<string, unknown>;

	const title = trimNonEmpty(data.title);
	if (!title) return undefined;

	const status: StructuredMemoryStatus = data.status === "deprecated" ? "deprecated" : "active";
	const nowIso = new Date().toISOString();
	const createdAt = trimNonEmpty(data.createdAt) ?? nowIso;
	const updatedAt = trimNonEmpty(data.updatedAt) ?? createdAt;
	const supersededBy = trimNonEmpty(data.supersededBy);
	const verifiedAt = trimNonEmpty(data.verifiedAt);
	const key = trimNonEmpty(data.key);

	const frontmatter: StructuredMemoryFrontmatter = {
		title,
		abstract: typeof data.abstract === "string" ? data.abstract.trim() : "",
		keywords: normalizeStringArray(data.keywords),
		aliases: normalizeStringArray(data.aliases),
		source: trimNonEmpty(data.source) ?? "unknown",
		status,
		...(supersededBy ? { supersededBy } : {}),
		...(verifiedAt ? { verifiedAt } : {}),
		createdAt,
		updatedAt,
		...(key ? { key } : {}),
		...(typeof data.pinned === "boolean" ? { pinned: data.pinned } : {}),
		...(typeof data.version === "number" && Number.isFinite(data.version) ? { version: data.version } : {}),
	};

	return {
		relativePath: normalizedPath,
		category,
		slug,
		frontmatter,
		body,
	};
}
