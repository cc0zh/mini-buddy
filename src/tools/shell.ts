import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, realpathSync, statSync, type WriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import type { RuntimeToolSpec } from "../runtime/types.ts";
import { isPathInsideOrEqualRoot, resolveAllowedRoots } from "./path-security.ts";

export const SHELL_TOOL_NAME = "shell";
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MIN_SHELL_TIMEOUT_MS = 500;
export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_SHELL_OUTPUT_BYTES = 32 * 1024;
export const MAX_SHELL_COMMAND_LENGTH = 16 * 1024;
export const DEFAULT_EXIT_CLOSE_GRACE_MS = 2_000;
const MAX_SPILL_BYTES = 16 * 1024 * 1024;
const TASKKILL_TIMEOUT_MS = 5_000;
export const SHELL_SPILL_DIR = path.join(os.tmpdir(), "mini-buddy-shell-spills");
const MAX_TRACKED_SPILL_FILES = 64;
const SPILL_STALE_TTL_MS = 60 * 60 * 1000;
const MAX_REDACT_LINE_BUFFER_CHARS = 64 * 1024;
const REDACT_OVERLAP_CHARS = 256;
const SHELL_UPDATE_THROTTLE_MS = 500;

const trackedSpillFiles = new Map<string, number>();
let spillStartupSweepStarted = false;

function sweepStaleSpillFilesOnce(): void {
	if (spillStartupSweepStarted) return;
	spillStartupSweepStarted = true;
	const cutoff = Date.now() - SPILL_STALE_TTL_MS;
	const sweepDir = async (dir: string) => {
		try {
			const entries = await fs.readdir(dir);
			for (const name of entries) {
				if (!name.startsWith("mini-buddy-shell-") || !name.endsWith(".log")) continue;
				const full = path.join(dir, name);
				try {
					const st = await fs.stat(full);
					if (st.isFile() && st.mtimeMs < cutoff) {
						await fs.unlink(full).catch(() => {});
					}
				} catch {
					// ignore vanished files
				}
			}
		} catch {
			// ignore missing dirs
		}
	};
	void Promise.all([sweepDir(SHELL_SPILL_DIR), sweepDir(os.tmpdir())]);
}

function registerSpillFile(filePath: string): void {
	trackedSpillFiles.set(filePath, Date.now());
	while (trackedSpillFiles.size > MAX_TRACKED_SPILL_FILES) {
		const oldest = trackedSpillFiles.keys().next().value;
		if (!oldest) break;
		trackedSpillFiles.delete(oldest);
		void fs.unlink(oldest).catch(() => {});
	}
}

/**
 * Remove all tracked temporary shell output spill files created in this process.
 * Safe to call multiple times (e.g. during host shutdown).
 */
export async function cleanupShellSpillFiles(): Promise<void> {
	const paths = Array.from(trackedSpillFiles.keys());
	trackedSpillFiles.clear();
	await Promise.all(paths.map((p) => fs.unlink(p).catch(() => {})));
}

export interface ShellToolOptions {
	/** Explicitly granted starting directories (`readDirs` / `writeDirs`). Never acts as a filesystem sandbox. */
	allowedRoots: readonly string[];
	/** Live check evaluated both when proposing approval and immediately before executing. */
	isEnabled: () => boolean;
	/** Optional secret redactor applied to stdout/stderr returned to the model. */
	redactText?: (text: string, maxChars?: number) => string;
	/** Default command timeout in ms (clamped to [MIN, MAX]). */
	defaultTimeoutMs?: number;
	/** Maximum bytes kept per output stream (stdout and stderr each capped separately). */
	maxOutputBytes?: number;
	/** Maximum accepted command length in UTF-16 code units. */
	maxCommandLength?: number;
	/** Optional base env source for tests (defaults to `process.env`). */
	baseEnv?: NodeJS.ProcessEnv;
	/** Optional platform override for tests (defaults to `process.platform`). */
	platform?: NodeJS.Platform;
	/** Optional custom shell resolver for tests. */
	resolveShell?: () => ResolvedShellExecutable;
	/** Optional grace timeout (ms) after process `exit` before destroying inherited stdio streams if `close` stalls. */
	exitGraceMs?: number;
}

export interface ResolvedShellExecutable {
	kind: "powershell" | "posix";
	executable: string;
	dialectLabel: string;
	note: string;
}

export interface ShellToolDetails {
	ok: boolean;
	code?: string;
	shell?: string;
	cwd?: string;
	exitCode?: number | null;
	signal?: string | null;
	timedOut?: boolean;
	cancelled?: boolean;
	durationMs?: number;
	stdoutBytes?: number;
	stderrBytes?: number;
	stdoutTruncated?: boolean;
	stderrTruncated?: boolean;
	stdoutSpillPath?: string;
	stderrSpillPath?: string;
	sandboxed: false;
}

/** Safe developer environment variables explicitly preserved even if a denylist pattern could match them. */
const SHELL_ENV_EXPLICIT_ALLOW = new Set(["SSH_AUTH_SOCK", "SSH_AGENT_PID", "XAUTHORITY", "GPG_TTY", "GPG_AGENT_INFO"]);

/** Process-injection / runtime-hijack variables stripped from child shell processes. */
const SHELL_ENV_INJECTION_DENYLIST = new Set([
	"NODE_OPTIONS",
	"ELECTRON_RUN_AS_NODE",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
	"PYTHONSTARTUP",
]);

