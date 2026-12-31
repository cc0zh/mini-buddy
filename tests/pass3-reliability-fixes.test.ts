import fs from "node:fs";
import path from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { Runtime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/coordinator.ts";
import { createFileListTool } from "../src/tools/file-ops.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { waitFor } from "./helpers/wait.ts";

function makeFakeModel(): Model<"openai-completions"> {
	return {
		id: "fake-offline-model",
		name: "fake-offline-model",
		api: "openai-completions",
		provider: "fake",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

function asstMsg(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "fake",
		model: "fake-offline-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1801623600000,
	};
}

function makeStream(builder: (idx: number) => AssistantMessage) {
	let call = 0;
	return () => {
		const stream = createAssistantMessageEventStream();
		const idx = call++;
		queueMicrotask(() => {
			const msg = builder(idx);
			stream.push({ type: "done", reason: msg.stopReason as never, message: msg });
		});
		return stream;
	};
}

describe("SR-1: parallel tool batch suspend race preserves sibling toolResults", () => {
	async function runBatchCase(opts: {
		firstCalls: AssistantMessage["content"];
		mode: "sync_approve" | "microtask_approve" | "sync_deny" | "sync_answer" | "sync_stop";
		withExtraBadTool?: boolean;
		delayCalcMs?: number;
	}) {
		const dir = makeTempDir("mb-sr1-");
		const dbPath = path.join(dir, "rt.db");
		const rt = new Runtime({ dbPath, defaultModel: makeFakeModel(), now: () => 1801623600000 });
		let calcRuns = 0;
		const writeArgs: string[] = [];
		try {
			const sid = "w_sr1";
			rt.createSession({ id: sid, role: "worker", systemPrompt: "test" });
			rt.configureSession(sid, {
				model: makeFakeModel(),
				streamFn: makeStream((idx) => {
					if (idx === 0) return asstMsg(opts.firstCalls);
					return asstMsg([{ type: "text", text: "done" }], "stop");
				}),
				tools: [
					{
						tool: {
							name: "calc",
							label: "calc",
							description: "calc",
							parameters: obj({ expr: str({ minLength: 1 }) }),
							execute: async () => {
								calcRuns++;
								if (opts.delayCalcMs) await new Promise((r) => setTimeout(r, opts.delayCalcMs));
								return { content: [{ type: "text", text: "2" }], details: {} };
							},
						},
					},
					{
						tool: {
							name: "write_f",
							label: "write_f",
							description: "write_f",
							parameters: obj({ path: str({ minLength: 1 }) }),
							execute: async (_id, params) => {
								writeArgs.push(String(params.path));
								return { content: [{ type: "text", text: `wrote:${String(params.path)}` }], details: {} };
							},
						},
						replay: "never",
						requiresApproval: true,
					},
				],
			});
			let handled = false;
			rt.subscribe((ev) => {
				if (handled) return;
				const act = () => {
					if (handled) return;
					if (ev.type === "run.waiting_approval" && opts.mode !== "sync_answer") {
						handled = true;
						if (opts.mode === "sync_stop") {
							rt.stopRun(sid, ev.runId!);
						} else {
							rt.decideApproval(sid, String(ev.payload.askId), {
								approved: opts.mode !== "sync_deny",
							});
						}
					} else if (ev.type === "run.waiting_input" && opts.mode === "sync_answer") {
						handled = true;
						rt.answer(sid, String(ev.payload.askId), "confirmed");
					}
				};
				if (opts.mode === "microtask_approve") queueMicrotask(act);
				else act();
			});

			const sub = rt.submit(sid, "go");
			await rt.waitForRun(sid, sub.runId);
			await rt.waitForSessionIdle(sid);
			// Ensure any async follow-up from microtask listeners has settled.
			await new Promise((r) => setTimeout(r, 25));
			await rt.waitForSessionIdle(sid);

			const run = rt.getRun(sid, sub.runId)!;
			const events = rt.listEvents(sid, sub.runId);
			const toolResults = rt
				.getHistory(sid)
				.filter((m) => m.role === "toolResult")
				.map((m) => ({
					id: m.toolCallId,
					text:
						m.message.role === "toolResult" && m.message.content[0]?.type === "text"
							? m.message.content[0].text
							: "",
				}));
			return { run, events, toolResults, calcRuns, writeArgs };
		} finally {
			rt.close();
		}
	}

	it("preserves sibling toolResult on [calc, write] with sync approve", async () => {
		const res = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "a.md" } },
			],
			mode: "sync_approve",
		});
		expect(res.run.status).toBe("completed");
		expect(res.run.errorSummary).toBeUndefined();
		expect(res.calcRuns).toBe(0);
		expect(res.writeArgs).toEqual(["a.md"]);
		expect(res.toolResults.map((t) => t.id)).toContain("tc_c1");
		expect(res.toolResults.map((t) => t.id)).toContain("tc_w1");
		// Causal ordering: blocked sibling result before run.waiting_approval, waiting before decided
		const waitIdx = res.events.findIndex((e) => e.type === "run.waiting_approval");
		const decIdx = res.events.findIndex((e) => e.type === "approval.decided");
		expect(waitIdx).toBeGreaterThanOrEqual(0);
		expect(decIdx).toBeGreaterThan(waitIdx);
	});

	it("preserves sibling toolResult on [calc, write] with microtask approve", async () => {
		const res = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "a.md" } },
			],
			mode: "microtask_approve",
		});
		expect(res.run.status).toBe("completed");
		expect(res.calcRuns).toBe(0);
		expect(res.writeArgs).toEqual(["a.md"]);
	});

	it("preserves sibling toolResult on reversed [write, calc] with sync approve", async () => {
		const res = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "a.md" } },
				{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
			],
			mode: "sync_approve",
		});
		expect(res.run.status).toBe("completed");
		expect(res.calcRuns).toBe(0);
		expect(res.writeArgs).toEqual(["a.md"]);
	});

	it("blocks second approval tool in [write_1, write_2] with sync approve (no double write)", async () => {
		const res = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "first.md" } },
				{ type: "toolCall", id: "tc_w2", name: "write_f", arguments: { path: "second.md" } },
			],
			mode: "sync_approve",
		});
		expect(res.run.status).toBe("completed");
		expect(res.writeArgs).toEqual(["first.md"]);
		const w2 = res.toolResults.find((t) => t.id === "tc_w2");
		expect(w2?.text).toContain("未执行");
	});

	it("preserves sibling toolResult on [calc, ask_user] with sync answer", async () => {
		const res = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
				{ type: "toolCall", id: "tc_a1", name: "ask_user", arguments: { question: "which?" } },
			],
			mode: "sync_answer",
		});
		expect(res.run.status).toBe("completed");
		expect(res.calcRuns).toBe(0);
		expect(res.toolResults.map((t) => t.id)).toContain("tc_c1");
		expect(res.toolResults.find((t) => t.id === "tc_a1")?.text).toContain("confirmed");
	});

	it("preserves missing-tool and schema-error sibling toolResults when paired with write_f", async () => {
		const resMissing = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_bad", name: "does_not_exist", arguments: {} },
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "ok.md" } },
			],
			mode: "sync_approve",
		});
		expect(resMissing.run.status).toBe("completed");
		expect(resMissing.writeArgs).toEqual(["ok.md"]);
		expect(resMissing.toolResults.map((t) => t.id)).toContain("tc_bad");

		const resSchema = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_bad_args", name: "calc", arguments: { expr: "" } },
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "ok2.md" } },
			],
			mode: "sync_approve",
		});
		expect(resSchema.run.status).toBe("completed");
		expect(resSchema.writeArgs).toEqual(["ok2.md"]);
		expect(resSchema.toolResults.map((t) => t.id)).toContain("tc_bad_args");
	});

	it("handles sync deny and sync stop without executing write_f or calc", async () => {
		const denied = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "nope.md" } },
			],
			mode: "sync_deny",
		});
		expect(denied.run.status).toBe("completed");
		expect(denied.calcRuns).toBe(0);
		expect(denied.writeArgs).toEqual([]);
		expect(denied.toolResults.find((t) => t.id === "tc_w1")?.text).toContain("denied");

		const stopped = await runBatchCase({
			firstCalls: [
				{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
				{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "nope2.md" } },
			],
			mode: "sync_stop",
		});
		expect(stopped.run.status).toBe("cancelled");
		expect(stopped.calcRuns).toBe(0);
		expect(stopped.writeArgs).toEqual([]);
	});

	it("negative control: genuinely missing toolResult in DB still fails closed with unpaired error", async () => {
		const dir = makeTempDir("mb-sr1-neg-");
		const rt = new Runtime({ dbPath: path.join(dir, "rt.db"), defaultModel: makeFakeModel() });
		try {
			const sid = "w_neg";
			rt.createSession({ id: sid, role: "worker", systemPrompt: "test" });
			rt.configureSession(sid, {
				model: makeFakeModel(),
				streamFn: makeStream((idx) => {
					if (idx === 0) {
						return asstMsg([
							{ type: "toolCall", id: "tc_c1", name: "calc", arguments: { expr: "1+1" } },
							{ type: "toolCall", id: "tc_w1", name: "write_f", arguments: { path: "a.md" } },
						]);
					}
					return asstMsg([{ type: "text", text: "done" }], "stop");
				}),
				tools: [
					{
						tool: {
							name: "calc",
							label: "calc",
							description: "calc",
							parameters: obj({ expr: str() }),
							execute: async () => ({ content: [{ type: "text", text: "2" }], details: {} }),
						},
					},
					{
						tool: {
							name: "write_f",
							label: "write_f",
							description: "write_f",
							parameters: obj({ path: str() }),
							execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
						},
						replay: "never",
						requiresApproval: true,
					},
				],
			});
			const sub = rt.submit(sid, "go");
			await rt.waitForRun(sid, sub.runId);
			// Simulate corrupted DB missing tc_c1 toolResult before approval
			rt.getDatabase().prepare("DELETE FROM messages WHERE run_id = ? AND tool_call_id = 'tc_c1'").run(sub.runId);
			const p = rt.getPendingRequests(sid)[0];
			rt.decideApproval(sid, p.id, { approved: true });
			await rt.waitForRun(sid, sub.runId);
			const run = rt.getRun(sid, sub.runId)!;
			expect(run.status).toBe("failed");
			expect(run.errorSummary).toBe("Transcript has unpaired tool calls; refusing to continue.");
		} finally {
			rt.close();
		}
	});
});

