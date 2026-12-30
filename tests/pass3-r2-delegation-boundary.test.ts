import fs from "node:fs";
import path from "node:path";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { Runtime } from "../src/runtime/index.ts";
import { SecretaryCoordinator } from "../src/secretary/coordinator.ts";
import {
	buildSecretarySystemPrompt,
	SECRETARY_MEMORY_PROMPT_HEADER,
	SECRETARY_SCHEDULE_PROMPT_HEADER,
	syncSecretaryMemoryPrompt,
} from "../src/secretary/prompts.ts";
import { createSecretaryTools } from "../src/secretary/tools.ts";
import { createFileListTool, createFileReadTool, createFileWriteTool } from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";

function fakeModel(): Model<"openai-completions"> {
	return {
		id: "fake-r2-model",
		name: "fake-r2-model",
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
		model: "fake-r2-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1803000000000,
	};
}

function seqStream(builder: (idx: number, ctx: Context) => AssistantMessage, captured?: Context[]) {
	let i = 0;
	return (_model: Model<any>, ctx: Context) => {
		captured?.push(ctx);
		const stream = createAssistantMessageEventStream();
		const idx = i++;
		queueMicrotask(() => {
			const msg = builder(idx, ctx);
			stream.push({ type: "done", reason: msg.stopReason as never, message: msg });
		});
		return stream;
	};
}

function setupHarness(
	secStream: ReturnType<typeof seqStream>,
	wrkStream: ReturnType<typeof seqStream>,
	opts?: { memoryEnabled?: boolean; schedulerEnabled?: boolean },
) {
	const base = makeTempDir("mb-p3-r2-del-");
	const ro = path.join(base, "readonly");
	const rw = path.join(base, "writable");
	fs.mkdirSync(ro, { recursive: true });
	fs.mkdirSync(rw, { recursive: true });
	fs.writeFileSync(path.join(ro, "roster-a.txt"), "team-a: 100\n", "utf8");
	fs.writeFileSync(path.join(ro, "roster-b.txt"), "team-b: 200\n", "utf8");

	const workerTools = [
		{ tool: createFileListTool({ readRoots: [ro], writeRoots: [rw] }) },
		{ tool: createFileReadTool({ allowedRoots: [ro, rw] }) },
		{ tool: createFileWriteTool({ allowedWriteRoots: [rw] }), replay: "never" as const, requiresApproval: true },
	];

	const rt = new Runtime({ dbPath: path.join(base, "state.db"), defaultModel: fakeModel(), now: () => 1803000000000 });
	const coord = new SecretaryCoordinator({
		runtime: rt,
		capabilities: {
			hasFileList: true,
			hasFileRead: true,
			hasFileWrite: true,
			hasCalculate: false,
			allowedRootLabels: ["readonly"],
			writableRootLabels: ["writable"],
			memoryEnabled: opts?.memoryEnabled ?? false,
			schedulerEnabled: opts?.schedulerEnabled ?? false,
		},
		secretaryBinding: {
			model: fakeModel(),
			streamFn: secStream,
		},
		createWorkerBinding: () => ({
			model: fakeModel(),
			streamFn: wrkStream,
			tools: workerTools,
		}),
	});
	const sec = coord.ensureSecretarySession({ id: "sec_r2" });
	return { rt, coord, secId: sec.id, ro, rw };
}

