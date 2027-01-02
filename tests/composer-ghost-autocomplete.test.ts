import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Context, Model, Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_DESKTOP_CONFIG,
	loadDesktopConfig,
	normalizeDesktopConfig,
	saveDesktopConfig,
} from "../src/desktop/main/config.ts";
import {
	ComposerGhostCompleter,
	GHOST_COMPLETE_MAX_TOKENS,
	listAuthorizedWorkspacePaths,
} from "../src/desktop/main/ghost-complete.ts";
import {
	canShowGhostText,
	extractRecentFilePaths,
	extractRecentUserPrompts,
	matchLocalGhostSuggestion,
	shouldTriggerAiGhostText,
} from "../src/desktop/renderer/features/chat/ghostAutocomplete.ts";
import { sanitizeGhostSuggestion } from "../src/desktop/shared/ghost-text.ts";
import type { HostModelBundle } from "../src/host/secretary-host.ts";

describe("composer ghost-text local matcher & guards", () => {
	it("completes @ workspace file paths case-insensitively and prioritizes recent files", () => {
		const match = matchLocalGhostSuggestion({
			draft: "请帮我看一下 @docs/rep",
			workspacePaths: ["docs/report-2025.md", "docs/readme.md"],
			recentUserPrompts: [],
			recentFilePaths: ["docs/report-q4-final.md"],
		});
		expect(match).toEqual({ suffix: "ort-q4-final.md", source: "path" });

		const fallback = matchLocalGhostSuggestion({
			draft: "@SRC/app",
			workspacePaths: ["src/app.tsx", "src/utils.ts"],
			recentUserPrompts: [],
		});
		expect(fallback).toEqual({ suffix: ".tsx", source: "path" });

		const exact = matchLocalGhostSuggestion({
			draft: "@src/app.tsx",
			workspacePaths: ["src/app.tsx"],
			recentUserPrompts: [],
		});
		expect(exact).toBeNull();
	});

	it("completes recent user prompt prefixes with most recent priority", () => {
		const prompts = extractRecentUserPrompts([
			{ kind: "user", id: "u1", text: "请帮我总结本周会议纪要", createdAt: 1 },
			{ kind: "assistant", id: "a1", text: "好的", createdAt: 2 },
			{ kind: "user", id: "u2", text: "请帮我总结季度复盘文档并列出行动项", createdAt: 3 },
		]);
		expect(prompts).toEqual(["请帮我总结季度复盘文档并列出行动项", "请帮我总结本周会议纪要"]);

		const match = matchLocalGhostSuggestion({
			draft: "请帮我总结",
			workspacePaths: [],
			recentUserPrompts: prompts,
		});
		expect(match).toEqual({ suffix: "季度复盘文档并列出行动项", source: "history" });
	});

	it("enforces caret-at-end, non-empty, IME composition, and dismissal guards", () => {
		expect(
			canShowGhostText({
				draft: "hello",
				selectionStart: 5,
				selectionEnd: 5,
				isComposing: false,
				dismissedForDraft: null,
			}),
		).toBe(true);

		// Caret in middle of input -> blocked
		expect(
			canShowGhostText({
				draft: "hello",
				selectionStart: 3,
				selectionEnd: 3,
				isComposing: false,
				dismissedForDraft: null,
			}),
		).toBe(false);

		// Non-collapsed selection -> blocked
		expect(
			canShowGhostText({
				draft: "hello",
				selectionStart: 2,
				selectionEnd: 5,
				isComposing: false,
				dismissedForDraft: null,
			}),
		).toBe(false);

		// Active CJK IME composition -> blocked
		expect(
			canShowGhostText({
				draft: "ni",
				selectionStart: 2,
				selectionEnd: 2,
				isComposing: true,
				dismissedForDraft: null,
			}),
		).toBe(false);

		// Dismissed for current draft -> blocked
		expect(
			canShowGhostText({
				draft: "hello",
				selectionStart: 5,
				selectionEnd: 5,
				isComposing: false,
				dismissedForDraft: "hello",
			}),
		).toBe(false);
	});

	it("gates Tier-2 AI ghost completion properly", () => {
		const base = {
			draft: "请帮我整理一份周报",
			selectionStart: 9,
			selectionEnd: 9,
			isComposing: false,
			dismissedForDraft: null,
			enabled: true,
			configured: true,
			focused: true,
			isBusy: false,
			hasLocalMatch: false,
		};
		expect(shouldTriggerAiGhostText(base)).toBe(true);
		expect(shouldTriggerAiGhostText({ ...base, enabled: false })).toBe(false);
		expect(shouldTriggerAiGhostText({ ...base, configured: false })).toBe(false);
		expect(shouldTriggerAiGhostText({ ...base, focused: false })).toBe(false);
		expect(shouldTriggerAiGhostText({ ...base, hasLocalMatch: true })).toBe(false);
		expect(shouldTriggerAiGhostText({ ...base, draft: "short", selectionStart: 5, selectionEnd: 5 })).toBe(false);
		expect(
			shouldTriggerAiGhostText({
				...base,
				draft: "帮我检查一下 @src/foo",
				selectionStart: 15,
				selectionEnd: 15,
			}),
		).toBe(false);
	});

	it("extracts recent file paths skipping deleted events and deduplicating", () => {
		const paths = extractRecentFilePaths(
			[
				{
					id: "1",
					rootPath: "/w",
					rootLabel: "work",
					relativePath: "docs/old.md",
					fullPath: "/w/docs/old.md",
					kind: "deleted",
					coalescedCount: 1,
					timestamp: 1,
				},
				{
					id: "2",
					rootPath: "/w",
					rootLabel: "work",
					relativePath: "docs/new.md",
					fullPath: "/w/docs/new.md",
					kind: "modified",
					coalescedCount: 1,
					timestamp: 2,
				},
			],
			[{ fullPath: "/w/src/a.ts", displayPath: "src/a.ts", rootLabel: "work", bytes: 10 }],
			false,
		);
		expect(paths).toEqual(["src/a.ts", "docs/new.md"]);
	});
});

