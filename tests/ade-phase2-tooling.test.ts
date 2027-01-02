import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkerBindingFactory } from "../src/host/secretary-host.ts";
import { applyUpdateChunks } from "../src/tools/apply-patch/text.ts";
import {
	buildMinimalShellEnv,
	createFileCheckpointRestoreTool,
	createFilePatchTool,
	createFileReadTool,
	createFileWriteTool,
	createGitDiffTool,
	createGitLogTool,
	createGitStatusTool,
	createGlobTool,
	createGrepTool,
	createShellTool,
	DEFAULT_MAX_FILE_BYTES,
	FileCheckpointStore,
	isDeniedShellEnvVar,
	isRipgrepAvailable,
	projectToolResult,
	resolveEligibleSubagentTools,
	resolveShellExecutable,
	sha256BufferHex,
	trimIncompleteUtf8Head,
	trimIncompleteUtf8Tail,
} from "../src/tools/index.ts";

const tempDirs: string[] = [];
const tempFiles: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
	return res.content.map((c) => c.text ?? "").join("\n");
}

afterEach(() => {
	while (tempFiles.length > 0) {
		const f = tempFiles.pop()!;
		fs.rmSync(f, { force: true });
	}
	while (tempDirs.length > 0) {
		const d = tempDirs.pop()!;
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("ADE Phase 2 — File Editing Reliability & Ergonomics", () => {
	it("raises DEFAULT_MAX_FILE_BYTES to 2 MiB and formats file_read with line numbers while keeping run_code projection lossless", async () => {
		expect(DEFAULT_MAX_FILE_BYTES).toBe(2 * 1024 * 1024);

		const root = makeTempDir("mb-p2-read-");
		const content = "alpha\nbeta\ngamma\ndelta\n";
		fs.writeFileSync(path.join(root, "sample.ts"), content, "utf8");
		const expectedHash = sha256BufferHex(Buffer.from(content, "utf8"));

		const readTool = createFileReadTool({ allowedRoots: [root], limits: { maxLines: 2 } });
		const res = await readTool.execute("r1", { path: "sample.ts" });
		expect(res.isError).toBeFalsy();
		expect(res.details.lineNumbered).toBe(true);
		expect(res.details.truncated).toBe(true);
		// Single-pass hash must match the full file even when output is truncated at line 2
		expect(res.details.version).toBe(expectedHash);
		expect(textOf(res)).toContain("1| alpha\n2| beta");

		// run_code projection strips `<lineNo>| ` so programmatic scripts receive exact raw lines
		const projected = projectToolResult("file_read", {
			ok: !res.isError,
			isError: Boolean(res.isError),
			text: textOf(res),
			details: res.details as unknown as Record<string, unknown>,
		});
		expect(projected.isError).toBe(false);
		expect((projected.data as { content?: string }).content).toBe("alpha\nbeta");
	});

	it("preserves POSIX permissions (0o755) on file_patch and creates new files with 0o644 on file_write", async () => {
		if (process.platform === "win32") return;
		const root = makeTempDir("mb-p2-mode-");
		const scriptPath = path.join(root, "run.sh");
		fs.writeFileSync(scriptPath, "#!/bin/sh\necho old\n", { encoding: "utf8", mode: 0o755 });
		fs.chmodSync(scriptPath, 0o755);

		const writeTool = createFileWriteTool({ allowedWriteRoots: [root] });
		const wRes = await writeTool.execute("w1", { path: "notes.txt", content: "hello\n" });
		expect(wRes.isError).toBeFalsy();
		const createdMode = fs.statSync(path.join(root, "notes.txt")).mode & 0o777;
		// Respecting umask, owner must have rw- and group/other should not be forced to 0o600
		expect(createdMode & 0o600).toBe(0o600);
		expect(createdMode & 0o044).not.toBe(0);

		const patchTool = createFilePatchTool({ allowedWriteRoots: [root] });
		const patch = ["*** Begin Patch", "*** Update File: run.sh", "-echo old", "+echo new", "*** End Patch"].join(
			"\n",
		);
		const pRes = await patchTool.execute("p1", { path: "run.sh", patch });
		expect(pRes.isError).toBeFalsy();
		expect(fs.readFileSync(scriptPath, "utf8")).toBe("#!/bin/sh\necho new\n");
		expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o755);
	});

	it("supports multi-file Add/Update/Move/Delete patches with expectedVersions and rolls back on mid-batch failure", async () => {
		const root = makeTempDir("mb-p2-multi-");
		fs.writeFileSync(path.join(root, "a.txt"), "line1\noldA\n", "utf8");
		fs.writeFileSync(path.join(root, "b.txt"), "moveMe\n", "utf8");
		fs.writeFileSync(path.join(root, "c.txt"), "deleteMe\n", "utf8");

		const readTool = createFileReadTool({ allowedRoots: [root] });
		const verA = (await readTool.execute("ra", { path: "a.txt" })).details.version!;
		const verB = (await readTool.execute("rb", { path: "b.txt" })).details.version!;

		const patchTool = createFilePatchTool({ allowedWriteRoots: [root] });

		// 1. Mid-batch conflict: adding a file that already exists after updating a.txt should fail validation BEFORE modifying anything
		fs.writeFileSync(path.join(root, "exists.txt"), "keep-me\n", "utf8");
		const conflictPatch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"-oldA",
			"+shouldNotPersist",
			"*** Add File: exists.txt",
			"+boom",
			"*** End Patch",
		].join("\n");
		const conflictRes = await patchTool.execute("p-conflict", { patch: conflictPatch });
		expect(conflictRes.isError).toBe(true);
		expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("line1\noldA\n");
		expect(fs.readFileSync(path.join(root, "exists.txt"), "utf8")).toBe("keep-me\n");

		// 2. Successful multi-file Add + Update + Move + Delete with expectedVersions
		const multiPatch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"-oldA",
			"+newA",
			"*** Update File: b.txt",
			"*** Move to: sub/b-moved.txt",
			"-moveMe",
			"+movedNow",
			"*** Delete File: c.txt",
			"*** Add File: sub/d-added.txt",
			"+addedLine",
			"*** End Patch",
		].join("\n");
		const okRes = await patchTool.execute("p-multi", {
			patch: multiPatch,
			expectedVersions: { "a.txt": verA, "b.txt": verB },
		});
		expect(okRes.isError).toBeFalsy();
		expect(okRes.details.operations).toHaveLength(4);
		expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("line1\nnewA\n");
		expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);
		expect(fs.readFileSync(path.join(root, "sub/b-moved.txt"), "utf8")).toBe("movedNow\n");
		expect(fs.existsSync(path.join(root, "c.txt"))).toBe(false);
		expect(fs.readFileSync(path.join(root, "sub/d-added.txt"), "utf8")).toBe("addedLine\n");

		// 3. Real mid-apply failure (second op fails during commit phase after first op was written) rolls back cleanly
		const roDir = path.join(root, "locked");
		fs.mkdirSync(roDir, { recursive: true });
		fs.chmodSync(roDir, 0o555);
		try {
			const midFailPatch = [
				"*** Begin Patch",
				"*** Update File: a.txt",
				"-newA",
				"+midApplyWrite",
				"*** Add File: locked/cant-create.txt",
				"+blocked",
				"*** End Patch",
			].join("\n");
			const midFailRes = await patchTool.execute("p-mid-fail", { patch: midFailPatch });
			expect(midFailRes.isError).toBe(true);
			expect(midFailRes.details.code).toBe("WRITE_ERROR");
			expect(midFailRes.details.rolledBack).toBe(true);
			expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("line1\nnewA\n");
		} finally {
			fs.chmodSync(roDir, 0o755);
		}
	});

	it("records pre-edit checkpoints and restores both file_write and multi-file file_patch via file_checkpoint_restore", async () => {
		const root = makeTempDir("mb-p2-ckpt-");
		fs.writeFileSync(path.join(root, "keep.txt"), "v1\n", "utf8");
		fs.writeFileSync(path.join(root, "drop.txt"), "bye\n", "utf8");

		const checkpointStore = new FileCheckpointStore();
		const writeTool = createFileWriteTool({ allowedWriteRoots: [root], checkpointStore });
		const patchTool = createFilePatchTool({ allowedWriteRoots: [root], checkpointStore });
		const restoreTool = createFileCheckpointRestoreTool({ allowedWriteRoots: [root], checkpointStore });

		const wRes = await writeTool.execute("w1", { path: "fresh.txt", content: "new\n" });
		expect(wRes.isError).toBeFalsy();
		expect(wRes.details.checkpointId).toBeTruthy();

		const pRes = await patchTool.execute("p1", {
			patch: [
				"*** Begin Patch",
				"*** Update File: keep.txt",
				"-v1",
				"+v2",
				"*** Delete File: drop.txt",
				"*** Add File: extra.txt",
				"+extra",
				"*** End Patch",
			].join("\n"),
		});
		expect(pRes.isError).toBeFalsy();
		const patchCkpt = pRes.details.checkpointId!;
		expect(patchCkpt).toBeTruthy();
		expect(fs.readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("v2\n");
		expect(fs.existsSync(path.join(root, "drop.txt"))).toBe(false);
		expect(fs.existsSync(path.join(root, "extra.txt"))).toBe(true);

		// Restore multi-file patch checkpoint
		const rPatch = await restoreTool.execute("rst1", { checkpointId: patchCkpt });
		expect(rPatch.isError).toBeFalsy();
		expect(fs.readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("v1\n");
		expect(fs.readFileSync(path.join(root, "drop.txt"), "utf8")).toBe("bye\n");
		expect(fs.existsSync(path.join(root, "extra.txt"))).toBe(false);

		// Restore file_write checkpoint (removes newly created file)
		const rWrite = await restoreTool.execute("rst2", { checkpointId: wRes.details.checkpointId! });
		expect(rWrite.isError).toBeFalsy();
		expect(fs.existsSync(path.join(root, "fresh.txt"))).toBe(false);
	});

	it("allows explicit *** End of File chunks in applyUpdateChunks to add or remove trailing newline", () => {
		// Remove trailing newline via explicit EOF chunk
		const removed = applyUpdateChunks(Buffer.from("a\nb\n", "utf8"), "eof.txt", [
			{
				changeContext: undefined,
				oldLines: ["b", ""],
				newLines: ["b"],
				contextLineIndices: [],
				endOfFile: true,
			},
		]);
		expect(removed.buffer.toString("utf8")).toBe("a\nb");
		expect(removed.meta.hasTrailingNewline).toBe(false);

		// Add trailing newline via explicit EOF chunk
		const added = applyUpdateChunks(Buffer.from("a\nb", "utf8"), "eof.txt", [
			{
				changeContext: undefined,
				oldLines: ["b"],
				newLines: ["b", ""],
				contextLineIndices: [],
				endOfFile: true,
			},
		]);
		expect(added.buffer.toString("utf8")).toBe("a\nb\n");
		expect(added.meta.hasTrailingNewline).toBe(true);
	});
});

describe("ADE Phase 2 — Fast .gitignore-Aware Navigation (rg + JS fallback)", () => {
	for (const useRipgrep of isRipgrepAvailable() ? [true, false] : [false]) {
		it(`respects .gitignore, skips build dirs, and supports multiline grep (useRipgrep=${useRipgrep})`, async () => {
			const root = makeTempDir(`mb-p2-search-${useRipgrep ? "rg" : "js"}-`);
			fs.writeFileSync(path.join(root, ".gitignore"), "ignored.log\nsecret_build/\n", "utf8");
			fs.writeFileSync(path.join(root, "ignored.log"), "NEEDLE in ignored\n", "utf8");
			fs.mkdirSync(path.join(root, "secret_build"), { recursive: true });
			fs.writeFileSync(path.join(root, "secret_build", "gen.ts"), "NEEDLE in ignored dir\n", "utf8");
			fs.mkdirSync(path.join(root, "target"), { recursive: true });
			fs.writeFileSync(path.join(root, "target", "artifact.rs"), "NEEDLE in target\n", "utf8");
			fs.mkdirSync(path.join(root, "src"), { recursive: true });
			fs.writeFileSync(
				path.join(root, "src", "app.ts"),
				"export function greet() {\n  return 'NEEDLE_OK';\n}\n",
				"utf8",
			);

			const globTool = createGlobTool({ readRoots: [root], useRipgrep });
			const globRes = await globTool.execute("gl1", { pattern: "**/*" });
			expect(globRes.isError).toBeFalsy();
			const globText = textOf(globRes);
			expect(globText).toContain("src/app.ts");
			expect(globText).not.toContain("ignored.log");
			expect(globText).not.toContain("secret_build");
			expect(globText).not.toContain("target/artifact.rs");

			const grepTool = createGrepTool({ readRoots: [root], useRipgrep });
			const g1 = await grepTool.execute("gr1", { pattern: "NEEDLE" });
			expect(g1.isError).toBeFalsy();
			expect(g1.details.matchesReturned).toBe(1);
			expect(textOf(g1)).toContain("NEEDLE_OK");
			expect(textOf(g1)).not.toContain("ignored");
			expect(textOf(g1)).not.toContain("artifact.rs");

			const gMulti = await grepTool.execute("gr2", {
				pattern: "greet\\(\\) \\{\\n\\s+return 'NEEDLE_OK'",
				regex: true,
				multiline: true,
			});
			expect(gMulti.isError).toBeFalsy();
			expect(gMulti.details.matchesReturned).toBe(1);
		});
	}
});

describe("ADE Phase 2 — Terminal / Shell Execution Hardening", () => {
	it("retains head+tail on large output, spills full log to temp file, and preserves UTF-8 boundaries", async () => {
		// Direct UTF-8 head/tail boundary trim tests with 4-byte emoji (🚀 = F0 9F 9A 80)
		const emoji = Buffer.from("🚀ok", "utf8");
		expect(trimIncompleteUtf8Head(emoji.subarray(1)).toString("utf8")).toBe("ok");
		expect(trimIncompleteUtf8Tail(Buffer.concat([Buffer.from("hi"), emoji.subarray(0, 2)])).toString("utf8")).toBe(
			"hi",
		);

		const root = makeTempDir("mb-p2-shell-spill-");
		const shellTool = createShellTool({
			allowedRoots: [root],
			isEnabled: () => true,
			maxOutputBytes: 1024,
		});
		const cmd = `${JSON.stringify(process.execPath)} -e "console.log('HEAD_SENTINEL'); for (let i = 0; i < 400; i++) console.log('middle-line-' + i + '-' + 'x'.repeat(20)); console.log('TAIL_SENTINEL');"`;
		const res = await shellTool.execute("sh-spill", { command: cmd });
		expect(res.isError).toBeFalsy();
		expect(res.details.stdoutTruncated).toBe(true);
		expect(res.details.stdoutSpillPath).toBeTruthy();
		if (res.details.stdoutSpillPath) tempFiles.push(res.details.stdoutSpillPath);

		const output = textOf(res);
		expect(output).toContain("HEAD_SENTINEL");
		expect(output).toContain("TAIL_SENTINEL");
		expect(output).toContain("full output saved to");

		const spilled = fs.readFileSync(res.details.stdoutSpillPath!, "utf8");
		expect(spilled).toContain("HEAD_SENTINEL");
		expect(spilled).toContain("middle-line-200-");
		expect(spilled).toContain("TAIL_SENTINEL");
	});

	it("uses secret-denylist env inheritance preserving dev toolchain vars while stripping secrets and injection vars", () => {
		const env = buildMinimalShellEnv(
			{
				PATH: "/usr/bin:/bin",
				HOME: "/home/dev",
				SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
				CARGO_HOME: "/home/dev/.cargo",
				RUSTUP_HOME: "/home/dev/.rustup",
				GOPATH: "/home/dev/go",
				VIRTUAL_ENV: "/home/dev/.venv",
				XDG_CONFIG_HOME: "/home/dev/.config",
				OPENAI_API_KEY: "sk-secret",
				AWS_SECRET_ACCESS_KEY: "aws-secret",
				TELEGRAM_BOT_TOKEN: "tg-secret",
				GITHUB_TOKEN: "ghp_secret",
				DATABASE_URL: "postgres://user:pass@host/db",
				NODE_OPTIONS: "--require /evil.js",
				ELECTRON_RUN_AS_NODE: "1",
				LD_PRELOAD: "/evil.so",
			},
			"linux",
		);
		expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
		expect(env.CARGO_HOME).toBe("/home/dev/.cargo");
		expect(env.RUSTUP_HOME).toBe("/home/dev/.rustup");
		expect(env.GOPATH).toBe("/home/dev/go");
		expect(env.VIRTUAL_ENV).toBe("/home/dev/.venv");
		expect(env.XDG_CONFIG_HOME).toBe("/home/dev/.config");

		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
		expect(env.GITHUB_TOKEN).toBeUndefined();
		expect(env.DATABASE_URL).toBeUndefined();
		expect(env.NODE_OPTIONS).toBeUndefined();
		expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
		expect(env.LD_PRELOAD).toBeUndefined();
		expect(isDeniedShellEnvVar("ANTHROPIC_API_KEY")).toBe(true);
		expect(isDeniedShellEnvVar("CARGO_HOME")).toBe(false);
	});

	it("prefers pwsh.exe over powershell.exe on Windows when available", () => {
		const fakeDir = makeTempDir("mb-p2-win-pwsh-");
		const fakePwsh = path.join(fakeDir, "pwsh.exe");
		fs.writeFileSync(fakePwsh, "", "utf8");
		const resolved = resolveShellExecutable("win32", { PATH: fakeDir, PATHEXT: ".EXE" });
		expect(resolved.kind).toBe("powershell");
		expect(resolved.executable.toLowerCase()).toContain("pwsh.exe");
	});

	it("does not hang until timeout when a command spawns a detached child inheriting stdio pipes", async () => {
		if (process.platform === "win32") return;
		const root = makeTempDir("mb-p2-daemon-");
		const shellTool = createShellTool({
			allowedRoots: [root],
			isEnabled: () => true,
			defaultTimeoutMs: 15_000,
			exitGraceMs: 250,
		});
		const started = Date.now();
		// Parent prints done and exits immediately while detached child sleeps holding stdout open
		const cmd = `echo PARENT_DONE; (${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 10000)" &); exit 0`;
		const res = await shellTool.execute("sh-daemon", { command: cmd });
		const elapsed = Date.now() - started;
		expect(res.isError).toBeFalsy();
		expect(res.details.exitCode).toBe(0);
		expect(textOf(res)).toContain("PARENT_DONE");
		expect(elapsed).toBeLessThan(5_000);
	});
});

describe("ADE Phase 2 — First-Class Read-Only Git Tools & Worker Isolation", () => {
	it("runs git_status, git_diff, and git_log in a real git repo with flag-injection guards, redaction, and root scoping", async () => {
		const root = makeTempDir("mb-p2-git-");
		const outside = makeTempDir("mb-p2-git-out-");
		const git = (args: string[]) =>
			execFileSync("git", args, {
				cwd: root,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Dev",
					GIT_AUTHOR_EMAIL: "dev@example.com",
					GIT_COMMITTER_NAME: "Dev",
					GIT_COMMITTER_EMAIL: "dev@example.com",
				},
				encoding: "utf8",
			});

		git(["init", "-b", "main"]);
		fs.writeFileSync(path.join(root, "app.ts"), "export const v = 1;\n", "utf8");
		git(["add", "app.ts"]);
		git(["commit", "-m", "init app"]);

		// Create staged change, unstaged change, and untracked file
		fs.writeFileSync(path.join(root, "staged.ts"), "export const s = 'SECRET_TOKEN_999';\n", "utf8");
		git(["add", "staged.ts"]);
		fs.writeFileSync(path.join(root, "app.ts"), "export const v = 2;\n", "utf8");
		fs.writeFileSync(path.join(root, "untracked.txt"), "hello\n", "utf8");

		const redactText = (t: string) => t.replace(/SECRET_TOKEN_999/g, "[REDACTED]");
		const statusTool = createGitStatusTool({ allowedRoots: [root], redactText });
		const diffTool = createGitDiffTool({ allowedRoots: [root], redactText });
		const logTool = createGitLogTool({ allowedRoots: [root], redactText });

		const stRes = await statusTool.execute("gs1", {});
		expect(stRes.isError).toBeFalsy();
		expect(stRes.details.branch).toBe("main");
		expect(stRes.details.clean).toBe(false);
		expect(stRes.details.staged.some((s) => s.includes("staged.ts"))).toBe(true);
		expect(stRes.details.unstaged.some((s) => s.includes("app.ts"))).toBe(true);
		expect(stRes.details.untracked).toContain("untracked.txt");

		// Unstaged diff
		const dUnstaged = await diffTool.execute("gd1", { file: "app.ts" });
		expect(dUnstaged.isError).toBeFalsy();
		expect(textOf(dUnstaged)).toContain("-export const v = 1;");
		expect(textOf(dUnstaged)).toContain("+export const v = 2;");

		// Staged diff with secret redaction
		const dStaged = await diffTool.execute("gd2", { staged: true });
		expect(dStaged.isError).toBeFalsy();
		expect(textOf(dStaged)).toContain("[REDACTED]");
		expect(textOf(dStaged)).not.toContain("SECRET_TOKEN_999");

		// Flag-injection rejection
		const dBadRef = await diffTool.execute("gd-bad", { ref: "--output=/tmp/pwn" });
		expect(dBadRef.isError).toBe(true);
		expect(dBadRef.details.errorCode).toBe("GIT_INVALID_ARG");

		// Git log
		const lRes = await logTool.execute("gl1", { limit: 5, stat: true });
		expect(lRes.isError).toBeFalsy();
		expect(lRes.details.commits).toHaveLength(1);
		expect(lRes.details.commits[0].subject).toBe("init app");
		expect(textOf(lRes)).toContain("app.ts");

		// Outside root rejected
		const stOut = await statusTool.execute("gs-out", { path: outside });
		expect(stOut.isError).toBe(true);
		expect(stOut.details.errorCode).toBe("CWD_OUTSIDE_ALLOWED_ROOTS");

		// Non-git directory returns NOT_A_GIT_REPO
		const nonGit = makeTempDir("mb-p2-nongit-");
		const nonGitStatus = createGitStatusTool({ allowedRoots: [nonGit] });
		const ngRes = await nonGitStatus.execute("gs-ng", {});
		expect(ngRes.isError).toBe(true);
		expect(ngRes.details.errorCode).toBe("NOT_A_GIT_REPO");
	});

	it("wires git_status/git_diff/git_log + file_checkpoint_restore onto Workers and exposes read-only git tools to subagents", () => {
		const root = makeTempDir("mb-p2-wire-");
		const bindingFactory = createWorkerBindingFactory({
			allowDirs: [],
			allowWriteDirs: [root],
			enableCalculate: false,
			enableWeb: false,
			allowDomains: [],
			skillCatalog: [],
			model: {
				id: "test-model",
				name: "test-model",
				api: "openai-responses",
				provider: "custom",
				baseUrl: "http://127.0.0.1:1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			},
			authSource: "test",
			maxTurns: 4,
			maxToolCalls: 8,
		});
		const binding = bindingFactory();
		const specs = (binding.tools ?? []).map((entry) =>
			typeof entry === "object" && entry !== null && "tool" in entry ? entry : { tool: entry },
		);
		const names = specs.map((s) => s.tool.name);
		expect(names).toContain("git_status");
		expect(names).toContain("git_diff");
		expect(names).toContain("git_log");
		expect(names).toContain("file_checkpoint_restore");

		const subagentEligible = resolveEligibleSubagentTools(specs);
		expect(subagentEligible.has("git_status")).toBe(true);
		expect(subagentEligible.has("git_diff")).toBe(true);
		expect(subagentEligible.has("git_log")).toBe(true);
		expect(subagentEligible.has("file_checkpoint_restore")).toBe(false);
	});
});
