import { spawn } from "node:child_process";
import path from "node:path";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import {
	fitCodePointsToUtf8Bytes,
	isPathInsideOrEqualRoot,
	isSensitiveRelativePath,
	resolveAndAuthorizePath,
} from "./path-security.ts";
import {
	buildMinimalShellEnv,
	killProcessTree,
	resolveAndAuthorizeShellCwd,
	trimIncompleteUtf8Head,
	trimIncompleteUtf8Tail,
} from "./shell.ts";

export const GIT_STATUS_TOOL_NAME = "git_status";
export const GIT_DIFF_TOOL_NAME = "git_diff";
export const GIT_LOG_TOOL_NAME = "git_log";

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_GIT_MAX_OUTPUT_BYTES = 32 * 1024;
export const DEFAULT_GIT_LOG_LIMIT = 20;
export const MAX_GIT_LOG_LIMIT = 100;
export const DEFAULT_GIT_DIFF_CONTEXT_LINES = 3;
export const MAX_GIT_DIFF_CONTEXT_LINES = 20;

export interface GitToolOptions {
	allowedRoots: readonly string[];
	timeoutMs?: number;
	maxOutputBytes?: number;
	redactText?: (text: string, maxChars?: number) => string;
}

export interface GitStatusDetails {
	cwd: string;
	branch: string;
	upstream?: string;
	ahead: number;
	behind: number;
	staged: string[];
	unstaged: string[];
	untracked: string[];
	unmerged: string[];
	clean: boolean;
	truncated: boolean;
	errorCode?: string;
}

export interface GitDiffDetails {
	cwd: string;
	staged: boolean;
	ref?: string;
	file?: string;
	contextLines: number;
	bytes: number;
	truncated: boolean;
	empty: boolean;
	errorCode?: string;
}

export interface GitLogCommit {
	hash: string;
	shortHash: string;
	date: string;
	author: string;
	subject: string;
}

export interface GitLogDetails {
	cwd: string;
	limit: number;
	ref?: string;
	file?: string;
	stat: boolean;
	commits: GitLogCommit[];
	truncated: boolean;
	errorCode?: string;
}

interface GitCommandResult {
	ok: true;
	stdout: string;
	stderr: string;
	totalStdoutBytes: number;
	truncated: boolean;
}

interface GitCommandError {
	ok: false;
	errorCode: string;
	message: string;
}

function buildGitEnv(): Record<string, string> {
	return {
		...buildMinimalShellEnv(),
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_PAGER: "cat",
		PAGER: "cat",
		LC_ALL: "C",
	};
}

function validateSafeGitArg(
	value: string,
	label: string,
): { ok: true; value: string } | { ok: false; message: string } {
	const trimmed = value.trim();
	if (!trimmed) {
		return { ok: false, message: `${label} must not be empty.` };
	}
	if (trimmed.startsWith("-")) {
		return { ok: false, message: `${label} must not start with '-' (flag injection is not allowed).` };
	}
	if (/[\0\r\n]/.test(trimmed)) {
		return { ok: false, message: `${label} must not contain NUL or newline characters.` };
	}
	if (trimmed.startsWith(":(") || (label === "file" && trimmed.startsWith(":"))) {
		return { ok: false, message: `${label} must not use git pathspec magic (':(...)' or leading ':').` };
	}
	return { ok: true, value: trimmed };
}

async function authorizeGitFilePath(
	rawFile: string,
	cwd: string,
	allowedRoots: readonly string[],
	signal?: AbortSignal,
): Promise<{ ok: true; pathspec: string } | { ok: false; errorCode: string; message: string }> {
	const check = validateSafeGitArg(rawFile, "file");
	if (!check.ok) {
		return { ok: false, errorCode: "GIT_INVALID_ARG", message: check.message };
	}
	const auth = await resolveAndAuthorizePath(check.value, allowedRoots, signal, {
		allowMissingLeaf: true,
		allowRootSelf: true,
	});
	if (!auth.ok) {
		return { ok: false, errorCode: auth.code, message: auth.message };
	}
	if (!isPathInsideOrEqualRoot(auth.target.realPath, cwd)) {
		return {
			ok: false,
			errorCode: "OUTSIDE_ALLOWED_ROOT",
			message: `Access denied: file "${rawFile}" is outside the target git directory.`,
		};
	}
	const rel = path.relative(cwd, auth.target.realPath).split(path.sep).join("/");
	return { ok: true, pathspec: rel || "." };
}