const SHELL_ENV_SECRET_SEGMENT_RE =
	/(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|APIKEY|AUTH|COOKIE|PRIVATE)(?:$|_)/i;

const SHELL_ENV_PROVIDER_SECRET_RE =
	/^(?:AWS_|OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API_|GOOGLE_APPLICATION_|AZURE_|GCP_|TELEGRAM_|SLACK_|DISCORD_|STRIPE_|TWILIO_|SENDGRID_|SUPABASE_|DATABASE_URL|REDIS_URL)/i;

export function isDeniedShellEnvVar(key: string): boolean {
	const upper = key.toUpperCase();
	if (SHELL_ENV_EXPLICIT_ALLOW.has(upper)) return false;
	if (SHELL_ENV_INJECTION_DENYLIST.has(upper)) return true;
	if (SHELL_ENV_SECRET_SEGMENT_RE.test(upper)) return true;
	if (SHELL_ENV_PROVIDER_SECRET_RE.test(upper)) return true;
	return false;
}

/** Non-interactive hardening variables inspired by EnsoCode `hardenedEnv.ts`. */
const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = Object.freeze({
	NO_COLOR: "1",
	FORCE_COLOR: "0",
	TERM: "dumb",
	CI: "true",
	DEBIAN_FRONTEND: "noninteractive",
	GIT_TERMINAL_PROMPT: "0",
	GCM_INTERACTIVE: "never",
	GIT_ASKPASS: "",
	SSH_ASKPASS: "",
	SSH_ASKPASS_REQUIRE: "never",
	GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
	GIT_PAGER: "cat",
	PAGER: "cat",
	MANPAGER: "cat",
	LESS: "FRX",
	GIT_EDITOR: "false",
	GIT_SEQUENCE_EDITOR: "false",
	PYTHONUNBUFFERED: "1",
	PYTHONIOENCODING: "utf-8",
	npm_config_yes: "true",
	BASH_ENV: "",
	ENV: "",
});

function findWindowsPwsh(env: NodeJS.ProcessEnv): string | undefined {
	const pathVal = env.PATH || env.Path || "";
	for (const rawDir of pathVal.split(";")) {
		const dir = rawDir.trim().replace(/^"|"$/g, "");
		if (!dir) continue;
		const candidate = path.join(dir, "pwsh.exe");
		if (existsFileSync(candidate)) return candidate;
	}
	const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
	const candidates = [
		path.join(programFiles, "PowerShell", "7", "pwsh.exe"),
		path.join(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
	];
	for (const c of candidates) {
		if (existsFileSync(c)) return c;
	}
	return undefined;
}

/**
 * Resolve a deterministic local shell executable.
 * On Windows, prefers PowerShell 7 (`pwsh.exe`) when installed and falls back to Windows PowerShell 5.1.
 */
export function resolveShellExecutable(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedShellExecutable {
	if (platform === "win32") {
		const pwsh = findWindowsPwsh(env);
		if (pwsh) {
			return {
				kind: "powershell",
				executable: pwsh,
				dialectLabel: "PowerShell 7 (pwsh)",
				note: "Runs in PowerShell 7 (`pwsh`, non-interactive).",
			};
		}
		const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
		const ps51 = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		const executable = existsFileSync(ps51) ? ps51 : "powershell.exe";
		return {
			kind: "powershell",
			executable,
			dialectLabel: "Windows PowerShell 5.1",
			note: "Runs in Windows PowerShell 5.1 (`&&`, `||`, `?:`, `??` are unsupported; chain with `;` and check `$?`).",
		};
	}
	const bash = existsFileSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
	return {
		kind: "posix",
		executable: bash,
		dialectLabel: path.basename(bash),
		note: `Runs in ${path.basename(bash)} (non-interactive).`,
	};
}

function existsFileSync(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/**
 * Build a developer-friendly shell environment using a secret-denylist filter:
 * inherits standard dev toolchain vars (`SSH_AUTH_SOCK`, `CARGO_HOME`, `GOPATH`, `VIRTUAL_ENV`, `NVM_DIR`, `XDG_*`, etc.)
 * while stripping credential/secret vars and runtime-injection vars (`NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE`),
 * then overlays `NON_INTERACTIVE_ENV`.
 */
export function buildMinimalShellEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	_platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (!isDeniedShellEnvVar(key)) {
			env[key] = value;
		}
	}
	for (const [key, value] of Object.entries(NON_INTERACTIVE_ENV)) {
		env[key] = value;
	}
	return env;
}

function normalizeTimeoutMs(raw: number | undefined, fallback: number): number {
	const candidate = raw ?? fallback;
	if (!Number.isFinite(candidate)) return fallback;
	return Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(MIN_SHELL_TIMEOUT_MS, Math.trunc(candidate)));
}

function safeResolveRoots(rawRoots: readonly string[]): string[] {
	if (rawRoots.length === 0) return [];
	return resolveAllowedRoots(rawRoots);
}

type CwdAuthResult =
	| { ok: true; cwd: string; root: string; roots: string[] }
	| { ok: false; code: string; message: string };

