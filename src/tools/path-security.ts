import { createHash } from "node:crypto";
import { constants as fsConstants, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const SENSITIVE_DIR_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]);

const SENSITIVE_BASENAME_EXACT = new Set([
	".env",
	".netrc",
	".npmrc",
	".pypirc",
	".pgpass",
	".my.cnf",
	".dockercfg",
	"credentials",
	"credentials.json",
	"application_default_credentials.json",
	"authorized_keys",
	"known_hosts",
	"shadow",
	"passwd",
	"master.key",
	"secret_key_base",
]);

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
	/^\.env\.(?!example$|sample$|template$).+/i,
	/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
	/\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
];

export type PathAuthErrorCode =
	| "NO_ALLOWED_ROOTS"
	| "INVALID_PATH"
	| "OUTSIDE_ALLOWED_ROOT"
	| "SENSITIVE_FILE"
	| "NOT_FOUND"
	| "ABORTED"
	| "READ_ERROR";

export interface ResolvedAuthorizedTarget {
	realPath: string;
	root: string;
	displayPath: string;
}

export interface ResolvedNewTarget {
	targetPath: string;
	parentRealPath: string;
	root: string;
	displayPath: string;
}

export function sha256BufferHex(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting multi-byte
 * sequences or UTF-16 surrogate pairs. Returns exact consumed Unicode code points.
 */
export function fitCodePointsToUtf8Bytes(
	text: string,
	maxBytes: number,
): { value: string; bytes: number; consumedCodePoints: number; totalCodePoints: number; cut: boolean } {
	const points = Array.from(text);
	const totalCodePoints = points.length;
	if (maxBytes <= 0) {
		return { value: "", bytes: 0, consumedCodePoints: 0, totalCodePoints, cut: totalCodePoints > 0 };
	}
	const fullBytes = Buffer.byteLength(text, "utf8");
	if (fullBytes <= maxBytes) {
		return { value: text, bytes: fullBytes, consumedCodePoints: totalCodePoints, totalCodePoints, cut: false };
	}
	let bytes = 0;
	let consumed = 0;
	for (let i = 0; i < totalCodePoints; i++) {
		const chBytes = Buffer.byteLength(points[i]!, "utf8");
		if (bytes + chBytes > maxBytes) break;
		bytes += chBytes;
		consumed++;
	}
	return {
		value: consumed > 0 ? points.slice(0, consumed).join("") : "",
		bytes,
		consumedCodePoints: consumed,
		totalCodePoints,
		cut: consumed < totalCodePoints,
	};
}

export function compareKey(p: string): string {
	return process.platform === "win32" ? p.toLowerCase() : p;
}

export function isPathStrictlyInsideRoot(candidatePath: string, rootPath: string): boolean {
	const normCandidate = compareKey(path.resolve(candidatePath));
	const normRoot = compareKey(path.resolve(rootPath));
	if (normCandidate === normRoot) {
		return false;
	}
	const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
	return normCandidate.startsWith(rootWithSep);
}

export function isPathInsideOrEqualRoot(candidatePath: string, rootPath: string): boolean {
	const normCandidate = compareKey(path.resolve(candidatePath));
	const normRoot = compareKey(path.resolve(rootPath));
	if (normCandidate === normRoot) return true;
	const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
	return normCandidate.startsWith(rootWithSep);
}

export function toDisplayRelativePath(targetPath: string, rootPath: string): string {
	return path.relative(rootPath, targetPath).split(path.sep).join("/");
}

export function isWindowsAbsolutePath(rawPath: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(rawPath);
}

export function findMatchingRoot(
	targetPath: string,
	roots: readonly string[],
	allowRootSelf = false,
): string | undefined {
	for (const root of roots) {
		if (allowRootSelf ? isPathInsideOrEqualRoot(targetPath, root) : isPathStrictlyInsideRoot(targetPath, root)) {
			return root;
		}
	}
	return undefined;
}

/**
 * Resolve and validate explicitly granted directories once at tool construction.
 * Throws if any provided root is blank, contains NUL, does not exist, or is not a directory.
 */
export function resolveAllowedRoots(roots: readonly string[]): string[] {
	const resolved: string[] = [];
	const seen = new Set<string>();
	for (const raw of roots) {
		if (typeof raw !== "string" || raw.trim().length === 0 || raw.includes("\0")) {
			throw new Error("Allowed directory path must be a non-empty string without NUL bytes.");
		}
		if (/^(\\\\|\/\/)/.test(raw)) {
			throw new Error(`Allowed directory must be a local directory path, not a network/device path: "${raw}".`);
		}
		const absolute = path.resolve(raw);
		let real: string;
		try {
			real = realpathSync(absolute);
		} catch {
			throw new Error(`Allowed directory does not exist or is inaccessible: "${raw}".`);
		}
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(real);
		} catch {
			throw new Error(`Allowed directory is inaccessible: "${raw}".`);
		}
		if (!st.isDirectory()) {
			throw new Error(`Allowed path is not a directory: "${raw}".`);
		}
		const key = compareKey(real);
		if (!seen.has(key)) {
			seen.add(key);
			resolved.push(real);
		}
	}
	return resolved;
}

