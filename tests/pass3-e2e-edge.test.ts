import fs from "node:fs";
import path from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { Runtime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/coordinator.ts";
import {
	createFileListTool,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileReadTool,
	createFileWriteTool,
	sha256BufferHex,
} from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";

function fakeModel(): Model<"openai-completions"> {
	return {
		id: "fake-e2e-model",
		name: "fake-e2e-model",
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

function asst(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "fake",
		model: "fake-e2e-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1802000000000,
	};
}

function seqStream(builder: (idx: number) => AssistantMessage) {
	let i = 0;
	return () => {
		const stream = createAssistantMessageEventStream();
		const idx = i++;
		queueMicrotask(() => {
			const msg = builder(idx);
			stream.push({ type: "done", reason: msg.stopReason as never, message: msg });
		});
		return stream;
	};
}

describe("Independent Pass^3 E2E & Edge Scenarios", () => {
	it("E2E: empty writable root + parallel [read, write] sync approve + frozen-clock patch conflict preserves external edits + max_turns restart recovery", async () => {
		const base = makeTempDir("mb-p3-e2e-");
		const ro = path.join(base, "inbox");
		const rw = path.join(base, "outbox");
		fs.mkdirSync(ro, { recursive: true });
		fs.mkdirSync(rw, { recursive: true });
		fs.writeFileSync(path.join(ro, "fees.csv"), "item,amount\nroom,100\ntea,50\n", "utf8");
		const dbPath = path.join(base, "state.db");
		const frozenNow = () => 1802000000000;

		const listTool = createFileListTool({ readRoots: [ro], writeRoots: [rw] });
		const readTool = createFileReadTool({ allowedRoots: [ro, rw] });
		const writeTool = createFileWriteTool({ allowedWriteRoots: [rw] });
		const patchTool = createFilePatchTool({ allowedWriteRoots: [rw] });
		const getPatchVer = createFilePatchVersionGetter([rw]);

		const rt = new Runtime({ dbPath, defaultModel: fakeModel(), now: frozenNow });
		const coord = new SecretaryCoordinator({
			runtime: rt,
			capabilities: {
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: true,
				hasFilePatch: true,
				hasCalculate: false,
			},
			createWorkerBinding: () => ({ model: fakeModel(), tools: [] }),
		});

		const observedListTexts: string[] = [];
		const filePath = path.join(rw, "summary.md");
		let externalEditApplied = false;
		let approvalStep = 0;

		try {
			const secId = "sec_e2e";
			const wrkOk = "wrk_ok";
			const wrkLim = "wrk_lim";
			rt.createSession({ id: secId, role: "secretary", systemPrompt: "sec" });
			rt.createSession({ id: wrkOk, role: "worker", parentSessionId: secId, systemPrompt: "wrk" });
			rt.createSession({ id: wrkLim, role: "worker", parentSessionId: secId, systemPrompt: "wrk" });

			rt.configureSession(secId, {
				model: fakeModel(),
				streamFn: seqStream(() => asst([{ type: "text", text: "noted" }], "stop")),
				tools: [],
			});

			rt.configureSession(wrkOk, {
				model: fakeModel(),
				limits: { maxTurns: 10, maxToolCalls: 20 },
				streamFn: seqStream((idx) => {
					if (idx === 0) return asst([{ type: "toolCall", id: "e_fl", name: "file_list", arguments: {} }]);
					if (idx === 1) {
						// Parallel batch [file_read, file_write] — read must be deferred, write approved synchronously
						return asst([
							{ type: "toolCall", id: "e_fr1", name: "file_read", arguments: { path: "fees.csv" } },
							{
								type: "toolCall",
								id: "e_fw",
								name: "file_write",
								arguments: { path: "summary.md", content: "# Summary\nTotal: 150\n" },
							},
						]);
					}
					if (idx === 2)
						return asst([
							{ type: "toolCall", id: "e_fr2", name: "file_read", arguments: { path: "summary.md" } },
						]);
					if (idx === 3) {
						// First patch carries version BEFORE external edit
						const v1 = sha256BufferHex(Buffer.from("# Summary\nTotal: 150\n", "utf8"));
						return asst([
							{
								type: "toolCall",
								id: "e_fp1",
								name: "file_patch",
								arguments: {
									path: "summary.md",
									expectedVersion: v1,
									patch: "*** Begin Patch\n*** Update File: summary.md\n@@\n # Summary\n Total: 150\n+Status: verified\n*** End Patch",
								},
							},
						]);
					}
					if (idx === 4) {
						// Re-read after conflict to preserve user's note
						return asst([
							{ type: "toolCall", id: "e_fr3", name: "file_read", arguments: { path: "summary.md" } },
						]);
					}
					if (idx === 5) {
						const currentBytes = fs.readFileSync(filePath);
						const v2 = sha256BufferHex(currentBytes);
						return asst([
							{
								type: "toolCall",
								id: "e_fp2",
								name: "file_patch",
								arguments: {
									path: "summary.md",
									expectedVersion: v2,
									patch: "*** Begin Patch\n*** Update File: summary.md\n@@\n # Summary\n Total: 150\n+Status: verified\n UserNote: keep-me\n*** End Patch",
								},
							},
						]);
					}
					return asst([{ type: "text", text: "all done" }], "stop");
				}),
				tools: [
					{
						tool: {
							...listTool,
							execute: async (id, params, sig) => {
								const r = await listTool.execute(id, params, sig);
								if (r.content[0]?.type === "text") observedListTexts.push(r.content[0].text);
								return r;
							},
						},
					},
					{ tool: readTool },
					{ tool: writeTool, replay: "never", requiresApproval: true },
					{
						tool: patchTool,
						replay: "never",
						requiresApproval: true,
						getResourceVersion: getPatchVer,
					},
				],
			});

			// Sync listener approves writes and injects an external edit right before approving e_fp1
			rt.subscribe((ev) => {
				if (ev.type === "run.waiting_approval" && ev.sessionId === wrkOk) {
					approvalStep++;
					if (ev.payload.toolCallId === "e_fp1" && !externalEditApplied) {
						externalEditApplied = true;
						fs.writeFileSync(filePath, "# Summary\nTotal: 150\nUserNote: keep-me\n", "utf8");
					}
					rt.decideApproval(wrkOk, String(ev.payload.askId), { approved: true });
				}
			});

			const subOk = rt.submit(wrkOk, "summarize");
			await rt.waitForRun(wrkOk, subOk.runId);
			await rt.waitForSessionIdle(wrkOk);

			expect(approvalStep).toBe(3);
			expect(observedListTexts[0]).toContain("writableRoots=1");
			expect(observedListTexts[0]).toContain('"outbox" (0 visible entries)');
			expect(observedListTexts[0]).toContain(
				"create-only requests require outer file_write if granted, approval, refuse overwrite",
			);
			expect(observedListTexts[0]).not.toContain(base);

			// Final file preserves external edit AND applies patch!
			expect(fs.readFileSync(filePath, "utf8")).toBe("# Summary\nTotal: 150\nStatus: verified\nUserNote: keep-me\n");
			expect(rt.getRun(wrkOk, subOk.runId)?.status).toBe("completed");

			const blocked = rt
				.listEvents(wrkOk, subOk.runId)
				.filter((e) => e.type === "approval.blocked")
				.map((e) => String(e.payload.reason));
			expect(blocked).toHaveLength(1);
			expect(blocked[0]).toContain("target resource version changed");

			// Second worker hits max_turns BEFORE coordinator is started -> test restart recovery delivery!
			let tc = 0;
			rt.configureSession(wrkLim, {
				model: fakeModel(),
				limits: { maxTurns: 2, maxToolCalls: 10 },
				streamFn: seqStream(() =>
					asst([{ type: "toolCall", id: `lim_${++tc}`, name: "file_list", arguments: {} }]),
				),
				tools: [{ tool: listTool }],
			});
			const subLim = rt.submit(wrkLim, "stuck");
			await rt.waitForRun(wrkLim, subLim.runId);
			expect(rt.getRun(wrkLim, subLim.runId)?.status).toBe("failed");
		} finally {
			coord.stop();
			rt.close();
		}

		// Reopen fresh Runtime + SecretaryCoordinator after simulated restart
		const rt2 = new Runtime({ dbPath, defaultModel: fakeModel(), now: frozenNow });
		const coord2 = new SecretaryCoordinator({
			runtime: rt2,
			capabilities: {
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: true,
				hasFilePatch: true,
				hasCalculate: false,
			},
			createWorkerBinding: () => ({ model: fakeModel(), tools: [] }),
		});
		try {
			rt2.configureSession("sec_e2e", {
				model: fakeModel(),
				streamFn: seqStream(() => asst([{ type: "text", text: "post-restart ack" }], "stop")),
				tools: [],
			});
			const d1 = coord2.deliverPending("sec_e2e");
			const d2 = coord2.deliverPending("sec_e2e");
			await rt2.waitForSessionIdle("sec_e2e");

			expect(d1.delivered.filter((x) => x.eventType === "run.limit_reached")).toHaveLength(1);
			expect(d1.delivered.filter((x) => x.eventType === "run.completed")).toHaveLength(1);
			expect(d2.delivered).toHaveLength(0);
		} finally {
			coord2.stop();
			rt2.close();
		}
	});

	it("file_list handles both-empty, same-basename multi-write-root, ./ and .\\ variants, and empty scoped write subdir", async () => {
		const base = makeTempDir("mb-rc1-edge-");
		const roEmpty = path.join(base, "ro-empty");
		const wA = path.join(base, "team-a", "out");
		const wB = path.join(base, "team-b", "out");
		fs.mkdirSync(roEmpty, { recursive: true });
		fs.mkdirSync(wA, { recursive: true });
		fs.mkdirSync(wB, { recursive: true });
		fs.writeFileSync(path.join(wB, "report.md"), "ok", "utf8");

		const tool = createFileListTool({ readRoots: [roEmpty], writeRoots: [wA, wB] });
		for (const variant of [undefined, ".", "./", ".\\"]) {
			const res = await tool.execute("v", variant ? { path: variant } : {});
			const txt = res.content[0].type === "text" ? res.content[0].text : "";
			expect(txt).toContain("writableRoots=2");
			expect(txt).toContain('"out#1" (0 visible entries)');
			expect(txt).toContain('"out#2" (1 visible)');
			expect(txt).not.toContain(base);
			expect(txt).not.toContain("team-a");
			expect(txt).not.toContain("team-b");
		}

		// Both ro and rw empty
		const wEmptyOnly = path.join(base, "empty-only");
		fs.mkdirSync(wEmptyOnly, { recursive: true });
		const bothEmptyTool = createFileListTool({ readRoots: [roEmpty], writeRoots: [wEmptyOnly] });
		const rBoth = await bothEmptyTool.execute("be", {});
		const tBoth = rBoth.content[0].type === "text" ? rBoth.content[0].text : "";
		expect(tBoth).toContain("entries=0 truncated=false writableRoots=1");
		expect(tBoth).toContain('"empty-only" (0 visible entries)');
		expect(tBoth).toContain("(no visible entries)");
		expect(tBoth).not.toContain("guaranteed");

		// Scoped path into empty write subdir
		const emptySub = path.join(wEmptyOnly, "drafts");
		fs.mkdirSync(emptySub, { recursive: true });
		const rSub = await bothEmptyTool.execute("sub", { path: "drafts" });
		const tSub = rSub.content[0].type === "text" ? rSub.content[0].text : "";
		expect(tSub).toContain("scope=read-write (0 visible entries)");
		expect(tSub).not.toContain(base);
		expect(rSub.details.writableRoots).toEqual([
			{ label: "empty-only", state: "no-visible-entries", visibleEntries: 0, inScope: true, rootWritable: true },
		]);
	});

	it("SR-2: genuine missing tool spec still reports unavailable and consumes the approval; explicit deny after conflict leaves external file untouched", async () => {
		const dir = makeTempDir("mb-sr2-edge-");
		const rw = path.join(dir, "rw");
		fs.mkdirSync(rw, { recursive: true });
		const target = path.join(rw, "note.md");
		fs.writeFileSync(target, "v1\n", "utf8");
		const rt = new Runtime({ dbPath: path.join(dir, "s.db"), defaultModel: fakeModel(), now: () => 1802000000000 });
		try {
			const sid = "w_miss";
			rt.createSession({ id: sid, role: "worker", systemPrompt: "w" });
			const patchTool = createFilePatchTool({ allowedWriteRoots: [rw] });
			rt.configureSession(sid, {
				model: fakeModel(),
				streamFn: seqStream((idx) => {
					if (idx === 0) {
						return asst([
							{
								type: "toolCall",
								id: "tc_m1",
								name: "file_patch",
								arguments: {
									path: "note.md",
									expectedVersion: sha256BufferHex(Buffer.from("v1\n", "utf8")),
									patch: "*** Begin Patch\n*** Update File: note.md\n@@\n-v1\n+v2\n*** End Patch",
								},
							},
						]);
					}
					return asst([{ type: "text", text: "stopped" }], "stop");
				}),
				tools: [{ tool: patchTool, replay: "never", requiresApproval: true }],
			});
			const sub = rt.submit(sid, "patch");
			await rt.waitForRun(sid, sub.runId);
			// Remove file_patch before approval resolves -> genuine unavailable tool!
			rt.configureSession(sid, { tools: [] });
			const p = rt.getPendingRequests(sid)[0];
			rt.decideApproval(sid, p.id, { approved: true });
			await rt.waitForRun(sid, sub.runId);
			const blocked = rt.listEvents(sid, sub.runId).filter((e) => e.type === "approval.blocked");
			expect(blocked).toHaveLength(1);
			expect(String(blocked[0].payload.reason)).toContain('tool "file_patch" is unavailable in the current session');
			expect(rt.getPendingRequests(sid, true)[0].consumedAt).toBeDefined();
			expect(fs.readFileSync(target, "utf8")).toBe("v1\n");
		} finally {
			rt.close();
		}

		// Explicit deny after version conflict preserves external edit
		const rt2 = new Runtime({ dbPath: path.join(dir, "s2.db"), defaultModel: fakeModel(), now: () => 1802000000000 });
		try {
			const sid = "w_deny";
			let ver = "v1";
			let execs = 0;
			rt2.createSession({ id: sid, role: "worker", systemPrompt: "w" });
			rt2.configureSession(sid, {
				model: fakeModel(),
				streamFn: seqStream((idx) => {
					if (idx === 0) return asst([{ type: "toolCall", id: "d1", name: "p", arguments: { path: "note.md" } }]);
					if (idx === 1) return asst([{ type: "toolCall", id: "d2", name: "p", arguments: { path: "note.md" } }]);
					return asst([{ type: "text", text: "respected deny" }], "stop");
				}),
				tools: [
					{
						tool: {
							name: "p",
							label: "p",
							description: "p",
							parameters: obj({ path: str() }),
							execute: async () => {
								execs++;
								return { content: [{ type: "text", text: "bad" }], details: {} };
							},
						},
						replay: "never",
						requiresApproval: true,
						getResourceVersion: async () => ver,
					},
				],
			});
			const sub = rt2.submit(sid, "patch");
			await rt2.waitForRun(sid, sub.runId);
			ver = "v2";
			rt2.decideApproval(sid, rt2.getPendingRequests(sid)[0].id, { approved: true });
			await rt2.waitForRun(sid, sub.runId);
			rt2.decideApproval(sid, rt2.getPendingRequests(sid)[0].id, { approved: false, note: "cancel" });
			await rt2.waitForRun(sid, sub.runId);
			expect(execs).toBe(0);
			expect(rt2.getRun(sid, sub.runId)?.status).toBe("completed");
		} finally {
			rt2.close();
		}
	});
});