describe("Round 2 delegation & ask boundary invariants", () => {
	it("preserves Secretary privilege boundary, direct pure-discussion path, and memory/schedule dynamic prompt sync", async () => {
		const captured: Context[] = [];
		const { rt, secId } = setupHarness(
			seqStream(() => asst([{ type: "text", text: "纯讨论回复。" }], "stop"), captured),
			seqStream(() => asst([{ type: "text", text: "unused" }], "stop")),
		);
		try {
			const withBoth = buildSecretarySystemPrompt({
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: true,
				hasCalculate: false,
				memoryEnabled: true,
				schedulerEnabled: true,
			});
			expect(withBoth).toContain(SECRETARY_MEMORY_PROMPT_HEADER);
			expect(withBoth).toContain(SECRETARY_SCHEDULE_PROMPT_HEADER);
			expect(syncSecretaryMemoryPrompt(withBoth, false)).not.toContain(SECRETARY_MEMORY_PROMPT_HEADER);
			expect(syncSecretaryMemoryPrompt(withBoth, false)).toContain(SECRETARY_SCHEDULE_PROMPT_HEADER);

			const secTools = createSecretaryTools({
				runtime: rt,
				secretarySessionId: secId,
				workerSystemPrompt: "wrk",
				createWorkerBinding: () => ({ model: fakeModel(), tools: [] }),
			});
			const toolNames = secTools.map((t) => t.tool.name);
			expect(toolNames).toContain("session_create");
			expect(toolNames).toContain("ask_user");
			expect(toolNames).not.toContain("file_list");
			expect(toolNames).not.toContain("file_read");
			expect(toolNames).not.toContain("file_write");
			expect(toolNames).not.toContain("file_patch");
			const askDesc = secTools.find((t) => t.tool.name === "ask_user")?.tool.description ?? "";
			expect(askDesc).toContain("relayForAskId");
			expect(askDesc).toContain("session_create");

			const sub = rt.submit(secId, "解释一下什么是只读目录。");
			const res = await rt.waitForRun(secId, sub.runId);
			expect(res?.status).toBe("completed");
			expect(rt.listSessions({ parentSessionId: secId, role: "worker" })).toHaveLength(0);
			expect(captured[0]?.messages[0]?.role).toBe("system");
		} finally {
			rt.close();
		}
	});

	for (const order of ["delegate_first", "ask_first"] as const) {
		it(`blocks same-batch [session_create, ask_user] (${order}) without creating a stray Worker, and succeeds after answer`, async () => {
			const secCtxs: Context[] = [];
			const { rt, secId } = setupHarness(
				seqStream((idx) => {
					if (idx === 0) {
						const createCall = {
							type: "toolCall" as const,
							id: "tc_del_1",
							name: "session_create",
							arguments: { title: "Check roster", task: "Read roster file." },
						};
						const askCall = {
							type: "toolCall" as const,
							id: "tc_ask_1",
							name: "ask_user",
							arguments: { question: "哪一份？" },
						};
						return asst(order === "delegate_first" ? [createCall, askCall] : [askCall, createCall], "toolUse");
					}
					if (idx === 1) {
						return asst(
							[
								{
									type: "toolCall",
									id: "tc_del_2",
									name: "session_create",
									arguments: { title: "Check roster", task: "Read roster-a.txt." },
								},
							],
							"toolUse",
						);
					}
					return asst([{ type: "text", text: "已派工核实。" }], "stop");
				}, secCtxs),
				seqStream(() => asst([{ type: "text", text: "ok" }], "stop")),
			);
			try {
				const sub = rt.submit(secId, "帮我查名单里的费用。");
				await rt.waitForRun(secId, sub.runId);
				expect(rt.getRun(secId, sub.runId)?.status).toBe("waiting_input");
				expect(rt.listSessions({ parentSessionId: secId, role: "worker" })).toHaveLength(0);

				const pending = rt.getPendingRequests(secId);
				expect(pending).toHaveLength(1);
				expect(pending[0]?.kind).toBe("question");

				const ans = rt.answer(secId, pending[0]!.id, "查授权目录即可。");
				expect(ans.ok).toBe(true);
				await rt.waitForRun(secId, sub.runId);
				await rt.waitForSessionIdle(secId);
				expect(rt.getRun(secId, sub.runId)?.status).toBe("completed");
				expect(rt.listSessions({ parentSessionId: secId, role: "worker" })).toHaveLength(1);

				// The blocked sibling must be returned as a paired error toolResult before resuming.
				const tr = (secCtxs[1]?.messages ?? []).find(
					(m) => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "tc_del_1",
				);
				expect(tr).toBeDefined();
				expect((tr as { isError?: boolean }).isError).toBe(true);
			} finally {
				rt.close();
			}
		});
	}

	it("keeps user-choice ask_user strictly separated from file_write approval", async () => {
		let capturedApprovalId = "";
		let sawRelayError = false;
		let sawAnswerApprovalError = false;

		const { rt, coord, secId, rw } = setupHarness(
			seqStream((idx, ctx) => {
				if (idx === 0) {
					return asst(
						[
							{
								type: "toolCall",
								id: "tc_s_create",
								name: "session_create",
								arguments: { title: "Create summary", task: "Write out.md" },
							},
						],
						"toolUse",
					);
				}
				if (idx === 1) {
					return asst([{ type: "text", text: "已交办。" }], "stop");
				}
				if (idx === 2) {
					const worker = rt.listSessions({ parentSessionId: secId, role: "worker" })[0]!;
					const req = rt.getPendingRequests(worker.id)[0];
					capturedApprovalId = req?.id ?? "";
					return asst(
						[
							{
								type: "toolCall",
								id: "tc_bad_relay",
								name: "ask_user",
								arguments: { question: "Approve?", relayForAskId: capturedApprovalId },
							},
						],
						"toolUse",
					);
				}
				if (idx === 3) {
					const badRelayRes = ctx.messages.find(
						(m) => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "tc_bad_relay",
					);
					if (badRelayRes && (badRelayRes as { isError?: boolean }).isError) sawRelayError = true;
					const worker = rt.listSessions({ parentSessionId: secId, role: "worker" })[0]!;
					return asst(
						[
							{
								type: "toolCall",
								id: "tc_bad_ans",
								name: "session_answer",
								arguments: { sessionId: worker.id, askId: capturedApprovalId, answer: "approve" },
							},
						],
						"toolUse",
					);
				}
				const badAnsRes = ctx.messages.find(
					(m) => m.role === "toolResult" && (m as { toolCallId?: string }).toolCallId === "tc_bad_ans",
				);
				if (badAnsRes && (badAnsRes as { isError?: boolean }).isError) sawAnswerApprovalError = true;
				return asst([{ type: "text", text: "等待用户审批。" }], "stop");
			}),
			seqStream((idx) => {
				if (idx === 0) {
					return asst(
						[
							{
								type: "toolCall",
								id: "tc_w_write",
								name: "file_write",
								arguments: { path: "out.md", content: "hello\n" },
							},
						],
						"toolUse",
					);
				}
				return asst([{ type: "text", text: "done" }], "stop");
			}),
		);
		try {
			const sub = rt.submit(secId, "把结果写到 out.md。");
			await rt.waitForRun(secId, sub.runId);
			const worker = rt.listSessions({ parentSessionId: secId, role: "worker" })[0]!;
			const wRun = rt.listRuns(worker.id)[0]!;
			await rt.waitForRun(worker.id, wRun.id);
			expect(rt.getRun(worker.id, wRun.id)?.status).toBe("waiting_approval");
			expect(rt.getPendingRequests(worker.id)).toHaveLength(1);
			await coord.deliverPending(secId);
			await rt.waitForSessionIdle(secId);

			expect(capturedApprovalId).toBeTruthy();
			expect(sawRelayError).toBe(true);
			expect(sawAnswerApprovalError).toBe(true);
			expect(rt.getPendingRequests(worker.id)[0]?.status).toBe("pending");
			expect(fs.existsSync(path.join(rw, "out.md"))).toBe(false);
		} finally {
			rt.close();
		}
	});
});