/**
 * Reject non-strings, Windows device/UNC paths, ADS streams, drive-relative paths,
 * reserved device names, trailing dots/spaces in segments, and control chars (incl. NUL).
 */
export function hasInvalidPathVariant(rawPath: unknown): string | undefined {
	if (typeof rawPath !== "string") {
		return "File path must be a string.";
	}
	if (rawPath.length === 0 || rawPath.trim().length === 0) {
		return "File path must not be empty or whitespace-only.";
	}
	if (/[\x00-\x1f]/.test(rawPath)) {
		return "File path contains control characters or NUL bytes.";
	}
	if (/^(\\\\|\/\/)/.test(rawPath)) {
		return "UNC and Windows device paths are not allowed.";
	}
	if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
		return "Drive-relative paths are not allowed.";
	}
	const withoutDrive = /^[a-zA-Z]:[\\/]/.test(rawPath) ? rawPath.slice(2) : rawPath;
	if (withoutDrive.includes(":")) {
		return "Alternate data streams or colons in path segments are not allowed.";
	}
	const segments = withoutDrive.split(/[\\/]+/);
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") continue;
		if (/[. ]$/.test(seg)) {
			return "Path segments ending with a trailing dot or space are not allowed.";
		}
		if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
			return "Windows reserved device names are not allowed.";
		}
	}
	return undefined;
}

export function isSensitiveRelativePath(relativePath: string): boolean {
	const segments = relativePath.split(/[\\/]+/).filter(Boolean);
	if (segments.length === 0) return false;
	for (let i = 0; i < segments.length - 1; i++) {
		if (SENSITIVE_DIR_SEGMENTS.has(segments[i].toLowerCase())) {
			return true;
		}
	}
	const base = segments[segments.length - 1].toLowerCase();
	if (SENSITIVE_BASENAME_EXACT.has(base)) {
		return true;
	}
	return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

export function isSensitiveSegmentName(name: string, isDir: boolean): boolean {
	const lower = name.toLowerCase();
	if (isDir) return SENSITIVE_DIR_SEGMENTS.has(lower);
	if (SENSITIVE_BASENAME_EXACT.has(lower)) return true;
	return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(lower));
}