function prepareCwdCandidate(
	requestedCwd: string | undefined,
	rawRoots: readonly string[],
): { ok: true; rawTarget: string; candidate: string; roots: string[] } | { ok: false; code: string; message: string } {
	let roots: string[];
	try {
		roots = safeResolveRoots(rawRoots);
	} catch (error) {
		return {
			ok: false,
			code: "INVALID_ALLOWED_ROOTS",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	if (roots.length === 0) {
		return {
			ok: false,
			code: "NO_ALLOWED_ROOTS",
			message: "No authorized directories are configured. Grant at least one folder before running shell commands.",
		};
	}
	const rawTarget = requestedCwd?.trim() ? requestedCwd.trim() : roots[0];
	if (rawTarget.includes("\0")) {
		return { ok: false, code: "INVALID_CWD", message: "Working directory must not contain NUL bytes." };
	}
	if (/^(\\\\|\/\/)/.test(rawTarget)) {
		return {
			ok: false,
			code: "INVALID_CWD",
			message: "Network/UNC/device paths are not permitted as shell working directories.",
		};
	}
	const candidate = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(roots[0], rawTarget);
	return { ok: true, rawTarget, candidate, roots };
}

function authorizeRealCwd(rawTarget: string, realTarget: string, roots: string[]): CwdAuthResult {
	const matchedRoot = roots.find((r) => isPathInsideOrEqualRoot(realTarget, r));
	if (!matchedRoot) {
		return {
			ok: false,
			code: "CWD_OUTSIDE_ALLOWED_ROOTS",
			message: `Working directory "${rawTarget}" is outside authorized directories.`,
		};
	}
	return { ok: true, cwd: realTarget, root: matchedRoot, roots };
}

/**
 * Validate that the requested starting `cwd` exists, is a directory, and resolves inside (or equal to)
 * one of the granted local roots. Note: starting cwd is NOT a filesystem sandbox.
 */
export function resolveAndAuthorizeShellCwd(
	requestedCwd: string | undefined,
	rawRoots: readonly string[],
): CwdAuthResult {
	const prep = prepareCwdCandidate(requestedCwd, rawRoots);
	if (!prep.ok) return prep;
	let realTarget: string;
	try {
		const st = statSync(prep.candidate);
		if (!st.isDirectory()) {
			return { ok: false, code: "INVALID_CWD", message: `Working directory is not a folder: "${prep.rawTarget}".` };
		}
		realTarget = realpathSync(prep.candidate);
	} catch {
		return {
			ok: false,
			code: "CWD_NOT_FOUND",
			message: `Working directory does not exist or is inaccessible: "${prep.rawTarget}".`,
		};
	}
	return authorizeRealCwd(prep.rawTarget, realTarget, prep.roots);
}

async function resolveAndAuthorizeShellCwdAsync(
	requestedCwd: string | undefined,
	rawRoots: readonly string[],
): Promise<CwdAuthResult> {
	const prep = prepareCwdCandidate(requestedCwd, rawRoots);
	if (!prep.ok) return prep;
	let realTarget: string;
	try {
		const st = await fs.stat(prep.candidate);
		if (!st.isDirectory()) {
			return { ok: false, code: "INVALID_CWD", message: `Working directory is not a folder: "${prep.rawTarget}".` };
		}
		realTarget = await fs.realpath(prep.candidate);
	} catch {
		return {
			ok: false,
			code: "CWD_NOT_FOUND",
			message: `Working directory does not exist or is inaccessible: "${prep.rawTarget}".`,
		};
	}
	return authorizeRealCwd(prep.rawTarget, realTarget, prep.roots);
}

/** Trim any trailing incomplete multi-byte UTF-8 sequence so truncated output never ends with U+FFFD. */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
	const len = buf.length;
	if (len === 0) return buf;
	// Scan backward up to 3 bytes to locate the lead byte of the final sequence.
	let idx = len - 1;
	while (idx >= 0 && idx >= len - 4 && (buf[idx] & 0xc0) === 0x80) {
		idx--;
	}
	if (idx < 0 || (buf[idx] & 0x80) === 0) {
		// Final byte is ASCII (or orphan continuations beyond 4 bytes).
		return buf;
	}
	const lead = buf[idx];
	const expectedLen = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
	const actualLen = len - idx;
	return actualLen < expectedLen ? buf.subarray(0, idx) : buf;
}

/** Trim any leading orphaned UTF-8 continuation bytes so tail slices never start with U+FFFD. */
export function trimIncompleteUtf8Head(buf: Buffer): Buffer {
	let start = 0;
	const limit = Math.min(buf.length, 3);
	while (start < limit && (buf[start] & 0xc0) === 0x80) {
		start++;
	}
	return start > 0 ? buf.subarray(start) : buf;
}

class BoundedStreamCollector {
	private preSpillChunks: Buffer[] = [];
	private headBuf: Buffer | undefined;
	private tailChunks: Buffer[] = [];
	private tailBytes = 0;
	private spillStream: WriteStream | undefined;
	private spilledBytes = 0;
	private spillFailed = false;
	private spillDecoder: StringDecoder | undefined;
	private spillLineBuf = "";
	private drainCallbacks: Array<() => void> = [];
	spillPath: string | undefined;
	totalBytes = 0;
	truncated = false;
	private readonly maxBytes: number;
	private readonly headBudget: number;
	private readonly tailBudget: number;
	private readonly streamName: string;
	private readonly redactText?: (text: string, maxChars?: number) => string;

	constructor(maxBytes: number, streamName: string, redactText?: (text: string, maxChars?: number) => string) {
		this.maxBytes = maxBytes;
		this.headBudget = Math.max(64, Math.floor(maxBytes * 0.25));
		this.tailBudget = Math.max(64, maxBytes - this.headBudget);
		this.streamName = streamName;
		this.redactText = redactText;
	}

	private flushDrainCallbacks(): void {
		if (this.drainCallbacks.length === 0) return;
		const cbs = this.drainCallbacks;
		this.drainCallbacks = [];
		for (const cb of cbs) cb();
	}

	onDrain(cb: () => void): void {
		if (!this.spillStream || this.spillFailed) {
			cb();
			return;
		}
		this.drainCallbacks.push(cb);
	}

	private openSpill(initial: Buffer): boolean {
		try {
			mkdirSync(SHELL_SPILL_DIR, { recursive: true, mode: 0o700 });
			sweepStaleSpillFilesOnce();
			const filePath = path.join(SHELL_SPILL_DIR, `mini-buddy-shell-${randomUUID()}-${this.streamName}.log`);
			const ws = createWriteStream(filePath, { mode: 0o600 });
			ws.on("drain", () => {
				this.flushDrainCallbacks();
			});
			ws.on("error", () => {
				this.spillFailed = true;
				this.flushDrainCallbacks();
			});
			this.spillPath = filePath;
			this.spillStream = ws;
			this.spillDecoder = new StringDecoder("utf8");
			registerSpillFile(filePath);
			return this.writeSpill(initial);
		} catch {
			this.spillFailed = true;
			this.spillPath = undefined;
			return true;
		}
	}

	private writeRawToSpill(data: string | Buffer): boolean {
		if (!this.spillStream || this.spillFailed || this.spilledBytes >= MAX_SPILL_BYTES) return true;
		const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		const remaining = MAX_SPILL_BYTES - this.spilledBytes;
		const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
		this.spilledBytes += slice.length;
		try {
			return this.spillStream.write(slice);
		} catch {
			this.spillFailed = true;
			return true;
		}
	}

	private writeSpill(chunk: Buffer): boolean {
		if (!this.spillStream || this.spillFailed || this.spilledBytes >= MAX_SPILL_BYTES) return true;
		// When redactText is configured, chunks arriving at push() are already redacted with rolling overlap.
		return this.writeRawToSpill(chunk);
	}

	private redactStreamChunk(chunk: Buffer, flushAll: boolean): Buffer {
		if (!this.redactText) return chunk;
		if (!this.spillDecoder) this.spillDecoder = new StringDecoder("utf8");
		const decoder = this.spillDecoder;
		this.spillLineBuf += flushAll ? decoder.end() : decoder.write(chunk);
		if (flushAll) {
			const remainder = this.spillLineBuf;
			this.spillLineBuf = "";
			if (!remainder) return Buffer.alloc(0);
			const redacted = this.redactText(remainder, Math.max(remainder.length + 1024, 4096));
			return Buffer.from(redacted, "utf8");
		}
		const lastNl = this.spillLineBuf.lastIndexOf("\n");
		if (lastNl >= 0) {
			const toEmit = this.spillLineBuf.slice(0, lastNl + 1);
			this.spillLineBuf = this.spillLineBuf.slice(lastNl + 1);
			const redacted = this.redactText(toEmit, Math.max(toEmit.length + 1024, 4096));
			return Buffer.from(redacted, "utf8");
		}
		if (this.spillLineBuf.length >= MAX_REDACT_LINE_BUFFER_CHARS) {
			// Redact the full buffer BEFORE splitting off the 256-char rolling overlap guard so secrets
			// straddling BOTH cutIdx (~65280) and the 64KiB chunk boundary (65536) are reliably redacted.
			const redactedFull = this.redactText(this.spillLineBuf, Math.max(this.spillLineBuf.length + 1024, 4096));
			if (redactedFull.length <= REDACT_OVERLAP_CHARS) {
				this.spillLineBuf = redactedFull;
				return Buffer.alloc(0);
			}
			let cutIdx = Math.max(1, redactedFull.length - REDACT_OVERLAP_CHARS);
			// Avoid splitting a UTF-16 surrogate pair across the boundary.
			const prevCode = redactedFull.charCodeAt(cutIdx - 1);
			if (cutIdx > 1 && prevCode >= 0xd800 && prevCode <= 0xdbff) {
				cutIdx -= 1;
			}
			const toEmit = redactedFull.slice(0, cutIdx);
			this.spillLineBuf = redactedFull.slice(cutIdx);
			return Buffer.from(toEmit, "utf8");
		}
		return Buffer.alloc(0);
	}

	private ingestBuffer(chunk: Buffer): boolean {
		if (chunk.length === 0) return true;
		this.totalBytes += chunk.length;
		if (!this.truncated) {
			if (this.totalBytes <= this.maxBytes) {
				this.preSpillChunks.push(chunk);
				return true;
			}
			// Transition to head+tail + full log spill mode.
			this.truncated = true;
			const combined = Buffer.concat([...this.preSpillChunks, chunk], this.totalBytes);
			this.preSpillChunks = [];
			this.headBuf = Buffer.from(combined.subarray(0, this.headBudget));
			const tailStart = Math.max(this.headBudget, combined.length - this.tailBudget);
			this.appendTail(Buffer.from(combined.subarray(tailStart)));
			return this.openSpill(combined);
		}
		this.appendTail(chunk);
		return this.writeSpill(chunk);
	}

	private appendTail(chunk: Buffer): void {
		if (chunk.length >= this.tailBudget) {
			this.tailChunks = [Buffer.from(chunk.subarray(chunk.length - this.tailBudget))];
			this.tailBytes = this.tailBudget;
			return;
		}
		this.tailChunks.push(chunk);
		this.tailBytes += chunk.length;
		while (this.tailBytes > this.tailBudget && this.tailChunks.length > 0) {
			const excess = this.tailBytes - this.tailBudget;
			const first = this.tailChunks[0];
			if (first.length <= excess) {
				this.tailChunks.shift();
				this.tailBytes -= first.length;
			} else {
				this.tailChunks[0] = first.subarray(excess);
				this.tailBytes -= excess;
			}
		}
	}

	push(chunk: Buffer): boolean {
		if (chunk.length === 0) return true;
		const safeChunk = this.redactText ? this.redactStreamChunk(chunk, false) : chunk;
		if (safeChunk.length === 0) return true;
		return this.ingestBuffer(safeChunk);
	}

	getRecentTailText(maxChars = 1_200): string {
		if (!this.truncated) {
			if (this.preSpillChunks.length === 0) return "";
			const txt = Buffer.concat(this.preSpillChunks, this.totalBytes).toString("utf8");
			return txt.length > maxChars ? txt.slice(-maxChars) : txt;
		}
		const rawTail = this.tailBytes > 0 ? Buffer.concat(this.tailChunks, this.tailBytes) : Buffer.alloc(0);
		if (rawTail.length === 0) return "";
		const txt = trimIncompleteUtf8Tail(trimIncompleteUtf8Head(rawTail)).toString("utf8");
		return txt.length > maxChars ? txt.slice(-maxChars) : txt;
	}

	async finalize(): Promise<void> {
		if (this.redactText) {
			const tailBuf = this.redactStreamChunk(Buffer.alloc(0), true);
			if (tailBuf.length > 0) {
				this.ingestBuffer(tailBuf);
			}
		}
		this.flushDrainCallbacks();
		const ws = this.spillStream;
		if (!ws) return;
		this.spillStream = undefined;
		await new Promise<void>((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				resolve();
			};
			ws.once("finish", finish);
			ws.once("error", () => {
				this.spillFailed = true;
				finish();
			});
			try {
				ws.end();
			} catch {
				finish();
			}
		});
		if (this.spillFailed) {
			const failedPath = this.spillPath;
			this.spillPath = undefined;
			if (failedPath) {
				trackedSpillFiles.delete(failedPath);
				await fs.unlink(failedPath).catch(() => {});
			}
		}
	}

	toString(): string {
		if (!this.truncated) {
			if (this.preSpillChunks.length === 0) return "";
			return Buffer.concat(this.preSpillChunks, this.totalBytes).toString("utf8");
		}
		const safeHead = this.headBuf ? trimIncompleteUtf8Tail(this.headBuf).toString("utf8") : "";
		const rawTail = this.tailBytes > 0 ? Buffer.concat(this.tailChunks, this.tailBytes) : Buffer.alloc(0);
		const safeTail =
			rawTail.length > 0 ? trimIncompleteUtf8Tail(trimIncompleteUtf8Head(rawTail)).toString("utf8") : "";
		const omittedBytes = Math.max(0, this.totalBytes - (this.headBuf?.length ?? 0) - rawTail.length);
		const marker = this.spillPath
			? `... [${omittedBytes} bytes omitted; full output saved to ${this.spillPath}] ...`
			: `... [${omittedBytes} bytes omitted] ...`;
		return `${safeHead}\n${marker}\n${safeTail}`;
	}
}

