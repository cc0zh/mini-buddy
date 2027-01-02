import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_DESKTOP_CONFIG,
	decryptApiKey,
	encryptApiKey,
	getConfigPath,
	loadDesktopConfig,
	type SecretStorageAdapter,
	saveDesktopConfig,
	toConfigView,
	UNAVAILABLE_SECRET_STORAGE,
} from "../src/desktop/main/config.ts";
import {
	addDraftSlotAttachments,
	clearDraftSlotIfMatching,
	getDraftSlot,
	getProtectedDraftSessionIds,
	removeDraftSlotAttachment,
	resetDraftStore,
	setDraftSlotText,
	subscribeDraftSlot,
} from "../src/desktop/renderer/app/draftStore.ts";
import {
	GIT_QUICK_PROMPT,
	matchAtFileCandidates,
	matchSlashCommands,
	SLASH_COMMANDS,
	stepPromptHistory,
} from "../src/desktop/renderer/features/chat/slashCommands.ts";
import { DiffView } from "../src/desktop/renderer/ui/DiffView.tsx";
import { splitStreamingMarkdownBlocks } from "../src/desktop/renderer/ui/SafeMarkdown.tsx";
import { tokenizeCodeLine } from "../src/desktop/renderer/ui/syntaxHighlight.tsx";
import type { DiffLine } from "../src/desktop/shared/contracts.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeMockSecretStorage(available = true): SecretStorageAdapter {
	const prefix = "ENC::";
	return {
		isEncryptionAvailable: () => available,
		encryptString: (plaintext: string) => Buffer.from(`${prefix}${plaintext}`, "utf8"),
		decryptString: (ciphertext: Buffer) => {
			const raw = ciphertext.toString("utf8");
			if (!raw.startsWith(prefix)) throw new Error("corrupt ciphertext");
			return raw.slice(prefix.length);
		},
	};
}

afterEach(() => {
	resetDraftStore();
	vi.unstubAllGlobals();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		}
	}
});

describe("Wave 3B: slashCommands.ts & @file basename ranking", () => {
	it("includes /git command and GIT_QUICK_PROMPT", () => {
		const all = matchSlashCommands("/");
		expect(all.length).toBe(SLASH_COMMANDS.length);
		const gitMatches = matchSlashCommands("/git");
		expect(gitMatches.map((c) => c.id)).toEqual(["git"]);
		expect(GIT_QUICK_PROMPT).toContain("git status");
		expect(GIT_QUICK_PROMPT).toContain("git diff");
	});

	it("ranks @file matches: exact basename > basename prefix > basename substring > path substring > fuzzy path", () => {
		const workspacePaths = [
			"src/a/p/p/fuzzy-match.ts", // fuzzy subsequence for "app.ts"
			"src/app.ts-backup/readme.md", // path substring for "app.ts"
			"src/features/my-app.ts", // basename substring for "app.ts"
			"src/renderer/app.tsx", // basename prefix for "app.ts"
			"src/renderer/app.ts", // exact basename for "app.ts"
		];
		const res = matchAtFileCandidates("@app.ts", 7, [], workspacePaths, 10);
		expect(res).not.toBeNull();
		expect(res?.items).toEqual([
			"src/renderer/app.ts",
			"src/renderer/app.tsx",
			"src/features/my-app.ts",
			"src/app.ts-backup/readme.md",
			"src/a/p/p/fuzzy-match.ts",
		]);
	});

	it("steps prompt history up and down and restores saved draft", () => {
		const history = ["latest prompt", "older prompt"];
		const step1 = stepPromptHistory({ index: -1, savedDraft: "" }, "up", history, "wip");
		expect(step1).toEqual({ nextDraft: "latest prompt", nextIndex: 0, nextSavedDraft: "wip" });
		const step2 = stepPromptHistory({ index: 0, savedDraft: "wip" }, "up", history, "latest prompt");
		expect(step2).toEqual({ nextDraft: "older prompt", nextIndex: 1, nextSavedDraft: "wip" });
		const step3 = stepPromptHistory({ index: 1, savedDraft: "wip" }, "down", history, "older prompt");
		expect(step3).toEqual({ nextDraft: "latest prompt", nextIndex: 0, nextSavedDraft: "wip" });
		const step4 = stepPromptHistory({ index: 0, savedDraft: "wip" }, "down", history, "latest prompt");
		expect(step4).toEqual({ nextDraft: "wip", nextIndex: -1, nextSavedDraft: "" });
	});
});

describe("Wave 3B: draftStore per-slot isolation", () => {
	it("only notifies subscribers of the mutated slotKey", () => {
		const listenerA = vi.fn();
		const listenerB = vi.fn();
		const unsubA = subscribeDraftSlot("sess-1|main", listenerA);
		const unsubB = subscribeDraftSlot("sess-2|main", listenerB);

		setDraftSlotText("sess-1|main", "hello");
		expect(listenerA).toHaveBeenCalledTimes(1);
		expect(listenerB).toHaveBeenCalledTimes(0);
		expect(getDraftSlot("sess-1|main").text).toBe("hello");
		expect(getDraftSlot("sess-2|main").text).toBe("");

		addDraftSlotAttachments("sess-2|main", [
			{ fullPath: "/repo/a.ts", displayPath: "a.ts", rootLabel: "repo", bytes: 42 },
		]);
		expect(listenerA).toHaveBeenCalledTimes(1);
		expect(listenerB).toHaveBeenCalledTimes(1);
		expect(getProtectedDraftSessionIds().sort()).toEqual(["sess-1", "sess-2"]);

		removeDraftSlotAttachment("sess-2|main", "/repo/a.ts");
		expect(getProtectedDraftSessionIds()).toEqual(["sess-1"]);

		expect(clearDraftSlotIfMatching("sess-1|main", "other")).toBe(false);
		expect(clearDraftSlotIfMatching("sess-1|main", "hello")).toBe(true);
		expect(getDraftSlot("sess-1|main").text).toBe("");
		expect(getProtectedDraftSessionIds()).toEqual([]);

		unsubA();
		unsubB();
	});
});

