import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { openRuntime } from "../src/runtime/index.ts";
import { createCalculateTool } from "../src/tools/index.ts";
import { startGateway } from "./helpers/gateway.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";

const { sendCall, sendText } = responses(5, 5);

describe("M3 runtime generic regressions", () => {
	it("advances queued session runs when the active run suspends for waiting_input under maxConcurrentRuns=1", async () => {
		const dir = makeTempDir("mini-buddy-rt-m3-");
		let seq = 0;
		const { models, model, authSource } = await startGateway((body, res) => {
			seq++;
			const headerText = JSON.stringify(body.instructions ?? "") + JSON.stringify((body.input ?? []).slice(0, 1));
			if (headerText.includes("[CHILD]")) {
				return sendText(res, "child-finished", `r_${seq}`);
			}
			const hasToolOut = (body.input ?? []).some((x: any) => x.type === "function_call_output");
			if (!hasToolOut) {
				return sendCall(res, `c_${seq}`, "enqueue_child", {}, `r_${seq}`);
			}
			return sendCall(res, `ask_${seq}`, "ask_user", { question: "need confirmation?" }, `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			maxConcurrentRuns: 1,
		});
		onTestFinished(() => runtime.close());

		let childId = "";
		let childRunId = "";
		const parent = runtime.createSession({
			id: "parent_suspend",
			tools: [
				{
					name: "enqueue_child",
					label: "Enqueue Child",
					description: "Queue a child run while holding the sole slot",
					parameters: obj({}),
					execute: async () => {
						const child = runtime.createSession({ id: "child_suspend", systemPrompt: "[CHILD]" });
						childId = child.id;
						childRunId = runtime.submit(child.id, "do child work").runId;
						return { content: [{ type: "text", text: "queued" }], details: {} };
					},
				},
			],
		});

		const parentRun = runtime.submit(parent.id, "start");
		await runtime.waitForRun(parent.id, parentRun.runId);
		expect(runtime.getRun(parent.id, parentRun.runId)?.status).toBe("waiting_input");

		// Wait explicitly on status change (bounded) — must NOT require manual startPending()!
		const deadline = Date.now() + 1_000;
		while (Date.now() < deadline) {
			if (runtime.getRun(childId, childRunId)?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(runtime.getRun(childId, childRunId)?.status).toBe("completed");
	});

	it("emits tool.completed exactly once per executed tool call", async () => {
		const dir = makeTempDir("mini-buddy-rt-m3-");
		let seq = 0;
		const { models, model, authSource } = await startGateway((body, res) => {
			seq++;
			const hasToolOut = (body.input ?? []).some((x: any) => x.type === "function_call_output");
			if (!hasToolOut) {
				return sendCall(res, `calc_${seq}`, "calculate", { expression: "21*2" }, `r_${seq}`);
			}
			return sendText(res, "42", `r_${seq}`);
		});

		const { runtime } = openRuntime({
			dbPath: path.join(dir, "rt.db"),
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			maxConcurrentRuns: 1,
		});
		onTestFinished(() => runtime.close());

		const sess = runtime.createSession({ id: "s_single_evt", tools: [createCalculateTool()] });
		const run = runtime.submit(sess.id, "calc 21*2");
		await runtime.waitForRun(sess.id, run.runId);

		const completedEvents = runtime.listEvents(sess.id, run.runId).filter((e) => e.type === "tool.completed");
		expect(completedEvents).toHaveLength(1);
		expect(completedEvents[0]?.payload.toolName).toBe("calculate");
		expect(completedEvents[0]?.payload.attempt).toBe(1);
	});

	it("rejects legacy M2 (v3) databases and enforces sourceEventId deduplication on v7", async () => {
		const dir = makeTempDir("mini-buddy-rt-m3-");
		const legacyPath = path.join(dir, "legacy-v3.db");
		const raw = new DatabaseSync(legacyPath);
		raw.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3');
		`);
		raw.close();

		const { models, model, authSource } = await startGateway((_b, res) => sendText(res, "ok", "r_1"));
		expect(() =>
			openRuntime({ dbPath: legacyPath, models, defaultModel: model, defaultAuthSource: authSource }),
		).toThrow(/Unsupported schema version 3/);

		const dbPath = path.join(dir, "v7.db");
		const { runtime } = openRuntime({
			dbPath,
			models,
			defaultModel: model,
			defaultAuthSource: authSource,
			maxConcurrentRuns: 1,
		});
		onTestFinished(() => runtime.close());

		// sourceEventId deduplication & idempotent submit return existing run without throwing.
		const p = runtime.createSession({ id: "parent_x", role: "secretary" });
		const c = runtime.createSession({ id: "child_x", role: "worker", parentSessionId: p.id });
		const cr = runtime.submit(c.id, "child work");
		await runtime.waitForRun(c.id, cr.runId);
		const ev = runtime.listEvents(c.id, cr.runId).find((e) => e.type === "run.completed")!;
		expect(runtime.listUndeliveredChildEvents({ parentSessionId: p.id, types: ["run.completed"] })).toHaveLength(1);

		const first = runtime.submit(p.id, "notice-1", { sourceEventId: ev.id, inputKind: "notice" });
		const second = runtime.submit(p.id, "notice-1-dup", { sourceEventId: ev.id, inputKind: "notice" });
		expect(second.runId).toBe(first.runId);
		expect(second.reused).toBe(true);
		expect(runtime.listUndeliveredChildEvents({ parentSessionId: p.id, types: ["run.completed"] })).toHaveLength(0);
		await runtime.waitForSessionIdle(p.id);
	});
});