function extractDiffSectionPaths(section: string): string[] {
	const paths: string[] = [];
	const lines = section.split(/\r?\n/, 10);
	const headerLine = lines[0] ?? "";
	// Prefer explicit `--- a/...` / `+++ b/...` and `rename from`/`rename to` lines which unambiguously delimit paths even when names contain ` b/`.
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("--- ")) {
			const raw = line.slice(4).trim().replace(/^"|"$/g, "");
			if (raw !== "/dev/null") paths.push(raw.startsWith("a/") ? raw.slice(2) : raw);
		} else if (line.startsWith("+++ ")) {
			const raw = line.slice(4).trim().replace(/^"|"$/g, "");
			if (raw !== "/dev/null") paths.push(raw.startsWith("b/") ? raw.slice(2) : raw);
		} else if (line.startsWith("rename from ")) {
			paths.push(line.slice(12).trim().replace(/^"|"$/g, ""));
		} else if (line.startsWith("rename to ")) {
			paths.push(line.slice(10).trim().replace(/^"|"$/g, ""));
		} else if (line.startsWith("@@ ")) {
			break;
		}
	}
	if (paths.length > 0) return paths;
	// Fallback: parse `diff --git "a/..." "b/..."` or `diff --git a/... b/...`.
	const quoted = /^diff --git "a\/(.+?)" "b\/(.+?)"$/.exec(headerLine);
	if (quoted) return [quoted[1]!, quoted[2]!];
	// When unquoted, check if it's a symmetric path `a/<P> b/<P>` (handles filenames containing ` b/`).
	if (headerLine.startsWith("diff --git a/")) {
		const rest = headerLine.slice("diff --git a/".length);
		const mid = Math.floor((rest.length - 3) / 2);
		if (
			(rest.length - 3) % 2 === 0 &&
			mid > 0 &&
			rest.slice(mid, mid + 3) === " b/" &&
			rest.slice(0, mid) === rest.slice(mid + 3)
		) {
			return [rest.slice(0, mid)];
		}
		const m = /^(.+?) b\/(.+)$/.exec(rest);
		if (m) return [m[1]!, m[2]!];
	}
	return paths;
}

function filterSensitiveDiffSections(rawDiff: string): string {
	if (!rawDiff) return rawDiff;
	const sections = rawDiff.split(/(?=^diff --git )/m);
	const kept: string[] = [];
	for (const sec of sections) {
		if (!sec) continue;
		const paths = extractDiffSectionPaths(sec);
		if (paths.some((p) => isSensitiveRelativePath(p))) {
			continue;
		}
		kept.push(sec);
	}
	return kept.join("");
}

function filterSensitiveStatLines(statBlock: string): string {
	if (!statBlock) return statBlock;
	const out: string[] = [];
	for (const line of statBlock.split(/\r?\n/)) {
		const pipeIdx = line.indexOf("|");
		if (pipeIdx > 0) {
			const filePart = line.slice(0, pipeIdx).trim();
			if (filePart && isSensitiveRelativePath(filePart)) {
				continue;
			}
		}
		out.push(line);
	}
	return out.join("\n");
}

interface OutputCollector {
	readonly totalBytes: number;
	readonly truncated: boolean;
	push(chunk: Buffer): void;
	toString(): string;
}

class PrefixBoundaryCollector implements OutputCollector {
	private readonly maxBytes: number;
	private readonly delimiterByte: number;
	private readonly chunks: Buffer[] = [];
	private keptBytes = 0;
	totalBytes = 0;
	truncated = false;