/**
 * Terminate a spawned shell command and its descendant process tree.
 * On Windows, invokes `%SystemRoot%\System32\taskkill.exe /T /F /PID <pid>` (no shell wrapper).
 * On POSIX, kills the detached process group `-pid`.
 */
export async function killProcessTree(
	pid: number | undefined,
	child: ChildProcess,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (!pid || !Number.isSafeInteger(pid) || pid <= 0) {
		try {
			child.kill("SIGKILL");
		} catch {
			// Process may already have exited.
		}
		return;
	}

	if (platform === "win32") {
		const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
		const taskkillExe = path.join(systemRoot, "System32", "taskkill.exe");
		const exe = existsFileSync(taskkillExe) ? taskkillExe : "taskkill.exe";
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			let killer: ChildProcess | undefined;
			const timer = setTimeout(() => {
				try {
					killer?.kill("SIGKILL");
				} catch {
					// ignore
				}
				finish();
			}, TASKKILL_TIMEOUT_MS);
			timer.unref?.();
			try {
				killer = spawn(exe, ["/T", "/F", "/PID", String(pid)], {
					stdio: "ignore",
					shell: false,
					windowsHide: true,
				});
				killer.once("error", () => {
					clearTimeout(timer);
					finish();
				});
				killer.once("close", () => {
					clearTimeout(timer);
					finish();
				});
			} catch {
				clearTimeout(timer);
				finish();
			}
		});
		try {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
		} catch {
			// ignore
		}
		return;
	}

	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore
		}
	}
}