describe("sanitizeGhostSuggestion", () => {
	it("strips echoed prefix, boundary overlap, markdown fences, quotes, and chatter prefixes", () => {
		expect(sanitizeGhostSuggestion("请帮我整理一下", "请帮我整理一下今天的会议纪要")).toBe("今天的会议纪要");
		expect(sanitizeGhostSuggestion("Please review the ", "the deployment checklist.")).toBe("deployment checklist.");
		expect(sanitizeGhostSuggestion("Summarize this", "```text\n into three bullet points.\n```")).toBe(
			" into three bullet points.",
		);
		expect(sanitizeGhostSuggestion("帮我起草邮件", '续写："发给产品团队确认下周发布时间"')).toBe(
			"发给产品团队确认下周发布时间",
		);
		expect(sanitizeGhostSuggestion("Hello ", "  world")).toBe("world");
		expect(sanitizeGhostSuggestion("Hello", "   \n  ")).toBe("");
	});
});

describe("ComposerGhostCompleter (Tier-2 pure text-only & cancellable)", () => {
	function makeFakeBundle(
		name: string,
		impl: (
			model: Model<Api>,
			context: Context,
			options: { maxTokens?: number; signal?: AbortSignal },
		) => Promise<{ text: string; stopReason?: "stop" | "aborted" | "error" }>,
	): HostModelBundle {
		const fakeModel = { id: name, provider: name, api: "openai-responses" } as unknown as Model<Api>;
		const fakeModels = {
			streamSimple: async (
				model: Model<Api>,
				context: Context,
				options: { maxTokens?: number; signal?: AbortSignal },
			) => ({
				result: async () => {
					const out = await impl(model, context, options);
					return {
						role: "assistant",
						content: out.text ? [{ type: "text", text: out.text }] : [],
						stopReason: out.stopReason ?? "stop",
					};
				},
			}),
		} as unknown as Models;
		return { model: fakeModel, models: fakeModels, authSource: "test" };
	}

	it("prefers fastModel over mainModel, attaches ZERO tools, and caps maxTokens", async () => {
		const calls: Array<{ modelId: string; tools: unknown; maxTokens?: number }> = [];
		const mainBundle = makeFakeBundle("main-model", async (model, context, options) => {
			calls.push({ modelId: model.id, tools: context.tools, maxTokens: options.maxTokens });
			return { text: "from main" };
		});
		const fastBundle = makeFakeBundle("fast-model", async (model, context, options) => {
			calls.push({ modelId: model.id, tools: context.tools, maxTokens: options.maxTokens });
			return { text: "并标注高优先级风险项。" };
		});

		const completer = new ComposerGhostCompleter({
			getBundles: () => ({ main: mainBundle, fast: fastBundle }),
		});

		const res = await completer.complete({
			requestId: "req-1",
			sessionId: "sec-1",
			prefix: "请帮我汇总本周项目进度",
		});

		expect(res).toEqual({
			ok: true,
			requestId: "req-1",
			suggestion: "并标注高优先级风险项。",
			source: "fast",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.modelId).toBe("fast-model");
		expect(calls[0]?.tools).toBeUndefined();
		expect(calls[0]?.maxTokens).toBe(GHOST_COMPLETE_MAX_TOKENS);
	});

	it("falls back to mainModel when fastModel is not configured", async () => {
		const mainBundle = makeFakeBundle("main-model", async (_model, context) => {
			expect(context.tools).toBeUndefined();
			return { text: "and highlight blockers." };
		});

		const completer = new ComposerGhostCompleter({
			getBundles: () => ({ main: mainBundle }),
		});

		const res = await completer.complete({
			requestId: "req-2",
			sessionId: "sec-1",
			prefix: "Please summarize the sprint ",
		});

		expect(res.ok).toBe(true);
		expect(res.source).toBe("main");
		expect(res.suggestion).toBe("and highlight blockers.");
	});

	it("aborts in-flight request when a newer request arrives or cancel() is called", async () => {
		const signals: AbortSignal[] = [];
		const slowBundle = makeFakeBundle("fast-model", async (_model, _context, options) => {
			if (options.signal) signals.push(options.signal);
			return await new Promise((resolve) => {
				const timer = setTimeout(() => resolve({ text: "late response" }), 300);
				options.signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						resolve({ text: "", stopReason: "aborted" });
					},
					{ once: true },
				);
			});
		});

		const completer = new ComposerGhostCompleter({
			getBundles: () => ({ fast: slowBundle }),
		});

		const firstPromise = completer.complete({
			requestId: "req-a",
			sessionId: "sec-1",
			prefix: "Please draft a release note",
		});
		// Wait a tick so first request is in-flight
		await new Promise((r) => setTimeout(r, 10));
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);

		// Cancel explicitly
		completer.cancel("req-a");
		expect(signals[0]?.aborted).toBe(true);

		const firstRes = await firstPromise;
		expect(firstRes.aborted).toBe(true);
		expect(firstRes.suggestion).toBe("");
	});
});

