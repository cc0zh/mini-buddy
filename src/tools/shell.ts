import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import type { RuntimeToolSpec } from "../runtime/types.ts";
import { isPathInsideOrEqualRoot, resolveAllowedRoots } from "./path-security.ts";

export const SHELL_TOOL_NAME = "shell";
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MIN_SHELL_TIMEOUT_MS = 500;
export const MAX_SHELL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_SHELL_OUTPUT_BYTES = 32 * 1024;
export const MAX_SHELL_COMMAND_LENGTH = 16 * 1024;
const TASKKILL_TIMEOUT_MS = 5_000;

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
	sandboxed: false;
}

const WINDOWS_ENV_ALLOWLIST = new Set([
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"SYSTEMDRIVE",
	"PATH",
	"PATHEXT",
	"TEMP",
	"TMP",
	"USERPROFILE",
	"LOCALAPPDATA",
	"APPDATA",
	"HOMEDRIVE",
	"HOMEPATH",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"PROGRAMDATA",
	"COMMONPROGRAMFILES",
	"COMMONPROGRAMFILES(X86)",
	"COMMONPROGRAMW6432",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	"OS",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
]);

const POSIX_ENV_ALLOWLIST = new Set([
	"PATH",
	"HOME",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"USER",
	"LOGNAME",
	"SHELL",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
]);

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

/**
 * Resolve a deterministic local shell executable without hijacking via arbitrary PATH overrides on Windows.
 */
export function resolveShellExecutable(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedShellExecutable {
	if (platform === "win32") {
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
 * Build a minimal allowlisted environment instead of inheriting secrets/tokens/NODE_OPTIONS from the host process.
 */
export function buildMinimalShellEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const allow = platform === "win32" ? WINDOWS_ENV_ALLOWLIST : POSIX_ENV_ALLOWLIST;
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (allow.has(upper)) {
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

class BoundedStreamCollector {
	private readonly chunks: Buffer[] = [];
	private keptBytes = 0;
	totalBytes = 0;
	truncated = false;
	private readonly maxBytes: number;

	constructor(maxBytes: number) {
		this.maxBytes = maxBytes;
	}

	push(chunk: Buffer): void {
		this.totalBytes += chunk.length;
		if (this.keptBytes >= this.maxBytes) {
			this.truncated = true;
			return;
		}
		const remaining = this.maxBytes - this.keptBytes;
		if (chunk.length <= remaining) {
			this.chunks.push(chunk);
			this.keptBytes += chunk.length;
		} else {
			this.chunks.push(chunk.subarray(0, remaining));
			this.keptBytes += remaining;
			this.truncated = true;
		}
	}

	toString(): string {
		if (this.chunks.length === 0) return "";
		const raw = Buffer.concat(this.chunks, this.keptBytes);
		const safe = this.truncated ? trimIncompleteUtf8Tail(raw) : raw;
		return safe.toString("utf8");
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
		execute: async (_toolCallId, params, signal) => {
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
				const stdoutCol = new BoundedStreamCollector(maxOutputBytes);
				const stderrCol = new BoundedStreamCollector(maxOutputBytes);
				let timedOut = false;
				let cancelled = false;
				let settled = false;
				let killPromise: Promise<void> | undefined;
				let spawnError: Error | undefined;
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
					signal?.removeEventListener("abort", onAbort);
					if (killPromise) {
						await killPromise;
					}
					const durationMs = Math.round(performance.now() - startedAt);
					if (spawnError) {
						resolve(
							errorResult("SPAWN_ERROR", `Failed to start ${shellExec.dialectLabel}: ${spawnError.message}`, {
								shell: shellExec.dialectLabel,
								cwd: authCwd.cwd,
								durationMs,
							}),
						);
						return;
					}

					const rawStdout = stdoutCol.toString();
					const rawStderr = stderrCol.toString();
					const stdout = opts.redactText ? opts.redactText(rawStdout, maxOutputBytes) : rawStdout;
					const stderr = opts.redactText ? opts.redactText(rawStderr, maxOutputBytes) : rawStderr;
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

				child.stdout?.on("data", (chunk: Buffer) => {
					stdoutCol.push(chunk);
				});
				child.stderr?.on("data", (chunk: Buffer) => {
					stderrCol.push(chunk);
				});
				child.once("error", (err) => {
					spawnError = err;
					void finish(null, null);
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
