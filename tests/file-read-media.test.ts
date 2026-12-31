import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateMessageTokensConservative } from "../src/context/budget.ts";
import { stripHistoricalToolImages } from "../src/runtime/context-hook.ts";
import {
	createFileReadTool,
	detectImageMime,
	fitCodePointsToUtf8Bytes,
	parseImageDimensions,
	parsePdfPageRange,
	readPdfFileAsToolResult,
	validatePdfPagesParam,
} from "../src/tools/index.ts";
import { buildSyntheticCidPdf, buildSyntheticPdf } from "./helpers/synthetic-pdf.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeTinyPng(width = 2, height = 3): Buffer {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdrData = Buffer.alloc(13);
	ihdrData.writeUInt32BE(width, 0);
	ihdrData.writeUInt32BE(height, 4);
	ihdrData[8] = 8; // bit depth
	ihdrData[9] = 2; // RGB
	const ihdr = Buffer.concat([Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), ihdrData, Buffer.alloc(4)]);
	const iend = Buffer.concat([Buffer.alloc(4), Buffer.from("IEND"), Buffer.alloc(4)]);
	return Buffer.concat([sig, ihdr, iend]);
}

function makeTinyGif(width = 16, height = 9): Buffer {
	const buf = Buffer.alloc(14);
	buf.write("GIF89a", 0, "ascii");
	buf.writeUInt16LE(width, 6);
	buf.writeUInt16LE(height, 8);
	buf[13] = 0x3b;
	return buf;
}

function makeTinyJpeg(width = 320, height = 240): Buffer {
	// SOI + SOF0 segment + EOI
	const buf = Buffer.alloc(13);
	buf[0] = 0xff;
	buf[1] = 0xd8;
	buf[2] = 0xff;
	buf[3] = 0xc0; // SOF0
	buf.writeUInt16BE(7, 4); // length
	buf[6] = 8; // precision
	buf.writeUInt16BE(height, 7);
	buf.writeUInt16BE(width, 9);
	buf[11] = 0xff;
	buf[12] = 0xd9;
	return buf;
}