describe("SR-2: blocked approvals are permanently consumed and matched deterministically", () => {
	it("consumes blocked approval on version conflict under frozen clock and completes retry safely", async () => {
		const dir = makeTempDir("mb-sr2-");
		const rt = new Runtime({
			dbPath: path.join(dir, "rt.db"),
			defaultModel: makeFakeModel(),
			now: () => 1801623600000,
		});
		let version = "v1";
		const executedVersions: string[] = [];
		try {
			const sid = "w_sr2";
			rt.createSession({ id: sid, role: "worker", systemPrompt: "test" });
			rt.configureSession(sid, {
				model: makeFakeModel(),
				streamFn: makeStream((idx) => {
					if (idx === 0)
						return asstMsg([{ type: "toolCall", id: "tc_p1", name: "patch_f", arguments: { path: "p.md" } }]);
					if (idx === 1)
						return asstMsg([{ type: "toolCall", id: "tc_p2", name: "patch_f", arguments: { path: "p.md" } }]);
					if (idx === 2)
						return asstMsg([{ type: "toolCall", id: "tc_p3", name: "patch_f", arguments: { path: "p.md" } }]);
					return asstMsg([{ type: "text", text: "done" }], "stop");
				}),
				tools: [
					{
						tool: {
							name: "patch_f",
							label: "patch_f",
							description: "patch_f",
							parameters: obj({ path: str() }),
							execute: async () => {
								executedVersions.push(version);
								return { content: [{ type: "text", text: `patched@${version}` }], details: {} };
							},
						},
						replay: "never",
						requiresApproval: true,
						getResourceVersion: async () => version,
					},
				],
			});

			const sub = rt.submit(sid, "patch");
			await rt.waitForRun(sid, sub.runId);
			const p1 = rt.getPendingRequests(sid)[0];
			version = "v2";
			rt.decideApproval(sid, p1.id, { approved: true });
			await rt.waitForRun(sid, sub.runId);

			// Second consecutive conflict under identical frozen timestamp!
			const p2 = rt.getPendingRequests(sid)[0];
			expect(p2.toolCallId).toBe("tc_p2");
			version = "v3";
			rt.decideApproval(sid, p2.id, { approved: true });
			await rt.waitForRun(sid, sub.runId);

			// Third attempt matches current version v3 and executes exactly once!
			const p3 = rt.getPendingRequests(sid)[0];
			expect(p3.toolCallId).toBe("tc_p3");
			rt.decideApproval(sid, p3.id, { approved: true });
			await rt.waitForRun(sid, sub.runId);

			const run = rt.getRun(sid, sub.runId)!;
			expect(run.status).toBe("completed");
			expect(executedVersions).toEqual(["v3"]);

			const blockedReasons = rt
				.listEvents(sid, sub.runId)
				.filter((e) => e.type === "approval.blocked")
				.map((e) => String(e.payload.reason));
			expect(blockedReasons).toHaveLength(2);
			expect(blockedReasons.every((r) => r.includes("target resource version changed"))).toBe(true);
			expect(blockedReasons.some((r) => r.includes("is unavailable in the current session"))).toBe(false);

			// Every resolved approval (blocked OR executed) is permanently consumed
			const allPending = rt.getPendingRequests(sid, true);
			expect(allPending).toHaveLength(3);
			expect(allPending.every((p) => p.consumedAt !== undefined)).toBe(true);
		} finally {
			rt.close();
		}
	});

	it("rejects stale mismatched approval cleanly without claiming tool is unavailable", async () => {
		const dir = makeTempDir("mb-sr2-stale-");
		const rt = new Runtime({
			dbPath: path.join(dir, "rt.db"),
			defaultModel: makeFakeModel(),
			now: () => 1801623600000,
		});
		let executed = 0;
		try {
			const sid = "w_stale";
			rt.createSession({ id: sid, role: "worker", systemPrompt: "test" });
			rt.configureSession(sid, {
				model: makeFakeModel(),
				streamFn: makeStream((idx) => {
					if (idx === 0)
						return asstMsg([{ type: "toolCall", id: "tc_new", name: "patch_f", arguments: { path: "p.md" } }]);
					return asstMsg([{ type: "text", text: "done" }], "stop");
				}),
				tools: [
					{
						tool: {
							name: "patch_f",
							label: "patch_f",
							description: "patch_f",
							parameters: obj({ path: str() }),
							execute: async () => {
								executed++;
								return { content: [{ type: "text", text: "patched" }], details: {} };
							},
						},
						replay: "never",
						requiresApproval: true,
					},
				],
			});

			const sub = rt.submit(sid, "patch");
			await rt.waitForRun(sid, sub.runId);
			// Inject a simulated legacy unconsumed approved request for a non-matching old toolCallId
			rt.getDatabase()
				.prepare(
					`INSERT INTO pending_requests (id, session_id, run_id, epoch, kind, status, prompt, tool_call_id, tool_name, args_hash, created_at, resolved_at, consumed_at)
					 VALUES ('apr_legacy_stale', ?, ?, 1, 'approval', 'approved', 'old', 'tc_old_deleted', 'patch_f', 'deadbeef', 1801623600000, 1801623600000, NULL)`,
				)
				.run(sid, sub.runId);
			const pNew = rt.getPendingRequests(sid)[0];
			expect(pNew.toolCallId).toBe("tc_new");
			rt.decideApproval(sid, pNew.id, { approved: true });
			await rt.waitForRun(sid, sub.runId);

			expect(executed).toBe(1);
			expect(rt.getRun(sid, sub.runId)?.status).toBe("completed");
			const legacyRow = rt.getPendingRequests(sid, true).find((p) => p.id === "apr_legacy_stale");
			expect(legacyRow?.consumedAt).toBeDefined();
		} finally {
			rt.close();
		}
	});
});