export async function resolveAndAuthorizePath(
	rawPath: unknown,
	allowedRoots: readonly string[],
	signal?: AbortSignal,
	options: { allowRootSelf?: boolean; allowMissingLeaf?: boolean } = {},
): Promise<{ ok: true; target: ResolvedAuthorizedTarget } | { ok: false; code: PathAuthErrorCode; message: string }> {
	const allowRootSelf = options.allowRootSelf === true;
	const allowMissingLeaf = options.allowMissingLeaf === true;
	if (signal?.aborted) {
		return { ok: false, code: "ABORTED", message: "Operation aborted." };
	}
	if (allowedRoots.length === 0) {
		return {
			ok: false,
			code: "NO_ALLOWED_ROOTS",
			message: "Operation is disabled because no allowed directory was granted.",
		};
	}

	const invalidReason = hasInvalidPathVariant(rawPath);
	if (invalidReason) {
		return { ok: false, code: "INVALID_PATH", message: invalidReason };
	}
	const pathStr = rawPath as string;

	const isAbsolute =
		path.isAbsolute(pathStr) || isWindowsAbsolutePath(pathStr) || pathStr.startsWith("/") || pathStr.startsWith("\\");

	const candidates: Array<{ candidate: string; root: string }> = [];
	if (isAbsolute) {
		const absolute = path.resolve(pathStr);
		const matchedRoot = findMatchingRoot(absolute, allowedRoots, allowRootSelf);
		if (!matchedRoot) {
			return {
				ok: false,
				code: "OUTSIDE_ALLOWED_ROOT",
				message: "Access denied: path is outside the allowed directory.",
			};
		}
		candidates.push({ candidate: absolute, root: matchedRoot });
	} else {
		for (const root of allowedRoots) {
			const candidate = path.resolve(root, pathStr);
			if (allowRootSelf ? !isPathInsideOrEqualRoot(candidate, root) : !isPathStrictlyInsideRoot(candidate, root)) {
				continue;
			}
			candidates.push({ candidate, root });
		}
		if (candidates.length === 0) {
			return {
				ok: false,
				code: "OUTSIDE_ALLOWED_ROOT",
				message: "Access denied: path escapes the allowed directory.",
			};
		}
	}

	for (const { candidate, root } of candidates) {
		if (isSensitiveRelativePath(path.relative(root, candidate))) {
			return {
				ok: false,
				code: "SENSITIVE_FILE",
				message: "Access denied: accessing potential credential or secret files is blocked.",
			};
		}
	}

	const existing: ResolvedAuthorizedTarget[] = [];
	let sawOutsideRealpath = false;
	let sawSensitiveRealpath = false;

	for (const { candidate } of candidates) {
		if (signal?.aborted) {
			return { ok: false, code: "ABORTED", message: "Operation aborted." };
		}
		let realPath: string;
		try {
			realPath = await fs.realpath(candidate);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" && allowMissingLeaf) {
				let cur = path.dirname(candidate);
				let ancestorReal: string | undefined;
				let ancestorPath: string | undefined;
				while (true) {
					try {
						ancestorReal = await fs.realpath(cur);
						ancestorPath = cur;
						break;
					} catch (ancErr) {
						const ancCode = (ancErr as NodeJS.ErrnoException)?.code;
						if (ancCode !== "ENOENT") {
							if (ancCode === "EACCES" || ancCode === "EPERM") {
								sawOutsideRealpath = true;
							}
							break;
						}
						const parent = path.dirname(cur);
						if (parent === cur) break;
						cur = parent;
					}
				}
				if (!ancestorReal || !ancestorPath) {
					continue;
				}
				const ancRoot = findMatchingRoot(ancestorReal, allowedRoots, true);
				if (!ancRoot) {
					sawOutsideRealpath = true;
					continue;
				}
				realPath = path.join(ancestorReal, path.relative(ancestorPath, candidate));
			} else if (code === "ENOENT" || code === "ENOTDIR") {
				continue;
			} else if (code === "EACCES" || code === "EPERM") {
				sawOutsideRealpath = true;
				continue;
			} else {
				return {
					ok: false,
					code: "READ_ERROR",
					message: "Unable to access the requested path within the allowed directory.",
				};
			}
		}

		const realRoot = findMatchingRoot(realPath, allowedRoots, allowRootSelf);
		if (!realRoot) {
			sawOutsideRealpath = true;
			continue;
		}
		const rel = path.relative(realRoot, realPath);
		if (isSensitiveRelativePath(rel)) {
			sawSensitiveRealpath = true;
			continue;
		}
		existing.push({
			realPath,
			root: realRoot,
			displayPath: rel === "" ? "." : toDisplayRelativePath(realPath, realRoot),
		});
	}

	if (sawOutsideRealpath && existing.length === 0) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: "Access denied: path resolves outside the allowed directory.",
		};
	}
	if (sawSensitiveRealpath && existing.length === 0) {
		return {
			ok: false,
			code: "SENSITIVE_FILE",
			message: "Access denied: accessing potential credential or secret files is blocked.",
		};
	}
	if (existing.length === 0) {
		return { ok: false, code: "NOT_FOUND", message: "File not found within the allowed directory." };
	}
	if (existing.length > 1) {
		return {
			ok: false,
			code: "INVALID_PATH",
			message: "Ambiguous relative path matches multiple allowed directories. Specify an explicit path.",
		};
	}

	return { ok: true, target: existing[0] };
}

/**
 * Resolve and authorize a NEW file target strictly inside explicit writable roots.
 * Ensures the parent directory exists and resolves inside `allowedWriteRoots` (no symlink/junction escape).
 * Does NOT create directories outside authorized scope (caller must pass existing parent or create subdirs inside root).
 */