function makeTinyWebp(width = 40, height = 20): Buffer {
	const buf = Buffer.alloc(30);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(22, 4);
	buf.write("WEBP", 8, "ascii");
	buf.write("VP8X", 12, "ascii");
	buf.writeUInt32LE(10, 16);
	// width - 1 (24-bit LE at 24..26), height - 1 (24-bit LE at 27..29)
	const w = width - 1;
	const h = height - 1;
	buf[24] = w & 0xff;
	buf[25] = (w >> 8) & 0xff;
	buf[26] = (w >> 16) & 0xff;
	buf[27] = h & 0xff;
	buf[28] = (h >> 8) & 0xff;
	buf[29] = (h >> 16) & 0xff;
	return buf;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("file_read PDF support", () => {
	it("validates page range grammar before I/O", () => {
		expect(parsePdfPageRange("3")).toEqual({ firstPage: 3, lastPage: 3 });
		expect(parsePdfPageRange("2-5")).toEqual({ firstPage: 2, lastPage: 5 });
		expect(parsePdfPageRange("5-")).toEqual({ firstPage: 5, lastPage: Number.POSITIVE_INFINITY });
		expect(parsePdfPageRange("0")).toBeUndefined();
		expect(parsePdfPageRange("5-2")).toBeUndefined();
		expect(parsePdfPageRange("abc")).toBeUndefined();
		expect(validatePdfPagesParam("1-25")).toContain("maximum of 20");
		expect(validatePdfPagesParam("1-10")).toBeUndefined();
	});

	it("extracts paginated text with unread ranges, detects scanned/empty PDF, and rejects invalid/oversized PDFs", async () => {
		const root = makeTempDir("mb-pdf-");
		const pages12 = Array.from({ length: 12 }, (_, i) => `Synthetic PDF page ${i + 1} marker ALPHA-${i + 1}`);
		fs.writeFileSync(path.join(root, "report.pdf"), buildSyntheticPdf(pages12));
		fs.writeFileSync(path.join(root, "scanned.pdf"), buildSyntheticPdf(["", ""]));
		fs.writeFileSync(path.join(root, "fake.pdf"), "NOT A REAL PDF FILE");

		const read = createFileReadTool({ allowedRoots: [root] });

		// Default initial window (1-10 of 12)
		const p1 = await read.execute("p1", { path: "report.pdf" });
		expect(p1.isError).toBeFalsy();
		expect(p1.details.kind).toBe("pdf");
		expect(p1.details.totalPages).toBe(12);
		expect(p1.details.pagesRead).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(p1.details.unreadRanges).toEqual(["11-12"]);
		expect(p1.details.nextPages).toBe("11-12");
		expect(p1.details.truncated).toBe(true);
		const t1 = (p1.content[0] as { text: string }).text;
		expect(t1).toContain("ALPHA-1");
		expect(t1).toContain("ALPHA-10");
		expect(t1).not.toContain("ALPHA-11");

		// Explicit page range
		const p2 = await read.execute("p2", { path: "report.pdf", pages: "11-12" });
		expect(p2.isError).toBeFalsy();
		expect(p2.details.pagesRead).toEqual([11, 12]);
		expect(p2.details.unreadRanges).toEqual(["1-10"]);
		expect((p2.content[0] as { text: string }).text).toContain("ALPHA-11");
		expect((p2.content[0] as { text: string }).text).toContain("ALPHA-12");

		// Out of bounds
		const oob = await read.execute("p3", { path: "report.pdf", pages: "99" });
		expect(oob.isError).toBe(true);
		expect(oob.details.code).toBe("RANGE_OUT_OF_BOUNDS");

		// Invalid range
		const inv = await read.execute("p4", { path: "report.pdf", pages: "1-25" });
		expect(inv.isError).toBe(true);
		expect(inv.details.code).toBe("INVALID_RANGE");

		// Scanned / no extractable text degradation
		const scan = await read.execute("p5", { path: "scanned.pdf" });
		expect(scan.isError).toBeFalsy();
		expect(scan.details.noTextDetected).toBe(true);
		expect((scan.content[0] as { text: string }).text).toContain("未内置 OCR");

		// Fake/invalid PDF rejected
		const bad = await read.execute("p6", { path: "fake.pdf" });
		expect(bad.isError).toBe(true);
		expect(bad.details.code).toBe("INVALID_PDF");

		// Oversized PDF rejected
		const smallCap = createFileReadTool({ allowedRoots: [root], limits: { maxPdfFileBytes: 100 } });
		const big = await smallCap.execute("p7", { path: "report.pdf" });
		expect(big.isError).toBe(true);
		expect(big.details.code).toBe("FILE_TOO_LARGE");

		// Preserve text file_read compatibility & version hash
		fs.writeFileSync(path.join(root, "note.txt"), "hello world\n");
		const txt = await read.execute("t1", { path: "note.txt" });
		expect(txt.isError).toBeFalsy();
		expect(txt.details.version).toMatch(/^[a-f0-9]{64}$/);
		expect((txt.content[0] as { text: string }).text).toContain("hello world");
	});
});

describe("file_read image support & context stripping", () => {
	it("detects magic bytes & dimensions for PNG, JPEG, GIF, and WebP", () => {
		const png = makeTinyPng(12, 34);
		expect(detectImageMime(png)).toBe("image/png");
		expect(parseImageDimensions(png, "image/png")).toEqual({ width: 12, height: 34 });

		const jpg = makeTinyJpeg(320, 240);
		expect(detectImageMime(jpg)).toBe("image/jpeg");
		expect(parseImageDimensions(jpg, "image/jpeg")).toEqual({ width: 320, height: 240 });

		const gif = makeTinyGif(16, 9);
		expect(detectImageMime(gif)).toBe("image/gif");
		expect(parseImageDimensions(gif, "image/gif")).toEqual({ width: 16, height: 9 });

		const webp = makeTinyWebp(40, 20);
		expect(detectImageMime(webp)).toBe("image/webp");
		expect(parseImageDimensions(webp, "image/webp")).toEqual({ width: 40, height: 20 });
	});

	it("returns native ImageContent block when vision-capable, degrades safely when text-only, rejects bad/oversized/mismatched safely", async () => {
		const root = makeTempDir("mb-img-");
		const png = makeTinyPng(10, 20);
		fs.writeFileSync(path.join(root, "chart.png"), png);
		fs.writeFileSync(path.join(root, "wrong-ext.png"), makeTinyJpeg(64, 48));
		fs.writeFileSync(path.join(root, "corrupt.png"), "definitely not an image");
		fs.writeFileSync(path.join(root, "huge.png"), makeTinyPng(12_000, 100));

		// Vision-capable model receives real ImageContent block (NOT base64 in text!)
		const visionRead = createFileReadTool({ allowedRoots: [root], supportsImage: true });
		const ok = await visionRead.execute("i1", { path: "chart.png" });
		expect(ok.isError).toBeFalsy();
		expect(ok.details.imageDelivered).toBe(true);
		expect(ok.details.mimeType).toBe("image/png");
		expect(ok.details.width).toBe(10);
		expect(ok.details.height).toBe(20);
		expect(ok.content).toHaveLength(2);
		expect(ok.content[0]).toMatchObject({ type: "text" });
		expect((ok.content[0] as { text: string }).text).not.toContain(png.toString("base64"));
		expect(ok.content[1]).toEqual({ type: "image", data: png.toString("base64"), mimeType: "image/png" });

		// Extension mismatch uses detected magic MIME
		const mismatch = await visionRead.execute("i2", { path: "wrong-ext.png" });
		expect(mismatch.details.mimeType).toBe("image/jpeg");
		expect(mismatch.details.mimeMismatch).toBe(true);
		expect(mismatch.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });

		// Non-vision model degrades safely without image block or base64 text
		const textRead = createFileReadTool({ allowedRoots: [root], supportsImage: false });
		const deg = await textRead.execute("i3", { path: "chart.png" });
		expect(deg.isError).toBeFalsy();
		expect(deg.details.imageDelivered).toBe(false);
		expect(deg.details.degradedReason).toBe("model_no_vision");
		expect(deg.content).toHaveLength(1);
		expect((deg.content[0] as { text: string }).text).not.toContain(png.toString("base64"));
		expect((deg.content[0] as { text: string }).text).toContain("model_no_vision");

		// Corrupt & oversized rejected
		const bad = await visionRead.execute("i4", { path: "corrupt.png" });
		expect(bad.isError).toBe(true);
		expect(bad.details.code).toBe("INVALID_IMAGE");

		const huge = await visionRead.execute("i5", { path: "huge.png" });
		expect(huge.isError).toBe(true);
		expect(huge.details.code).toBe("IMAGE_TOO_LARGE");

		// Historical image stripping keeps current-turn image intact and replaces prior-turn images
		const hugeBase64 = "A".repeat(200_000);
		const msgWithImg = {
			role: "toolResult" as const,
			toolCallId: "tc1",
			toolName: "file_read",
			content: [
				{ type: "text" as const, text: "[file_read] kind=image path=chart.png" },
				{ type: "image" as const, data: hugeBase64, mimeType: "image/png" },
			],
			details: { path: "chart.png" },
			isError: false,
			timestamp: 1,
		};
		// Fixed conservative token estimate (counted ONCE — pi-ai already charges ~1372 tok/image!)
		const est = estimateMessageTokensConservative(msgWithImg);
		expect(est).toBeLessThan(1_600);
		expect(est).toBeGreaterThanOrEqual(1_200);

		const tinyPng = makeTinyPng(1, 1);
		const tinyMsg = {
			role: "toolResult" as const,
			toolCallId: "tc_tiny",
			toolName: "file_read",
			content: [
				{ type: "text" as const, text: "[file_read] kind=image path=t.png bytes=133" },
				{ type: "image" as const, data: tinyPng.toString("base64"), mimeType: "image/png" },
			],
			details: { path: "t.png" },
			isError: false,
			timestamp: 1,
		};
		const tinyEst = estimateMessageTokensConservative(tinyMsg);
		expect(tinyEst).toBeLessThan(1_500);
		expect(tinyEst).toBeGreaterThanOrEqual(1_300);

		// Degraded text-only metadata result pays NO image token cost
		const degradedEst = estimateMessageTokensConservative({
			...tinyMsg,
			content: [{ type: "text" as const, text: "[file_read] kind=image path=t.png imageDelivered=false" }],
		});
		expect(degradedEst).toBeLessThan(100);

		const history = [
			{ role: "user" as const, content: "turn 1", timestamp: 0 },
			msgWithImg,
			{ role: "user" as const, content: "turn 2", timestamp: 2 },
			{
				...msgWithImg,
				toolCallId: "tc2",
				timestamp: 3,
			},
		];
		const stripped = stripHistoricalToolImages(history);
		// Prior turn image omitted & placeholder estimate pays NO image cost
		const oldContent = (stripped.messages[1] as typeof msgWithImg).content;
		expect(oldContent.some((b) => b.type === "image")).toBe(false);
		expect((oldContent[1] as { text: string }).text).toContain("image omitted from prior turn");
		expect(estimateMessageTokensConservative(stripped.messages[1]!)).toBeLessThan(150);
		// Current turn image preserved
		const curContent = (stripped.messages[3] as typeof msgWithImg).content;
		expect(curContent.some((b) => b.type === "image")).toBe(true);
	});
});

