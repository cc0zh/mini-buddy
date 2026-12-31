import { existsSync, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "../engine/index.ts";
import { resolveBuiltinPdfCmapsDir } from "../host/resources.ts";
import {
	DEFAULT_MAX_FILE_BYTES,
	fitCodePointsToUtf8Bytes,
	type ResolvedAuthorizedTarget,
	sha256BufferHex,
} from "./path-security.ts";

export const MAX_PDF_PAGES_PER_READ = 20;
export const DEFAULT_PDF_INITIAL_PAGES = 10;
export const DEFAULT_MAX_PDF_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_PDF_OUTPUT_BYTES = 24 * 1024;

export interface PdfPageRange {
	firstPage: number;
	/** `Infinity` for open-ended ranges like "5-". */
	lastPage: number;
}

export interface ReadPdfOptions {
	target: ResolvedAuthorizedTarget;
	pages?: string;
	/** 0-based Unicode code-point offset inside the first requested page (for resuming truncated pages). */
	pageOffset?: number;
	/** Optional explicit local CMap directory override (tests / custom host embedding). */
	cMapDir?: string | null;
	maxFileBytes?: number;
	maxOutputBytes?: number;
	signal?: AbortSignal;
}

export interface PdfReadDetails {
	ok: boolean;
	kind: "pdf";
	code?: string;
	path?: string;
	/** Exact UTF-16 code-unit offset where PDF body starts in `content[0].text`. */
	bodyStartOffset?: number;
	totalPages?: number;
	pagesRequested?: string;
	pagesRead?: number[];
	/** Pages that were only partially returned due to `maxOutputBytes`. */
	partialPages?: number[];
	unreadRanges?: string[];
	nextPages?: string;
	/** 0-based code-point offset where the first returned page started. */
	pageOffset?: number;
	/** Next 0-based code-point offset to continue reading `partialPages[0]` (always strictly > pageOffset). */
	nextPageOffset?: number;
	/** Total Unicode code points of the partially returned page. */
	pageTotalChars?: number;
	bytesReturned?: number;
	truncated?: boolean;
	truncationReason?: "max_bytes" | "page_window";
	noTextDetected?: boolean;
	decodeFailed?: boolean;
	missingCmaps?: string[];
	version?: string;
}

export function isPdfExtension(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".pdf";
}

export function parsePdfPageRange(raw: string): PdfPageRange | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/^\d+-$/.test(trimmed)) {
		const first = Number.parseInt(trimmed.slice(0, -1), 10);
		if (!Number.isSafeInteger(first) || first < 1) return undefined;
		return { firstPage: first, lastPage: Number.POSITIVE_INFINITY };
	}
	if (/^\d+$/.test(trimmed)) {
		const page = Number.parseInt(trimmed, 10);
		if (!Number.isSafeInteger(page) || page < 1) return undefined;
		return { firstPage: page, lastPage: page };
	}
	const m = /^(\d+)-(\d+)$/.exec(trimmed);
	if (!m) return undefined;
	const first = Number.parseInt(m[1], 10);
	const last = Number.parseInt(m[2], 10);
	if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
		return undefined;
	}
	return { firstPage: first, lastPage: last };
}

export function validatePdfPagesParam(raw: string): string | undefined {
	const parsed = parsePdfPageRange(raw);
	if (!parsed) {
		return `Invalid pages parameter "${raw}". Use 1-based formats like "1", "1-5", or "5-".`;
	}
	if (
		parsed.lastPage !== Number.POSITIVE_INFINITY &&
		parsed.lastPage - parsed.firstPage + 1 > MAX_PDF_PAGES_PER_READ
	) {
		return `Page range "${raw}" exceeds maximum of ${MAX_PDF_PAGES_PER_READ} pages per request. Read in smaller batches.`;
	}
	return undefined;
}

function formatPageNumbersAsRanges(pages: readonly number[]): string[] {
	if (pages.length === 0) return [];
	const sorted = Array.from(new Set(pages)).sort((a, b) => a - b);
	const ranges: string[] = [];
	let start = sorted[0];
	let prev = sorted[0];
	for (let i = 1; i < sorted.length; i++) {
		const cur = sorted[i];
		if (cur === prev + 1) {
			prev = cur;
		} else {
			ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
			start = cur;
			prev = cur;
		}
	}
	ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
	return ranges;
}

