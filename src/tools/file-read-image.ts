import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "../engine/index.ts";
import { DEFAULT_MAX_FILE_BYTES, type ResolvedAuthorizedTarget, sha256BufferHex } from "./path-security.ts";

export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_IMAGE_DIMENSION = 8_192;
export const DEFAULT_MAX_IMAGE_PIXELS = 25_000_000;

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const IMAGE_EXT_TO_MIME = new Map<string, SupportedImageMime>([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);

export interface ImageDimensions {
	width: number;
	height: number;
}

export interface ImageReadDetails {
	ok: boolean;
	kind: "image";
	code?: string;
	path?: string;
	mimeType?: SupportedImageMime;
	bytes?: number;
	width?: number;
	height?: number;
	version?: string;
	imageDelivered?: boolean;
	degradedReason?: "model_no_vision";
	mimeMismatch?: boolean;
}

export interface ReadImageOptions {
	target: ResolvedAuthorizedTarget;
	supportsImage: boolean;
	maxImageBytes?: number;
	maxDimension?: number;
	maxPixels?: number;
	signal?: AbortSignal;
}

export function isImageExtension(filePath: string): boolean {
	return IMAGE_EXT_TO_MIME.has(path.extname(filePath).toLowerCase());
}

export function detectImageMime(buf: Buffer): SupportedImageMime | undefined {
	if (
		buf.length >= 8 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	) {
		return "image/png";
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "image/jpeg";
	}
	if (buf.length >= 6) {
		const hdr = buf.subarray(0, 6).toString("ascii");
		if (hdr === "GIF87a" || hdr === "GIF89a") return "image/gif";
	}
	if (
		buf.length >= 12 &&
		buf.subarray(0, 4).toString("ascii") === "RIFF" &&
		buf.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return undefined;
}

function parsePngDimensions(buf: Buffer): ImageDimensions | undefined {
	if (buf.length < 24) return undefined;
	if (buf.subarray(12, 16).toString("ascii") !== "IHDR") return undefined;
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function parseGifDimensions(buf: Buffer): ImageDimensions | undefined {
	if (buf.length < 10) return undefined;
	const width = buf.readUInt16LE(6);
	const height = buf.readUInt16LE(8);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function parseJpegDimensions(buf: Buffer): ImageDimensions | undefined {
	let offset = 2;
	while (offset + 4 <= buf.length) {
		if (buf[offset] !== 0xff) {
			offset++;
			continue;
		}
		while (offset < buf.length && buf[offset] === 0xff) offset++;
		if (offset >= buf.length) break;
		const marker = buf[offset++];
		if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			continue;
		}
		if (offset + 2 > buf.length) break;
		const segLen = buf.readUInt16BE(offset);
		if (segLen < 2 || offset + segLen > buf.length) break;
		// Start Of Frame markers carrying image dimensions.
		if (
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf)
		) {
			if (segLen < 7) return undefined;
			const height = buf.readUInt16BE(offset + 3);
			const width = buf.readUInt16BE(offset + 5);
			return width > 0 && height > 0 ? { width, height } : undefined;
		}
		offset += segLen;
	}
	return undefined;
}

function parseWebpDimensions(buf: Buffer): ImageDimensions | undefined {
	if (buf.length < 21) return undefined;
	const chunk = buf.subarray(12, 16).toString("ascii");
	if (chunk === "VP8X" && buf.length >= 30) {
		const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
		const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
		const bits = buf.readUInt32LE(21);
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >> 14) & 0x3fff) + 1;
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
		const width = buf.readUInt16LE(26) & 0x3fff;
		const height = buf.readUInt16LE(28) & 0x3fff;
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	return undefined;
}

export function parseImageDimensions(buf: Buffer, mime: SupportedImageMime): ImageDimensions | undefined {
	switch (mime) {
		case "image/png":
			return parsePngDimensions(buf);
		case "image/jpeg":
			return parseJpegDimensions(buf);
		case "image/gif":
			return parseGifDimensions(buf);
		case "image/webp":
			return parseWebpDimensions(buf);
	}
}

function imageError(code: string, message: string): AgentToolResult<ImageReadDetails> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, kind: "image", code },
		isError: true,
	};
}

