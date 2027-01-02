import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage, StreamFn } from "../src/engine/index.ts";
import { createWorkerBindingFactory } from "../src/host/secretary-host.ts";
import { insertEventTimeViews, partitionEphemeralViews } from "../src/runtime/context-hook.ts";
import { markTrailingTurnView, openRuntime } from "../src/runtime/index.ts";
import {
	createSecretaryReadOnlyFastPathTools,
	filterSkillsByScope,
	getToolBindingName,
	resolveWorkerToolScope,
	SecretaryCoordinator,
} from "../src/secretary/index.ts";
import type { SkillEntry } from "../src/tools/index.ts";

function makeFakeModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "custom",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

function makeMockStreamFn(replies: AssistantMessage[]): StreamFn {
	let idx = 0;
	return () => {
		const stream = createAssistantMessageEventStream();
		const msg = replies[idx++];
		queueMicrotask(() => {
			if (!msg) {
				stream.end();
				return;
			}
			stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
			stream.end();
		});
		return stream;
	};
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeAssistantMessage(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 12,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Phase 1: Secretary Core Optimizations", () => {
	it("bounds Secretary read-only fast-path tools strictly and rejects PDF/write/shell capabilities", async () => {
		const dir = makeTempDir("mb-fastpath-");
		fs.writeFileSync(path.join(dir, "small.txt"), "hello fast path\nline 2\n", "utf8");
		fs.writeFileSync(path.join(dir, "doc.pdf"), "%PDF-1.4 fake", "utf8");

		const specs = createSecretaryReadOnlyFastPathTools({
			readRoots: [dir],
			writeRoots: [],
			enableCalculate: true,
		});
		const names = specs.map((s) => s.tool.name).sort();
		expect(names).toEqual(["calculate", "file_list", "file_read"]);

		// Small file read succeeds
		const fileRead = specs.find((s) => s.tool.name === "file_read")!.tool;
		const smallRes = await fileRead.execute("tc_small", { path: "small.txt" });
		expect(smallRes.isError).not.toBe(true);
		expect((smallRes.content[0] as { text: string }).text).toContain("hello fast path");

		// PDF is rejected with delegation hint
		const pdfRes = await fileRead.execute("tc_pdf", { path: "doc.pdf" });
		expect(pdfRes.isError).toBe(true);
		expect((pdfRes.details as { code?: string }).code).toBe("FAST_PATH_DELEGATE_REQUIRED");
	});

	it("answers trivial read-only calculation in 1 Secretary turn without spawning a Worker", async () => {
		const dir = makeTempDir("mb-fastpath-e2e-");
		const model = makeFakeModel("sec-fast");
		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: model,
			defaultAuthSource: "test",
		});

		const streamFn = makeMockStreamFn([
			makeAssistantMessage(
				model,
				[{ type: "toolCall", id: "tc_calc_1", name: "calculate", arguments: { expression: "(12 + 8) * 3" } }],
				"toolUse",
			),
			makeAssistantMessage(model, [{ type: "text", text: "计算结果是 60。" }], "stop"),
		]);

		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: true, hasCalculate: true, hasFileList: true },
			createWorkerBinding: () => ({ tools: [], model, authSource: "test" }),
			secretaryBinding: { model, authSource: "test", streamFn },
			readOnlyFastPath: { readRoots: [dir], writeRoots: [], enableCalculate: true },
		});

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-fp" });
			const sub = coordinator.sendUserMessage(sec.id, "算一下 (12 + 8) * 3");
			const done = await runtime.waitForRun(sec.id, sub.runId);
			expect(done?.status).toBe("completed");
			expect(done?.resultText).toContain("60");
			// Zero Workers spawned!
			expect(runtime.listSessions({ parentSessionId: sec.id, role: "worker" })).toHaveLength(0);
		} finally {
			coordinator.stop();
			await runtime.close();
		}
	});

	it("keeps static prefix cache-stable across turns by placing trailing views before the latest boundary", () => {
		const systemMsg: AgentMessage = { role: "system", content: "Static Secretary System Prompt", timestamp: 0 };
		const turn1User: AgentMessage = { role: "user", content: "Turn 1 question", timestamp: 1 };
		const turn1Asst: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Turn 1 answer" }],
			api: "openai-completions",
			provider: "custom",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const turn2User: AgentMessage = { role: "user", content: "Turn 2 question", timestamp: 3 };

		const ptrView1 = markTrailingTurnView({
			role: "user",
			content: [{ type: "text", text: "[MEMORY_POINTERS]\n- decisions/a.md" }],
			timestamp: 0,
		});
		const ptrView2 = markTrailingTurnView({
			role: "user",
			content: [{ type: "text", text: "[MEMORY_POINTERS]\n- preferences/b.md" }],
			timestamp: 0,
		});

		const p1 = partitionEphemeralViews([ptrView1]);
		expect(p1.prefixViews).toHaveLength(0);
		expect(p1.trailingViews).toHaveLength(1);

		const res1 = insertEventTimeViews([systemMsg, turn1User], p1.prefixViews, p1.timeViews, undefined, {
			trailingViews: p1.trailingViews,
		});
		// System prompt stays at index 0, trailing view sits right before turn1User
		expect(res1.messages[0]).toBe(systemMsg);
		expect(res1.messages[1]).toBe(ptrView1);
		expect(res1.messages[2]).toBe(turn1User);

		const p2 = partitionEphemeralViews([ptrView2]);
		const res2 = insertEventTimeViews(
			[systemMsg, turn1User, turn1Asst, turn2User],
			p2.prefixViews,
			p2.timeViews,
			undefined,
			{ trailingViews: p2.trailingViews },
		);
		// Prefix [systemMsg, turn1User, turn1Asst] is completely untouched!
		expect(res2.messages.slice(0, 3)).toEqual([systemMsg, turn1User, turn1Asst]);
		expect(res2.messages[3]).toBe(ptrView2);
		expect(res2.messages[4]).toBe(turn2User);
	});

	it("scopes Worker toolsets and skills cleanly via resolveWorkerToolScope and createWorkerBindingFactory", () => {
		const dir = makeTempDir("mb-scope-");
		const model = makeFakeModel("worker-main");
		const skills: SkillEntry[] = [
			{ name: "research-web", description: "Web research", realPath: "/tmp/a/SKILL.md", root: "/tmp/a" },
			{ name: "doc-edit", description: "Doc editing", realPath: "/tmp/b/SKILL.md", root: "/tmp/b" },
		];
		const factory = createWorkerBindingFactory({
			allowDirs: [dir],
			allowWriteDirs: [dir],
			enableCalculate: true,
			enableWeb: true,
			enableShell: true,
			enableRunCode: true,
			enableSubagent: false,
			allowDomains: [],
			skillCatalog: skills,
			model,
			authSource: "test",
			maxTurns: 8,
			maxToolCalls: 16,
		});

		// Scoped to files_read + calculate only
		const readCalcScope = resolveWorkerToolScope({ toolGroups: ["files_read", "calculate"] });
		const readCalcNames = (factory(readCalcScope).tools ?? []).map(getToolBindingName).sort();
		expect(readCalcNames).toEqual(["calculate", "file_list", "file_read", "glob", "grep"]);

		// Scoped to files_write automatically includes files_read (for file_patch version checks)
		const writeScope = resolveWorkerToolScope({ toolGroups: ["files_write"] });
		const writeNames = (factory(writeScope).tools ?? []).map(getToolBindingName).sort();
		expect(writeNames).toContain("file_write");
		expect(writeNames).toContain("file_patch");
		expect(writeNames).toContain("file_read");
		expect(writeNames).not.toContain("web_search");
		expect(writeNames).not.toContain("shell");

		// Skill filtering
		const skillScope = resolveWorkerToolScope({ toolGroups: ["web"], skills: ["research-web"] });
		expect(filterSkillsByScope(skills, skillScope).map((s) => s.name)).toEqual(["research-web"]);
		const webSkillNames = (factory(skillScope).tools ?? []).map(getToolBindingName).sort();
		expect(webSkillNames).toEqual(["skill_read", "web_fetch", "web_search"]);
	});

	it("coalesces sibling Worker completions within siblingCoalesceWindowMs into a single aggregated batch notice", async () => {
		const model = makeFakeModel("sec-agg");
		const { runtime } = openRuntime({
			dbPath: ":memory:",
			defaultModel: model,
			defaultAuthSource: "test",
		});

		const deliveredBatches: Array<{ batchSize?: number; promptText?: string }> = [];
		const secStreamFn = makeMockStreamFn([
			makeAssistantMessage(
				model,
				[
					{
						type: "toolCall",
						id: "tc_w1",
						name: "session_create",
						arguments: { title: "Worker A", task: "Do part A", endTurn: true },
					},
					{
						type: "toolCall",
						id: "tc_w2",
						name: "session_create",
						arguments: { title: "Worker B", task: "Do part B", endTurn: true },
					},
				],
				"toolUse",
			),
			makeAssistantMessage(model, [{ type: "text", text: "Combined report for A and B." }], "stop"),
		]);

		let workerIndex = 0;
		const coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => {
				const myIdx = ++workerIndex;
				return {
					tools: [],
					model,
					authSource: "test",
					streamFn: makeMockStreamFn([
						makeAssistantMessage(model, [{ type: "text", text: `Result from worker ${myIdx}` }], "stop"),
					]),
				};
			},
			secretaryBinding: { model, authSource: "test", streamFn: secStreamFn },
			siblingCoalesceWindowMs: 150,
			onDelivery: (summary) => {
				for (const d of summary.delivered) {
					const run = runtime.getRun(d.parentSessionId, d.parentRunId);
					deliveredBatches.push({ batchSize: d.batchSize, promptText: run?.promptText });
				}
			},
		});

		try {
			const sec = coordinator.ensureSecretarySession({ id: "sec-agg" });
			coordinator.start();
			const sub = coordinator.sendUserMessage(sec.id, "Run A and B in parallel");
			await runtime.waitForRun(sec.id, sub.runId);

			const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });
			expect(workers).toHaveLength(2);
			for (const w of workers) {
				const r = runtime.listRuns(w.id)[0]!;
				await runtime.waitForRun(w.id, r.id);
			}

			// Wait briefly for coalesced delivery to submit & finish
			await new Promise((r) => setTimeout(r, 250));
			const noticeRuns = runtime.listRuns(sec.id).filter((r) => r.inputKind === "notice");
			expect(noticeRuns).toHaveLength(1);
			await runtime.waitForRun(sec.id, noticeRuns[0]!.id);
			expect(deliveredBatches.some((b) => b.batchSize === 2)).toBe(true);
			expect(noticeRuns[0]!.promptText).toContain("aggregatedSummary");
		} finally {
			coordinator.stop();
			await runtime.close();
		}
	});
});
