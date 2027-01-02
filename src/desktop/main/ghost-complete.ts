import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { HostModelBundle } from "../../host/secretary-host.ts";
import { extractAssistantText } from "../../runtime/index.ts";
import { isSensitiveRelativePath, isSensitiveSegmentName } from "../../tools/path-security.ts";
import type { ComposerGhostCompleteRequest, ComposerGhostCompleteResult } from "../shared/contracts.ts";
import { sanitizeGhostSuggestion } from "../shared/ghost-text.ts";
import { disambiguateRootLabels } from "./projection.ts";

const execFileAsync = promisify(execFile);

export const GHOST_COMPLETE_MAX_TOKENS = 64;
const GHOST_COMPLETE_TIMEOUT_MS = 8_000;
const MAX_PREFIX_CHARS = 600;
const MAX_RECENT_TURNS = 4;
const MAX_TURN_CHARS = 240;

const IGNORED_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	".next",
	".nuxt",
	".cache",
	".venv",
	"__pycache__",
	"target",
	"coverage",
	".turbo",
]);

const GHOST_SYSTEM_PROMPT = [
	"You are an inline ghost-text autocomplete engine inside a desktop chat composer.",
	"Given the user's partial input (and optional recent conversation context), predict ONLY the short, natural plain-text continuation that directly follows the user's text.",
	"Rules:",
	"- Output ONLY the suffix to append after the user's current text. NEVER repeat the user's prefix.",
	"- Keep it concise (typically 3 to 18 words, at most one short sentence).",
	"- Match the user's language and tone (Chinese or English).",
	"- Plain text only: NO markdown code fences, NO surrounding quotes, NO preamble or explanation.",
	"- If no confident continuation exists, output an empty string.",
].join("\n");

function buildGhostUserPrompt(req: ComposerGhostCompleteRequest): string {
	const prefix = req.prefix.slice(-MAX_PREFIX_CHARS);
	const turns = (req.recentTurns ?? []).slice(-MAX_RECENT_TURNS);
	const lines: string[] = [];
	if (turns.length > 0) {
		lines.push("Recent conversation context:");
		for (const t of turns) {
			const roleLabel = t.role === "user" ? "User" : "Assistant";
			const text = t.text.replace(/\s+/g, " ").trim().slice(0, MAX_TURN_CHARS);
			if (text) lines.push(`${roleLabel}: ${text}`);
		}
		lines.push("");
	}
	lines.push("Continue the user's partial message below (output ONLY the suffix to append):");
	lines.push(prefix);
	return lines.join("\n");
}

export interface GhostCompleterOptions {
	getBundles: () => { main?: HostModelBundle; fast?: HostModelBundle };
	redactText?: (text: string, maxChars?: number) => string;
	maxTokens?: number;
	timeoutMs?: number;
}

/**
 * Pure text-only, strictly cancellable inline ghost-text completer.
 * Uses `fastModel` when configured, falling back to the primary model,
 * with ZERO tools attached (preserving Secretary/Worker role isolation).
 */
export class ComposerGhostCompleter {
	private readonly getBundles: GhostCompleterOptions["getBundles"];
	private readonly redactText?: (text: string, maxChars?: number) => string;
	private readonly maxTokens: number;
	private readonly timeoutMs: number;
	private activeController: AbortController | null = null;
	private activeRequestId: string | null = null;

	constructor(opts: GhostCompleterOptions) {
		this.getBundles = opts.getBundles;
		this.redactText = opts.redactText;
		this.maxTokens = opts.maxTokens ?? GHOST_COMPLETE_MAX_TOKENS;
		this.timeoutMs = opts.timeoutMs ?? GHOST_COMPLETE_TIMEOUT_MS;
	}

	cancel(requestId?: string): void {
		if (!this.activeController) return;
		if (requestId && this.activeRequestId !== requestId) return;
		this.activeController.abort();
		this.activeController = null;
		this.activeRequestId = null;
	}