describe("RC-1: file_list distinguishes missing, empty, and non-empty writable roots without leaks", () => {
	it("distinguishes no writable root vs empty writable root vs non-empty writable root", async () => {
		const base = makeTempDir("mb-rc1-");
		const ro = path.join(base, "read-only-dir");
		const rw = path.join(base, "writable-dir");
		fs.mkdirSync(ro, { recursive: true });
		fs.mkdirSync(rw, { recursive: true });
		fs.writeFileSync(path.join(ro, "doc.txt"), "hello", "utf8");
		// Hide sensitive file inside rw to verify we never leak its existence
		fs.writeFileSync(path.join(rw, ".env"), "SECRET=1", "utf8");

		// 1. No writable root at all
		const roOnlyTool = createFileListTool({ readRoots: [ro], writeRoots: [] });
		const rNone = await roOnlyTool.execute("t1", {});
		const tNone = rNone.content[0].type === "text" ? rNone.content[0].text : "";
		expect(tNone).toContain("writableRoots=0");
		expect(tNone).not.toContain(base);

		// 2. Empty visible writable root (with hidden .env) + non-empty read root
		const mixedTool = createFileListTool({ readRoots: [ro], writeRoots: [rw] });
		const rEmpty = await mixedTool.execute("t2", {});
		const tEmpty = rEmpty.content[0].type === "text" ? rEmpty.content[0].text : "";
		expect(tEmpty).toContain("writableRoots=1");
		expect(tEmpty).toContain('"writable-dir" (0 visible entries)');
		expect(tEmpty).toContain("create-only requests require outer file_write if granted, approval, refuse overwrite");
		expect(tEmpty).not.toContain(":empty");
		expect(tEmpty).not.toContain(".env");
		expect(tEmpty).not.toContain(base);
		expect(rEmpty.details.writableRoots).toEqual([
			{ label: "writable-dir", state: "no-visible-entries", visibleEntries: 0, inScope: true, rootWritable: true },
		]);

		// 3. Non-empty writable root
		fs.writeFileSync(path.join(rw, "out.md"), "ok", "utf8");
		const rNonEmpty = await mixedTool.execute("t3", {});
		const tNonEmpty = rNonEmpty.content[0].type === "text" ? rNonEmpty.content[0].text : "";
		expect(tNonEmpty).toContain("writableRoots=1");
		expect(tNonEmpty).toContain('"writable-dir" (1 visible)');
		expect(rNonEmpty.details.writableRoots).toEqual([
			{ label: "writable-dir", state: "non-empty", visibleEntries: 1, inScope: true, rootWritable: true },
		]);
		expect(tNonEmpty).not.toContain(base);

		// 4. Truncation before visiting writable root must NOT report empty
		fs.writeFileSync(path.join(ro, "doc2.txt"), "world", "utf8");
		const rTrunc = await mixedTool.execute("t4", { maxEntries: 1 });
		const tTrunc = rTrunc.content[0].type === "text" ? rTrunc.content[0].text : "";
		expect(tTrunc).toContain("truncated=true");
		expect(tTrunc).toContain('"writable-dir" (scan incomplete)');
		expect(tTrunc).not.toContain("0 visible entries");
		expect(rTrunc.details.writableRoots).toEqual([
			{ label: "writable-dir", state: "not-fully-scanned", inScope: true, rootWritable: true },
		]);

		// 5. Filtered path inside read-only root must NOT leak writable root contents or claim writableRoots=0
		const roSub = path.join(ro, "sub");
		fs.mkdirSync(roSub, { recursive: true });
		fs.writeFileSync(path.join(roSub, "inner.txt"), "in", "utf8");
		const rScoped = await mixedTool.execute("t5", { path: "sub" });
		const tScoped = rScoped.content[0].type === "text" ? rScoped.content[0].text : "";
		expect(tScoped).toContain("writableRoots=1");
		expect(tScoped).toContain("read-only");
		expect(tScoped).toContain("outside current path");
		expect(rScoped.details.writableRoots).toEqual([
			{ label: "writable-dir", state: "outside-scope", inScope: false, rootWritable: true },
		]);
		expect(tScoped).not.toContain("out.md");
		expect(tScoped).not.toContain(base);
	});

	it("disambiguates same-name read-only root, safely quotes special-char root names, marks broken links incomplete, keeps projection parity, and enforces approval/deny/no-overwrite", async () => {
		const base = makeTempDir("mb-rc1-indep-");
		const roSame = path.join(base, "secret-parent-ro", "shared");
		const rwSame = path.join(base, "secret-parent-rw", "shared");
		fs.mkdirSync(roSame, { recursive: true });
		fs.mkdirSync(rwSame, { recursive: true });
		fs.writeFileSync(path.join(roSame, "ref.txt"), "read-only ref", "utf8");

		// 1. Same-name read-only root vs empty writable root -> unambiguous #rw suffix, zero parent path leak.
		const sameTool = createFileListTool({ readRoots: [roSame], writeRoots: [rwSame] });
		const rSame = await sameTool.execute("s1", {});
		const tSame = rSame.content[0].type === "text" ? rSame.content[0].text : "";
		expect(tSame).toContain('"shared#rw" (0 visible entries)');
		expect(tSame).toContain("[read-only|shared] file: ref.txt");
		expect(tSame).not.toContain("secret-parent-ro");
		expect(tSame).not.toContain("secret-parent-rw");
		expect(rSame.details.entries).toHaveLength(1); // No fake synthetic directory entry injected.
		expect(rSame.details.writableRoots).toEqual([
			{ label: "shared#rw", state: "no-visible-entries", visibleEntries: 0, inScope: true, rootWritable: true },
		]);

		// 1b. Windows case-insensitive basename collision (read-only Docs vs writable docs).
		if (process.platform === "win32") {
			const roCase = path.join(base, "case-ro", "Docs");
			const rwCase = path.join(base, "case-rw", "docs");
			fs.mkdirSync(roCase, { recursive: true });
			fs.mkdirSync(rwCase, { recursive: true });
			fs.writeFileSync(path.join(roCase, "guide.txt"), "ro", "utf8");
			const caseTool = createFileListTool({ readRoots: [roCase], writeRoots: [rwCase] });
			const rCase = await caseTool.execute("scase", {});
			const tCase = rCase.content[0].type === "text" ? rCase.content[0].text : "";
			expect(tCase).toContain('"docs#rw" (0 visible entries)');
			expect(tCase).toContain("[read-only|Docs] file: guide.txt");
			expect(tCase).not.toContain("case-ro");
			expect(tCase).not.toContain("case-rw");
			expect(rCase.details.writableRoots?.[0]?.label).toBe("docs#rw");
		}

		// 2. Special chars / quotes / colons / commas in writable root name stay safely JSON-escaped.
		const specialName = "drafts,out(中文);x";
		const rwSpecial = path.join(base, specialName);
		fs.mkdirSync(rwSpecial, { recursive: true });
		const specialTool = createFileListTool({ readRoots: [roSame], writeRoots: [rwSpecial] });
		const rSpec = await specialTool.execute("s2", {});
		const tSpec = rSpec.content[0].type === "text" ? rSpec.content[0].text : "";
		expect(tSpec).toContain(`${JSON.stringify(specialName)} (0 visible entries)`);
		expect(rSpec.details.writableRoots).toEqual([
			{ label: specialName, state: "no-visible-entries", visibleEntries: 0, inScope: true, rootWritable: true },
		]);

		// 3. Projection parity with run_code projectToolResult (exact same structured writableRoots, zero fake paths).
		const { projectToolResult } = await import("../src/tools/run-code/projection.ts");
		const proj = projectToolResult("file_list", {
			ok: true,
			isError: false,
			text: tSpec,
			details: rSpec.details as unknown as Record<string, unknown>,
		});
		expect((proj.data as any)?.writableRoots).toEqual(rSpec.details.writableRoots);
		expect((proj.data as any)?.paths).toEqual(["ref.txt"]);

		// 4. Broken symlink inside empty writable root AND scoped writable subdir MUST report scan incomplete (not empty).
		const rwBroken = path.join(base, "broken-rw");
		const rwSubBroken = path.join(rwBroken, "nested");
		fs.mkdirSync(rwSubBroken, { recursive: true });
		let symlinkCreated = false;
		try {
			fs.symlinkSync(path.join(base, "does-not-exist-target"), path.join(rwBroken, "dangling.txt"));
			fs.symlinkSync(path.join(base, "does-not-exist-sub"), path.join(rwSubBroken, "dangling-sub.txt"));
			symlinkCreated = true;
		} catch {
			// Windows without symlink privilege may reject symlink creation; skip only the OS-gated check.
		}
		if (symlinkCreated) {
			const brokenTool = createFileListTool({ readRoots: [], writeRoots: [rwBroken] });
			const rBrk = await brokenTool.execute("sb1", {});
			const tBrk = rBrk.content[0].type === "text" ? rBrk.content[0].text : "";
			expect(tBrk).toContain('"broken-rw" (scan incomplete)');
			expect(rBrk.details.writableRoots?.[0]?.state).toBe("not-fully-scanned");

			const rBrkSub = await brokenTool.execute("sb2", { path: "nested" });
			const tBrkSub = rBrkSub.content[0].type === "text" ? rBrkSub.content[0].text : "";
			expect(tBrkSub).toContain("scope=read-write (scan incomplete)");
			expect(rBrkSub.details.writableRoots?.[0]?.state).toBe("not-fully-scanned");
		}

		// 5. Real Runtime end-to-end: discover empty write root -> request file_write approval -> deny (no file) -> approve (created once) -> overwrite refused.
		const { createFileWriteTool, describeFileWriteApproval } = await import("../src/tools/index.ts");
		const rtDir = makeTempDir("mb-rc1-rt-");
		const rwReal = path.join(rtDir, "out-notes");
		fs.mkdirSync(rwReal, { recursive: true });
		const rt = new Runtime({
			dbPath: path.join(rtDir, "rt.db"),
			defaultModel: makeFakeModel(),
			streamFn: makeStream((idx) => {
				if (idx === 0) {
					return asstMsg([{ type: "toolCall", id: "fl1", name: "file_list", arguments: {} }]);
				}
				if (idx === 1) {
					return asstMsg([
						{ type: "toolCall", id: "fw1", name: "file_write", arguments: { path: "memo.md", content: "v1" } },
					]);
				}
				if (idx === 2) {
					return asstMsg([
						{ type: "toolCall", id: "fw2", name: "file_write", arguments: { path: "memo.md", content: "v1" } },
					]);
				}
				if (idx === 3) {
					return asstMsg([
						{
							type: "toolCall",
							id: "fw3",
							name: "file_write",
							arguments: { path: "memo.md", content: "overwrite" },
						},
					]);
				}
				return asstMsg([{ type: "text", text: "done" }], "stop");
			}),
		});
		try {
			rt.createSession({
				id: "w_ind",
				role: "worker",
				tools: [
					{ tool: createFileListTool({ readRoots: [roSame], writeRoots: [rwReal] }), replay: "safe" },
					{
						tool: createFileWriteTool({ allowedWriteRoots: [rwReal] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
			});
			const sub = rt.submit("w_ind", "create memo");
			await waitFor(() => rt.getPendingRequests("w_ind", false).length === 1, "first write approval");
			const p1 = rt.getPendingRequests("w_ind", false)[0]!;
			rt.decideApproval("w_ind", p1.id, { approved: false, note: "deny first" });

			await waitFor(() => rt.getPendingRequests("w_ind", false).length === 1, "second write approval");
			expect(fs.existsSync(path.join(rwReal, "memo.md"))).toBe(false);
			const p2 = rt.getPendingRequests("w_ind", false)[0]!;
			rt.decideApproval("w_ind", p2.id, { approved: true });

			await waitFor(() => rt.getPendingRequests("w_ind", false).length === 1, "overwrite approval attempt");
			const p3 = rt.getPendingRequests("w_ind", false)[0]!;
			rt.decideApproval("w_ind", p3.id, { approved: true });

			await rt.waitForRun("w_ind", sub.runId);
			const histText = rt
				.getHistory("w_ind")
				.map((m) => JSON.stringify(m.message))
				.join("\n");
			expect(histText).toContain('\\"out-notes\\" (0 visible entries)');
			expect(histText).toContain("outer file_write if granted, approval, refuse overwrite");
			expect(fs.readFileSync(path.join(rwReal, "memo.md"), "utf8")).toBe("v1");
			expect(histText).toContain("ALREADY_EXISTS");
		} finally {
			await rt.close();
		}
	});
});

describe("SR-3: run.limit_reached delivers once to Secretary across live, flush, and restart", () => {
	it("delivers max_turns and max_tool_calls termination once with exact limit metadata", async () => {
		const dir = makeTempDir("mb-sr3-");
		const dbPath = path.join(dir, "rt.db");
		const rt = new Runtime({ dbPath, defaultModel: makeFakeModel() });
		const coord = new SecretaryCoordinator({
			runtime: rt,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ model: makeFakeModel(), tools: [] }),
		});
		try {
			const secId = "sec_sr3";
			const wTurns = "wrk_turns";
			const wTools = "wrk_tools";
			rt.createSession({ id: secId, role: "secretary", systemPrompt: "sec" });
			rt.createSession({ id: wTurns, role: "worker", parentSessionId: secId, systemPrompt: "wrk" });
			rt.createSession({ id: wTools, role: "worker", parentSessionId: secId, systemPrompt: "wrk" });
			rt.configureSession(secId, {
				model: makeFakeModel(),
				streamFn: makeStream(() => asstMsg([{ type: "text", text: "ack" }], "stop")),
				tools: [],
			});
			const noopTool = {
				tool: {
					name: "noop",
					label: "noop",
					description: "noop",
					parameters: obj({ x: str() }),
					execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
				},
			};
			let tcSeq = 0;
			rt.configureSession(wTurns, {
				model: makeFakeModel(),
				limits: { maxTurns: 2, maxToolCalls: 20 },
				streamFn: makeStream(() =>
					asstMsg([{ type: "toolCall", id: `t_${++tcSeq}`, name: "noop", arguments: { x: "1" } }]),
				),
				tools: [noopTool],
			});
			rt.configureSession(wTools, {
				model: makeFakeModel(),
				limits: { maxTurns: 10, maxToolCalls: 1 },
				streamFn: makeStream(() =>
					asstMsg([{ type: "toolCall", id: `c_${++tcSeq}`, name: "noop", arguments: { x: "1" } }]),
				),
				tools: [noopTool],
			});

			coord.start();
			const r1 = rt.submit(wTurns, "loop turns");
			const r2 = rt.submit(wTools, "loop tools");
			await rt.waitForRun(wTurns, r1.runId);
			await rt.waitForRun(wTools, r2.runId);
			await new Promise((r) => setTimeout(r, 30));
			await rt.waitForSessionIdle(secId);

			// Calling deliverPending repeatedly must NEVER duplicate notifications
			const dup = coord.deliverPending(secId);
			expect(dup.delivered).toHaveLength(0);

			const secRuns = rt.listRuns(secId);
			expect(secRuns).toHaveLength(2);
			const prompts = secRuns.map((r) => r.promptText);
			expect(
				prompts.some((p) => p.includes('"eventType":"run.limit_reached"') && p.includes('"limitKind":"max_turns"')),
			).toBe(true);
			expect(
				prompts.some(
					(p) => p.includes('"eventType":"run.limit_reached"') && p.includes('"limitKind":"max_tool_calls"'),
				),
			).toBe(true);
			expect(prompts.every((p) => p.includes('"status":"failed"'))).toBe(true);
		} finally {
			coord.stop();
			rt.close();
		}
	});
});