describe("Wave 3B: syntaxHighlight non-C-style // fix", () => {
	it("does NOT tokenize Python floor division // or YAML/Bash URLs https:// as comments", () => {
		const pyTokens = tokenizeCodeLine("pages = total // page_size", "python");
		expect(pyTokens.some((t) => t.kind === "comment")).toBe(false);
		expect(pyTokens.map((t) => t.text).join("")).toBe("pages = total // page_size");

		const yamlTokens = tokenizeCodeLine("url: https://example.com/api", "yaml");
		expect(yamlTokens.some((t) => t.kind === "comment")).toBe(false);

		const bashTokens = tokenizeCodeLine("curl https://example.com/health # check", "bash");
		const bashComments = bashTokens.filter((t) => t.kind === "comment");
		expect(bashComments).toHaveLength(1);
		expect(bashComments[0]?.text).toBe("# check");
	});

	it("still tokenizes // comments in C-style languages (ts, js, go, rust)", () => {
		for (const lang of ["ts", "js", "go", "rust"]) {
			const tokens = tokenizeCodeLine("const x = 1 // trailing comment", lang);
			const comments = tokens.filter((t) => t.kind === "comment");
			expect(comments, `expected comment token for ${lang}`).toHaveLength(1);
			expect(comments[0]?.text).toBe("// trailing comment");
		}
	});
});

describe("Wave 3B: SafeMarkdown streaming block splitter", () => {
	it("splits completed paragraphs into stable blocks while keeping fenced code blocks intact", () => {
		const md = [
			"First paragraph.",
			"",
			"```ts",
			"const a = 1;",
			"",
			"const b = 2;",
			"```",
			"",
			"Streaming tail",
		].join("\n");
		const { stable, active } = splitStreamingMarkdownBlocks(md);
		expect(stable).toEqual(["First paragraph.", "```ts\nconst a = 1;\n\nconst b = 2;\n```"]);
		expect(active).toBe("Streaming tail");
	});
});

describe("Wave 3B: DiffView gutter width & localStorage preference restoration", () => {
	it("renders min-w-[3.5ch] gutters and reads stored split/wrap preferences from localStorage", () => {
		const storage = new Map<string, string>([
			["mini-buddy:diff-view-mode", "split"],
			["mini-buddy:diff-wrap", "true"],
		]);
		vi.stubGlobal("window", {
			localStorage: {
				getItem: (k: string) => storage.get(k) ?? null,
				setItem: (k: string, v: string) => storage.set(k, v),
				removeItem: (k: string) => storage.delete(k),
			},
		});

		const lines: DiffLine[] = [
			{ type: "hunk", text: "@@ -100,2 +100,2 @@" },
			{ type: "del", text: "const oldVal = 1;", oldLine: 100 },
			{ type: "add", text: "const newVal = 2;", newLine: 100 },
		];
		const html = renderToStaticMarkup(<DiffView lines={lines} filePath="src/example.ts" />);
		expect(html).toContain('data-diff-mode="split"');
		expect(html).toContain('data-diff-wrap="true"');
		expect(html).toContain("min-w-[3.5ch]");
	});
});

describe("Wave 3B: safeStorage config encryption & serialization", () => {
	it("encrypts API key via safeStorage, never writes plaintext to disk, and strips encryptedApiKey in toConfigView", () => {
		const userDataDir = makeTempDir("mb-cfg-safe-");
		const storage = makeMockSecretStorage(true);
		const secretKey = "sk-live-super-secret-987654321";

		const enc = encryptApiKey(secretKey, storage);
		expect(enc.ok).toBe(true);
		if (!enc.ok) return;

		const config = {
			...DEFAULT_DESKTOP_CONFIG,
			baseUrl: "https://api.openai.com/v1",
			modelId: "gpt-4o",
			authMode: "stored" as const,
			encryptedApiKey: enc.encrypted,
		};
		saveDesktopConfig(userDataDir, config);

		const rawOnDisk = fs.readFileSync(getConfigPath(userDataDir), "utf8");
		expect(rawOnDisk).not.toContain(secretKey);
		expect(rawOnDisk).toContain(enc.encrypted);

		const reloaded = loadDesktopConfig(userDataDir);
		expect(reloaded.authMode).toBe("stored");
		expect(reloaded.encryptedApiKey).toBe(enc.encrypted);

		const dec = decryptApiKey(reloaded.encryptedApiKey, storage);
		expect(dec).toEqual({ ok: true, apiKey: secretKey });

		const view = toConfigView(reloaded, path.join(userDataDir, "db.sqlite"), undefined, storage);
		expect(view.configured).toBe(true);
		expect(view.hasStoredApiKey).toBe(true);
		expect(view.safeStorageAvailable).toBe(true);
		expect("encryptedApiKey" in view).toBe(false);
		expect(JSON.stringify(view)).not.toContain(secretKey);
		expect(JSON.stringify(view)).not.toContain(enc.encrypted);
	});

	it("fails cleanly when safeStorage is unavailable", () => {
		const enc = encryptApiKey("sk-test", UNAVAILABLE_SECRET_STORAGE);
		expect(enc.ok).toBe(false);
		const dec = decryptApiKey(Buffer.from("anything").toString("base64"), UNAVAILABLE_SECRET_STORAGE);
		expect(dec.ok).toBe(false);
	});
});