	constructor(maxBytes: number, delimiterByte: number) {
		this.maxBytes = Math.max(256, maxBytes);
		this.delimiterByte = delimiterByte;
	}

	push(chunk: Buffer): void {
		if (chunk.length === 0) return;
		this.totalBytes += chunk.length;
		if (this.truncated) return;
		if (this.keptBytes + chunk.length <= this.maxBytes) {
			this.chunks.push(chunk);
			this.keptBytes += chunk.length;
			return;
		}
		const remaining = this.maxBytes - this.keptBytes;
		if (remaining > 0) {
			this.chunks.push(chunk.subarray(0, remaining));
			this.keptBytes += remaining;
		}
		this.truncated = true;
	}

	toString(): string {
		const buf = Buffer.concat(this.chunks, this.keptBytes);
		if (!this.truncated) {
			return buf.toString("utf8");
		}
		const lastDelim = buf.lastIndexOf(this.delimiterByte);
		const safeBuf = lastDelim > 0 ? buf.subarray(0, lastDelim) : trimIncompleteUtf8Tail(buf);
		return safeBuf.toString("utf8");
	}
}

class HeadTailCollector {
	private readonly maxBytes: number;
	private readonly headCap: number;
	private readonly tailCap: number;
	private readonly headChunks: Buffer[] = [];
	private headBytes = 0;
	private readonly tailChunks: Buffer[] = [];
	private tailBytes = 0;
	totalBytes = 0;
	truncated = false;

	constructor(maxBytes: number) {
		this.maxBytes = Math.max(256, maxBytes);
		this.headCap = Math.max(64, Math.floor(this.maxBytes * 0.25));
		this.tailCap = Math.max(128, this.maxBytes - this.headCap);
	}

	push(chunk: Buffer): void {
		if (chunk.length === 0) return;
		this.totalBytes += chunk.length;
		let offset = 0;
		if (!this.truncated && this.headBytes < this.headCap) {
			const take = Math.min(chunk.length, this.headCap - this.headBytes);
			this.headChunks.push(chunk.subarray(0, take));
			this.headBytes += take;
			offset = take;
		}
		if (offset < chunk.length) {
			const rest = offset === 0 ? chunk : chunk.subarray(offset);
			this.tailChunks.push(rest);
			this.tailBytes += rest.length;
			if (this.tailBytes > this.tailCap) {
				this.truncated = true;
				let excess = this.tailBytes - this.tailCap;
				while (excess > 0 && this.tailChunks.length > 0) {
					const first = this.tailChunks[0];
					if (first.length <= excess) {
						this.tailChunks.shift();
						this.tailBytes -= first.length;
						excess -= first.length;
					} else {
						this.tailChunks[0] = first.subarray(excess);
						this.tailBytes -= excess;
						excess = 0;
					}
				}
			}
		}
	}

	toString(): string {
		if (!this.truncated) {
			return Buffer.concat([...this.headChunks, ...this.tailChunks]).toString("utf8");
		}
		const headBuf = trimIncompleteUtf8Tail(Buffer.concat(this.headChunks));
		const tailBuf = trimIncompleteUtf8Head(Buffer.concat(this.tailChunks));
		const omitted = Math.max(0, this.totalBytes - headBuf.length - tailBuf.length);
		return `${headBuf.toString("utf8")}\n... [${omitted} bytes omitted] ...\n${tailBuf.toString("utf8")}`;
	}
}

