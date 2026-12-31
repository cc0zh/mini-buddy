/**
 * Clean-room HTML -> Markdown extraction for `web_fetch` using the standard open-source
 * pipeline: `linkedom` + `@mozilla/readability` + `turndown` (lazy-loaded once per process).
 * Zero hand-rolled HTML parsers, zero dynamic HTML execution, zero external fetches.
 */

const NON_CONTENT_SELECTOR =
	'script,style,noscript,template,iframe,object,embed,svg,canvas,[hidden],[aria-hidden="true"]';

const DOCUMENT_TYPE_NODE = 10;
const COMMENT_NODE = 8;
const NON_BODY_ROOT_TAGS = new Set(["HEAD", "BODY", "TITLE"]);

/**
 * Decode raw response bytes honoring HTTP Content-Type charset, HTML `<meta charset>`,
 * and falling back safely to UTF-8 if the declared encoding label is unknown.
 */
export function decodeResponseBytes(bytes: Uint8Array, contentType: string, isHtml: boolean): string {
	let charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1];
	if (!charset && isHtml) {
		const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
		charset =
			/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ??
			/<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w.:-]+)/i.exec(head)?.[1];
	}
	if (charset) {
		try {
			return new TextDecoder(charset).decode(bytes);
		} catch {
			// Fall through to UTF-8 for unrecognized charset labels.
		}
	}
	return new TextDecoder("utf-8").decode(bytes);
}

interface HtmlPipeline {
	Readability: typeof import("@mozilla/readability").Readability;
	parseHTML: typeof import("linkedom").parseHTML;
	turndown: import("turndown");
}

let pipelinePromise: Promise<HtmlPipeline> | undefined;

function loadHtmlPipeline(): Promise<HtmlPipeline> {
	pipelinePromise ??= Promise.all([import("@mozilla/readability"), import("linkedom"), import("turndown")])
		.then(([{ Readability }, { parseHTML }, turndownMod]) => {
			const TurndownService = turndownMod.default;
			const turndown = new TurndownService({
				headingStyle: "atx",
				codeBlockStyle: "fenced",
				bulletListMarker: "-",
			});
			return { Readability, parseHTML, turndown };
		})
		.catch((error) => {
			pipelinePromise = undefined;
			throw error;
		});
	return pipelinePromise;
}

interface DomNodeLike {
	nodeType?: number;
	nodeName?: string;
	childNodes?: Iterable<DomNodeLike>;
	cloneNode?(deep?: boolean): DomNodeLike;
	remove(): void;
}

interface DomElementLike extends DomNodeLike {
	innerHTML?: string;
	textContent?: string | null;
	getAttribute(name: string): string | null;
	setAttribute(name: string, value: string): void;
	removeAttribute(name: string): void;
	appendChild(node: DomNodeLike): unknown;
}

interface DomDocumentLike {
	title?: string;
	body?: DomElementLike | null;
	documentElement?: DomElementLike | null;
	createElement(tag: string): DomElementLike;
	querySelector(selector: string): DomElementLike | null;
	querySelectorAll(selector: string): Iterable<DomElementLike>;
}

function hasEmbeddedDoctype(node: DomNodeLike): boolean {
	if (!node.childNodes) return false;
	for (const child of node.childNodes) {
		if (child.nodeType === DOCUMENT_TYPE_NODE || hasEmbeddedDoctype(child)) {
			return true;
		}
	}
	return false;
}

/**
 * Append `source`'s children to `target` while omitting DocumentType (`nodeType === 10`)
 * nodes. linkedom retains `#document-type` in `innerHTML` and lacks `.remove()` on
 * `DocumentType`, while `@mozilla/readability` hangs if one sits under `<body>`.
 */
function appendWithoutDoctypes(target: DomElementLike, source: DomNodeLike): void {
	if (!source.childNodes) return;
	for (const child of Array.from(source.childNodes)) {
		if (child.nodeType === DOCUMENT_TYPE_NODE) continue;
		if (hasEmbeddedDoctype(child) && typeof child.cloneNode === "function") {
			const cleanClone = child.cloneNode(false) as DomElementLike;
			appendWithoutDoctypes(cleanClone, child);
			target.appendChild(cleanClone);
			continue;
		}
		target.appendChild(child);
	}
}

/**
 * Move any stray body-content nodes sitting directly under `<html>` (outside `<head>`,
 * `<title>`, and `<body>`, e.g. `<html><title>X</title><p>Y</p></html>`) into `<body>`
 * so Readability and body fallback both see them without ever pulling `<head>/<title>` in.
 */
