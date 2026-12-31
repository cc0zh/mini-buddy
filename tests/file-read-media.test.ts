import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateMessageTokensConservative } from "../src/context/budget.ts";
import { stripHistoricalToolImages } from "../src/runtime/context-hook.ts";
import {
	createFileReadTool,
	detectImageMime,
	parseImageDimensions,
	parsePdfPageRange,
	validatePdfPagesParam,
} from "../src/tools/index.ts";
import { buildSyntheticPdf } from "./helpers/synthetic-pdf.ts";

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
		// Fixed conservative token estimate (not ~50k tokens from base64 length!)
		const est = estimateMessageTokensConservative(msgWithImg);
		expect(est).toBeLessThan(3_000);
		expect(est).toBeGreaterThanOrEqual(1_200);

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
		// Prior turn image omitted
		const oldContent = (stripped.messages[1] as typeof msgWithImg).content;
		expect(oldContent.some((b) => b.type === "image")).toBe(false);
		expect((oldContent[1] as { text: string }).text).toContain("image omitted from prior turn");
		// Current turn image preserved
		const curContent = (stripped.messages[3] as typeof msgWithImg).content;
		expect(curContent.some((b) => b.type === "image")).toBe(true);
	});
});