async function runGitCommand(
	cwd: string,
	args: string[],
	opts: {
		timeoutMs: number;
		maxOutputBytes: number;
		signal?: AbortSignal;
		collectorMode?: "head_tail" | "prefix_line" | "prefix_record";
		terminateOnCap?: boolean;
	},
): Promise<GitCommandResult | GitCommandError> {
	if (opts.signal?.aborted) {
		return { ok: false, errorCode: "GIT_CANCELLED", message: "git command cancelled before execution." };
	}

	return new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let cancelled = false;
		let cappedEarly = false;
		const stdoutCol: OutputCollector =
			opts.collectorMode === "prefix_line"
				? new PrefixBoundaryCollector(opts.maxOutputBytes, 0x0a)
				: opts.collectorMode === "prefix_record"
					? new PrefixBoundaryCollector(opts.maxOutputBytes, 0x1e)
					: new HeadTailCollector(opts.maxOutputBytes);
		const stderrCol = new HeadTailCollector(4096);

		const child = spawn("git", ["-c", "core.quotepath=false", "--literal-pathspecs", ...args], {
			cwd,
			env: buildGitEnv(),
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});

		const finish = (res: GitCommandResult | GitCommandError) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve(res);
		};

		const onAbort = () => {
			cancelled = true;
			void killProcessTree(child.pid, child);
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			timedOut = true;
			void killProcessTree(child.pid, child);
		}, opts.timeoutMs);
		timer.unref?.();

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutCol.push(chunk);
			if (opts.terminateOnCap && stdoutCol.truncated && !cappedEarly) {
				cappedEarly = true;
				void killProcessTree(child.pid, child);
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => stderrCol.push(chunk));

		child.once("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") {
				finish({ ok: false, errorCode: "GIT_NOT_FOUND", message: "git executable not found on PATH." });
				return;
			}
			finish({ ok: false, errorCode: "GIT_COMMAND_FAILED", message: `Failed to spawn git: ${err.message}` });
		});

		child.once("close", (code) => {
			if (cancelled) {
				finish({ ok: false, errorCode: "GIT_CANCELLED", message: "git command cancelled." });
				return;
			}
			if (timedOut) {
				finish({
					ok: false,
					errorCode: "GIT_TIMEOUT",
					message: `git command timed out after ${opts.timeoutMs}ms.`,
				});
				return;
			}
			const stderrText = stderrCol.toString().trim();
			if (code !== 0 && !cappedEarly) {
				if (/not a git repository/i.test(stderrText)) {
					finish({
						ok: false,
						errorCode: "NOT_A_GIT_REPO",
						message: stderrText || "Target directory is not inside a git repository.",
					});
					return;
				}
				finish({
					ok: false,
					errorCode: "GIT_COMMAND_FAILED",
					message: stderrText || `git exited with status ${code}.`,
				});
				return;
			}
			finish({
				ok: true,
				stdout: stdoutCol.toString(),
				stderr: stderrText,
				totalStdoutBytes: stdoutCol.totalBytes,
				truncated: stdoutCol.truncated,
			});
		});
	});
}

function applyRedact(text: string, redactText?: (text: string, maxChars?: number) => string): string {
	return redactText ? redactText(text) : text;
}

function gitErrorResult<T extends object>(
	errorCode: string,
	message: string,
	details: T,
	redactText?: (text: string, maxChars?: number) => string,
): AgentToolResult<T> {
	return {
		isError: true,
		content: [{ type: "text", text: applyRedact(`Error [${errorCode}]: ${message}`, redactText) }],
		details: { ...details, errorCode },
	};
}

