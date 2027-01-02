/**
 * CSP-safe Mermaid rendering wrapper backed by the `mermaid` library.
 * - Lazy-loads `mermaid` so non-Mermaid views and Node unit tests pay zero upfront cost.
 * - Serializes `initialize` + `render` calls to prevent theme/config races across concurrent blocks.
 * - Enforces `securityLevel: "strict"` and applies defense-in-depth SVG sanitization.
 */

export const MAX_MERMAID_SOURCE_CHARS = 32_000;

export type MermaidRenderResult = { ok: true; svg: string; kind?: string } | { ok: false; error: string };

export type MermaidValidationResult = { ok: true; source: string; kind?: string } | { ok: false; error: string };

const DIAGRAM_KIND_PATTERNS: ReadonlyArray<{ re: RegExp; kind: string }> = [
	{ re: /^(?:flowchart|graph)\b/i, kind: "flowchart" },
	{ re: /^sequenceDiagram\b/i, kind: "sequence" },
	{ re: /^pie\b/i, kind: "pie" },
	{ re: /^stateDiagram(?:-v2)?\b/i, kind: "state" },
	{ re: /^classDiagram\b/i, kind: "class" },
	{ re: /^erDiagram\b/i, kind: "er" },
	{ re: /^gantt\b/i, kind: "gantt" },
	{ re: /^journey\b/i, kind: "journey" },
	{ re: /^gitGraph\b/i, kind: "gitGraph" },
	{ re: /^mindmap\b/i, kind: "mindmap" },
	{ re: /^timeline\b/i, kind: "timeline" },
	{ re: /^quadrantChart\b/i, kind: "quadrant" },
	{ re: /^xychart(?:-beta)?\b/i, kind: "xychart" },
	{ re: /^sankey(?:-beta)?\b/i, kind: "sankey" },
	{ re: /^block(?:-beta)?\b/i, kind: "block" },
	{ re: /^architecture(?:-beta)?\b/i, kind: "architecture" },
];

export function detectMermaidDiagramKind(source: string): string | undefined {
	const lines = source.replace(/\r\n/g, "\n").split("\n");
	let inFrontmatter = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.replace(/%%.*$/, "").trim();
		if (!line) continue;
		if (i === 0 && line === "---") {
			inFrontmatter = true;
			continue;
		}
		if (inFrontmatter) {
			if (line === "---") inFrontmatter = false;
			continue;
		}
		for (const { re, kind } of DIAGRAM_KIND_PATTERNS) {
			if (re.test(line)) return kind;
		}
		return undefined;
	}
	return undefined;
}

export function validateMermaidSource(source: string): MermaidValidationResult {
	if (!source || !source.trim()) {
		return { ok: false, error: "Mermaid 图表内容为空。" };
	}
	if (source.length > MAX_MERMAID_SOURCE_CHARS) {
		return { ok: false, error: `Mermaid 源码超过长度上限（${MAX_MERMAID_SOURCE_CHARS} 字符）。` };
	}
	const nonCommentLines = source
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.replace(/%%.*$/, "").trim())
		.filter(Boolean);
	if (nonCommentLines.length === 0) {
		return { ok: false, error: "Mermaid 图表内容为空。" };
	}
	return { ok: true, source: source.trim(), kind: detectMermaidDiagramKind(source) };
}

/**
 * Defense-in-depth SVG sanitizer on top of Mermaid's `securityLevel: "strict"` (DOMPurify).
 * Strips active tags, inline event handlers, and executable URL schemes.
 */
export function sanitizeMermaidSvg(rawSvg: string): string {
	return rawSvg
		.replace(/<(script|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<(script|iframe|object|embed)\b[^>]*\/?>/gi, "")
		.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
		.replace(
			/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript):[^"]*"|'\s*(?:javascript|vbscript):[^']*')/gi,
			"",
		);
}

let renderQueue: Promise<void> = Promise.resolve();
let mermaidModPromise: Promise<typeof import("mermaid")["default"]> | undefined;

async function loadMermaid() {
	mermaidModPromise ??= import("mermaid").then((m) => m.default);
	return mermaidModPromise;
}

export async function renderMermaidSvg(
	source: string,
	opts: { id: string; theme: "light" | "dark" },
): Promise<MermaidRenderResult> {
	const validated = validateMermaidSource(source);
	if (!validated.ok) return validated;

	let release!: () => void;
	const prev = renderQueue;
	renderQueue = new Promise<void>((resolve) => {
		release = resolve;
	});
	await prev;

	try {
		const mermaid = await loadMermaid();
		mermaid.initialize({
			startOnLoad: false,
			securityLevel: "strict",
			suppressErrorRendering: true,
			theme: opts.theme === "dark" ? "dark" : "default",
			fontFamily: "inherit",
		});
		const safeId = `mmd_${opts.id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
		const { svg } = await mermaid.render(safeId, validated.source);
		const sanitized = sanitizeMermaidSvg(svg);
		if (!sanitized.includes("<svg")) {
			return { ok: false, error: "Mermaid 未生成有效的 SVG 输出。" };
		}
		return { ok: true, svg: sanitized, kind: validated.kind };
	} catch (error) {
		const rawMsg = error instanceof Error ? error.message : String(error);
		const compactMsg = rawMsg.split("\n")[0]?.trim() || "Mermaid 语法解析失败。";
		return { ok: false, error: `Mermaid 语法错误：${compactMsg.slice(0, 180)}` };
	} finally {
		release();
	}
}