describe("workspace path listing & desktop config persistence", () => {
	it("lists authorized workspace files while excluding .git, node_modules, and sensitive .env files", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ghost-paths-"));
		try {
			fs.mkdirSync(path.join(tmpDir, "docs"), { recursive: true });
			fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
			fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });
			fs.writeFileSync(path.join(tmpDir, "docs", "plan.md"), "# Plan");
			fs.writeFileSync(path.join(tmpDir, "README.md"), "# Readme");
			fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=1");
			fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg", "index.js"), "");
			fs.writeFileSync(path.join(tmpDir, ".git", "HEAD"), "");

			const paths = await listAuthorizedWorkspacePaths([tmpDir], []);
			expect(paths).toContain("docs/plan.md");
			expect(paths).toContain("README.md");
			expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
			expect(paths.some((p) => p.includes(".git"))).toBe(false);
			expect(paths.some((p) => p.includes(".env"))).toBe(false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("persists composerGhostTextEnabled cleanly with default true", () => {
		expect(DEFAULT_DESKTOP_CONFIG.composerGhostTextEnabled).toBe(true);
		const normalizedDefault = normalizeDesktopConfig({});
		expect(normalizedDefault.composerGhostTextEnabled).toBe(true);

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ghost-cfg-"));
		try {
			saveDesktopConfig(tmpDir, normalizeDesktopConfig({ composerGhostTextEnabled: false }));
			const loaded = loadDesktopConfig(tmpDir);
			expect(loaded.composerGhostTextEnabled).toBe(false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