export function createGitStatusTool(options: GitToolOptions): AgentTool<any, GitStatusDetails> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES;

	return {
		name: GIT_STATUS_TOOL_NAME,
		label: "Git Status",
		description:
			"Inspect the current git repository branch, ahead/behind tracking counts, staged, unstaged, conflicted, and untracked files (read-only).",
		parameters: obj({
			path: opt(
				str({ description: "Directory inside an allowed workspace root (defaults to the first allowed root)." }),
			),
		}),
		replay: "safe",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<GitStatusDetails>> {
			const auth = resolveAndAuthorizeShellCwd(params.path, options.allowedRoots);
			if (!auth.ok) {
				return gitErrorResult<GitStatusDetails>(
					auth.code,
					auth.message,
					{
						cwd: params.path ?? "",
						branch: "",
						ahead: 0,
						behind: 0,
						staged: [],
						unstaged: [],
						untracked: [],
						unmerged: [],
						clean: false,
						truncated: false,
					},
					options.redactText,
				);
			}

			const res = await runGitCommand(auth.cwd, ["status", "--porcelain=v2", "--branch", "--", "."], {
				timeoutMs,
				maxOutputBytes,
				signal,
				collectorMode: "prefix_line",
				terminateOnCap: true,
			});
			if (!res.ok) {
				return gitErrorResult<GitStatusDetails>(
					res.errorCode,
					res.message,
					{
						cwd: auth.cwd,
						branch: "",
						ahead: 0,
						behind: 0,
						staged: [],
						unstaged: [],
						untracked: [],
						unmerged: [],
						clean: false,
						truncated: false,
					},
					options.redactText,
				);
			}

			let branch = "(unknown)";
			let upstream: string | undefined;
			let ahead = 0;
			let behind = 0;
			const staged: string[] = [];
			const unstaged: string[] = [];
			const untracked: string[] = [];
			const unmerged: string[] = [];

			for (const rawLine of res.stdout.split(/\r?\n/)) {
				if (!rawLine) continue;
				if (rawLine.startsWith("# branch.head ")) {
					branch = rawLine.slice("# branch.head ".length).trim();
				} else if (rawLine.startsWith("# branch.upstream ")) {
					upstream = rawLine.slice("# branch.upstream ".length).trim();
				} else if (rawLine.startsWith("# branch.ab ")) {
					const m = /^\+(\d+)\s+-(\d+)$/.exec(rawLine.slice("# branch.ab ".length).trim());
					if (m) {
						ahead = Number(m[1]);
						behind = Number(m[2]);
					}
				} else if (rawLine.startsWith("1 ")) {
					// 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
					const parts = rawLine.split(" ");
					if (parts.length >= 9) {
						const xy = parts[1];
						const filePath = parts.slice(8).join(" ");
						if (!isSensitiveRelativePath(filePath)) {
							if (xy[0] && xy[0] !== ".") staged.push(`${xy[0]} ${filePath}`);
							if (xy[1] && xy[1] !== ".") unstaged.push(`${xy[1]} ${filePath}`);
						}
					}
				} else if (rawLine.startsWith("2 ")) {
					// 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\t<origPath>
					const tabIdx = rawLine.indexOf("\t");
					const left = tabIdx >= 0 ? rawLine.slice(0, tabIdx) : rawLine;
					const origPath = tabIdx >= 0 ? rawLine.slice(tabIdx + 1) : "";
					const parts = left.split(" ");
					if (parts.length >= 10) {
						const xy = parts[1];
						const newPath = parts.slice(9).join(" ");
						if (!isSensitiveRelativePath(newPath) && (!origPath || !isSensitiveRelativePath(origPath))) {
							const display = origPath ? `${origPath} -> ${newPath}` : newPath;
							if (xy[0] && xy[0] !== ".") staged.push(`${xy[0]} ${display}`);
							if (xy[1] && xy[1] !== ".") unstaged.push(`${xy[1]} ${display}`);
						}
					}
				} else if (rawLine.startsWith("u ")) {
					const parts = rawLine.split(" ");
					if (parts.length >= 11) {
						const filePath = parts.slice(10).join(" ");
						if (!isSensitiveRelativePath(filePath)) {
							unmerged.push(`${parts[1]} ${filePath}`);
						}
					}
				} else if (rawLine.startsWith("? ")) {
					const filePath = rawLine.slice(2);
					if (!isSensitiveRelativePath(filePath)) {
						untracked.push(filePath);
					}
				}
			}

			const clean = staged.length === 0 && unstaged.length === 0 && untracked.length === 0 && unmerged.length === 0;
			const lines: string[] = [];
			const tracking = upstream ? ` (upstream: ${upstream}, ahead ${ahead}, behind ${behind})` : "";
			lines.push(`Branch: ${branch}${tracking}`);
			if (clean) {
				lines.push("Working tree clean.");
			} else {
				if (unmerged.length > 0) {
					lines.push(`Unmerged (${unmerged.length}):`);
					for (const item of unmerged.slice(0, 50)) lines.push(`  ${item}`);
				}
				if (staged.length > 0) {
					lines.push(`Staged (${staged.length}):`);
					for (const item of staged.slice(0, 100)) lines.push(`  ${item}`);
					if (staged.length > 100) lines.push(`  ... (+${staged.length - 100} more)`);
				}
				if (unstaged.length > 0) {
					lines.push(`Unstaged (${unstaged.length}):`);
					for (const item of unstaged.slice(0, 100)) lines.push(`  ${item}`);
					if (unstaged.length > 100) lines.push(`  ... (+${unstaged.length - 100} more)`);
				}
				if (untracked.length > 0) {
					lines.push(`Untracked (${untracked.length}):`);
					for (const item of untracked.slice(0, 100)) lines.push(`  ${item}`);
					if (untracked.length > 100) lines.push(`  ... (+${untracked.length - 100} more)`);
				}
			}
			const text = applyRedact(fitCodePointsToUtf8Bytes(lines.join("\n"), maxOutputBytes).value, options.redactText);

			return {
				content: [{ type: "text", text }],
				details: {
					cwd: applyRedact(auth.cwd, options.redactText),
					branch: applyRedact(branch, options.redactText),
					...(upstream ? { upstream: applyRedact(upstream, options.redactText) } : {}),
					ahead,
					behind,
					staged: staged.map((p) => applyRedact(p, options.redactText)),
					unstaged: unstaged.map((p) => applyRedact(p, options.redactText)),
					untracked: untracked.map((p) => applyRedact(p, options.redactText)),
					unmerged: unmerged.map((p) => applyRedact(p, options.redactText)),
					clean,
					truncated: res.truncated,
				},
			};
		},
	};
}

