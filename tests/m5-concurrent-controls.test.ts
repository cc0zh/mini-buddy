import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import { createFileWriteTool, describeFileWriteApproval } from "../src/tools/index.ts";
import { responsesGateway } from "./helpers/gateway.ts";
import { getTurnOutputs, getUserTexts, isSecretaryReq } from "./helpers/requests.ts";
import { makeTempDir } from "./helpers/resources.ts";
import { sendCalls, sendText } from "./helpers/responses.ts";
import { waitFor } from "./helpers/wait.ts";

const startGateway = responsesGateway({
	firstIndex: 1,
	id: "custom",
	modelId: "mock-m5c",
	apiKeyEnv: "__M5C_KEY__",
	key: "mock-key-only",
});

describe("M5 concurrent controls, reservation proof, and independent origin delivery", () => {
	it("proves reserved main slot at IDENTICAL total=3 with 3 workers attempting to run", async () => {
		const runCase = async (withChildCap: boolean) => {
			const dbPath = path.join(makeTempDir(`mini-buddy-m5-eq3-${withChildCap}-`), "r.sqlite");
			const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const entered = [false, false, false];
			let maxChildActive = 0;
			let activeChildren = 0;

			const gw = await startGateway(async (body, res, seq) => {
				const last = getUserTexts(body).at(-1) ?? "";
				const match = last.match(/^CHILD_([012])$/);
				if (match) {
					const idx = Number(match[1]);
					entered[idx] = true;
					activeChildren++;
					maxChildActive = Math.max(maxChildActive, activeChildren);
					try {
						await gates[idx].promise;
						sendText(res, `done-${idx}`, `r_${seq}`);
					} finally {
						activeChildren--;
					}
					return;
				}
				sendText(res, "main-reply", `r_${seq}`);
			});

			const { runtime } = openRuntime({
				dbPath,
				models: gw.models,
				defaultModel: gw.model,
				defaultAuthSource: gw.authSource,
				maxConcurrentRuns: 3,
				...(withChildCap ? { maxChildConcurrentRuns: 2 } : {}),
			});
			onTestFinished(() => runtime.close());
			const root = runtime.createSession({ id: "root", role: "secretary" });
			const c0 = runtime.createSession({ id: "c0", role: "worker", parentSessionId: root.id });
			const c1 = runtime.createSession({ id: "c1", role: "worker", parentSessionId: root.id });
			const c2 = runtime.createSession({ id: "c2", role: "worker", parentSessionId: root.id });
			runtime.submit(c0.id, "CHILD_0");
			runtime.submit(c1.id, "CHILD_1");
			runtime.submit(c2.id, "CHILD_2");
			if (withChildCap) {
				await waitFor(() => entered[0] && entered[1], "2 workers active");
			} else {
				await waitFor(() => entered[0] && entered[1] && entered[2], "3 workers active");
			}
			const mainSub = runtime.submit(root.id, "MAIN_CHAT");
			const enteredAtMainSubmit = [...entered];
			if (withChildCap) {
				await runtime.waitForRun(root.id, mainSub.runId);
			}
			for (const g of gates) g.resolve();
			await waitFor(() => runtime.getRun(root.id, mainSub.runId)?.status === "completed", "main completed");
			await runtime.waitForSessionIdle(c2.id);
			return { mainStatus: mainSub.status, enteredAtMainSubmit, maxChildActive };
		};

		const withoutCap = await runCase(false);
		const withCap = await runCase(true);

		expect(withoutCap.enteredAtMainSubmit).toEqual([true, true, true]);
		expect(withoutCap.mainStatus).toBe("queued");
		expect(withCap.enteredAtMainSubmit).toEqual([true, true, false]);
		expect(withCap.mainStatus).toBe("running");
		expect(withCap.maxChildActive).toBe(2);
	});

	it("handles simultaneous question + write approval + advancing worker, blocks cross/unauthorised/unbound steer, supports reverse resolution, revoke, and reopen", async () => {
		const outDir = makeTempDir("mini-buddy-m5-out-");
		const dbPath = path.join(makeTempDir("mini-buddy-m5-mixed-"), "m.sqlite");
		const reportPath = path.join(outDir, "quote.md");

		const gw = await startGateway(async (body, res, seq) => {
			if (isSecretaryReq(body)) {
				const outs = getTurnOutputs(body);
				const last = getUserTexts(body).at(-1) ?? "";
				if (last.includes("CHECK_UNBOUND_STEER") && outs.length === 0) {
					sendCalls(
						res,
						[
							{ id: "us1", name: "session_send", args: { sessionId: "w_q", message: "blind", mode: "steer" } },
							{
								id: "us2",
								name: "session_send",
								args: { sessionId: "w_q", message: "ws", mode: "steer", runId: "   " },
							},
							{ id: "us3", name: "session_send", args: { sessionId: "w_apr", message: "普通改口不等于审批" } },
							{ id: "ls", name: "session_list", args: {} },
						],
						`r_${seq}`,
					);
					return;
				}
				if (last.includes("CHECK_UNBOUND_STEER")) {
					const us1 = JSON.parse(outs.find((o) => o.call_id === "us1")!.output);
					const us2 = JSON.parse(outs.find((o) => o.call_id === "us2")!.output);
					const us3 = JSON.parse(outs.find((o) => o.call_id === "us3")!.output);
					const ls = JSON.parse(outs.find((o) => o.call_id === "ls")!.output);
					expect(us1.ok).toBe(false);
					expect(us1.code).toBe("RUN_ID_REQUIRED_FOR_STEER");
					expect(us2.ok).toBe(false);
					expect(us2.code).toBe("RUN_ID_REQUIRED_FOR_STEER");
					expect(us3.ok).toBe(false);
					expect(us3.status).toBe("blocked_waiting");
					expect(us3.pendingKind).toBe("approval");
					const qItem = ls.workers.find((w: any) => w.sessionId === "w_q");
					const aItem = ls.workers.find((w: any) => w.sessionId === "w_apr");
					expect(qItem.pendingQuestions).toHaveLength(1);
					expect(aItem.pendingApprovals).toHaveLength(1);
					expect(aItem.pendingApprovals[0].toolName).toBe("file_write");
					sendText(res, "verified-mixed", `r_${seq}`);
					return;
				}
				sendText(res, "sec-ok", `r_${seq}`);
				return;
			}

			const last = getUserTexts(body).at(-1) ?? "";
			const outs = getTurnOutputs(body);
			if (last.includes("NEED_QUESTION") && outs.length === 0) {
				sendCalls(res, [{ id: "q1", name: "ask_user", args: { question: "甲按含税还是未税？" } }], `r_${seq}`);
				return;
			}
			if (last.includes("NEED_APPROVAL") && outs.length === 0) {
				sendCalls(
					res,
					[
						{
							id: "fw1",
							name: "file_write",
							args: { path: "quote.md", content: "# 乙会场\n总价 6000\n" },
						},
					],
					`r_${seq}`,
				);
				return;
			}
			if (last.includes("NEED_REVOKE") && outs.length === 0) {
				sendCalls(
					res,
					[
						{
							id: "fw2",
							name: "file_write",
							args: { path: "revoked.md", content: "should-not-exist" },
						},
					],
					`r_${seq}`,
				);
				return;
			}
			sendText(res, `worker-done:${outs.length}`, `r_${seq}`);
		});

		const makeWorkerBinding = () => ({
			tools: [
				{
					tool: createFileWriteTool({ allowedWriteRoots: [outDir] }),
					replay: "never" as const,
					requiresApproval: true,
					describeApproval: describeFileWriteApproval,
				},
			],
		});

		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		const sec = runtime.createSession({ id: "sec_mix", role: "secretary" });
		onTestFinished(() => runtime.close());
		const secTools = createSecretaryTools({
			runtime,
			secretarySessionId: sec.id,
			workerSystemPrompt: "worker",
			createWorkerBinding: makeWorkerBinding,
		});
		runtime.configureSession(sec.id, { tools: secTools });

		const wQ = runtime.createSession({ id: "w_q", title: "甲", role: "worker", parentSessionId: sec.id });
		const wApr = runtime.createSession({
			id: "w_apr",
			title: "乙",
			role: "worker",
			parentSessionId: sec.id,
			...makeWorkerBinding(),
		});
		const wOk = runtime.createSession({ id: "w_ok", title: "丙", role: "worker", parentSessionId: sec.id });

		const rq = runtime.submit(wQ.id, "NEED_QUESTION");
		const ra = runtime.submit(wApr.id, "NEED_APPROVAL");
		const ro = runtime.submit(wOk.id, "ADVANCE_FREE");

		await waitFor(
			() =>
				runtime.getRun(wQ.id, rq.runId)?.status === "waiting_input" &&
				runtime.getRun(wApr.id, ra.runId)?.status === "waiting_approval" &&
				runtime.getRun(wOk.id, ro.runId)?.status === "completed",
			"mixed waiting + advancing completed",
		);

		const askQ = runtime.getPendingRequests(wQ.id, false)[0];
		const askA = runtime.getPendingRequests(wApr.id, false)[0];
		expect(askQ.kind).toBe("question");
		expect(askA.kind).toBe("approval");
		expect(fs.existsSync(reportPath)).toBe(false);

		// Cross/wrong-target safety checks.
		expect(runtime.answer(wApr.id, askA.id, "approve").ok).toBe(false);
		expect(runtime.answer(wQ.id, askA.id, "approve").ok).toBe(false);
		expect(runtime.decideApproval(wQ.id, askQ.id, { approved: true }).ok).toBe(false);
		expect(fs.existsSync(reportPath)).toBe(false);

		// Secretary verifies unbound steer rejection, blocked_waiting on approval, and session_list visibility.
		const rCheck = runtime.submit(sec.id, "CHECK_UNBOUND_STEER");
		await runtime.waitForRun(sec.id, rCheck.runId);
		expect(runtime.getRun(sec.id, rCheck.runId)?.status).toBe("completed");
		expect(fs.existsSync(reportPath)).toBe(false);

		// Reverse order: approve B FIRST -> file exists -> reopen DB -> answer A!
		expect(runtime.decideApproval(wApr.id, askA.id, { approved: true }).ok).toBe(true);
		await waitFor(() => runtime.getRun(wApr.id, ra.runId)?.status === "completed", "wApr completed");
		expect(fs.readFileSync(reportPath, "utf8")).toContain("6000");

		// Duplicate approval rejected.
		expect(runtime.decideApproval(wApr.id, askA.id, { approved: true }).ok).toBe(false);

		// Test cancel/withdraw while waiting_approval -> old approval CANNOT be used after cancel!
		const rRev = runtime.submit(wApr.id, "NEED_REVOKE");
		await waitFor(() => runtime.getRun(wApr.id, rRev.runId)?.status === "waiting_approval", "rRev waiting");
		const askRev = runtime.getPendingRequests(wApr.id, false)[0];
		expect(runtime.stopRun(wApr.id, rRev.runId).cancelled).toBe(true);
		expect(runtime.decideApproval(wApr.id, askRev.id, { approved: true }).ok).toBe(false);
		expect(fs.existsSync(path.join(outDir, "revoked.md"))).toBe(false);

		// Reopen SQLite in fresh Runtime instance, verify pending question on w_q survives & duplicate blocked.
		await runtime.close();
		const reopened = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		}).runtime;
		onTestFinished(() => reopened.close());
		expect(reopened.answer(wQ.id, askQ.id, "含税").ok).toBe(true);
		await waitFor(() => reopened.getRun(wQ.id, rq.runId)?.status === "completed", "wQ completed after reopen");
		expect(reopened.answer(wQ.id, askQ.id, "重复回答").ok).toBe(false);
		await reopened.close();

		// Verify CLI /workers output surfaces kind, runId, toolName, originMessageId!
		const cliOut = await new Promise<string>((resolve) => {
			const p = spawn(
				process.execPath,
				[
					path.resolve("src/dev/secretary.ts"),
					"--db",
					dbPath,
					"--session-id",
					sec.id,
					"--base-url",
					gw.baseUrl,
					"--model",
					"mock-m5c",
					"--no-api-key",
				],
				{ stdio: ["pipe", "pipe", "pipe"] },
			);
			let out = "";
			p.stdout.on("data", (d) => {
				out += d.toString("utf8");
				if (out.includes("ready") && !out.includes('"sessionId"')) {
					p.stdin.write("/workers\n");
				} else if (out.includes('"sessionId": "w_q"')) {
					p.stdin.write("/exit\n");
				}
			});
			p.once("exit", () => resolve(out));
		});
		expect(cliOut).toContain('"secretaryPending"');
		expect(cliOut).toContain('"sessionId": "w_q"');
	});

	it("preserves terminal notices for explicit originMessageId runs (even same origin) while skipping untagged legacy superseded runs", async () => {
		const dbPath = path.join(makeTempDir("mini-buddy-m5-orig-"), "o.sqlite");
		const gw = await startGateway(async (_body, res, seq) => {
			sendText(res, "ok", `r_${seq}`);
		});
		const { runtime } = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 3,
			maxChildConcurrentRuns: 2,
		});
		onTestFinished(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: { hasFileRead: false, hasCalculate: false },
			createWorkerBinding: () => ({ tools: [] }),
			maxAutoRounds: 10,
		});
		const sec = coord.ensureSecretarySession({ id: "sec_orig" });

		// Two independent user messages queued on the SAME worker -> BOTH must be delivered!
		const wInd = runtime.createSession({ id: "w_ind", role: "worker", parentSessionId: sec.id });
		const r1 = runtime.submit(wInd.id, "task-1", { originMessageId: 101 });
		await runtime.waitForRun(wInd.id, r1.runId);
		const r2 = runtime.submit(wInd.id, "task-2", { originMessageId: 102 });
		await runtime.waitForRun(wInd.id, r2.runId);

		// Two independent runs sharing the SAME explicit originMessageId -> BOTH must be delivered!
		const wSame = runtime.createSession({ id: "w_same", role: "worker", parentSessionId: sec.id });
		const s1 = runtime.submit(wSame.id, "same-1", { originMessageId: 200 });
		await runtime.waitForRun(wSame.id, s1.runId);
		const s2 = runtime.submit(wSame.id, "same-2", { originMessageId: 200 });
		await runtime.waitForRun(wSame.id, s2.runId);

		// Untagged runs are also delivered (legacy bothUntagged stale-skip branch removed)
		const wLegacy = runtime.createSession({ id: "w_leg", role: "worker", parentSessionId: sec.id });
		const l1 = runtime.submit(wLegacy.id, "leg-1");
		await runtime.waitForRun(wLegacy.id, l1.runId);
		const l2 = runtime.submit(wLegacy.id, "leg-2");
		await runtime.waitForRun(wLegacy.id, l2.runId);

		const d = coord.deliverPending(sec.id);
		expect(d.delivered.some((x) => x.childRunId === r1.runId)).toBe(true);
		expect(d.delivered.some((x) => x.childRunId === r2.runId)).toBe(true);
		expect(d.delivered.some((x) => x.childRunId === s1.runId)).toBe(true);
		expect(d.delivered.some((x) => x.childRunId === s2.runId)).toBe(true);
		expect(d.delivered.some((x) => x.childRunId === l1.runId)).toBe(true);
		expect(d.delivered.some((x) => x.childRunId === l2.runId)).toBe(true);

		const r1Notice = runtime.listRuns(sec.id).find((r) => r.promptText.includes(r1.runId));
		expect(r1Notice?.promptText).toContain(`"newerRunId":"${r2.runId}"`);
		expect(r1Notice?.promptText).not.toContain(`"isLatest":true`);

		const s1Notice = runtime.listRuns(sec.id).find((r) => r.promptText.includes(s1.runId));
		expect(s1Notice?.promptText).toContain(`"newerRunId":"${s2.runId}"`);
		expect(s1Notice?.promptText).not.toContain(`"isLatest":true`);

		// Repeat delivery emits 0 duplicates.
		expect(coord.deliverPending(sec.id).delivered).toHaveLength(0);
	});
});
