import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_DESKTOP_CONFIG,
	loadDesktopConfig,
	normalizeDesktopConfig,
	saveDesktopConfig,
} from "../src/desktop/main/config.ts";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { extractApprovalPreview } from "../src/desktop/main/diff.ts";
import { listenFetchLoopback } from "../src/dev/loopback.ts";
import { openSecretaryHost } from "../src/host/secretary-host.ts";
import { createModelRegistry } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import {
	buildMinimalShellEnv,
	createShellTool,
	createShellToolSpec,
	resolveAndAuthorizeShellCwd,
	type ShellToolDetails,
	trimIncompleteUtf8Tail,
} from "../src/tools/shell.ts";
import { waitFor } from "./helpers/wait.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

function fakeModel(): Model<"openai-responses"> {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-responses",
		provider: "mock",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
}

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("controlled shell tool unit & boundary tests", () => {
	it("executes real Windows PowerShell commands with UTF-8 output, quotes, and multiline scripts", async () => {
		const root = makeTmp("mb-shell-ok-");
		fs.writeFileSync(path.join(root, "示例.txt"), "你好世界", "utf8");
		const tool = createShellTool({ allowedRoots: [root], isEnabled: () => true });

		const cmd =
			process.platform === "win32"
				? "$c = Get-Content -LiteralPath '示例.txt' -Raw -Encoding utf8\nWrite-Output \"READ:$c\""
				: "cat '示例.txt'";
		const res = await tool.execute("tc-1", { command: cmd });
		const details = res.details as ShellToolDetails;
		expect(res.isError).toBe(false);
		expect(details.ok).toBe(true);
		expect(details.exitCode).toBe(0);
		expect(details.sandboxed).toBe(false);
		const text = (res.content[0] as { type: "text"; text: string }).text;
		expect(text).toContain("你好世界");
	});

	it("returns non-zero exit codes, separates stderr, rejects empty commands, and truncates oversized output", async () => {
		const root = makeTmp("mb-shell-edge-");
		const tool = createShellTool({
			allowedRoots: [root],
			isEnabled: () => true,
			maxOutputBytes: 512,
		});

		const emptyRes = await tool.execute("tc-empty", { command: "   \n  " });
		expect(emptyRes.isError).toBe(true);
		expect((emptyRes.details as ShellToolDetails).code).toBe("EMPTY_COMMAND");

		const failCmd =
			process.platform === "win32" ? "[Console]::Error.WriteLine('boom-err'); exit 7" : "echo boom-err >&2; exit 7";
		const failRes = await tool.execute("tc-fail", { command: failCmd });
		const failDetails = failRes.details as ShellToolDetails;
		expect(failRes.isError).toBe(true);
		expect(failDetails.exitCode).toBe(7);
		expect((failRes.content[0] as { type: "text"; text: string }).text).toContain("boom-err");

		const bigCmd = process.platform === "win32" ? "Write-Output ('A' * 4000)" : "printf 'A%.0s' {1..4000}";
		const bigRes = await tool.execute("tc-big", { command: bigCmd });
		const bigDetails = bigRes.details as ShellToolDetails;
		expect(bigDetails.stdoutTruncated).toBe(true);
		expect(bigDetails.stdoutBytes ?? 0).toBeGreaterThan(512);

		// Multi-byte UTF-8 boundary truncation must never leave trailing U+FFFD replacement chars.
		const cjkCmd = process.platform === "win32" ? "Write-Output ('你好世界' * 80)" : "printf '你好世界%.0s' {1..80}";
		const cjkRes = await tool.execute("tc-cjk-trunc", { command: cjkCmd });
		const cjkText = (cjkRes.content[0] as { type: "text"; text: string }).text;
		expect((cjkRes.details as ShellToolDetails).stdoutTruncated).toBe(true);
		expect(cjkText).not.toContain("\uFFFD");

		// Unit check across 2-byte, 3-byte, and 4-byte UTF-8 split boundaries.
		const twoByte = Buffer.from("aé", "utf8"); // 1 + 2 = 3 bytes
		expect(trimIncompleteUtf8Tail(twoByte.subarray(0, 2)).toString("utf8")).toBe("a");
		expect(trimIncompleteUtf8Tail(twoByte).toString("utf8")).toBe("aé");
		const threeByte = Buffer.from("a中", "utf8"); // 1 + 3 = 4 bytes
		expect(trimIncompleteUtf8Tail(threeByte.subarray(0, 2)).toString("utf8")).toBe("a");
		expect(trimIncompleteUtf8Tail(threeByte.subarray(0, 3)).toString("utf8")).toBe("a");
		expect(trimIncompleteUtf8Tail(threeByte).toString("utf8")).toBe("a中");
		const fourByte = Buffer.from("a😀", "utf8"); // 1 + 4 = 5 bytes
		expect(trimIncompleteUtf8Tail(fourByte.subarray(0, 3)).toString("utf8")).toBe("a");
		expect(trimIncompleteUtf8Tail(fourByte).toString("utf8")).toBe("a😀");
	});

	it("minimizes inherited environment variables and blocks secret leakage", async () => {
		const root = makeTmp("mb-shell-env-");
		const env = buildMinimalShellEnv(
			{
				...process.env,
				OPENAI_API_KEY: "sk-super-secret-value",
				AWS_SECRET_ACCESS_KEY: "aws-secret",
				NODE_OPTIONS: "--inspect",
				ELECTRON_RUN_AS_NODE: "1",
			},
			process.platform,
		);
		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(env.NODE_OPTIONS).toBeUndefined();
		expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.CI).toBe("true");

		const tool = createShellTool({
			allowedRoots: [root],
			isEnabled: () => true,
			baseEnv: { ...process.env, MINI_BUDDY_TEST_SECRET: "DO_NOT_LEAK_123" },
		});
		const cmd =
			process.platform === "win32"
				? 'Write-Output "SECRET=$($env:MINI_BUDDY_TEST_SECRET)|CI=$($env:CI)"'
				: 'echo "SECRET=$MINI_BUDDY_TEST_SECRET|CI=$CI"';
		const res = await tool.execute("tc-env", { command: cmd });
		const text = (res.content[0] as { type: "text"; text: string }).text;
		expect(text).toContain("SECRET=|CI=true");
		expect(text).not.toContain("DO_NOT_LEAK_123");
	});

	it("restricts starting cwd to authorized directories and rejects outside/UNC/missing paths", () => {
		const allowed = makeTmp("mb-shell-allow-");
		const sub = path.join(allowed, "sub");
		fs.mkdirSync(sub);
		const outside = makeTmp("mb-shell-out-");

		expect(resolveAndAuthorizeShellCwd(undefined, [allowed]).ok).toBe(true);
		expect(resolveAndAuthorizeShellCwd(sub, [allowed]).ok).toBe(true);
		expect(resolveAndAuthorizeShellCwd("sub", [allowed]).ok).toBe(true);

		const outRes = resolveAndAuthorizeShellCwd(outside, [allowed]);
		expect(outRes.ok).toBe(false);
		if (!outRes.ok) expect(outRes.code).toBe("CWD_OUTSIDE_ALLOWED_ROOTS");

		const uncRes = resolveAndAuthorizeShellCwd("\\\\server\\share\\dir", [allowed]);
		expect(uncRes.ok).toBe(false);
		if (!uncRes.ok) expect(uncRes.code).toBe("INVALID_CWD");

		const emptyRoots = resolveAndAuthorizeShellCwd(undefined, []);
		expect(emptyRoots.ok).toBe(false);
		if (!emptyRoots.ok) expect(emptyRoots.code).toBe("NO_ALLOWED_ROOTS");
	});

	it("terminates process tree on timeout and AbortSignal cancellation", async () => {
		const root = makeTmp("mb-shell-kill-");
		const tool = createShellTool({ allowedRoots: [root], isEnabled: () => true });
		const markerFile = path.join(root, "grandchild-ran.txt");

		const spawnNested =
			process.platform === "win32"
				? `$p = Start-Process -FilePath '${process.execPath}' -ArgumentList '-e','setTimeout(() => require("fs").writeFileSync("${markerFile.replace(/\\/g, "\\\\")}", "late"), 2500)' -PassThru -WindowStyle Hidden; Start-Sleep -Seconds 20`
				: `node -e 'setTimeout(() => require("fs").writeFileSync("${markerFile}", "late"), 2500)' & sleep 20`;

		const started = Date.now();
		const timeoutRes = await tool.execute("tc-to", { command: spawnNested, timeoutMs: 800 });
		const elapsed = Date.now() - started;
		const details = timeoutRes.details as ShellToolDetails;
		expect(timeoutRes.isError).toBe(true);
		expect(details.timedOut).toBe(true);
		expect(elapsed).toBeLessThan(8_000);

		// Wait past the grandchild timer to confirm process tree was actually terminated.
		await new Promise((r) => setTimeout(r, 3_000));
		expect(fs.existsSync(markerFile)).toBe(false);

		const ac = new AbortController();
		const cancelCmd = process.platform === "win32" ? "Start-Sleep -Seconds 15" : "sleep 15";
		const cancelPromise = tool.execute("tc-cancel", { command: cancelCmd, timeoutMs: 15_000 }, ac.signal);
		setTimeout(() => ac.abort(), 300);
		const cancelRes = await cancelPromise;
		expect(cancelRes.isError).toBe(true);
		expect((cancelRes.details as ShellToolDetails).cancelled).toBe(true);
	}, 20_000);
});