function normalizeDocumentRoot(doc: DomDocumentLike): void {
	const root = doc.documentElement;
	const body = doc.body;
	if (!root?.childNodes || !body) return;
	const extraBodies = Array.from(doc.querySelectorAll("body")).filter((b) => b !== body);
	for (const child of Array.from(root.childNodes)) {
		if (child.nodeType === DOCUMENT_TYPE_NODE) continue;
		if (child.nodeType === COMMENT_NODE) {
			if (typeof child.remove === "function") child.remove();
			continue;
		}
		const name = child.nodeName?.toUpperCase() ?? "";
		if (NON_BODY_ROOT_TAGS.has(name)) continue;
		appendChildSkippingDoctype(body, child);
	}
	for (const eb of extraBodies) {
		appendWithoutDoctypes(body, eb);
		eb.remove();
	}
}

function appendChildSkippingDoctype(target: DomElementLike, child: DomNodeLike): void {
	if (child.nodeType === DOCUMENT_TYPE_NODE) return;
	if (hasEmbeddedDoctype(child) && typeof child.cloneNode === "function") {
		const cleanClone = child.cloneNode(false) as DomElementLike;
		appendWithoutDoctypes(cleanClone, child);
		target.appendChild(cleanClone);
		return;
	}
	target.appendChild(child);
}

function sanitizeDomTree(doc: DomDocumentLike, baseUrl: string): DomDocumentLike {
	for (const el of doc.querySelectorAll(NON_CONTENT_SELECTOR)) {
		el.remove();
	}
	for (const [selector, attr] of [
		["a[href]", "href"],
		["img[src]", "src"],
	] as const) {
		for (const el of doc.querySelectorAll(selector)) {
			const raw = el.getAttribute(attr);
			if (!raw) continue;
			const trimmed = raw.trim();
			if (/^(?:javascript|vbscript|data):/i.test(trimmed)) {
				el.removeAttribute(attr);
				continue;
			}
			try {
				el.setAttribute(attr, new URL(trimmed, baseUrl).href);
			} catch {
				// Preserve original attribute if URL resolution fails.
			}
		}
	}
	return doc;
}

function createShellDocument(parseHTML: HtmlPipeline["parseHTML"], title?: string): DomDocumentLike {
	const shell = parseHTML("<!doctype html><html><body></body></html>") as unknown as { document: DomDocumentLike };
	if (title) {
		shell.document.title = title;
	}
	return shell.document;
}

function buildCleanDocument(parseHTML: HtmlPipeline["parseHTML"], html: string, baseUrl: string): DomDocumentLike {
	const raw = parseHTML(html) as unknown as { document: DomDocumentLike };
	const doc = raw.document;
	// For fragments without a real <html>/<body> root, parse inside a detached container
	// via DOM `innerHTML` so stray closing tags (e.g. `</body>`) cannot prematurely close
	// the synthetic body. Skip embedded `#document-type` nodes when attaching to `<body>`.
	if (doc.documentElement?.nodeName?.toUpperCase() !== "HTML" || !doc.body) {
		const shellDoc = createShellDocument(parseHTML);
		const container = shellDoc.createElement("div");
		container.innerHTML = html;
		appendWithoutDoctypes(shellDoc.body!, container);
		return sanitizeDomTree(shellDoc, baseUrl);
	}
	normalizeDocumentRoot(doc);
	if (hasEmbeddedDoctype(doc.body)) {
		const title = doc.title?.trim() || doc.querySelector("title")?.textContent?.trim() || undefined;
		const shellDoc = createShellDocument(parseHTML, title);
		appendWithoutDoctypes(shellDoc.body!, doc.body);
		return sanitizeDomTree(shellDoc, baseUrl);
	}
	return sanitizeDomTree(doc, baseUrl);
}

/**
 * Extract the primary readable article (when >= 200 chars) via Mozilla Readability,
 * falling back to the cleaned document body on short pages or parser misses, and
 * render compact Markdown via Turndown.
 */
export async function convertHtmlToMarkdown(
	html: string,
	baseUrl: string,
): Promise<{ title?: string; markdown: string }> {
	const { Readability, parseHTML, turndown } = await loadHtmlPipeline();
	const doc = buildCleanDocument(parseHTML, html, baseUrl);
	const title = doc.title?.trim() || doc.querySelector("title")?.textContent?.trim() || undefined;

	let targetHtml: string | undefined;
	try {
		const article = new Readability(doc as unknown as Document).parse();
		if (article?.content && (article.textContent?.trim().length ?? 0) >= 200) {
			targetHtml = article.content;
		}
	} catch {
		// Fall back to fresh cleaned body below.
	}
	if (!targetHtml) {
		const fallbackDoc = buildCleanDocument(parseHTML, html, baseUrl);
		targetHtml = fallbackDoc.body?.innerHTML?.trim() ?? "";
	}

	const markdown = targetHtml
		? turndown
				.turndown(targetHtml)
				.replace(/\n{3,}/g, "\n\n")
				.trim()
		: "";
	return { ...(title ? { title } : {}), markdown };
}