describe("file_read PDF intra-page continuation regressions", () => {
	it("continues oversized single-page PDF losslessly to final row anchor under 1024-byte budget", async () => {
		const root = makeTempDir("mb-pdf-cont-");
		const rows = Array.from({ length: 64 }, (_, i) => `ROW-${String(i + 1).padStart(4, "0")} DATA-ITEM-${i + 1}`);
		const longPage = rows.join("\n");
		fs.writeFileSync(path.join(root, "tall.pdf"), buildSyntheticPdf([longPage]));
		fs.writeFileSync(path.join(root, "two.pdf"), buildSyntheticPdf([longPage, "SECOND-PAGE-ANCHOR-999"]));

		const read = createFileReadTool({ allowedRoots: [root], limits: { maxPdfOutputBytes: 1_024 } });

		// Single oversized page: must NOT claim unreadRanges=[] or lose ROW-0064
		let collected = "";
		let pageOffset: number | undefined;
		let steps = 0;
		while (steps < 12) {
			steps++;
			const res = await read.execute(`c${steps}`, {
				path: "tall.pdf",
				pages: "1",
				...(pageOffset !== undefined ? { pageOffset } : {}),
			});
			expect(res.isError).toBeFalsy();
			const txt = (res.content[0] as { text: string }).text;
			const bodyLineStart = txt.indexOf("--- Page 1/1");
			const bodyContentStart = txt.indexOf("\n", bodyLineStart) + 1;
			let bodySlice = txt.slice(bodyContentStart);
			const footerIdx = bodySlice.indexOf("\n…[第 1 页未读完");
			if (footerIdx !== -1) bodySlice = bodySlice.slice(0, footerIdx);
			collected += bodySlice;

			if (steps === 1) {
				expect(res.details.truncated).toBe(true);
				expect(res.details.partialPages).toEqual([1]);
				expect(res.details.unreadRanges).toEqual(["1"]);
				expect(res.details.nextPages).toBe("1");
				expect(res.details.nextPageOffset).toBeGreaterThan(0);
				expect(txt).toContain(`pageOffset=${res.details.nextPageOffset}`);
			}
			if (!res.details.nextPageOffset) {
				expect(res.details.truncated).toBe(false);
				expect(res.details.unreadRanges).toEqual([]);
				break;
			}
			expect(res.details.nextPageOffset).toBeGreaterThan(pageOffset ?? 0);
			pageOffset = res.details.nextPageOffset;
		}
		expect(collected).toContain("ROW-0001");
		expect(collected).toContain("ROW-0064");
		expect(collected).not.toContain("\uFFFD");

		// Two-page PDF where page 1 exceeds budget: MUST stay on page 1, NOT jump to page 2!
		const m1 = await read.execute("m1", { path: "two.pdf", pages: "1-2" });
		expect(m1.details.partialPages).toEqual([1]);
		expect(m1.details.unreadRanges).toEqual(["1-2"]);
		expect(m1.details.nextPages).toBe("1-2");
		expect(m1.details.nextPageOffset).toBeGreaterThan(0);
		expect((m1.content[0] as { text: string }).text).toContain("后续未读页: 2");
		expect((m1.content[0] as { text: string }).text).not.toContain("SECOND-PAGE-ANCHOR-999");

		// Follow continuation until page 2 anchor is reached
		let curPages: string | undefined = m1.details.nextPages;
		let curOffset: number | undefined = m1.details.nextPageOffset;
		let sawPage2 = false;
		for (let s = 0; s < 12; s++) {
			const res = await read.execute(`m_step_${s}`, {
				path: "two.pdf",
				...(curPages ? { pages: curPages } : {}),
				...(curOffset !== undefined ? { pageOffset: curOffset } : {}),
			});
			expect(res.isError).toBeFalsy();
			const t = (res.content[0] as { text: string }).text;
			if (t.includes("SECOND-PAGE-ANCHOR-999")) {
				sawPage2 = true;
				expect(res.details.unreadRanges).toEqual([]);
				break;
			}
			curPages = res.details.nextPages;
			curOffset = res.details.nextPageOffset;
		}
		expect(sawPage2).toBe(true);

		// Invalid pageOffset rejected cleanly
		const oobOff = await read.execute("bad1", { path: "tall.pdf", pages: "1", pageOffset: 999_999 });
		expect(oobOff.isError).toBe(true);
		expect(oobOff.details.code).toBe("RANGE_OUT_OF_BOUNDS");

		// Tiny budget unable to make forward progress fails explicitly
		const tinyRead = createFileReadTool({ allowedRoots: [root], limits: { maxPdfOutputBytes: 16 } });
		const noProg = await tinyRead.execute("tiny1", { path: "tall.pdf", pages: "1" });
		expect(noProg.isError).toBe(true);
		expect(noProg.details.code).toBe("OUTPUT_BUDGET_TOO_SMALL");

		// Empty page rejects positive pageOffset cleanly
		fs.writeFileSync(path.join(root, "empty-page.pdf"), buildSyntheticPdf([""]));
		const emptyOff = await read.execute("emp1", { path: "empty-page.pdf", pages: "1", pageOffset: 1 });
		expect(emptyOff.isError).toBe(true);
		expect(emptyOff.details.code).toBe("RANGE_OUT_OF_BOUNDS");

		// Exact byte boundary must NOT mark partial or emit nextPageOffset
		fs.writeFileSync(path.join(root, "exact.pdf"), buildSyntheticPdf(["EXACT-BOUNDARY-12345"]));
		const probe = await read.execute("ex0", { path: "exact.pdf", pages: "1" });
		const exactBytes = Buffer.byteLength("--- Page 1/1 ---\nEXACT-BOUNDARY-12345", "utf8");
		expect(probe.details.bytesReturned).toBe(exactBytes);
		const exactRead = createFileReadTool({ allowedRoots: [root], limits: { maxPdfOutputBytes: exactBytes } });
		const exRes = await exactRead.execute("ex1", { path: "exact.pdf", pages: "1" });
		expect(exRes.isError).toBeFalsy();
		expect(exRes.details.truncated).toBe(false);
		expect(exRes.details.partialPages).toBeUndefined();
		expect(exRes.details.nextPageOffset).toBeUndefined();
		expect(exRes.details.unreadRanges).toEqual([]);

		// Unicode CJK + emoji surrogate pair safety in fitCodePointsToUtf8Bytes
		const uText = "中文🚀测试✨结束";
		const f1 = fitCodePointsToUtf8Bytes(uText, 8); // 2 CJK (6B), emoji needs 4B -> stops cleanly!
		expect(f1.value).toBe("中文");
		expect(f1.consumedCodePoints).toBe(2);
		expect(f1.cut).toBe(true);
		const f2 = fitCodePointsToUtf8Bytes(Array.from(uText).slice(f1.consumedCodePoints).join(""), 5);
		expect(f2.value).toBe("🚀");
		expect(f2.consumedCodePoints).toBe(1);
		expect(f2.value.includes("\uFFFD")).toBe(false);
	});

	it("extracts non-embedded Type0/CID Chinese PDFs offline via local CMaps and reports missing CMaps honestly", async () => {
		const root = makeTempDir("mb-pdf-cid-");
		const cidLinesP1 = ["2026年第四季度预算审核：总金额 12,345.67 元。", "状态（已确认），审批编号：MB-2026-0089！"];
		const cidLinesP2 = ["附注：跨页中文数据核对 98.5%。", "末尾锚点：已全部核验完成。"];
		const cidPath = path.join(root, "cid-zh.pdf");
		fs.writeFileSync(cidPath, buildSyntheticCidPdf([cidLinesP1, cidLinesP2]));

		const read = createFileReadTool({ allowedRoots: [root] });
		const ok = await read.execute("cid1", { path: "cid-zh.pdf" });
		expect(ok.isError).toBeFalsy();
		expect(ok.details.decodeFailed).toBeUndefined();
		expect(ok.details.noTextDetected).toBeUndefined();
		const text = (ok.content[0] as { text: string }).text;
		expect(text).toContain("2026年第四季度预算审核");
		expect(text).toContain("12,345.67");
		expect(text).toContain("MB-2026-0089");
		expect(text).toContain("附注：跨页中文数据核对 98.5%");
		expect(text).toContain("末尾锚点：已全部核验完成");

		// Missing CMap directory must report decodeFailed=true (NOT noTextDetected=true / scanned PDF!)
		const missingRes = await readPdfFileAsToolResult({
			target: { realPath: cidPath, root, displayPath: "cid-zh.pdf" },
			cMapDir: path.join(root, "nonexistent-cmaps"),
		});
		expect(missingRes.isError).toBeFalsy();
		expect(missingRes.details.decodeFailed).toBe(true);
		expect(missingRes.details.noTextDetected).toBeUndefined();
		expect(missingRes.details.missingCmaps).toEqual(["UniGB-UCS2-H"]);
		const missText = (missingRes.content[0] as { text: string }).text;
		expect(missText).toContain("UniGB-UCS2-H");
		expect(missText).toContain("并非空白页或扫描件");

		// Intra-page continuation on multi-byte CJK CID PDF stays lossless
		const tallCidLines = Array.from(
			{ length: 24 },
			(_, i) => `第${i + 1}条：项目预算核对金额 ${(i + 1) * 100}.50 元，状态正常。`,
		);
		fs.writeFileSync(path.join(root, "cid-tall.pdf"), buildSyntheticCidPdf([tallCidLines]));
		const smallRead = createFileReadTool({ allowedRoots: [root], limits: { maxPdfOutputBytes: 512 } });
		let offset: number | undefined;
		let collected = "";
		for (let i = 0; i < 12; i++) {
			const step = await smallRead.execute(`ct${i}`, {
				path: "cid-tall.pdf",
				pages: "1",
				...(offset !== undefined ? { pageOffset: offset } : {}),
			});
			expect(step.isError).toBeFalsy();
			const txt = (step.content[0] as { text: string }).text;
			const start = txt.indexOf("\n", txt.indexOf("--- Page 1/1")) + 1;
			const end = txt.indexOf("\n…[第 1 页未读完", start);
			collected += end === -1 ? txt.slice(start) : txt.slice(start, end);
			if (!step.details.nextPageOffset) break;
			offset = step.details.nextPageOffset;
		}
		expect(collected).toContain("第1条：项目预算核对金额 100.50 元");
		expect(collected).toContain("第24条：项目预算核对金额 2400.50 元");
		expect(collected).not.toContain("\uFFFD");

		// Mixed PDF with an Identity-H Type0 font AND a separate standard Helvetica + WinAnsiEncoding font
		// MUST NOT falsely report WinAnsiEncoding as a missing Chinese CMap!
		const winAnsiObjects = [
			"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
			"2 0 obj\n<< /Type /Pages /Kids [5 0 R] /Count 1 >>\nendobj\n",
			"3 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /EmptyCID /Encoding /Identity-H /DescendantFonts [] >>\nendobj\n",
			"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n",
			"5 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents 6 0 R >>\nendobj\n",
			"6 0 obj\n<< /Length 0 >>\nstream\nendstream\nendobj\n",
		];
		let winPdfBody = "%PDF-1.4\n";
		const winOffsets = [0];
		for (const o of winAnsiObjects) {
			winOffsets.push(Buffer.byteLength(winPdfBody, "latin1"));
			winPdfBody += o;
		}
		const winXref = Buffer.byteLength(winPdfBody, "latin1");
		winPdfBody += `xref\n0 ${winAnsiObjects.length + 1}\n0000000000 65535 f \n`;
		for (let i = 1; i < winOffsets.length; i++) {
			winPdfBody += `${String(winOffsets[i]).padStart(10, "0")} 00000 n \n`;
		}
		winPdfBody += `trailer\n<< /Size ${winAnsiObjects.length + 1} /Root 1 0 R >>\nstartxref\n${winXref}\n%%EOF\n`;
		const winPdfPath = path.join(root, "mixed-winansi.pdf");
		fs.writeFileSync(winPdfPath, Buffer.from(winPdfBody, "latin1"));
		const winRes = await read.execute("win1", { path: "mixed-winansi.pdf" });
		expect(winRes.isError).toBeFalsy();
		expect(winRes.details.decodeFailed).toBeUndefined();
		expect(winRes.details.missingCmaps).toBeUndefined();
		expect(winRes.details.noTextDetected).toBe(true);
	});
});