function computeUnreadRanges(totalPages: number, completedPages: readonly number[]): string[] {
	const completedSet = new Set(completedPages);
	const unread: number[] = [];
	for (let p = 1; p <= totalPages; p++) {
		if (!completedSet.has(p)) unread.push(p);
	}
	return formatPageNumbersAsRanges(unread);
}

function formatNextPageRange(startPage: number, totalPages: number): string {
	const endPage = Math.min(totalPages, startPage + DEFAULT_PDF_INITIAL_PAGES - 1);
	return startPage === endPage ? `${startPage}` : `${startPage}-${endPage}`;
}

function pdfError(code: string, message: string): AgentToolResult<PdfReadDetails> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, kind: "pdf", code },
		isError: true,
	};
}

function hasPdfMagicHeader(buf: Buffer): boolean {
	const limit = Math.min(buf.length, 1024);
	return buf.subarray(0, limit).indexOf(Buffer.from("%PDF-", "ascii")) !== -1;
}

const BUILTIN_PDF_ENCODINGS = new Set([
	"Identity-H",
	"Identity-V",
	"WinAnsiEncoding",
	"MacRomanEncoding",
	"MacExpertEncoding",
	"StandardEncoding",
	"PDFDocEncoding",
]);

/**
 * Inspect individual PDF object dictionaries that actually declare `/Subtype /Type0`
 * for non-Identity, non-builtin `/Encoding /<Name>` CMaps when extraction yields no text.
 * Never flags standard single-byte encodings (e.g. Helvetica + WinAnsiEncoding) from
 * unrelated font dictionaries as missing Chinese CMaps.
 */
function findMissingType0Cmaps(raw: Buffer, cmapsDir: string | undefined): string[] {
	const latin = raw.toString("latin1");
	const missing = new Set<string>();
	for (const objMatch of latin.matchAll(/\b\d+\s+\d+\s+obj\b([\s\S]*?)\bendobj\b/g)) {
		const body = objMatch[1]!;
		if (!/\/Subtype\s*\/Type0\b/.test(body)) continue;
		for (const encMatch of body.matchAll(/\/Encoding\s*\/([A-Za-z0-9._-]+)/g)) {
			const enc = encMatch[1]!;
			if (BUILTIN_PDF_ENCODINGS.has(enc)) continue;
			if (!cmapsDir || !existsSync(path.join(cmapsDir, `${enc}.bcmap`))) {
				missing.add(enc);
			}
		}
	}
	return Array.from(missing).sort();
}