export function createGitDiffTool(options: GitToolOptions): AgentTool<any, GitDiffDetails> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES;

	return {
		name: GIT_DIFF_TOOL_NAME,
		label: "Git Diff",
		description:
			"Inspect unified git diff for unstaged changes, staged changes (--cached), or against a git ref, optionally filtered to a file path (read-only).",
		parameters: obj({
			path: opt(
				str({ description: "Directory inside an allowed workspace root (defaults to the first allowed root)." }),
			),
			file: opt(str({ description: "Optional repository-relative file or directory pathspec to filter the diff." })),
			staged: opt(bool({ description: "If true, inspect staged changes (--cached)." })),
			ref: opt(str({ description: "Optional git ref or ref range (e.g. 'HEAD~1', 'main..HEAD')." })),
			contextLines: opt(
				int({
					description: `Number of unified diff context lines (0..${MAX_GIT_DIFF_CONTEXT_LINES}, default ${DEFAULT_GIT_DIFF_CONTEXT_LINES}).`,
				}),
			),
		}),
		replay: "safe",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<GitDiffDetails>> {
			const staged = params.staged === true;
			const contextLines = Math.max(
				0,
				Math.min(MAX_GIT_DIFF_CONTEXT_LINES, Math.trunc(params.contextLines ?? DEFAULT_GIT_DIFF_CONTEXT_LINES)),
			);

			const auth = resolveAndAuthorizeShellCwd(params.path, options.allowedRoots);
			if (!auth.ok) {
				return gitErrorResult<GitDiffDetails>(
					auth.code,
					auth.message,
					{ cwd: params.path ?? "", staged, contextLines, bytes: 0, truncated: false, empty: true },
					options.redactText,
				);
			}

			let safeRef: string | undefined;
			if (params.ref !== undefined) {
				const check = validateSafeGitArg(params.ref, "ref");
				if (!check.ok) {
					return gitErrorResult<GitDiffDetails>(
						"GIT_INVALID_ARG",
						check.message,
						{ cwd: auth.cwd, staged, contextLines, bytes: 0, truncated: false, empty: true },
						options.redactText,
					);
				}
				safeRef = check.value;
			}

			let safeFile: string | undefined;
			if (params.file !== undefined) {
				const fileAuth = await authorizeGitFilePath(params.file, auth.cwd, auth.roots, signal);
				if (!fileAuth.ok) {
					return gitErrorResult<GitDiffDetails>(
						fileAuth.errorCode,
						fileAuth.message,
						{
							cwd: auth.cwd,
							staged,
							...(safeRef ? { ref: safeRef } : {}),
							contextLines,
							bytes: 0,
							truncated: false,
							empty: true,
						},
						options.redactText,
					);
				}
				safeFile = fileAuth.pathspec;
			}

			const args = ["diff", "--no-ext-diff", "--no-color", `-U${contextLines}`];
			if (staged) args.push("--cached");
			if (safeRef) args.push(safeRef);
			args.push("--", safeFile ?? ".");

			const res = await runGitCommand(auth.cwd, args, {
				timeoutMs,
				maxOutputBytes,
				signal,
				collectorMode: "prefix_line",
				terminateOnCap: true,
			});
			if (!res.ok) {
				return gitErrorResult<GitDiffDetails>(
					res.errorCode,
					res.message,
					{
						cwd: auth.cwd,
						staged,
						...(safeRef ? { ref: safeRef } : {}),
						...(safeFile ? { file: safeFile } : {}),
						contextLines,
						bytes: 0,
						truncated: false,
						empty: true,
					},
					options.redactText,
				);
			}

			const filteredDiff = filterSensitiveDiffSections(res.stdout);
			const empty = filteredDiff.trim().length === 0;
			const text = empty
				? staged
					? "(no staged diff)"
					: "(no diff)"
				: applyRedact(filteredDiff, options.redactText);

			return {
				content: [{ type: "text", text }],
				details: {
					cwd: applyRedact(auth.cwd, options.redactText),
					staged,
					...(safeRef ? { ref: applyRedact(safeRef, options.redactText) } : {}),
					...(safeFile ? { file: applyRedact(safeFile, options.redactText) } : {}),
					contextLines,
					bytes: res.totalStdoutBytes,
					truncated: res.truncated,
					empty,
				},
			};
		},
	};
}

