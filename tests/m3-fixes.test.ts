import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import {
	createFileListTool,
	createFilePatchApprovalDescriber,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileReadTool,
	createFileWriteTool,
	createTavilySearchProvider,
	createWebSearchTool,
	describeFileWriteApproval,
	isNonPublicIp,
	sha256BufferHex,
	type WebFetchFn,
} from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-fix-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	while (tempDirs.length > 0) {
		try {
			fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
		} catch {
			// Windows brief handle release
		}
	}
});

function sse(res: http.ServerResponse, event: string, data: Record<string, unknown>): void {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendCalls(
	res: http.ServerResponse,
	calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
	respId: string,
) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	calls.forEach((c, idx) => {
		const raw = JSON.stringify(c.args);
		const itemId = `fc_${c.id}`;
		sse(res, "response.output_item.added", {
			type: "response.output_item.added",
			output_index: idx,
			item: { id: itemId, type: "function_call", call_id: c.id, name: c.name, arguments: "", status: "in_progress" },
		});
		sse(res, "response.function_call_arguments.delta", {
			type: "response.function_call_arguments.delta",
			item_id: itemId,
			output_index: idx,
			delta: raw,
		});
		sse(res, "response.output_item.done", {
			type: "response.output_item.done",
			output_index: idx,
			item: { id: itemId, type: "function_call", call_id: c.id, name: c.name, arguments: raw, status: "completed" },
		});
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function sendText(res: http.ServerResponse, text: string, respId: string) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	sse(res, "response.output_text.delta", {
		type: "response.output_text.delta",
		item_id: "msg_1",
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function runNodeAsync(args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [...args], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => {
			stdout += c.toString("utf8");
		});
		child.stderr.on("data", (c: Buffer) => {
			stderr += c.toString("utf8");
		});
		child.on("close", (code) => resolve({ status: code, stdout, stderr }));
	});
}

// WHATWG Fetch forbidden ports that fall inside Windows' 1024..15000 ephemeral TCP range.
// Node 24 undici rejects requests to these with `TypeError: fetch failed (bad port)`.
const FETCH_BAD_PORTS = new Set([
	1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

async function listenFetchSafeLoopback(server: http.Server): Promise<number> {
	const skipped: http.Server[] = [];
	try {
		for (let i = 0; i < 32; i++) {
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			const { port } = server.address() as AddressInfo;
			if (!FETCH_BAD_PORTS.has(port)) return port;
			// Hold the bad port briefly so the OS does not hand it right back.
			await new Promise<void>((r) => server.close(() => r()));
			const blocker = http.createServer();
			try {
				await new Promise<void>((res, rej) => {
					blocker.once("error", rej);
					blocker.listen(port, "127.0.0.1", () => res());
				});
				skipped.push(blocker);
			} catch {
				// Another process already holds that port; safe to try again.
			}
		}
		throw new Error("Unable to allocate a Fetch-allowed loopback port.");
	} finally {
		await Promise.all(skipped.map((s) => new Promise<void>((r) => s.close(() => r()))));
	}
}

async function startGateway(handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void) {
	const requests: Record<string, any>[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, any>;
			const idx = requests.length;
			requests.push(body);
			handler(body, res, idx);
		});
	});
	const port = await listenFetchSafeLoopback(server);
	closers.push(
		() =>
			new Promise<void>((done) => {
				server.closeAllConnections?.();
				server.close(() => done());
			}),
	);
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const models = createModelRegistry({
		env: { MOCK_KEY: "sk-local-mock" },
		providers: [
			createCustomOpenAIProvider({
				id: "mock",
				baseUrl,
				modelId: "mock-model",
				api: "openai-responses",
				apiKeyEnv: "MOCK_KEY",
			}),
		],
	});
	const sel = await selectConfiguredModel(models, { provider: "mock", modelId: "mock-model" });
	return { baseUrl, requests, models, model: sel.model, authSource: sel.authSource };
}

describe("M3 independent acceptance fixes", () => {
	it("Bug 1: rejects conflicting/duplicate/blank --approve/--deny CLI flags before any mutation or model call", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		const dbPath = path.join(dir, "rt.db");
		fs.mkdirSync(outDir, { recursive: true });
		const targetFile = path.join(outDir, "cost.md");

		const gw = await startGateway((_b, res) =>
			sendCalls(res, [{ id: "wc_1", name: "file_write", args: { path: "cost.md", content: "# Report\n" } }], "r_1"),
		);

		// Seed a real pending approval on an owned Worker.
		const rt1 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		const coord = new SecretaryCoordinator({
			runtime: rt1.runtime,
			capabilities: { hasFileRead: true, hasFileWrite: true, hasCalculate: false },
			createWorkerBinding: () => ({
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				model: gw.model,
				authSource: gw.authSource,
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "secretary-main" });
		const wrk = rt1.runtime.createSession({
			id: "wrk_1",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
		});
		const run = rt1.runtime.submit(wrk.id, "create report");
		await rt1.runtime.waitForRun(wrk.id, run.runId);
		const askId = rt1.runtime.getPendingRequests(wrk.id, false)[0]!.id;
		await rt1.runtime.close();

		const base = [
			"src/dev/secretary.ts",
			"--db",
			dbPath,
			"--allow-write-dir",
			outDir,
			"--base-url",
			gw.baseUrl,
			"--api",
			"openai-responses",
			"--model",
			"mock-model",
			"--no-api-key",
		];
		const reqBefore = gw.requests.length;

		// Conflicting, reversed, different IDs, duplicate, blank, mixed with --prompt/--ask
		const badInvocations: string[][] = [
			["--approve", askId, "--deny", askId],
			["--deny", askId, "--approve", askId],
			["--approve", askId, "--deny", "other-ask"],
			["--approve", askId, "--approve", askId],
			["--deny", askId, "--deny", askId],
			["--approve", "   "],
			["--deny", "   "],
			["--approve", askId, "--prompt", "hi"],
			["--deny", askId, "--ask", "q1", "--text", "a"],
		];
		for (const bad of badInvocations) {
			const res = await runNodeAsync([...base, ...bad]);
			expect(res.status, `expected non-zero for ${bad.join(" ")}`).not.toBe(0);
			expect(fs.existsSync(targetFile), `file must not be created for ${bad.join(" ")}`).toBe(false);
		}
		expect(gw.requests.length).toBe(reqBefore);

		// Approval MUST still be pending after all invalid attempts!
		const st = JSON.parse((await runNodeAsync(["src/dev/secretary.ts", "--db", dbPath, "--status"])).stdout);
		expect(st.workers[0].pendingRequests[0]?.askId).toBe(askId);
		expect(st.workers[0].toolExecutions).toHaveLength(0);

		// Now a legitimate single --deny succeeds once and leaves no file on disk.
		const denyRes = await runNodeAsync([...base, "--deny", askId, "--note", "defer write"]);
		expect(denyRes.status).toBe(0);
		expect(fs.existsSync(targetFile)).toBe(false);
	}, 30_000);

	it("Bug 2: session_read exposes resolved approval outcomes and pre-execution blocks without leaking raw bodies", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		fs.mkdirSync(outDir, { recursive: true });
		const reportPath = path.join(outDir, "cost.md");

		let seq = 0;
		const gw = await startGateway((body, res) => {
			seq++;
			const outs = (body.input ?? []).filter((x: any) => x.type === "function_call_output");
			if (seq === 1) {
				return sendCalls(
					res,
					[{ id: "w1", name: "file_write", args: { path: "cost.md", content: "# V1\nsecret-line=xyz\n" } }],
					"r_1",
				);
			}
			if (seq === 2 && outs.length > 0) {
				return sendText(res, "v1 written", "r_2");
			}
			if (seq === 3) {
				const ver = sha256BufferHex(fs.readFileSync(reportPath));
				const patch = ["*** Begin Patch", "*** Update File: cost.md", "-# V1", "+# V2", "*** End Patch"].join("\n");
				return sendCalls(
					res,
					[{ id: "p1", name: "file_patch", args: { path: "cost.md", expectedVersion: ver, patch } }],
					"r_3",
				);
			}
			if (seq === 4) {
				return sendText(res, "denied handled", "r_4");
			}
			if (seq === 5) {
				const ver = sha256BufferHex(fs.readFileSync(reportPath));
				const patch = ["*** Begin Patch", "*** Update File: cost.md", "-# V1", "+# V3", "*** End Patch"].join("\n");
				return sendCalls(
					res,
					[{ id: "p2", name: "file_patch", args: { path: "cost.md", expectedVersion: ver, patch } }],
					"r_5",
				);
			}
			return sendText(res, "blocked handled", "r_6");
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());
		const workerTools = [
			createFileReadTool({ allowedRoots: [outDir] }),
			{
				tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
				replay: "never" as const,
				requiresApproval: true,
				describeApproval: describeFileWriteApproval,
			},
			{
				tool: createFilePatchTool({ allowedWriteRoots: [outDir] }),
				replay: "never" as const,
				requiresApproval: true,
				describeApproval: createFilePatchApprovalDescriber([outDir]),
				getResourceVersion: createFilePatchVersionGetter([outDir]),
			},
		];
		const sec = runtime.createSession({ id: "sec_2", role: "secretary" });
		const wrk = runtime.createSession({ id: "wrk_2", role: "worker", parentSessionId: sec.id, tools: workerTools });

		// Run 1: approved file_write succeeds
		const r1 = runtime.submit(wrk.id, "write v1");
		const r1Wait = await runtime.waitForRun(wrk.id, r1.runId);
		expect(
			r1Wait?.status,
			`r1 expected waiting_approval, got ${r1Wait?.status} (${r1Wait?.errorSummary ?? "no error"})`,
		).toBe("waiting_approval");
		const a1 = runtime.getPendingRequests(wrk.id, false)[0]!;
		expect(a1?.runId).toBe(r1.runId);
		runtime.decideApproval(wrk.id, a1.id, { approved: true });
		await runtime.waitForRun(wrk.id, r1.runId);

		// Run 2: patch approval DENIED
		const r2 = runtime.submit(wrk.id, "patch v2");
		const r2Wait = await runtime.waitForRun(wrk.id, r2.runId);
		expect(
			r2Wait?.status,
			`r2 expected waiting_approval, got ${r2Wait?.status} (${r2Wait?.errorSummary ?? "no error"})`,
		).toBe("waiting_approval");
		const a2 = runtime.getPendingRequests(wrk.id, false)[0]!;
		expect(a2?.runId).toBe(r2.runId);
		runtime.decideApproval(wrk.id, a2.id, { approved: false, note: "暂缓修改" });
		await runtime.waitForRun(wrk.id, r2.runId);

		// Run 3: patch approved, then file changed externally -> blocked before execution (APPROVAL_RESOURCE_CHANGED)
		const r3 = runtime.submit(wrk.id, "patch v3");
		const r3Wait = await runtime.waitForRun(wrk.id, r3.runId);
		expect(
			r3Wait?.status,
			`r3 expected waiting_approval, got ${r3Wait?.status} (${r3Wait?.errorSummary ?? "no error"})`,
		).toBe("waiting_approval");
		const a3 = runtime.getPendingRequests(wrk.id, false)[0]!;
		expect(a3?.runId).toBe(r3.runId);
		fs.appendFileSync(reportPath, "user-edit\n", "utf8");
		runtime.decideApproval(wrk.id, a3.id, { approved: true });
		await runtime.waitForRun(wrk.id, r3.runId);

		const secTools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "worker",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const readTool = secTools.find((t) => t.tool.name === "session_read")!;
		const res = await readTool.tool.execute("sr1", { sessionId: wrk.id });
		expect(res.isError).toBeFalsy();
		const data = res.details as any;

		expect(data.pendingRequests).toHaveLength(0);
		expect(Array.isArray(data.approvalOutcomes)).toBe(true);
		const deniedRec = data.approvalOutcomes.find((o: any) => o.askId === a2.id);
		expect(deniedRec).toMatchObject({
			runId: r2.runId,
			status: "denied",
			decisionNote: "暂缓修改",
			toolName: "file_patch",
		});

		const blockedRec = data.approvalOutcomes.find((o: any) => o.askId === a3.id);
		expect(blockedRec).toMatchObject({
			runId: r3.runId,
			status: "approved",
			outcomeStatus: "blocked_before_execution",
			toolName: "file_patch",
		});
		expect(blockedRec.resultCode).toBe("APPROVAL_RESOURCE_CHANGED");

		const okExec = data.toolExecutions.find((t: any) => t.runId === r1.runId && t.toolName === "file_write");
		expect(okExec?.status).toBe("completed");
		const blkExec = data.toolExecutions.find((t: any) => t.runId === r3.runId && t.toolName === "file_patch");
		expect(blkExec?.status).toBe("blocked");
		expect(blkExec?.resultCode).toBe("APPROVAL_RESOURCE_CHANGED");

		// Scoped read by runId returns only that run's approval outcome.
		const scoped = (await readTool.tool.execute("sr2", { sessionId: wrk.id, runId: r2.runId })).details as any;
		expect(scoped.approvalOutcomes.every((o: any) => o.runId === r2.runId)).toBe(true);
	});

	it("Bug 2b: public CLI approve after removing write tool reports status=approved with outcomeStatus=blocked_before_execution", async () => {
		const dir = makeTempDir();
		const outDir = path.join(dir, "out");
		const dbPath = path.join(dir, "rt.db");
		fs.mkdirSync(outDir, { recursive: true });
		const targetFile = path.join(outDir, "removed-tool.md");

		const gw = await startGateway((body, res) => {
			const input = body.input ?? [];
			const tools: any[] = body.tools ?? [];
			const isSecretary = tools.some((t) => t.name === "session_create");
			const outs = input.filter((x: any) => x.type === "function_call_output");
			if (isSecretary) {
				if (outs.length === 0) {
					return sendCalls(
						res,
						[
							{
								id: "sec_del_1",
								name: "session_create",
								args: { task: "Create removed-tool.md with '# Draft\\n'", acceptance: "File written cleanly" },
							},
						],
						"sr_1",
					);
				}
				return sendText(res, "handled", "sr_2");
			}
			// Worker turn: propose file_write once, then acknowledge error on resume.
			if (outs.length === 0) {
				return sendCalls(
					res,
					[{ id: "shared_tc", name: "file_write", args: { path: "removed-tool.md", content: "# Draft\n" } }],
					"wr_1",
				);
			}
			return sendText(res, "tool unavailable", "wr_2");
		});

		const base = [
			"src/dev/secretary.ts",
			"--db",
			dbPath,
			"--base-url",
			gw.baseUrl,
			"--api",
			"openai-responses",
			"--model",
			"mock-model",
			"--no-api-key",
		];

		// Process 1: delegate and hit pending approval with write dir enabled.
		const p1 = await runNodeAsync([...base, "--allow-write-dir", outDir, "--prompt", "Create removed-tool.md"]);
		expect(p1.status).toBe(0);

		const st1 = JSON.parse((await runNodeAsync(["src/dev/secretary.ts", "--db", dbPath, "--status"])).stdout);
		const askId = st1.workers[0]?.pendingRequests[0]?.askId;
		const workerId = st1.workers[0]?.sessionId;
		expect(askId).toBeTruthy();

		// Process 2: approve via public CLI WITHOUT --allow-write-dir so file_write is unavailable on resume.
		const p2 = await runNodeAsync([...base, "--approve", askId]);
		expect(p2.status).toBe(0);
		expect(fs.existsSync(targetFile)).toBe(false);

		// Read back through Secretary's session_read tool on reopened read-only runtime.
		const { runtime } = openRuntime({ dbPath, readOnly: true, defaultModel: gw.model });
		closers.push(() => runtime.close());
		const secTools = createSecretaryTools({
			runtime,
			secretarySessionId: st1.secretary.sessionId,
			workerSystemPrompt: "worker",
			createWorkerBinding: () => ({ tools: [] }),
		});
		const readTool = secTools.find((t) => t.tool.name === "session_read")!;
		const sr = (await readTool.tool.execute("sr_removed", { sessionId: workerId })).details as any;
		expect(sr.pendingRequests).toHaveLength(0);
		expect(sr.toolExecutions).toHaveLength(0);
		const rec = sr.approvalOutcomes.find((o: any) => o.askId === askId);
		expect(rec).toMatchObject({
			status: "approved",
			outcomeStatus: "blocked_before_execution",
			resultCode: "APPROVAL_SCOPE_MISMATCH",
			toolName: "file_write",
		});
		expect(typeof rec.resultSummary).toBe("string");
		expect(rec.resultSummary.length).toBeGreaterThan(0);
	}, 30_000);

	it("Bug 3: file_list disambiguates same-basename roots accurately and marks nested writable subdirs inside read-only parents as read-write", async () => {
		const root = makeTempDir();
		const teamANotes = path.join(root, "team-a", "notes");
		const teamBNotes = path.join(root, "team-b", "notes");
		const roParent = path.join(root, "ro-parent");
		const rwChild = path.join(roParent, "writable-child");
		fs.mkdirSync(teamANotes, { recursive: true });
		fs.mkdirSync(teamBNotes, { recursive: true });
		fs.mkdirSync(rwChild, { recursive: true });
		fs.writeFileSync(path.join(teamANotes, "report.md"), "FROM_TEAM_A", "utf8");
		fs.writeFileSync(path.join(teamBNotes, "report.md"), "FROM_TEAM_B", "utf8");
		fs.writeFileSync(path.join(roParent, "ro-only.txt"), "RO", "utf8");
		fs.writeFileSync(path.join(rwChild, "draft.md"), "RW", "utf8");

		const listTool = createFileListTool({
			readRoots: [teamANotes, teamBNotes, roParent],
			writeRoots: [rwChild],
		});
		const readTool = createFileReadTool({ allowedRoots: [teamANotes, teamBNotes, roParent, rwChild] });
		const writeTool = createFileWriteTool({ allowedWriteRoots: [rwChild] });

		const listed = await listTool.execute("l1", {});
		expect(listed.isError).toBeFalsy();
		const entries = listed.details.entries!;

		const reports = entries.filter((e) => e.path === "report.md");
		expect(reports).toHaveLength(2);
		const paths = reports.map((r) => r.disambiguatePath);
		expect(new Set(paths).size).toBe(2);
		const contents = await Promise.all(paths.map((p) => readTool.execute("rd", { path: p! })));
		const texts = contents.map((c) => (c.content[0].type === "text" ? c.content[0].text : ""));
		expect(texts.some((t) => t.includes("FROM_TEAM_A"))).toBe(true);
		expect(texts.some((t) => t.includes("FROM_TEAM_B"))).toBe(true);

		// Nested writable child inside read-only parent:
		const roEntry = entries.find((e) => e.path === "ro-only.txt");
		expect(roEntry?.access).toBe("read-only");
		const dirEntry = entries.find((e) => e.kind === "dir" && e.path.includes("writable-child"));
		expect(dirEntry?.access).toBe("read-write");
		const rwEntry = entries.find((e) => e.path === "draft.md");
		expect(rwEntry?.access).toBe("read-write");

		// Write permissions match file_list labels exactly!
		expect(
			(await writeTool.execute("w1", { path: path.join(roParent, "blocked.md"), content: "no" })).details.code,
		).toBe("OUTSIDE_ALLOWED_ROOT");
		expect(
			(await writeTool.execute("w2", { path: path.join(rwChild, "allowed.md"), content: "yes" })).isError,
		).toBeFalsy();
	});

	it("Bug 4: blocks extended non-public IPv6 ranges and bounds Tavily response body reading", async () => {
		const blockedIps = [
			"::",
			"::1",
			"::127.0.0.1",
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:0:127.0.0.1",
			"64:ff9b::127.0.0.1",
			"64:ff9b:1::1",
			"100::1",
			"2001::1",
			"2001:2::1",
			"2001:10::1",
			"2001:20::1",
			"2001:db8::1",
			"2001:0DB8::1",
			"2002:7f00:1::",
			"3fff::1",
			"fc00::1",
			"FC00::1",
			"fd12:3456::1",
			"fe80::1",
			"fec0::1",
			"ff02::1",
		];
		for (const ip of blockedIps) {
			expect(isNonPublicIp(ip), `expected non-public IPv6: ${ip}`).toBe(true);
		}
		expect(isNonPublicIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
		expect(isNonPublicIp("2001:4860:4860::8888")).toBe(false);

		// Oversized Tavily response MUST stop at maxResponseBytes instead of unbounded res.json().
		const hugePayload = JSON.stringify({
			results: [{ title: "Big", url: "https://a.example", content: "X".repeat(10_000) }],
		});
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Buffer.from(hugePayload.slice(0, 2048)));
				controller.enqueue(Buffer.from(hugePayload.slice(2048)));
				controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		const mockFetch: WebFetchFn = async () =>
			new Response(stream, { status: 200, headers: { "content-type": "application/json" } });

		const tavilyTool = createWebSearchTool({
			enabled: true,
			maxResponseBytes: 512,
			provider: createTavilySearchProvider("TEST_TAVILY", { TEST_TAVILY: "dummy-key" }, mockFetch, 5000),
			fetch: mockFetch,
			resolveHost: async () => ["93.184.216.34"],
		});
		const res = await tavilyTool.execute("tv1", { query: "test" });
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("BODY_TOO_LARGE");
		expect(cancelled).toBe(true);
	});
});