export async function readPdfFileAsToolResult(opts: ReadPdfOptions): Promise<AgentToolResult<PdfReadDetails>> {
	const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_PDF_FILE_BYTES;
	const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_PDF_OUTPUT_BYTES;

	if (opts.signal?.aborted) return pdfError("ABORTED", "Operation aborted.");
	if (opts.pages !== undefined) {
		const err = validatePdfPagesParam(opts.pages);
		if (err) return pdfError("INVALID_RANGE", err);
	}
	const startPageOffset = opts.pageOffset ?? 0;
	if (!Number.isSafeInteger(startPageOffset) || startPageOffset < 0) {
		return pdfError(
			"INVALID_RANGE",
			`Invalid pageOffset "${String(opts.pageOffset)}". Expected a non-negative integer.`,
		);
	}

	const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: fs.FileHandle | undefined;
	let raw: Buffer;
	let fileSize: number;
	try {
		handle = await fs.open(opts.target.realPath, openFlags);
		const st = await handle.stat();
		if (!st.isFile()) {
			return pdfError("NOT_REGULAR_FILE", "Requested path is not a regular PDF file.");
		}
		if (st.nlink > 1) {
			return pdfError(
				"HARD_LINK_NOT_ALLOWED",
				"Access denied: files with multiple hard links are rejected because all link paths cannot be verified inside the allowed directory.",
			);
		}
		if (st.size === 0) {
			return pdfError("INVALID_PDF", "PDF file is empty (0 bytes).");
		}
		if (st.size > maxFileBytes) {
			return pdfError(
				"FILE_TOO_LARGE",
				`PDF size (${st.size} bytes) exceeds maximum allowed limit (${maxFileBytes} bytes).`,
			);
		}
		raw = await handle.readFile();
		fileSize = raw.length;
		if (fileSize > maxFileBytes) {
			return pdfError(
				"FILE_TOO_LARGE",
				`PDF size (${fileSize} bytes) exceeds maximum allowed limit (${maxFileBytes} bytes).`,
			);
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return pdfError("NOT_FOUND", "File not found within the allowed directory.");
		}
		if (code === "ELOOP") {
			return pdfError("OUTSIDE_ALLOWED_ROOT", "Access denied: symbolic link target rejected.");
		}
		return pdfError("READ_ERROR", "Failed to read PDF file safely.");
	} finally {
		await handle?.close().catch(() => {});
	}

	if (!hasPdfMagicHeader(raw)) {
		return pdfError("INVALID_PDF", "File header is not a valid PDF (%PDF- signature missing).");
	}
	if (opts.signal?.aborted) return pdfError("ABORTED", "Operation aborted.");

	const version = fileSize <= DEFAULT_MAX_FILE_BYTES ? sha256BufferHex(raw) : undefined;

	// Resolve local Apache-2.0 binary CMaps offline (never fetches external URLs or trusts PDF-supplied paths).
	const resolvedCmapsDir = opts.cMapDir === null ? undefined : (opts.cMapDir ?? resolveBuiltinPdfCmapsDir());
	// pdfjs `getFactoryUrlProp` strictly requires a trailing forward slash "/" even on Windows paths.
	const cMapUrl = resolvedCmapsDir ? `${resolvedCmapsDir.replace(/[\\/]+$/, "")}/` : undefined;

	// Lazy-load unpdf only for PDF reads so text/image/startup paths stay lightweight.
	let pdfDoc: any;
	try {
		const { extractText, getDocumentProxy } = await import("unpdf");
		pdfDoc = await getDocumentProxy(new Uint8Array(raw), {
			...(cMapUrl ? { cMapUrl, cMapPacked: true } : { cMapUrl: undefined }),
			useSystemFonts: false,
			useWorkerFetch: false,
			verbosity: 0,
		});
		const totalPages: number = pdfDoc.numPages;
		if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
			return pdfError("INVALID_PDF", "PDF contains no readable pages.");
		}

		let firstPage = 1;
		let lastPage = Math.min(totalPages, DEFAULT_PDF_INITIAL_PAGES);
		let windowTruncated = totalPages > lastPage;
		if (opts.pages !== undefined) {
			const parsed = parsePdfPageRange(opts.pages)!;
			firstPage = parsed.firstPage;
			if (firstPage > totalPages) {
				return pdfError(
					"RANGE_OUT_OF_BOUNDS",
					`Requested start page (${firstPage}) exceeds PDF total pages (${totalPages}).`,
				);
			}
			const requestedEnd = parsed.lastPage === Number.POSITIVE_INFINITY ? totalPages : parsed.lastPage;
			const maxEnd = Math.min(totalPages, firstPage + MAX_PDF_PAGES_PER_READ - 1);
			lastPage = Math.min(requestedEnd, maxEnd);
			windowTruncated = parsed.lastPage === Number.POSITIVE_INFINITY && lastPage < totalPages;
		}

		const targetPages: number[] = [];
		for (let p = firstPage; p <= lastPage; p++) targetPages.push(p);

		if (opts.signal?.aborted) return pdfError("ABORTED", "Operation aborted.");
		const extracted = await extractText(pdfDoc, { pages: targetPages, mergePages: false });
		const pageTexts = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? "")];

		// Validate explicit pageOffset against the first requested page before slicing.
		const firstPageBody = (pageTexts[0] ?? "").replace(/\r\n/g, "\n").trim();
		const firstPagePoints = Array.from(firstPageBody);
		if (startPageOffset > 0 && startPageOffset >= firstPagePoints.length) {
			return pdfError(
				"RANGE_OUT_OF_BOUNDS",
				firstPagePoints.length === 0
					? `Requested pageOffset (${startPageOffset}) is invalid because page ${firstPage} has no extractable text.`
					: `Requested pageOffset (${startPageOffset}) exceeds page ${firstPage} length (${firstPagePoints.length} code points).`,
			);
		}

		const sections: string[] = [];
		const pagesRead: number[] = [];
		const completedPages: number[] = [];
		const partialPages: number[] = [];
		let outputBytes = 0;
		let bytesTruncated = false;
		let hasAnyText = false;
		let resumePage: number | undefined;
		let nextPageOffset: number | undefined;
		let partialTotalChars: number | undefined;

		for (let i = 0; i < targetPages.length; i++) {
			const pageNo = targetPages[i];
			const fullBody = (pageTexts[i] ?? "").replace(/\r\n/g, "\n").trim();
			const bodyPoints = i === 0 ? firstPagePoints : Array.from(fullBody);
			if (fullBody.length > 0) hasAnyText = true;

			const curOffset = i === 0 ? startPageOffset : 0;
			const isEmptyPage = bodyPoints.length === 0;
			const remainingBody = isEmptyPage
				? "(no extractable text on this page)"
				: curOffset === 0
					? fullBody
					: bodyPoints.slice(curOffset).join("");

			const pageLabel =
				!isEmptyPage && curOffset > 0
					? `--- Page ${pageNo}/${totalPages} (offset=${curOffset}/${bodyPoints.length}) ---\n`
					: `--- Page ${pageNo}/${totalPages} ---\n`;
			const fullSection = `${pageLabel}${remainingBody}`;
			const sepBytes = sections.length > 0 ? 2 : 0;
			const fullSectionBytes = Buffer.byteLength(fullSection, "utf8");

			if (outputBytes + sepBytes + fullSectionBytes <= maxOutputBytes) {
				sections.push(fullSection);
				outputBytes += sepBytes + fullSectionBytes;
				pagesRead.push(pageNo);
				completedPages.push(pageNo);
				continue;
			}

			// Current page does not fit in the remaining budget.
			bytesTruncated = true;
			if (sections.length > 0) {
				// Stop cleanly at page boundary so caller resumes the next page at offset 0.
				resumePage = pageNo;
				break;
			}

			// First page itself exceeds maxOutputBytes: emit a lossless code-point prefix.
			const labelBytes = Buffer.byteLength(pageLabel, "utf8");
			const bodyBudget = maxOutputBytes - labelBytes;
			if (isEmptyPage) {
				return pdfError(
					"OUTPUT_BUDGET_TOO_SMALL",
					`maxOutputBytes (${maxOutputBytes}) is too small to fit the header for page ${pageNo}.`,
				);
			}
			const fit = fitCodePointsToUtf8Bytes(remainingBody, bodyBudget);
			if (fit.consumedCodePoints === 0) {
				return pdfError(
					"OUTPUT_BUDGET_TOO_SMALL",
					`maxOutputBytes (${maxOutputBytes}) is too small to advance past page ${pageNo} offset ${curOffset} (no progress possible).`,
				);
			}
			const partialSection = `${pageLabel}${fit.value}`;
			sections.push(partialSection);
			outputBytes = Buffer.byteLength(partialSection, "utf8");
			pagesRead.push(pageNo);
			partialPages.push(pageNo);
			resumePage = pageNo;
			nextPageOffset = curOffset + fit.consumedCodePoints;
			partialTotalChars = bodyPoints.length;
			break;
		}

		// Never treat a partially returned page as completed!
		const unreadRanges = computeUnreadRanges(totalPages, completedPages);
		const truncated = bytesTruncated || windowTruncated;
		const truncationReason = bytesTruncated ? "max_bytes" : windowTruncated ? "page_window" : undefined;

		let nextPages: string | undefined;
		if (resumePage !== undefined && nextPageOffset !== undefined) {
			// Stay on the partial page (keeping remaining requested window intact) and pass nextPageOffset.
			nextPages = resumePage === lastPage ? `${resumePage}` : `${resumePage}-${lastPage}`;
		} else if (resumePage !== undefined && resumePage <= totalPages) {
			nextPages = formatNextPageRange(resumePage, totalPages);
		} else if (lastPage < totalPages) {
			nextPages = formatNextPageRange(lastPage + 1, totalPages);
		}

		const readSpan =
			partialPages.length === 1 && nextPageOffset !== undefined && partialTotalChars !== undefined
				? `${partialPages[0]}(partial ${startPageOffset}..${nextPageOffset}/${partialTotalChars})`
				: formatPageNumbersAsRanges(pagesRead).join(",");
		const missingCmaps = !hasAnyText ? findMissingType0Cmaps(raw, resolvedCmapsDir) : [];
		const decodeFailed = !hasAnyText && missingCmaps.length > 0;
		const headerParts = [
			`[file_read] kind=pdf path=${opts.target.displayPath}`,
			`pages=${readSpan || "none"}`,
			`totalPages=${totalPages}`,
			`truncated=${truncated}`,
			...(truncationReason ? [`reason=${truncationReason}`] : []),
			...(unreadRanges.length > 0 ? [`unreadPages=${unreadRanges.join(",")}`] : []),
			...(nextPages ? [`nextPages=${nextPages}`] : []),
			...(nextPageOffset !== undefined ? [`nextPageOffset=${nextPageOffset}`] : []),
			...(decodeFailed
				? [`decodeFailed=true`, `missingCmaps=${missingCmaps.join(",")}`]
				: !hasAnyText
					? ["noTextDetected=true"]
					: []),
			...(version ? [`version=${version}`] : []),
		];

		const parts: string[] = [headerParts.join(" ")];
		if (decodeFailed) {
			parts.push(
				`（提示：该 PDF 包含文本字体编码/CMap（${missingCmaps.join("、")}），但当前本地离线 CMap 资源缺少对应映射，导致文字未能解码。这并非空白页或扫描件；请提供嵌入 Unicode/ToUnicode 的 PDF 版本，或补充对应标准 CMap 资源。）`,
			);
		} else if (!hasAnyText) {
			parts.push(
				"（提示：所选 PDF 页面未提取到可用文本，可能是空白页、扫描件或纯图片 PDF。当前未内置 OCR，无法直接读取图像中的文字；可请用户提供文本版 PDF 或在外部 OCR 后再分析。）",
			);
		}
		if (sections.length > 0) {
			parts.push(sections.join("\n\n"));
		}
		if (partialPages.length === 1 && nextPageOffset !== undefined && partialTotalChars !== undefined && nextPages) {
			const laterUnread = computeUnreadRanges(totalPages, [...completedPages, partialPages[0]]);
			const laterNote = laterUnread.length > 0 ? `；后续未读页: ${laterUnread.join(", ")}` : "";
			parts.push(
				`\n…[第 ${partialPages[0]} 页未读完（已读字符 ${startPageOffset}..${nextPageOffset}/${partialTotalChars}）；继续当前页请调用 file_read(path=${JSON.stringify(opts.target.displayPath)}, pages=${JSON.stringify(nextPages)}, pageOffset=${nextPageOffset})${laterNote}]`,
			);
		} else if (unreadRanges.length > 0 && nextPages) {
			parts.push(
				`\n…[仍有未读页: ${unreadRanges.join(", ")}；可继续调用 file_read(path=${JSON.stringify(opts.target.displayPath)}, pages=${JSON.stringify(nextPages)})]`,
			);
		}

		const headerText = parts[0]!;
		const text = parts.join("\n");
		const bodyStartOffset = parts.length > 1 ? headerText.length + 1 : text.length;

		return {
			content: [{ type: "text", text }],
			details: {
				ok: true,
				kind: "pdf",
				path: opts.target.displayPath,
				bodyStartOffset,
				totalPages,
				pagesRequested: opts.pages ?? formatNextPageRange(1, totalPages),
				pagesRead,
				...(partialPages.length > 0 ? { partialPages } : {}),
				unreadRanges,
				...(nextPages ? { nextPages } : {}),
				...(startPageOffset > 0 ? { pageOffset: startPageOffset } : {}),
				...(nextPageOffset !== undefined ? { nextPageOffset } : {}),
				...(partialTotalChars !== undefined ? { pageTotalChars: partialTotalChars } : {}),
				bytesReturned: outputBytes,
				truncated,
				...(truncationReason ? { truncationReason } : {}),
				...(decodeFailed ? { decodeFailed: true, missingCmaps } : !hasAnyText ? { noTextDetected: true } : {}),
				...(version ? { version } : {}),
			},
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/password|encrypted/i.test(msg)) {
			return pdfError(
				"PDF_ENCRYPTED",
				"PDF is password-protected or encrypted and cannot be read without decryption.",
			);
		}
		if (/invalid pdf|xref|corrupt|bad format|no pdf header/i.test(msg)) {
			return pdfError("INVALID_PDF", "PDF structure is invalid or corrupted.");
		}
		return pdfError("PDF_READ_ERROR", "Failed to extract text from PDF document.");
	} finally {
		if (pdfDoc && typeof pdfDoc.destroy === "function") {
			await pdfDoc.destroy().catch(() => {});
		}
	}
}