function buildShellSpawnArgs(resolved: ResolvedShellExecutable, command: string): string[] {
	if (resolved.kind === "powershell") {
		// Use UTF-16LE -EncodedCommand so multiline scripts, quotes, and Unicode survive Windows argv intact.
		const bootstrap = [
			"$ProgressPreference = 'SilentlyContinue'",
			"[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
			"$OutputEncoding = [Console]::OutputEncoding",
			command,
		].join("\n");
		const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
		return ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
	}
	return ["-c", command];
}

function validateShellCommandInput(
	args: unknown,
	maxCommandLength: number,
): { ok: true; command: string; cwd?: string; timeoutMs?: number } | { ok: false; code: string; message: string } {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, code: "INVALID_INPUT", message: "Arguments must be an object." };
	}
	const rec = args as Record<string, unknown>;
	const command = typeof rec.command === "string" ? rec.command : "";
	if (!command.trim()) {
		return { ok: false, code: "EMPTY_COMMAND", message: "Shell command must not be empty." };
	}
	if (command.includes("\0")) {
		return { ok: false, code: "INVALID_COMMAND", message: "Shell command must not contain NUL bytes." };
	}
	if (command.length > maxCommandLength) {
		return {
			ok: false,
			code: "COMMAND_TOO_LONG",
			message: `Shell command exceeds maximum length (${maxCommandLength} characters).`,
		};
	}
	const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
	const timeoutMs = typeof rec.timeoutMs === "number" ? rec.timeoutMs : undefined;
	return { ok: true, command, ...(cwd ? { cwd } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

const shellParameters = obj({
	command: str({
		minLength: 1,
		maxLength: MAX_SHELL_COMMAND_LENGTH,
		description: "Exact command or script to execute after explicit user approval.",
	}),
	cwd: opt(
		str({
			minLength: 1,
			maxLength: 512,
			description:
				"Optional starting working directory (must be inside an authorized folder; defaults to the first authorized folder). Starting cwd is NOT a filesystem sandbox.",
		}),
	),
	timeoutMs: opt(
		int({
			minimum: MIN_SHELL_TIMEOUT_MS,
			maximum: MAX_SHELL_TIMEOUT_MS,
			description: `Execution timeout in milliseconds (default ${DEFAULT_SHELL_TIMEOUT_MS}, max ${MAX_SHELL_TIMEOUT_MS}).`,
		}),
	),
});

function formatShellResultText(input: {
	command: string;
	cwd: string;
	dialectLabel: string;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	cancelled: boolean;
	durationMs: number;
	stdout: string;
	stderr: string;
	stdoutBytes: number;
	stderrBytes: number;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
}): string {
	const statusParts: string[] = [];
	if (input.timedOut) statusParts.push("TIMED_OUT");
	else if (input.cancelled) statusParts.push("CANCELLED");
	else statusParts.push(`exitCode=${input.exitCode ?? "null"}`);
	if (input.signal) statusParts.push(`signal=${input.signal}`);
	statusParts.push(`durationMs=${input.durationMs}`);
	statusParts.push(`shell=${input.dialectLabel}`);
	statusParts.push(`cwd=${input.cwd}`);

	const sections: string[] = [`[shell ${statusParts.join(" ")}]`];
	if (input.stdout.length > 0) {
		sections.push(
			`--- stdout (${input.stdoutBytes} bytes${input.stdoutTruncated ? ", truncated" : ""}) ---\n${input.stdout}`,
		);
	} else {
		sections.push("--- stdout (0 bytes) ---");
	}
	if (input.stderr.length > 0) {
		sections.push(
			`--- stderr (${input.stderrBytes} bytes${input.stderrTruncated ? ", truncated" : ""}) ---\n${input.stderr}`,
		);
	} else if (input.stderrBytes > 0) {
		sections.push(`--- stderr (${input.stderrBytes} bytes, truncated) ---`);
	}
	return sections.join("\n");
}

function errorResult(
	code: string,
	message: string,
	extra?: Partial<ShellToolDetails>,
): AgentToolResult<ShellToolDetails> {
	return {
		content: [{ type: "text", text: `Error (${code}): ${message}` }],
		details: { ok: false, code, sandboxed: false, ...extra },
		isError: true,
	};
}

export function createShellTool(opts: ShellToolOptions): AgentTool<typeof shellParameters, ShellToolDetails> {
	const platform = opts.platform ?? process.platform;
	const baseEnv = opts.baseEnv ?? process.env;
	const defaultTimeoutMs = normalizeTimeoutMs(opts.defaultTimeoutMs, DEFAULT_SHELL_TIMEOUT_MS);
	const maxOutputBytes = Math.max(256, opts.maxOutputBytes ?? DEFAULT_MAX_SHELL_OUTPUT_BYTES);
	const maxCommandLength = Math.max(64, opts.maxCommandLength ?? MAX_SHELL_COMMAND_LENGTH);
	const exitGraceMs = Math.max(50, opts.exitGraceMs ?? DEFAULT_EXIT_CLOSE_GRACE_MS);
	const resolveShell = opts.resolveShell ?? (() => resolveShellExecutable(platform, baseEnv));
	const resolvedShellInfo = resolveShell();

	return {
		name: SHELL_TOOL_NAME,
		label: "Local Shell",
		replay: "never",
		description: [
			`Execute a local command or script in ${resolvedShellInfo.dialectLabel} after mandatory per-call human approval.`,
			"IMPORTANT: This runs with LOCAL OS USER PERMISSIONS — it is NOT a filesystem sandbox.",
			"The starting working directory (`cwd`) is restricted to authorized folders and the environment is minimized/non-interactive, but approved commands can still read/write outside authorized folders or access the network.",
			resolvedShellInfo.note,
		].join(" "),
		parameters: shellParameters,
		execute: async (_toolCallId, params, signal, onUpdate) => {
			if (!opts.isEnabled()) {
				return errorResult("SHELL_DISABLED", "Local shell execution is disabled in settings.");
			}
			const validated = validateShellCommandInput(params, maxCommandLength);
			if (!validated.ok) {
				return errorResult(validated.code, validated.message);
			}
			const authCwd = await resolveAndAuthorizeShellCwdAsync(validated.cwd, opts.allowedRoots);
			if (!authCwd.ok) {
				return errorResult(authCwd.code, authCwd.message);
			}
			if (signal?.aborted) {
				return errorResult("CANCELLED", "Command execution cancelled before start.", {
					cancelled: true,
					cwd: authCwd.cwd,
				});
			}

			const shellExec = resolveShell();
			const timeoutMs = normalizeTimeoutMs(validated.timeoutMs, defaultTimeoutMs);
			const env = buildMinimalShellEnv(baseEnv, platform);
			const spawnArgs = buildShellSpawnArgs(shellExec, validated.command);
			const startedAt = performance.now();

			return await new Promise<AgentToolResult<ShellToolDetails>>((resolve) => {
				const stdoutCol = new BoundedStreamCollector(maxOutputBytes, "stdout", opts.redactText);
				const stderrCol = new BoundedStreamCollector(maxOutputBytes, "stderr", opts.redactText);
				let timedOut = false;
				let cancelled = false;
				let settled = false;
				let killPromise: Promise<void> | undefined;
				let spawnError: Error | undefined;
				let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
				let child: ChildProcess;

				const triggerKill = (reason: "timeout" | "cancel") => {
					if (killPromise) return;
					if (reason === "timeout") timedOut = true;
					else cancelled = true;
					killPromise = killProcessTree(child.pid, child, platform, baseEnv);
				};

				const finish = async (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (exitGraceTimer) clearTimeout(exitGraceTimer);
					signal?.removeEventListener("abort", onAbort);
					if (killPromise) {
						await killPromise;
					}
					await Promise.all([stdoutCol.finalize(), stderrCol.finalize()]);
					const durationMs = Math.round(performance.now() - startedAt);
					if (spawnError) {
						const safeSpawnMsg = opts.redactText ? opts.redactText(spawnError.message) : spawnError.message;
						resolve(
							errorResult("SPAWN_ERROR", `Failed to start ${shellExec.dialectLabel}: ${safeSpawnMsg}`, {
								shell: shellExec.dialectLabel,
								cwd: authCwd.cwd,
								durationMs,
							}),
						);
						return;
					}

					const rawStdout = stdoutCol.toString();
					const rawStderr = stderrCol.toString();
					const redactCap = maxOutputBytes + 512;
					const stdout = opts.redactText
						? opts.redactText(rawStdout, Math.max(redactCap, rawStdout.length))
						: rawStdout;
					const stderr = opts.redactText
						? opts.redactText(rawStderr, Math.max(redactCap, rawStderr.length))
						: rawStderr;
					const text = formatShellResultText({
						command: validated.command,
						cwd: authCwd.cwd,
						dialectLabel: shellExec.dialectLabel,
						exitCode,
						signal: exitSignal,
						timedOut,
						cancelled,
						durationMs,
						stdout,
						stderr,
						stdoutBytes: stdoutCol.totalBytes,
						stderrBytes: stderrCol.totalBytes,
						stdoutTruncated: stdoutCol.truncated,
						stderrTruncated: stderrCol.truncated,
					});
					const isError = timedOut || cancelled || (exitCode !== null && exitCode !== 0);
					const code = timedOut
						? "TIMEOUT"
						: cancelled
							? "CANCELLED"
							: exitCode !== 0
								? "NON_ZERO_EXIT"
								: undefined;
					resolve({
						content: [{ type: "text", text }],
						details: {
							ok: !isError,
							...(code ? { code } : {}),
							shell: shellExec.dialectLabel,
							cwd: authCwd.cwd,
							exitCode,
							signal: exitSignal,
							timedOut,
							cancelled,
							durationMs,
							stdoutBytes: stdoutCol.totalBytes,
							stderrBytes: stderrCol.totalBytes,
							stdoutTruncated: stdoutCol.truncated,
							stderrTruncated: stderrCol.truncated,
							...(stdoutCol.spillPath ? { stdoutSpillPath: stdoutCol.spillPath } : {}),
							...(stderrCol.spillPath ? { stderrSpillPath: stderrCol.spillPath } : {}),
							sandboxed: false,
						},
						isError,
					});
				};

				try {
					child = spawn(shellExec.executable, spawnArgs, {
						cwd: authCwd.cwd,
						env,
						shell: false,
						stdio: ["ignore", "pipe", "pipe"],
						windowsHide: true,
						detached: platform !== "win32",
					});
				} catch (err) {
					spawnError = err instanceof Error ? err : new Error(String(err));
					void finish(null, null);
					return;
				}

				const timer = setTimeout(() => {
					triggerKill("timeout");
				}, timeoutMs);
				timer.unref?.();

				const onAbort = () => {
					triggerKill("cancel");
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) {
					onAbort();
				}

				let lastUpdateEmitAt = 0;
				const emitProgressUpdate = () => {
					if (!onUpdate || settled) return;
					const nowMs = performance.now();
					if (nowMs - lastUpdateEmitAt < SHELL_UPDATE_THROTTLE_MS) return;
					lastUpdateEmitAt = nowMs;
					const tailOut = stdoutCol.getRecentTailText(800);
					const tailErr = stderrCol.getRecentTailText(400);
					const previewParts: string[] = [];
					if (tailOut) previewParts.push(tailOut);
					if (tailErr) previewParts.push(`[stderr]\n${tailErr}`);
					if (previewParts.length === 0) return;
					onUpdate({
						content: [{ type: "text", text: previewParts.join("\n") }],
						details: {
							ok: true,
							shell: shellExec.dialectLabel,
							cwd: authCwd.cwd,
							durationMs: Math.round(nowMs - startedAt),
							stdoutBytes: stdoutCol.totalBytes,
							stderrBytes: stderrCol.totalBytes,
							stdoutTruncated: stdoutCol.truncated,
							stderrTruncated: stderrCol.truncated,
							sandboxed: false,
						},
					});
				};

				child.stdout?.on("data", (chunk: Buffer) => {
					if (!stdoutCol.push(chunk)) {
						child.stdout?.pause();
						stdoutCol.onDrain(() => child.stdout?.resume());
					}
					emitProgressUpdate();
				});
				child.stderr?.on("data", (chunk: Buffer) => {
					if (!stderrCol.push(chunk)) {
						child.stderr?.pause();
						stderrCol.onDrain(() => child.stderr?.resume());
					}
					emitProgressUpdate();
				});
				child.once("error", (err) => {
					spawnError = err;
					void finish(null, null);
				});
				// Guard against detached grandchild daemons inheriting stdout/stderr FDs and stalling `close`.
				child.once("exit", (code, exitSignal) => {
					if (settled || exitGraceTimer) return;
					exitGraceTimer = setTimeout(() => {
						if (settled) return;
						child.stdout?.destroy();
						child.stderr?.destroy();
						void finish(code, exitSignal);
					}, exitGraceMs);
					exitGraceTimer.unref?.();
				});
				child.once("close", (code, exitSignal) => {
					void finish(code, exitSignal);
				});
			});
		},
	};
}

function computeShellResourceVersion(opts: ShellToolOptions, args: unknown): string | undefined {
	const platform = opts.platform ?? process.platform;
	const baseEnv = opts.baseEnv ?? process.env;
	const resolveShell = opts.resolveShell ?? (() => resolveShellExecutable(platform, baseEnv));
	const enabled = opts.isEnabled();
	const validated = validateShellCommandInput(args, opts.maxCommandLength ?? MAX_SHELL_COMMAND_LENGTH);
	const cwdRes = validated.ok ? resolveAndAuthorizeShellCwd(validated.cwd, opts.allowedRoots) : undefined;
	const payload = JSON.stringify({
		enabled,
		shell: resolveShell().executable,
		roots: opts.allowedRoots.map((r) => path.resolve(r)),
		cwd: cwdRes?.ok ? cwdRes.cwd : (cwdRes?.code ?? "invalid"),
	});
	return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24);
}

export function createShellApprovalDescriber(opts: ShellToolOptions): (args: unknown) => Promise<string> {
	const platform = opts.platform ?? process.platform;
	const baseEnv = opts.baseEnv ?? process.env;
	const defaultTimeoutMs = normalizeTimeoutMs(opts.defaultTimeoutMs, DEFAULT_SHELL_TIMEOUT_MS);
	const maxCommandLength = Math.max(64, opts.maxCommandLength ?? MAX_SHELL_COMMAND_LENGTH);
	const resolveShell = opts.resolveShell ?? (() => resolveShellExecutable(platform, baseEnv));

	return async (args: unknown): Promise<string> => {
		const shellExec = resolveShell();
		if (!opts.isEnabled()) {
			return [
				`Approve shell command (BLOCKED: local shell is disabled in settings):`,
				"本机权限执行，非文件沙箱。请先拒绝。",
			].join("\n");
		}
		const validated = validateShellCommandInput(args, maxCommandLength);
		if (!validated.ok) {
			return [
				`Approve shell command (BLOCKED: ${validated.code} — ${validated.message}):`,
				"请先拒绝该无效命令请求。",
			].join("\n");
		}
		const authCwd = await resolveAndAuthorizeShellCwdAsync(validated.cwd, opts.allowedRoots);
		if (!authCwd.ok) {
			return [
				`Approve shell command (BLOCKED: ${authCwd.code} — ${authCwd.message}):`,
				"--- command ---",
				validated.command,
			].join("\n");
		}
		const timeoutMs = normalizeTimeoutMs(validated.timeoutMs, defaultTimeoutMs);
		const safeRoots = authCwd.roots.join(" ; ");
		return [
			`Approve local shell command (shell=${shellExec.dialectLabel}, timeout=${timeoutMs}ms, NOT_SANDBOXED):`,
			`Working directory: ${authCwd.cwd}`,
			`Authorized starting roots: ${safeRoots}`,
			"风险说明：这是本机当前系统用户权限执行，并非文件沙箱；起始工作目录和最小化环境不能阻止命令访问授权目录之外的文件、注册表或网络。",
			"--- command ---",
			validated.command,
		].join("\n");
	};
}

export function createShellToolSpec(opts: ShellToolOptions): RuntimeToolSpec {
	const maxCommandLength = Math.max(64, opts.maxCommandLength ?? MAX_SHELL_COMMAND_LENGTH);
	return {
		tool: createShellTool(opts),
		replay: "never",
		requiresApproval: true,
		describeApproval: createShellApprovalDescriber(opts),
		getResourceVersion: (args) => computeShellResourceVersion(opts, args),
		verifyPermission: async (args) => {
			if (!opts.isEnabled()) {
				return "local shell is disabled in settings";
			}
			const validated = validateShellCommandInput(args, maxCommandLength);
			if (!validated.ok) {
				return `${validated.code}: ${validated.message}`;
			}
			const authCwd = await resolveAndAuthorizeShellCwdAsync(validated.cwd, opts.allowedRoots);
			if (!authCwd.ok) {
				return `${authCwd.code}: ${authCwd.message}`;
			}
			return true;
		},
	};
}