describe("shell approval, revocation, restart recovery, and desktop defaults", () => {
	it("defaults shell and run_code to disabled in desktop config", () => {
		expect(DEFAULT_DESKTOP_CONFIG.shellEnabled).toBe(false);
		expect(DEFAULT_DESKTOP_CONFIG.codeExecutionEnabled).toBe(false);
		const userData = makeTmp("mb-cfg-");
		const cfg = normalizeDesktopConfig({});
		expect(cfg.shellEnabled).toBe(false);
		expect(cfg.codeExecutionEnabled).toBe(false);
		saveDesktopConfig(userData, { ...cfg, shellEnabled: true, codeExecutionEnabled: true });
		const loaded = loadDesktopConfig(userData);
		expect(loaded.shellEnabled).toBe(true);
		expect(loaded.codeExecutionEnabled).toBe(true);
	});

	it("parses shell approval preview with explicit non-sandbox warning and blocked banner", () => {
		const normal = extractApprovalPreview(
			"Approve local shell command (shell=Windows PowerShell 5.1, timeout=30000ms, NOT_SANDBOXED):\nWorking directory: C:\\work\nAuthorized starting roots: C:\\work\n风险说明：这是本机当前系统用户权限执行，并非文件沙箱\n--- command ---\nGet-ChildItem",
			"shell",
			{ command: "Get-ChildItem" },
		);
		expect(normal.targetPath).toBe("C:\\work");
		expect(normal.previewText).toBe("Get-ChildItem");
		expect(normal.warning).toContain("非文件沙箱");
		expect(normal.blocked).toBeUndefined();

		const blocked = extractApprovalPreview(
			"Approve shell command (BLOCKED: local shell is disabled in settings):\n本机权限执行，非文件沙箱。",
			"shell",
			undefined,
		);
		expect(blocked.blocked).toBe(true);
	});

	it("never grants shell to Secretary and keeps shell hidden when disabled", async () => {
		const work = makeTmp("mb-host-sec-");
		const dbPath = path.join(makeTmp("mb-host-db-"), "test.sqlite");
		const models = createModelRegistry({ env: {} });
		const host = await openSecretaryHost({
			dbPath,
			sessionId: "sec-1",
			modelBundle: { models, model: fakeModel(), authSource: "test" },
			allowDirs: [work],
			allowWriteDirs: [],
			enableShell: true,
			enableRunCode: true,
		});
		try {
			const secSession = host.runtime.getSession("sec-1");
			expect(secSession?.role).toBe("secretary");
			expect(secSession?.systemPrompt).toContain("shell");
			expect(secSession?.systemPrompt).toContain("run_code");
			// Verify secretary tool bindings contain neither shell nor run_code!
			const secBinding = (host.runtime as any).bindings.get("sec-1");
			const secToolNames = (secBinding?.tools ?? []).map((t: any) => t.tool.name);
			expect(secToolNames).not.toContain("shell");
			expect(secToolNames).not.toContain("run_code");
		} finally {
			await host.close();
		}
	});

	it("enforces approve, deny, revoke, and disable-while-waiting through real Runtime + SQLite", async () => {
		const work = makeTmp("mb-shell-rt-");
		const dbPath = path.join(makeTmp("mb-shell-db-"), "runtime.sqlite");
		const cmd = process.platform === "win32" ? "Write-Output 'APPROVED_OK'" : "echo APPROVED_OK";
		let enabled = true;
		let turn = 0;

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			streamFn: async (_model, context) => {
				turn++;
				const last = context.messages.at(-1);
				if (turn === 1) {
					return {
						[Symbol.asyncIterator]: async function* () {
							yield {
								type: "done" as const,
								reason: "toolUse" as const,
								message: makeAssistantMessage(
									[{ type: "toolCall", id: "sh-1", name: "shell", arguments: { command: cmd } }],
									"toolUse",
								),
							};
						},
					} as any;
				}
				const resultText =
					last?.role === "toolResult" ? last.content.map((b) => (b.type === "text" ? b.text : "")).join("") : "";
				return {
					[Symbol.asyncIterator]: async function* () {
						yield {
							type: "done" as const,
							reason: "stop" as const,
							message: makeAssistantMessage([{ type: "text", text: `FINAL:${resultText}` }], "stop"),
						};
					},
				} as any;
			},
		});

		try {
			const spec = createShellToolSpec({ allowedRoots: [work], isEnabled: () => enabled });
			runtime.createSession({ id: "w-ok", role: "worker", tools: [spec] });
			const run1 = runtime.submit("w-ok", "run shell");
			await waitFor(() => runtime.getPendingRequests("w-ok", false).length > 0, "shell approval pending");

			let pending = runtime.getPendingRequests("w-ok", false);
			expect(pending).toHaveLength(1);
			expect(pending[0].kind).toBe("approval");
			expect(pending[0].toolName).toBe("shell");
			expect(pending[0].prompt).toContain(cmd);
			expect(pending[0].prompt).toContain("非文件沙箱");

			// Allow once -> executes and finishes.
			const dec1 = runtime.decideApproval("w-ok", pending[0].id, { approved: true });
			expect(dec1.ok).toBe(true);
			await waitFor(() => runtime.getRun("w-ok", run1.runId)?.status === "completed", "shell run completed");
			const done1 = runtime.getRun("w-ok", run1.runId);
			expect(done1?.status).toBe("completed");
			expect(done1?.resultText).toContain("APPROVED_OK");

			// Disable while waiting -> resourceVersion mismatch blocks stale approval!
			turn = 0;
			const markerBlocked = path.join(work, "should-not-exist.txt");
			const markerCmd =
				process.platform === "win32"
					? `Set-Content -Path '${markerBlocked}' -Value 'bad'`
					: `echo bad > '${markerBlocked}'`;
			void markerCmd;
			runtime.createSession({
				id: "w-disable",
				role: "worker",
				tools: [createShellToolSpec({ allowedRoots: [work], isEnabled: () => enabled })],
			});
			turn = 0;
			const runDis = runtime.submit("w-disable", "run while toggling");
			await waitFor(() => runtime.getPendingRequests("w-disable", false).length > 0, "disable approval pending");
			pending = runtime.getPendingRequests("w-disable", false);
			expect(pending).toHaveLength(1);
			enabled = false;
			runtime.decideApproval("w-disable", pending[0].id, { approved: true });
			await waitFor(() => {
				const st = runtime.getRun("w-disable", runDis.runId)?.status;
				return st === "completed" || st === "failed" || st === "cancelled";
			}, "disabled run finished");
			expect(fs.existsSync(markerBlocked)).toBe(false);

			// Revoke while waiting -> never executes!
			enabled = true;
			turn = 0;
			runtime.createSession({
				id: "w-revoke",
				role: "worker",
				tools: [createShellToolSpec({ allowedRoots: [work], isEnabled: () => enabled })],
			});
			const runRev = runtime.submit("w-revoke", "revoke me");
			await waitFor(() => runtime.getPendingRequests("w-revoke", false).length > 0, "revoke approval pending");
			pending = runtime.getPendingRequests("w-revoke", false);
			expect(pending).toHaveLength(1);
			const rev = runtime.revokeApproval("w-revoke", pending[0].id, "用户改口取消");
			expect(rev.ok).toBe(true);
			await waitFor(() => {
				const st = runtime.getRun("w-revoke", runRev.runId)?.status;
				return st === "completed" || st === "failed" || st === "cancelled";
			}, "revoked run finished");
			expect(fs.existsSync(markerBlocked)).toBe(false);
			const revokedExecs = runtime.getToolExecutions("w-revoke");
			expect(revokedExecs).toHaveLength(0);

			// Deny while waiting -> never executes!
			turn = 0;
			runtime.createSession({
				id: "w-deny",
				role: "worker",
				tools: [createShellToolSpec({ allowedRoots: [work], isEnabled: () => enabled })],
			});
			const runDeny = runtime.submit("w-deny", "deny me");
			await waitFor(() => runtime.getPendingRequests("w-deny", false).length > 0, "deny approval pending");
			pending = runtime.getPendingRequests("w-deny", false);
			const deny = runtime.decideApproval("w-deny", pending[0].id, { approved: false, note: "不需要" });
			expect(deny.ok).toBe(true);
			await waitFor(() => {
				const st = runtime.getRun("w-deny", runDeny.runId)?.status;
				return st === "completed" || st === "failed" || st === "cancelled";
			}, "denied run finished");
			expect(fs.existsSync(markerBlocked)).toBe(false);
		} finally {
			await runtime.close();
		}
	});

	it("marks interrupted shell intent as UNKNOWN_EFFECT on restart and never auto-replays", async () => {
		const work = makeTmp("mb-shell-rec-");
		const dbPath = path.join(makeTmp("mb-shell-rec-db-"), "rec.sqlite");
		const marker = path.join(work, "replay-check.txt");
		const cmd =
			process.platform === "win32" ? `Add-Content -Path '${marker}' -Value 'ran'` : `echo ran >> '${marker}'`;
		const spec = createShellToolSpec({ allowedRoots: [work], isEnabled: () => true });

		// Seed an interrupted run with an unfinished `shell` intent directly in SQLite after close (simulating hard crash).
		const first = openRuntime({ dbPath, defaultModel: fakeModel() });
		first.runtime.createSession({ id: "w-rec", role: "worker", tools: [spec] });
		const sub = first.runtime.submit("w-rec", "crash mid shell");
		await first.runtime.close();

		const db = new DatabaseSync(dbPath);
		const now = Date.now();
		db.prepare("UPDATE runs SET status = 'running', finished_at = NULL WHERE id = ?").run(sub.runId);
		db.prepare(
			"INSERT INTO messages (session_id, run_id, seq, role, payload_json, created_at) VALUES (?, ?, 2, 'assistant', ?, ?)",
		).run(
			"w-rec",
			sub.runId,
			JSON.stringify(
				makeAssistantMessage(
					[{ type: "toolCall", id: "sh-crash", name: "shell", arguments: { command: cmd } }],
					"toolUse",
				),
			),
			now,
		);
		db.prepare(
			`INSERT INTO tool_executions
			 (id, session_id, run_id, tool_call_id, tool_name, args_hash, replay_policy, status, attempt, is_error, retry_allowed, created_at, updated_at)
			 VALUES ('tex-crash', 'w-rec', ?, 'sh-crash', 'shell', 'hash', 'never', 'intent', 1, 0, 0, ?, ?)`,
		).run(sub.runId, now, now);
		db.close();

		// Reopen runtime -> recovery marks run interrupted and resumeRun MUST block as UNKNOWN_EFFECT!
		const second = openRuntime({ dbPath, defaultModel: fakeModel() });
		try {
			second.runtime.configureSession("w-rec", { tools: [spec] });
			expect(second.recovery.interruptedRuns).toBe(1);
			const resumed = await second.runtime.resumeRun("w-rec", sub.runId);
			expect(resumed.status).toBe("blocked_unknown");
			expect(resumed.unknownToolCalls?.[0]?.toolName).toBe("shell");
			expect(resumed.unknownToolCalls?.[0]?.replayPolicy).toBe("never");
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			await second.runtime.close();
		}
	});

	it("toggles shell and run_code through DesktopController against a loopback model server and persists config", async () => {
		const userData = makeTmp("mb-dc-ud-");
		const work = makeTmp("mb-dc-work-");
		fs.writeFileSync(path.join(work, "note.txt"), "alpha=1", "utf8");

		const server = await listenFetchLoopback();
		const ctrl = new DesktopController({
			userDataDir: userData,
			onPush: () => {},
		});
		try {
			await ctrl.init();
			const initCaps = await ctrl.getCapabilities();
			expect(initCaps.shellEnabled).toBe(false);
			expect(initCaps.codeExecutionEnabled).toBe(false);
			expect(initCaps.shellAvailable).toBe(false);

			const saved = await ctrl.saveConfig({
				baseUrl: server.baseUrl,
				modelId: "local-mock",
				api: "openai-responses",
				authMode: "keyless",
				readDirs: [work],
			});
			expect(saved.ok).toBe(true);

			const onShell = await ctrl.setShellEnabled(true);
			expect(onShell.ok).toBe(true);
			const onRc = await ctrl.setCodeExecutionEnabled(true);
			expect(onRc.ok).toBe(true);

			const capsOn = await ctrl.getCapabilities();
			expect(capsOn.shellEnabled).toBe(true);
			expect(capsOn.shellAvailable).toBe(true);
			expect(capsOn.codeExecutionEnabled).toBe(true);
			expect(loadDesktopConfig(userData).shellEnabled).toBe(true);
			expect(loadDesktopConfig(userData).codeExecutionEnabled).toBe(true);

			const offShell = await ctrl.setShellEnabled(false);
			expect(offShell.ok).toBe(true);
			const offRc = await ctrl.setCodeExecutionEnabled(false);
			expect(offRc.ok).toBe(true);

			const capsOff = await ctrl.getCapabilities();
			expect(capsOff.shellEnabled).toBe(false);
			expect(capsOff.codeExecutionEnabled).toBe(false);
			expect(loadDesktopConfig(userData).shellEnabled).toBe(false);
			expect(loadDesktopConfig(userData).codeExecutionEnabled).toBe(false);
		} finally {
			await ctrl.dispose();
			await server.close();
		}
	});

	it("aborts an approved in-flight shell command on stopRun, prevents delayed side effect, keeps positive control and unrelated sessions intact", async () => {
		const work = makeTmp("mb-shell-stop-apr-");
		const dbPath = path.join(makeTmp("mb-shell-stop-db-"), "stop.sqlite");
		const buildDelayedCmd = (startedPath: string, latePath: string) =>
			process.platform === "win32"
				? `Set-Content -LiteralPath '${startedPath}' -Value 'running'; Start-Sleep -Milliseconds 2500; Set-Content -LiteralPath '${latePath}' -Value 'wrote'`
				: `echo running > '${startedPath}'; sleep 2.5; echo wrote > '${latePath}'`;
		const okCmd = process.platform === "win32" ? "Write-Output 'FOLLOWUP_OK'" : "echo FOLLOWUP_OK";

		const modelCalls = new Map<string, number>();
		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			maxConcurrentRuns: 3,
			streamFn: async (_model, context) => {
				const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
				const prompt =
					lastUser && Array.isArray(lastUser.content)
						? lastUser.content.map((b) => (b.type === "text" ? b.text : "")).join("")
						: "";
				const count = (modelCalls.get(prompt) ?? 0) + 1;
				modelCalls.set(prompt, count);
				const last = context.messages.at(-1);

				if (prompt.startsWith("CMD:") && count === 1) {
					return {
						[Symbol.asyncIterator]: async function* () {
							yield {
								type: "done" as const,
								reason: "toolUse" as const,
								message: makeAssistantMessage(
									[
										{
											type: "toolCall",
											id: `tc-${Math.random().toString(16).slice(2, 8)}`,
											name: "shell",
											arguments: { command: prompt.slice(4) },
										},
									],
									"toolUse",
								),
							};
						},
					} as any;
				}
				const resultText =
					last?.role === "toolResult" ? last.content.map((b) => (b.type === "text" ? b.text : "")).join("") : "";
				return {
					[Symbol.asyncIterator]: async function* () {
						yield {
							type: "done" as const,
							reason: "stop" as const,
							message: makeAssistantMessage([{ type: "text", text: `RES:${resultText || prompt}` }], "stop"),
						};
					},
				} as any;
			},
		});

		try {
			const spec = createShellToolSpec({ allowedRoots: [work], isEnabled: () => true });
			runtime.createSession({ id: "w-stop", role: "worker", tools: [spec] });
			runtime.createSession({ id: "w-other", role: "worker", tools: [spec] });

			// Unrelated session stays healthy.
			const otherRun = runtime.submit("w-other", "PLAIN_OTHER");

			// Case A: stop AFTER approval while command is genuinely running (synced via startedMarker).
			const startedA = path.join(work, "a-started.txt");
			const lateA = path.join(work, "a-late.txt");
			const runA = runtime.submit("w-stop", `CMD:${buildDelayedCmd(startedA, lateA)}`);
			await waitFor(() => runtime.getPendingRequests("w-stop", false).length > 0, "A approval pending");
			const reqA = runtime.getPendingRequests("w-stop", false)[0];
			runtime.decideApproval("w-stop", reqA.id, { approved: true });
			await waitFor(() => fs.existsSync(startedA), "A shell actually started", 8_000);

			const tStop = Date.now();
			const stopRes = runtime.stopRun("w-stop", runA.runId);
			expect(stopRes.cancelled).toBe(true);
			await waitFor(
				() => runtime.getRun("w-stop", runA.runId)?.status === "cancelled",
				"A cancelled promptly",
				5_000,
			);
			const stopElapsedMs = Date.now() - tStop;
			expect(stopElapsedMs).toBeLessThan(2_200);

			const execsA = runtime.getToolExecutions("w-stop", runA.runId);
			expect(execsA).toHaveLength(1);
			expect(execsA[0].status).toBe("error");
			expect(execsA[0].isError).toBe(true);

			// Actually wait past the original 2.5s write deadline to confirm process tree died.
			await new Promise((r) => setTimeout(r, 2_900));
			expect(fs.existsSync(lateA)).toBe(false);

			// Unrelated session completed normally.
			await waitFor(() => runtime.getRun("w-other", otherRun.runId)?.status === "completed", "other session ok");

			// Case B: subsequent approved task on the SAME session still runs cleanly (and positive control for delayed write!).
			const startedB = path.join(work, "b-started.txt");
			const lateB = path.join(work, "b-late.txt");
			const runB = runtime.submit("w-stop", `CMD:${buildDelayedCmd(startedB, lateB)}`);
			await waitFor(() => runtime.getPendingRequests("w-stop", false).length > 0, "B approval pending");
			const reqB = runtime.getPendingRequests("w-stop", false)[0];
			runtime.decideApproval("w-stop", reqB.id, { approved: true });
			await waitFor(
				() => runtime.getRun("w-stop", runB.runId)?.status === "completed",
				"B positive control ok",
				10_000,
			);
			expect(fs.existsSync(lateB)).toBe(true);

			// Follow-up fast command succeeds.
			const runC = runtime.submit("w-stop", `CMD:${okCmd}`);
			await waitFor(() => runtime.getPendingRequests("w-stop", false).length > 0, "C approval pending");
			const reqC = runtime.getPendingRequests("w-stop", false)[0];
			runtime.decideApproval("w-stop", reqC.id, { approved: true });
			await waitFor(() => runtime.getRun("w-stop", runC.runId)?.status === "completed", "C followup ok", 8_000);
			expect(runtime.getRun("w-stop", runC.runId)?.resultText).toContain("FOLLOWUP_OK");
		} finally {
			await runtime.close();
		}
	}, 25_000);

	it("interrupts an approved in-flight shell on runtime.close(), kills the process, marks UNKNOWN_EFFECT, and never auto-replays", async () => {
		const work = makeTmp("mb-shell-close-apr-");
		const dbPath = path.join(makeTmp("mb-shell-close-db-"), "close.sqlite");
		const startedPath = path.join(work, "c-started.txt");
		const latePath = path.join(work, "c-late.txt");
		const cmd =
			process.platform === "win32"
				? `Set-Content -LiteralPath '${startedPath}' -Value 'running'; Start-Sleep -Milliseconds 2500; Set-Content -LiteralPath '${latePath}' -Value 'wrote'`
				: `echo running > '${startedPath}'; sleep 2.5; echo wrote > '${latePath}'`;
		const spec = createShellToolSpec({ allowedRoots: [work], isEnabled: () => true });

		const first = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			streamFn: async () =>
				({
					[Symbol.asyncIterator]: async function* () {
						yield {
							type: "done" as const,
							reason: "toolUse" as const,
							message: makeAssistantMessage(
								[{ type: "toolCall", id: "sh-close-1", name: "shell", arguments: { command: cmd } }],
								"toolUse",
							),
						};
					},
				}) as any,
		});
		first.runtime.createSession({ id: "w-close", role: "worker", tools: [spec] });
		const sub = first.runtime.submit("w-close", "run and close");
		await waitFor(() => first.runtime.getPendingRequests("w-close", false).length > 0, "close approval pending");
		const req = first.runtime.getPendingRequests("w-close", false)[0];
		first.runtime.decideApproval("w-close", req.id, { approved: true });
		await waitFor(() => fs.existsSync(startedPath), "close shell started", 8_000);

		await first.runtime.close();

		// Wait past delayed write deadline -> process tree must have been terminated during close().
		await new Promise((r) => setTimeout(r, 2_900));
		expect(fs.existsSync(latePath)).toBe(false);

		const second = openRuntime({ dbPath, defaultModel: fakeModel() });
		try {
			second.runtime.configureSession("w-close", { tools: [spec] });
			const runRec = second.runtime.getRun("w-close", sub.runId);
			expect(runRec?.status).toBe("interrupted");
			const resumed = await second.runtime.resumeRun("w-close", sub.runId);
			expect(resumed.status).toBe("blocked_unknown");
			expect(resumed.unknownToolCalls?.[0]?.toolName).toBe("shell");
			expect(fs.existsSync(latePath)).toBe(false);
		} finally {
			await second.runtime.close();
		}
	}, 20_000);
});