	dispose(): void {
		this.cancel();
	}

	async complete(req: ComposerGhostCompleteRequest): Promise<ComposerGhostCompleteResult> {
		const requestId = String(req.requestId ?? "").trim();
		const prefix = typeof req.prefix === "string" ? req.prefix : "";
		if (!requestId || prefix.trim().length < 6) {
			return { ok: true, requestId, suggestion: "" };
		}

		// Cancel any previous in-flight ghost completion immediately.
		this.cancel();

		const { main, fast } = this.getBundles();
		const bundle = fast ?? main;
		const source: "fast" | "main" = fast ? "fast" : "main";
		if (!bundle) {
			return { ok: false, requestId, suggestion: "" };
		}

		const controller = new AbortController();
		this.activeController = controller;
		this.activeRequestId = requestId;
		const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

		try {
			// Pure text-only context with ZERO tools attached.
			const context = normalizeContext({
				systemPrompt: GHOST_SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: buildGhostUserPrompt(req) }],
						timestamp: Date.now(),
					},
				],
			});

			const stream = await bundle.models.streamSimple(bundle.model, context, {
				maxTokens: this.maxTokens,
				signal: controller.signal,
			});
			const msg = await stream.result();
			if (controller.signal.aborted || msg.stopReason === "aborted") {
				return { ok: true, requestId, suggestion: "", source, aborted: true };
			}
			if (msg.stopReason === "error") {
				return { ok: false, requestId, suggestion: "", source };
			}
			const raw = extractAssistantText(msg);
			const redacted = this.redactText ? this.redactText(raw, 400) : raw;
			const suggestion = sanitizeGhostSuggestion(prefix, redacted);
			return { ok: true, requestId, suggestion, source };
		} catch {
			if (controller.signal.aborted) {
				return { ok: true, requestId, suggestion: "", source, aborted: true };
			}
			return { ok: false, requestId, suggestion: "", source };
		} finally {
			clearTimeout(timeout);
			if (this.activeController === controller) {
				this.activeController = null;
				this.activeRequestId = null;
			}
		}
	}
}

function parseGitignoreMatchers(gitignoreContent: string): Array<(relPath: string, isDir: boolean) => boolean> {
	const matchers: Array<(relPath: string, isDir: boolean) => boolean> = [];
	for (const rawLine of gitignoreContent.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
		const dirOnly = trimmed.endsWith("/");
		let pattern = dirOnly ? trimmed.slice(0, -1) : trimmed;
		const anchored = pattern.startsWith("/");
		if (anchored) pattern = pattern.slice(1);
		if (!pattern) continue;
		const hasSlash = pattern.includes("/");
		const escaped = pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "__GLOBSTAR__")
			.replace(/\*/g, "[^/]*")
			.replace(/\?/g, "[^/]")
			.replace(/__GLOBSTAR__/g, ".*");
		const regex =
			anchored || hasSlash ? new RegExp(`^${escaped}(?:/.*)?$`) : new RegExp(`(?:^|/)${escaped}(?:/.*)?$`);
		matchers.push((relPath, isDir) => {
			if (dirOnly && !isDir) {
				// Also ignore files inside ignored directory
				return regex.test(relPath) && relPath.includes("/");
			}
			return regex.test(relPath);
		});
	}
	return matchers;
}

function isSafeWorkspaceRelPath(relPath: string, maxDepth: number): boolean {
	if (!relPath || relPath.startsWith("..") || relPath.startsWith("/")) return false;
	if (isSensitiveRelativePath(relPath)) return false;
	const segments = relPath.split("/");
	if (segments.length - 1 > maxDepth) return false;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		const isDir = i < segments.length - 1;
		if (isDir && IGNORED_DIRS.has(seg)) return false;
		if (isSensitiveSegmentName(seg, isDir)) return false;
	}
	return true;
}

