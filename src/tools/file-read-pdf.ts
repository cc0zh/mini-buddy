import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "../engine/index.ts";
import { DEFAULT_MAX_FILE_BYTES, type ResolvedAuthorizedTarget, sha256BufferHex } from "./path-security.ts";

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
	maxFileBytes?: number;
	maxOutputBytes?: number;
	signal?: AbortSignal;
}

export interface PdfReadDetails {
	ok: boolean;
	kind: "pdf";
	code?: string;
	path?: string;
	totalPages?: number;
	pagesRequested?: string;
	pagesRead?: number[];
	unreadRanges?: string[];
	nextPages?: string;
	bytesReturned?: number;
	truncated?: boolean;
	truncationReason?: "max_bytes" | "page_window";
	noTextDetected?: boolean;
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

function computeUnreadRanges(totalPages: number, readPages: readonly number[]): string[] {
	const readSet = new Set(readPages);
	const unread: number[] = [];
	for (let p = 1; p <= totalPages; p++) {
		if (!readSet.has(p)) unread.push(p);
	}
	return formatPageNumbersAsRanges(unread);
}

function truncateUtf8(text: string, maxBytes: number): { value: string; bytes: number } {
	if (maxBytes <= 0) return { value: "", bytes: 0 };
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return { value: text, bytes: buf.byteLength };
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	const slice = buf.subarray(0, end);
	return { value: slice.toString("utf8"), bytes: slice.byteLength };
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

export async function readPdfFileAsToolResult(opts: ReadPdfOptions): Promise<AgentToolResult<PdfReadDetails>> {
	const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_PDF_FILE_BYTES;
	const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_PDF_OUTPUT_BYTES;

	if (opts.signal?.aborted) return pdfError("ABORTED", "Operation aborted.");
	if (opts.pages !== undefined) {
		const err = validatePdfPagesParam(opts.pages);
		if (err) return pdfError("INVALID_RANGE", err);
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

	// Lazy-load unpdf only for PDF reads so text/image/startup paths stay lightweight.
	let pdfDoc: any;
	try {
		const { extractText, getDocumentProxy } = await import("unpdf");
		pdfDoc = await getDocumentProxy(new Uint8Array(raw));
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

		const sections: string[] = [];
		const pagesRead: number[] = [];
		let outputBytes = 0;
		let bytesTruncated = false;
		let hasAnyText = false;
		let resumePage: number | undefined;

		for (let i = 0; i < targetPages.length; i++) {
			const pageNo = targetPages[i];
			const body = (pageTexts[i] ?? "").replace(/\r\n/g, "\n").trim();
			if (body.length > 0) hasAnyText = true;
			const section =
				body.length > 0
					? `--- Page ${pageNo}/${totalPages} ---\n${body}`
					: `--- Page ${pageNo}/${totalPages} ---\n(no extractable text on this page)`;
			const sepBytes = sections.length > 0 ? 2 : 0;
			const secBytes = Buffer.byteLength(section, "utf8");
			if (outputBytes + sepBytes + secBytes > maxOutputBytes) {
				if (sections.length === 0) {
					const cut = truncateUtf8(section, maxOutputBytes);
					sections.push(cut.value);
					outputBytes = cut.bytes;
					pagesRead.push(pageNo);
					resumePage = pageNo < totalPages ? pageNo + 1 : undefined;
				} else {
					resumePage = pageNo;
				}
				bytesTruncated = true;
				break;
			}
			sections.push(section);
			outputBytes += sepBytes + secBytes;
			pagesRead.push(pageNo);
		}

		const unreadRanges = computeUnreadRanges(totalPages, pagesRead);
		const truncated = bytesTruncated || windowTruncated;
		const truncationReason = bytesTruncated ? "max_bytes" : windowTruncated ? "page_window" : undefined;
		let nextPages: string | undefined;
		if (resumePage !== undefined && resumePage <= totalPages) {
			nextPages = `${resumePage}-${Math.min(totalPages, resumePage + DEFAULT_PDF_INITIAL_PAGES - 1)}`;
		} else if (lastPage < totalPages) {
			const npStart = lastPage + 1;
			nextPages = `${npStart}-${Math.min(totalPages, npStart + DEFAULT_PDF_INITIAL_PAGES - 1)}`;
		}

		const readSpan = formatPageNumbersAsRanges(pagesRead).join(",");
		const headerParts = [
			`[file_read] kind=pdf path=${opts.target.displayPath}`,
			`pages=${readSpan || "none"}`,
			`totalPages=${totalPages}`,
			`truncated=${truncated}`,
			...(truncationReason ? [`reason=${truncationReason}`] : []),
			...(unreadRanges.length > 0 ? [`unreadPages=${unreadRanges.join(",")}`] : []),
			...(nextPages ? [`nextPages=${nextPages}`] : []),
			...(!hasAnyText ? ["noTextDetected=true"] : []),
			...(version ? [`version=${version}`] : []),
		];

		const parts: string[] = [headerParts.join(" ")];
		if (!hasAnyText) {
			parts.push(
				"（提示：所选 PDF 页面未提取到可用文本，可能是空白页、扫描件或纯图片 PDF。当前未内置 OCR，无法直接读取图像中的文字；可请用户提供文本版 PDF 或在外部 OCR 后再分析。）",
			);
		}
		if (sections.length > 0) {
			parts.push(sections.join("\n\n"));
		}
		if (unreadRanges.length > 0 && nextPages) {
			parts.push(
				`\n…[仍有未读页: ${unreadRanges.join(", ")}；可继续调用 file_read(path=${JSON.stringify(opts.target.displayPath)}, pages=${JSON.stringify(nextPages)})]`,
			);
		}

		return {
			content: [{ type: "text", text: parts.join("\n") }],
			details: {
				ok: true,
				kind: "pdf",
				path: opts.target.displayPath,
				totalPages,
				pagesRequested: opts.pages ?? `1-${Math.min(totalPages, DEFAULT_PDF_INITIAL_PAGES)}`,
				pagesRead,
				unreadRanges,
				...(nextPages ? { nextPages } : {}),
				bytesReturned: outputBytes,
				truncated,
				...(truncationReason ? { truncationReason } : {}),
				...(!hasAnyText ? { noTextDetected: true } : {}),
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
