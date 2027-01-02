import path from "node:path";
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

function escapeYamlString(value: string): string {
	return JSON.stringify(value.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
}

function parseYamlScalar(raw: string): string | boolean | number {
	const trimmed = raw.trim();
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		if (trimmed.startsWith('"')) {
			try {
				const parsed = JSON.parse(trimmed);
				if (typeof parsed === "string") return parsed;
			} catch {
				// fall through to strip quotes
			}
		}
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
	const inner = raw.slice(1, -1).trim();
	if (!inner) return [];
	const items: string[] = [];
	let cur = "";
	let quote: '"' | "'" | null = null;
	let escaped = false;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]!;
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (quote === '"' && ch === "\\") {
			cur += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			cur += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === ",") {
			const val = String(parseYamlScalar(cur)).trim();
			if (val) items.push(val);
			cur = "";
			continue;
		}
		cur += ch;
	}
	const tail = String(parseYamlScalar(cur)).trim();
	if (tail) items.push(tail);
	return items;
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

/**
 * Serialize a structured memory entry into Markdown with YAML frontmatter.
 */
export function serializeStructuredMemory(frontmatter: StructuredMemoryFrontmatter, body: string): string {
	const lines: string[] = ["---"];
	lines.push(`title: ${escapeYamlString(frontmatter.title)}`);
	lines.push(`abstract: ${escapeYamlString(frontmatter.abstract)}`);
	lines.push(`keywords: [${frontmatter.keywords.map(escapeYamlString).join(", ")}]`);
	lines.push(`aliases: [${frontmatter.aliases.map(escapeYamlString).join(", ")}]`);
	lines.push(`source: ${escapeYamlString(frontmatter.source)}`);
	lines.push(`status: ${frontmatter.status === "deprecated" ? "deprecated" : "active"}`);
	if (frontmatter.supersededBy) {
		lines.push(`supersededBy: ${escapeYamlString(frontmatter.supersededBy)}`);
	}
	if (frontmatter.verifiedAt) {
		lines.push(`verifiedAt: ${escapeYamlString(frontmatter.verifiedAt)}`);
	}
	lines.push(`createdAt: ${escapeYamlString(frontmatter.createdAt)}`);
	lines.push(`updatedAt: ${escapeYamlString(frontmatter.updatedAt)}`);
	if (frontmatter.key) {
		lines.push(`key: ${escapeYamlString(frontmatter.key)}`);
	}
	if (frontmatter.pinned !== undefined) {
		lines.push(`pinned: ${frontmatter.pinned ? "true" : "false"}`);
	}
	if (frontmatter.version !== undefined) {
		lines.push(`version: ${Math.max(1, Math.floor(frontmatter.version))}`);
	}
	lines.push("---");
	const cleanBody = body.replace(/\r\n/g, "\n").trim();
	return cleanBody ? `${lines.join("\n")}\n\n${cleanBody}\n` : `${lines.join("\n")}\n`;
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

	const data: Record<string, unknown> = {};
	const lines = fmBlock.split("\n");
	let activeArrayKey: string | undefined;

	for (const rawLine of lines) {
		const line = rawLine.trimEnd();
		if (!line.trim() || line.trim().startsWith("#")) continue;

		if (activeArrayKey && /^\s*-\s+/.test(line)) {
			const itemRaw = line.replace(/^\s*-\s+/, "");
			const arr = (data[activeArrayKey] as string[]) ?? [];
			const parsed = String(parseYamlScalar(itemRaw)).trim();
			if (parsed) arr.push(parsed);
			data[activeArrayKey] = arr;
			continue;
		}
		activeArrayKey = undefined;

		const colonIdx = line.indexOf(":");
		if (colonIdx <= 0) continue;
		const key = line.slice(0, colonIdx).trim();
		const valueRaw = line.slice(colonIdx + 1).trim();
		if (!valueRaw) {
			data[key] = [];
			activeArrayKey = key;
			continue;
		}
		if (valueRaw.startsWith("[") && valueRaw.endsWith("]")) {
			data[key] = parseInlineYamlArray(valueRaw);
			continue;
		}
		data[key] = parseYamlScalar(valueRaw);
	}

	const title = typeof data.title === "string" ? data.title.trim() : "";
	if (!title) return undefined;

	const status: StructuredMemoryStatus = data.status === "deprecated" ? "deprecated" : "active";
	const nowIso = new Date().toISOString();
	const createdAt = typeof data.createdAt === "string" && data.createdAt.trim() ? data.createdAt.trim() : nowIso;
	const updatedAt = typeof data.updatedAt === "string" && data.updatedAt.trim() ? data.updatedAt.trim() : createdAt;
	const frontmatter: StructuredMemoryFrontmatter = {
		title,
		abstract: typeof data.abstract === "string" ? data.abstract.trim() : "",
		keywords: normalizeStringArray(data.keywords),
		aliases: normalizeStringArray(data.aliases),
		source: typeof data.source === "string" && data.source.trim() ? data.source.trim() : "unknown",
		status,
		...(typeof data.supersededBy === "string" && data.supersededBy.trim()
			? { supersededBy: data.supersededBy.trim() }
			: {}),
		...(typeof data.verifiedAt === "string" && data.verifiedAt.trim() ? { verifiedAt: data.verifiedAt.trim() } : {}),
		createdAt,
		updatedAt,
		...(typeof data.key === "string" && data.key.trim() ? { key: data.key.trim() } : {}),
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