export async function resolveAndAuthorizeNewPath(
	rawPath: unknown,
	allowedWriteRoots: readonly string[],
	signal?: AbortSignal,
): Promise<{ ok: true; target: ResolvedNewTarget } | { ok: false; code: PathAuthErrorCode; message: string }> {
	if (signal?.aborted) {
		return { ok: false, code: "ABORTED", message: "Operation aborted." };
	}
	if (allowedWriteRoots.length === 0) {
		return {
			ok: false,
			code: "NO_ALLOWED_ROOTS",
			message: "File writing is disabled because no writable directory was granted.",
		};
	}

	const invalidReason = hasInvalidPathVariant(rawPath);
	if (invalidReason) {
		return { ok: false, code: "INVALID_PATH", message: invalidReason };
	}
	const pathStr = rawPath as string;
	const isAbsolute =
		path.isAbsolute(pathStr) || isWindowsAbsolutePath(pathStr) || pathStr.startsWith("/") || pathStr.startsWith("\\");

	let root: string;
	let candidate: string;
	if (isAbsolute) {
		const absolute = path.resolve(pathStr);
		const matched = findMatchingRoot(absolute, allowedWriteRoots, false);
		if (!matched) {
			return {
				ok: false,
				code: "OUTSIDE_ALLOWED_ROOT",
				message: "Access denied: target path is outside the granted writable directory.",
			};
		}
		root = matched;
		candidate = absolute;
	} else {
		if (allowedWriteRoots.length > 1) {
			return {
				ok: false,
				code: "INVALID_PATH",
				message:
					"Multiple writable directories are granted; specify an explicit absolute path inside the target directory.",
			};
		}
		root = allowedWriteRoots[0];
		candidate = path.resolve(root, pathStr);
		if (!isPathStrictlyInsideRoot(candidate, root)) {
			return {
				ok: false,
				code: "OUTSIDE_ALLOWED_ROOT",
				message: "Access denied: target path escapes the granted writable directory.",
			};
		}
	}

	const rel = path.relative(root, candidate);
	if (isSensitiveRelativePath(rel)) {
		return {
			ok: false,
			code: "SENSITIVE_FILE",
			message: "Access denied: writing potential credential or secret files is blocked.",
		};
	}

	// Verify nearest existing ancestor resolves strictly inside the writable root (prevents symlink/junction escape).
	let walkDir = path.dirname(candidate);
	let nearestReal: string | undefined;
	while (isPathInsideOrEqualRoot(walkDir, root)) {
		try {
			nearestReal = await fs.realpath(walkDir);
			break;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT") {
				const parent = path.dirname(walkDir);
				if (parent === walkDir) break;
				walkDir = parent;
				continue;
			}
			return { ok: false, code: "READ_ERROR", message: "Unable to verify target parent directory." };
		}
	}
	if (!nearestReal || !isPathInsideOrEqualRoot(nearestReal, root)) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: "Access denied: target parent directory resolves outside the writable directory.",
		};
	}
	const remainder = path.relative(walkDir, path.dirname(candidate));
	const parentRealPath = remainder ? path.join(nearestReal, remainder) : nearestReal;
	const targetPath = path.join(parentRealPath, path.basename(candidate));
	if (!isPathStrictlyInsideRoot(targetPath, root)) {
		return {
			ok: false,
			code: "OUTSIDE_ALLOWED_ROOT",
			message: "Access denied: resolved target path escapes the writable directory.",
		};
	}

	return {
		ok: true,
		target: {
			targetPath,
			parentRealPath,
			root,
			displayPath: toDisplayRelativePath(targetPath, root),
		},
	};
}

export async function readRegularFileForHashOrPatch(
	realPath: string,
	maxBytes: number,
): Promise<{ ok: true; raw: Buffer; version: string; mode: number } | { ok: false; code: string; message: string }> {
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(realPath, flags);
		const st = await handle.stat();
		if (!st.isFile()) {
			return { ok: false, code: "NOT_REGULAR_FILE", message: "Requested path is not a regular file." };
		}
		if (st.size > maxBytes) {
			return {
				ok: false,
				code: "FILE_TOO_LARGE",
				message: `File size (${st.size} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`,
			};
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1024, st.size || 1024)));
		while (true) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, total);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxBytes) {
				return {
					ok: false,
					code: "FILE_TOO_LARGE",
					message: `File size exceeded maximum allowed limit (${maxBytes} bytes) while reading.`,
				};
			}
			chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
		}
		const raw = Buffer.concat(chunks, total);
		return { ok: true, raw, version: sha256BufferHex(raw), mode: st.mode & 0o777 };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: false, code: "NOT_FOUND", message: "File not found within the allowed directory." };
		}
		if (code === "ELOOP") {
			return { ok: false, code: "OUTSIDE_ALLOWED_ROOT", message: "Access denied: symbolic link target rejected." };
		}
		return { ok: false, code: "READ_ERROR", message: "Failed to read target file safely." };
	} finally {
		await handle?.close().catch(() => {});
	}
}
