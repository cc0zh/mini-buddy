/**
 * Generates an original minimalist Windows app icon (`build/icon.png` and `build/icon.ico`)
 * matching the geometric companion mark in `BrandMark.tsx`, with zero external assets.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c ^= buf[i];
		for (let j = 0; j < 8; j++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const typeBuf = Buffer.from(type, "ascii");
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.length, 0);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function signedDistRoundRect(px, py, cx, cy, hw, hh, r) {
	const dx = Math.abs(px - cx) - (hw - r);
	const dy = Math.abs(py - cy) - (hh - r);
	const outX = Math.max(dx, 0);
	const outY = Math.max(dy, 0);
	return Math.hypot(outX, outY) + Math.min(Math.max(dx, dy), 0) - r;
}

function blend(dst, srcR, srcG, srcB, alpha) {
	const a = Math.max(0, Math.min(1, alpha));
	dst[0] = Math.round(dst[0] * (1 - a) + srcR * a);
	dst[1] = Math.round(dst[1] * (1 - a) + srcG * a);
	dst[2] = Math.round(dst[2] * (1 - a) + srcB * a);
	dst[3] = Math.round(255 * Math.min(1, dst[3] / 255 + a * (1 - dst[3] / 255)));
}

function renderIconPng(size) {
	const raw = Buffer.alloc(size * (1 + size * 4));
	const scale = size / 24;
	const aa = 0.8 / scale;

	for (let y = 0; y < size; y++) {
		const rowOffset = y * (1 + size * 4);
		raw[rowOffset] = 0;
		for (let x = 0; x < size; x++) {
			const px = (x + 0.5) / scale;
			const py = (y + 0.5) / scale;
			const col = [0, 0, 0, 0];

			// Outer rounded dark squircle (x=2..22, y=2..22, r=6.5)
			const dBg = signedDistRoundRect(px, py, 12, 12, 10, 10, 6.2);
			if (dBg < aa) {
				const a = 0.5 - dBg / (2 * aa);
				blend(col, 24, 24, 27, a); // #18181b
			}

			// Inner visor stroke (x=6.5..17.5, y=7.5..15.5, r=4, stroke=1.7)
			const dVisor = Math.abs(signedDistRoundRect(px, py, 12, 11.5, 5.5, 4, 3.9)) - 0.85;
			if (dVisor < aa) {
				const a = 0.5 - dVisor / (2 * aa);
				blend(col, 250, 250, 250, a);
			}

			// Left eye (cx=10.2, cy=11.5, r=1.18)
			const dEyeL = Math.hypot(px - 10.2, py - 11.5) - 1.18;
			if (dEyeL < aa) {
				const a = 0.5 - dEyeL / (2 * aa);
				blend(col, 250, 250, 250, a);
			}

			// Right warm amber eye (cx=13.8, cy=11.5, r=1.18)
			const dEyeR = Math.hypot(px - 13.8, py - 11.5) - 1.18;
			if (dEyeR < aa) {
				const a = 0.5 - dEyeR / (2 * aa);
				blend(col, 217, 119, 6, a); // #d97706
			}

			// Subtle smile arc below visor
			if (px >= 9.0 && px <= 15.0) {
				const t = (px - 12) / 2.6;
				const curveY = 18.6 - 0.52 * t * t;
				const dSmile = Math.abs(py - curveY) - 0.72;
				if (dSmile < aa && Math.abs(px - 12) <= 2.65) {
					const a = 0.5 - dSmile / (2 * aa);
					blend(col, 250, 250, 250, a);
				}
			}

			const idx = rowOffset + 1 + x * 4;
			raw[idx] = col[0];
			raw[idx + 1] = col[1];
			raw[idx + 2] = col[2];
			raw[idx + 3] = col[3];
		}
	}

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const idat = zlib.deflateSync(raw, { level: 9 });
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", idat),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function buildIco(pngBuffers) {
	const header = Buffer.alloc(6);
	header.writeUInt16LE(0, 0);
	header.writeUInt16LE(1, 2); // ICO
	header.writeUInt16LE(pngBuffers.length, 4);

	const entries = [];
	let offset = 6 + pngBuffers.length * 16;
	for (const { size, data } of pngBuffers) {
		const e = Buffer.alloc(16);
		e[0] = size >= 256 ? 0 : size;
		e[1] = size >= 256 ? 0 : size;
		e[2] = 0;
		e[3] = 0;
		e.writeUInt16LE(1, 4); // planes
		e.writeUInt16LE(32, 6); // bpp
		e.writeUInt32LE(data.length, 8);
		e.writeUInt32LE(offset, 12);
		entries.push(e);
		offset += data.length;
	}
	return Buffer.concat([header, ...entries, ...pngBuffers.map((p) => p.data)]);
}

const outDir = path.resolve("build");
fs.mkdirSync(outDir, { recursive: true });
const png256 = renderIconPng(256);
fs.writeFileSync(path.join(outDir, "icon.png"), png256);
const icoSizes = [16, 32, 48, 64, 256].map((size) => ({ size, data: renderIconPng(size) }));
fs.writeFileSync(path.join(outDir, "icon.ico"), buildIco(icoSizes));
console.log("Generated build/icon.png and build/icon.ico");