export function createGitLogTool(options: GitToolOptions): AgentTool<any, GitLogDetails> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES;

	return {
		name: GIT_LOG_TOOL_NAME,
		label: "Git Log",
		description:
			"Inspect recent git commit history, optionally filtered to a ref or file path, with optional --stat summary (read-only).",
		parameters: obj({
			path: opt(
				str({ description: "Directory inside an allowed workspace root (defaults to the first allowed root)." }),
			),
			limit: opt(
				int({
					description: `Maximum number of commits to show (1..${MAX_GIT_LOG_LIMIT}, default ${DEFAULT_GIT_LOG_LIMIT}).`,
				}),
			),
			file: opt(str({ description: "Optional repository-relative file or directory pathspec to filter commits." })),
			stat: opt(bool({ description: "If true, include diffstat file change summaries per commit." })),
			ref: opt(str({ description: "Optional git ref or revision range (e.g. 'main', 'HEAD~10..HEAD')." })),
		}),
		replay: "safe",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<GitLogDetails>> {
			const limit = Math.max(1, Math.min(MAX_GIT_LOG_LIMIT, Math.trunc(params.limit ?? DEFAULT_GIT_LOG_LIMIT)));
			const stat = params.stat === true;

			const auth = resolveAndAuthorizeShellCwd(params.path, options.allowedRoots);
			if (!auth.ok) {
				return gitErrorResult<GitLogDetails>(
					auth.code,
					auth.message,
					{ cwd: params.path ?? "", limit, stat, commits: [], truncated: false },
					options.redactText,
				);
			}

			let safeRef: string | undefined;
			if (params.ref !== undefined) {
				const check = validateSafeGitArg(params.ref, "ref");
				if (!check.ok) {
					return gitErrorResult<GitLogDetails>(
						"GIT_INVALID_ARG",
						check.message,
						{ cwd: auth.cwd, limit, stat, commits: [], truncated: false },
						options.redactText,
					);
				}
				safeRef = check.value;
			}

			let safeFile: string | undefined;
			if (params.file !== undefined) {
				const fileAuth = await authorizeGitFilePath(params.file, auth.cwd, auth.roots, signal);
				if (!fileAuth.ok) {
					return gitErrorResult<GitLogDetails>(
						fileAuth.errorCode,
						fileAuth.message,
						{
							cwd: auth.cwd,
							limit,
							...(safeRef ? { ref: safeRef } : {}),
							stat,
							commits: [],
							truncated: false,
						},
						options.redactText,
					);
				}
				safeFile = fileAuth.pathspec;
			}

			const args = [
				"log",
				"-n",
				String(limit),
				"--no-color",
				"--date=short",
				"--format=%x1e%H%x1f%h%x1f%ad%x1f%an%x1f%s",
			];
			if (stat) args.push("--stat");
			if (safeRef) args.push(safeRef);
			args.push("--", safeFile ?? ".");

			const res = await runGitCommand(auth.cwd, args, {
				timeoutMs,
				maxOutputBytes,
				signal,
				collectorMode: "prefix_record",
				terminateOnCap: true,
			});
			if (!res.ok) {
				if (
					!safeRef &&
					res.errorCode === "GIT_COMMAND_FAILED" &&
					/does not have any commits yet/i.test(res.message)
				) {
					return {
						content: [{ type: "text", text: "(no commits)" }],
						details: {
							cwd: auth.cwd,
							limit,
							...(safeFile ? { file: safeFile } : {}),
							stat,
							commits: [],
							truncated: false,
						},
					};
				}
				return gitErrorResult<GitLogDetails>(
					res.errorCode,
					res.message,
					{
						cwd: auth.cwd,
						limit,
						...(safeRef ? { ref: safeRef } : {}),
						...(safeFile ? { file: safeFile } : {}),
						stat,
						commits: [],
						truncated: false,
					},
					options.redactText,
				);
			}

			const commits: GitLogCommit[] = [];
			const formattedBlocks: string[] = [];
			for (const record of res.stdout.split("\x1e")) {
				if (!record.trim()) continue;
				const newlineIdx = record.indexOf("\n");
				const headerLine = newlineIdx >= 0 ? record.slice(0, newlineIdx) : record;
				const rawRest = newlineIdx >= 0 ? record.slice(newlineIdx + 1).trimEnd() : "";
				const rest = stat && rawRest ? filterSensitiveStatLines(rawRest) : rawRest;
				const fields = headerLine.split("\x1f");
				if (fields.length >= 5) {
					const [hash, shortHash, date, rawAuthor, rawSubject] = fields;
					const author = applyRedact(rawAuthor, options.redactText);
					const subject = applyRedact(rawSubject, options.redactText);
					commits.push({ hash, shortHash, date, author, subject });
					const summary = `${shortHash} ${date} ${author} - ${subject}`;
					formattedBlocks.push(rest ? `${summary}\n${rest}` : summary);
				} else {
					formattedBlocks.push(record.trim());
				}
			}

			const text =
				formattedBlocks.length === 0
					? "(no commits)"
					: applyRedact(
							fitCodePointsToUtf8Bytes(formattedBlocks.join("\n"), maxOutputBytes).value,
							options.redactText,
						);

			return {
				content: [{ type: "text", text }],
				details: {
					cwd: applyRedact(auth.cwd, options.redactText),
					limit,
					...(safeRef ? { ref: applyRedact(safeRef, options.redactText) } : {}),
					...(safeFile ? { file: applyRedact(safeFile, options.redactText) } : {}),
					stat,
					commits,
					truncated: res.truncated,
				},
			};
		},
	};
}