export async function readImageFileAsToolResult(opts: ReadImageOptions): Promise<AgentToolResult<ImageReadDetails>> {
	const maxImageBytes = opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
	const maxDimension = opts.maxDimension ?? DEFAULT_MAX_IMAGE_DIMENSION;
	const maxPixels = opts.maxPixels ?? DEFAULT_MAX_IMAGE_PIXELS;

	if (opts.signal?.aborted) return imageError("ABORTED", "Operation aborted.");

	const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: fs.FileHandle | undefined;
	let raw: Buffer;
	try {
		handle = await fs.open(opts.target.realPath, openFlags);
		const st = await handle.stat();
		if (!st.isFile()) {
			return imageError("NOT_REGULAR_FILE", "Requested path is not a regular image file.");
		}
		if (st.nlink > 1) {
			return imageError(
				"HARD_LINK_NOT_ALLOWED",
				"Access denied: files with multiple hard links are rejected because all link paths cannot be verified inside the allowed directory.",
			);
		}
		if (st.size === 0) {
			return imageError("INVALID_IMAGE", "Image file is empty (0 bytes).");
		}
		if (st.size > maxImageBytes) {
			return imageError(
				"IMAGE_TOO_LARGE",
				`Image size (${st.size} bytes) exceeds maximum allowed limit (${maxImageBytes} bytes).`,
			);
		}
		raw = await handle.readFile();
		if (raw.length > maxImageBytes) {
			return imageError(
				"IMAGE_TOO_LARGE",
				`Image size (${raw.length} bytes) exceeds maximum allowed limit (${maxImageBytes} bytes).`,
			);
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return imageError("NOT_FOUND", "File not found within the allowed directory.");
		}
		if (code === "ELOOP") {
			return imageError("OUTSIDE_ALLOWED_ROOT", "Access denied: symbolic link target rejected.");
		}
		return imageError("READ_ERROR", "Failed to read image file safely.");
	} finally {
		await handle?.close().catch(() => {});
	}

	if (opts.signal?.aborted) return imageError("ABORTED", "Operation aborted.");

	const detectedMime = detectImageMime(raw);
	if (!detectedMime) {
		return imageError(
			"INVALID_IMAGE",
			"File content does not match any supported image format (PNG, JPEG, GIF, WebP).",
		);
	}
	const dims = parseImageDimensions(raw, detectedMime);
	if (!dims) {
		return imageError(
			"INVALID_IMAGE",
			`Unable to parse ${detectedMime} dimensions; file may be truncated or corrupted.`,
		);
	}
	if (dims.width > maxDimension || dims.height > maxDimension) {
		return imageError(
			"IMAGE_TOO_LARGE",
			`Image dimensions (${dims.width}x${dims.height}) exceed maximum allowed edge (${maxDimension}px).`,
		);
	}
	if (dims.width * dims.height > maxPixels) {
		return imageError(
			"IMAGE_TOO_LARGE",
			`Image pixel count (${dims.width * dims.height}) exceeds maximum allowed limit (${maxPixels}).`,
		);
	}

	const extMime = IMAGE_EXT_TO_MIME.get(path.extname(opts.target.realPath).toLowerCase());
	const mimeMismatch = extMime !== undefined && extMime !== detectedMime;
	const version = raw.length <= DEFAULT_MAX_FILE_BYTES ? sha256BufferHex(raw) : undefined;

	const headerParts = [
		`[file_read] kind=image path=${opts.target.displayPath}`,
		`mimeType=${detectedMime}`,
		`size=${dims.width}x${dims.height}`,
		`bytes=${raw.length}`,
		...(mimeMismatch ? ["mimeMismatch=true"] : []),
		...(version ? [`version=${version}`] : []),
	];

	if (!opts.supportsImage) {
		const notice = `${headerParts.join(" ")} imageDelivered=false degradedReason=model_no_vision\n（当前模型未开启/不支持视觉图片输入，已安全降级为元数据；未向模型发送图片像素或 base64 文本。如需识别图片内容，请在设置中切换到支持视觉的模型并开启「模型支持图片输入」。）`;
		return {
			content: [{ type: "text", text: notice }],
			details: {
				ok: true,
				kind: "image",
				path: opts.target.displayPath,
				mimeType: detectedMime,
				bytes: raw.length,
				width: dims.width,
				height: dims.height,
				...(version ? { version } : {}),
				imageDelivered: false,
				degradedReason: "model_no_vision",
				...(mimeMismatch ? { mimeMismatch: true } : {}),
			},
		};
	}

	const mismatchNote = mimeMismatch
		? `\n（提示：文件扩展名与实际魔数格式不一致，已按实际格式 ${detectedMime} 传递。）`
		: "";
	const headerText = `${headerParts.join(" ")} imageDelivered=true${mismatchNote}`;
	return {
		content: [
			{ type: "text", text: headerText },
			{ type: "image", data: raw.toString("base64"), mimeType: detectedMime },
		],
		details: {
			ok: true,
			kind: "image",
			path: opts.target.displayPath,
			mimeType: detectedMime,
			bytes: raw.length,
			width: dims.width,
			height: dims.height,
			...(version ? { version } : {}),
			imageDelivered: true,
			...(mimeMismatch ? { mimeMismatch: true } : {}),
		},
	};
}