async function listGitWorkspacePaths(root: string, maxItems: number, maxDepth: number): Promise<string[] | null> {
	try {
		const { stdout } = await execFileAsync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
			cwd: root,
			timeout: 2_500,
			maxBuffer: 16 * 1024 * 1024,
			encoding: "utf8",
		});
		const rawEntries = stdout.split("\0");
		const files: string[] = [];
		for (const raw of rawEntries) {
			if (files.length >= maxItems) break;
			if (!raw) continue;
			const relPath = raw.replace(/\\/g, "/");
			if (!isSafeWorkspaceRelPath(relPath, maxDepth)) continue;
			files.push(relPath);
		}
		files.sort((a, b) => a.localeCompare(b));
		return files;
	} catch {
		return null;
	}
}

/**
 * Bounded workspace file listing across authorized read/write directories for instant `@` path completion.
 * Prefers `git ls-files --cached --others --exclude-standard` when inside a Git repository,
 * falling back to a `.gitignore`-aware BFS walker. Skips sensitive paths/segments and heavy build directories.
 */
export async function listAuthorizedWorkspacePaths(
	readDirs: readonly string[],
	writeDirs: readonly string[],
	limit = 1500,
	maxDepth = 10,
): Promise<string[]> {
	const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
	const uniqueRoots: string[] = [];
	const seenRoot = new Set<string>();
	for (const dir of [...writeDirs, ...readDirs]) {
		const resolved = path.resolve(dir);
		const key = normKey(resolved);
		if (seenRoot.has(key)) continue;
		seenRoot.add(key);
		uniqueRoots.push(resolved);
	}
	if (uniqueRoots.length === 0) return [];

	const multiRoot = uniqueRoots.length > 1;
	const labelMap = disambiguateRootLabels(uniqueRoots);
	const results: string[] = [];
	const maxItems = Math.max(1, Math.min(limit, 2000));

	for (const root of uniqueRoots) {
		if (results.length >= maxItems) break;
		const rootLabel = labelMap.get(normKey(root)) ?? path.basename(root);
		const remaining = maxItems - results.length;

		const gitFiles = await listGitWorkspacePaths(root, remaining, maxDepth);
		if (gitFiles !== null) {
			for (const relPath of gitFiles) {
				if (results.length >= maxItems) break;
				results.push(multiRoot ? `${rootLabel}/${relPath}` : relPath);
			}
			continue;
		}

		// Fallback: .gitignore-aware BFS walker for non-git directories.
		let ignoreMatchers: Array<(relPath: string, isDir: boolean) => boolean> = [];
		try {
			const gi = await fs.readFile(path.join(root, ".gitignore"), "utf8");
			ignoreMatchers = parseGitignoreMatchers(gi);
		} catch {
			// No .gitignore in root
		}

		const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

		while (queue.length > 0 && results.length < maxItems) {
			const current = queue.shift();
			if (!current) break;
			let entries: Dirent[];
			try {
				entries = await fs.readdir(current.dir, { withFileTypes: true });
			} catch {
				continue;
			}
			entries.sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of entries) {
				if (results.length >= maxItems) break;
				if (entry.isSymbolicLink()) continue;
				const isDir = entry.isDirectory();
				if (isDir && IGNORED_DIRS.has(entry.name)) continue;
				if (isSensitiveSegmentName(entry.name, isDir)) continue;

				const fullPath = path.join(current.dir, entry.name);
				const relPath = path.relative(root, fullPath).split(path.sep).join("/");
				if (!relPath || relPath.startsWith("..") || isSensitiveRelativePath(relPath)) continue;
				if (ignoreMatchers.some((m) => m(relPath, isDir))) continue;

				if (isDir) {
					if (current.depth < maxDepth) {
						queue.push({ dir: fullPath, depth: current.depth + 1 });
					}
				} else if (entry.isFile()) {
					results.push(multiRoot ? `${rootLabel}/${relPath}` : relPath);
				}
			}
		}
	}

	return results;
}
