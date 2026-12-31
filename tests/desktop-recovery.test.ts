import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import type { Runtime } from "../src/runtime/index.ts";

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

function writeSse(res: http.ServerResponse, events: Array<{ type: string; [k: string]: unknown }>) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of events) {
		res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

function textEv(text: string) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const mid = `msg_${id}`;
	const outItem = {
		id: mid,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: mid, type: "message", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item: outItem },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: "completed",
				output: [outItem],
				usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
			},
		},
	];
}

function toolEv(name: string, argsObj: Record<string, unknown>) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const callId = `call_${Math.random().toString(16).slice(2, 10)}`;
	const argsStr = JSON.stringify(argsObj);
	const item = {
		id: `fc_${callId}`,
		type: "function_call",
		call_id: callId,
		name,
		arguments: argsStr,
		status: "completed",
	};
	return [
		{ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: argsStr },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id,
				object: "response",
				status: "completed",
				output: [item],
				usage: { input_tokens: 8, output_tokens: 6, total_tokens: 14 },
			},
		},
	];
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

interface GatewayHandle {
	baseUrl: string;
	setHoldMode: (mode: "none" | "waiting_approval_notice" | "user_message") => void;
	waitHeld: () => Promise<void>;
	destroyHeld: () => void;
	close: () => Promise<void>;
}

async function startControlledGateway(
	outputFile = "summary.md",
	fileContent = "# 简报\n\n- 状态：完成\n",
): Promise<GatewayHandle> {
	let holdMode: "none" | "waiting_approval_notice" | "user_message" = "none";
	let heldResolve!: () => void;
	const heldPromise = new Promise<void>((r) => {
		heldResolve = r;
	});
	const heldRes: http.ServerResponse[] = [];

	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const inputItems = Array.isArray(body.input) ? body.input : [];
			const nonTimeItems = inputItems.filter(
				(it: any) => !(it?.role === "user" && JSON.stringify(it).includes("CURRENT_TIME_VIEW")),
			);
			const last = nonTimeItems[nonTimeItems.length - 1];
			const lastText = JSON.stringify(last ?? "");
			const toolNames: string[] = (body.tools ?? []).map((t: { name?: string }) => t.name).filter(Boolean);
			const isSecretary = toolNames.includes("session_create");

			if (isSecretary) {
				if (
					holdMode === "waiting_approval_notice" &&
					lastText.includes("CHILD_SESSION_UPDATE") &&
					lastText.includes("waiting_approval")
				) {
					heldRes.push(res);
					res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
					res.flushHeaders();
					heldResolve();
					return;
				}
				if (holdMode === "user_message" && last?.role === "user" && !lastText.includes("CHILD_SESSION_UPDATE")) {
					heldRes.push(res);
					res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
					res.flushHeaders();
					heldResolve();
					return;
				}
				if (last?.type === "function_call_output") {
					writeSse(res, textEv("已安排后台助手整理材料。"));
					return;
				}
				if (lastText.includes("CHILD_SESSION_UPDATE") && lastText.includes("completed")) {
					writeSse(res, textEv(`后台已完成汇总并写入 ${outputFile}。`));
					return;
				}
				if (lastText.includes("CHILD_SESSION_UPDATE") && lastText.includes("waiting_approval")) {
					writeSse(res, textEv(`后台助手正在等待你确认写入 ${outputFile}。`));
					return;
				}
				if (lastText.includes("整理简报")) {
					writeSse(res, toolEv("session_create", { title: "简报整理助手", task: `生成 ${outputFile}` }));
					return;
				}
				writeSse(res, textEv("已收到追问：REPLY_OK"));
				return;
			}

			// Worker
			if (last?.type === "function_call_output" && lastText.includes("created")) {
				writeSse(res, textEv(`已创建 ${outputFile}。`));
				return;
			}
			if (last?.type === "function_call_output" && lastText.includes("denied")) {
				writeSse(res, textEv("用户已拒绝写入，未修改磁盘。"));
				return;
			}
			writeSse(res, toolEv("file_write", { path: outputFile, content: fileContent }));
		});
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address() as { port: number };
	return {
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
		setHoldMode: (m) => {
			holdMode = m;
		},
		waitHeld: () => heldPromise,
		destroyHeld: () => {
			for (const r of heldRes.splice(0)) {
				try {
					r.destroy();
				} catch {}
			}
		},
		close: () =>
			new Promise((r) => {
				server.closeAllConnections();
				server.close(() => r());
			}),
	};
}

function writeConfig(userDataDir: string, baseUrl: string, readDir: string, writeDir: string) {
	fs.writeFileSync(
		path.join(userDataDir, "desktop-config.json"),
		JSON.stringify(
			{
				baseUrl,
				modelId: "recovery-test-model",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
				readDirs: [readDir],
				writeDirs: [writeDir],
				theme: "light",
				memoryEnabled: false,
			},
			null,
			2,
		),
		"utf8",
	);
}

function getInternalRuntime(ctrl: DesktopController): Runtime {
	return (ctrl as unknown as { host: { runtime: Runtime } }).host.runtime;
}

describe("desktop interrupted-run recovery", () => {
	it("idle reopen control shows no blocker and completes normally after approval", async () => {
		const root = makeTmp("mb-rec-idle-");
		const ud = path.join(root, "ud");
		const readDir = path.join(root, "read");
		const writeDir = path.join(root, "write");
		for (const d of [ud, readDir, writeDir]) fs.mkdirSync(d, { recursive: true });
		const gw = await startControlledGateway("idle_report.md");
		writeConfig(ud, gw.baseUrl, readDir, writeDir);

		let ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
		try {
			await ctrl.init();
			expect(ctrl.sendMessage("请帮我整理简报").ok).toBe(true);
			const approval = await waitFor(() => {
				const s = ctrl.getSnapshot();
				const card = s.chat.find((c) => c.kind === "decision" && c.decisionKind === "approval");
				return card && s.secretary.status === "idle" ? card : undefined;
			}, "idle approval card");
			expect(approval.kind).toBe("decision");
			await ctrl.dispose();
			expect(fs.readdirSync(writeDir)).toEqual([]);

			ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
			await ctrl.init();
			const snap = ctrl.getSnapshot();
			expect(snap.secretary.status).toBe("idle");
			expect(snap.secretary.blockingRun).toBeUndefined();
			if (approval.kind !== "decision") throw new Error("unreachable");
			expect(ctrl.decideApproval(approval.sessionId, approval.askId, true).ok).toBe(true);

			await waitFor(() => (fs.existsSync(path.join(writeDir, "idle_report.md")) ? true : undefined), "file write");
			await waitFor(
				() =>
					ctrl
						.getSnapshot()
						.chat.find((c) => c.kind === "assistant" && c.text.includes("后台已完成汇总并写入 idle_report.md")),
				"completion reply",
			);
			expect(ctrl.sendMessage("再确认一下").ok).toBe(true);
			await waitFor(
				() => ctrl.getSnapshot().chat.find((c) => c.kind === "assistant" && c.text.includes("REPLY_OK")),
				"follow-up reply",
			);
		} finally {
			await ctrl.dispose();
			await gw.close();
		}
	});

	it("timing A (approve first while notice queued): surfaces interrupted blocker, hides false stop target, skips cleanly & replies to follow-up", async () => {
		const root = makeTmp("mb-rec-a-");
		const ud = path.join(root, "ud");
		const readDir = path.join(root, "read");
		const writeDir = path.join(root, "write");
		for (const d of [ud, readDir, writeDir]) fs.mkdirSync(d, { recursive: true });
		const gw = await startControlledGateway("report_a.md");
		gw.setHoldMode("waiting_approval_notice");
		writeConfig(ud, gw.baseUrl, readDir, writeDir);

		let ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
		try {
			await ctrl.init();
			expect(ctrl.sendMessage("请帮我整理简报").ok).toBe(true);
			await gw.waitHeld();
			await waitFor(
				() => ctrl.getSnapshot().chat.find((c) => c.kind === "decision" && c.decisionKind === "approval"),
				"approval card",
			);
			await ctrl.dispose();
			gw.destroyHeld();
			expect(fs.readdirSync(writeDir)).toEqual([]);

			// Reopen with normal gateway responses
			gw.setHoldMode("none");
			ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
			await ctrl.init();

			const reopenSnap = ctrl.getSnapshot();
			expect(reopenSnap.secretary.status).toBe("interrupted");
			expect(reopenSnap.secretary.activeRunId).toBeUndefined();
			expect(reopenSnap.secretary.blockingRun).toBeDefined();
			expect(reopenSnap.secretary.blockingRun?.inputKind).toBe("notice");
			expect(reopenSnap.secretary.blockingRun?.canResume).toBe(true);
			expect(reopenSnap.secretary.blockingRun?.summary).not.toContain("CHILD_SESSION_UPDATE");
			// While Worker approval is still pending, sidebar summarizes highest-priority action.
			expect(reopenSnap.conversations[0]?.status).toBe("waiting_approval");

			const card = reopenSnap.chat.find((c) => c.kind === "decision" && c.decisionKind === "approval");
			expect(card).toBeDefined();
			if (!card || card.kind !== "decision") throw new Error("unreachable");

			// Approve BEFORE clearing blocker
			expect(ctrl.decideApproval(card.sessionId, card.askId, true, "批准写入A").ok).toBe(true);
			await waitFor(() => (fs.existsSync(path.join(writeDir, "report_a.md")) ? true : undefined), "report_a.md");
			// Event-synchronize until the Worker completion notice is queued behind the interrupted blocker
			await waitFor(
				() => ((ctrl.getSnapshot().secretary.blockingRun?.queuedAfterCount ?? 0) >= 1 ? true : undefined),
				"completion notice queued behind blocker",
			);

			const followUp = ctrl.sendMessage("确认是否写好了？");
			expect(followUp.ok).toBe(true);
			expect(followUp.status).toBe("queued");

			const stuckSnap = ctrl.getSnapshot();
			expect(stuckSnap.secretary.status).toBe("interrupted");
			// After approval resolves, sidebar row accurately reflects the remaining interrupted blocker.
			expect(stuckSnap.conversations[0]?.status).toBe("interrupted");
			// CRITICAL: never point stop button at the trailing user:queued run!
			expect(stuckSnap.secretary.activeRunId).toBeUndefined();
			expect(stuckSnap.secretary.blockingRun?.queuedAfterCount).toBe(2);
			const queuedUserItem = stuckSnap.chat.find((c) => c.kind === "user" && c.runId === followUp.runId);
			expect(queuedUserItem && queuedUserItem.kind === "user" ? queuedUserItem.status : undefined).toBe("queued");

			// Negative checks while blocked
			expect(ctrl.skipInterruptedRun("wrong-session", stuckSnap.secretary.blockingRun!.runId).ok).toBe(false);
			expect(ctrl.skipInterruptedRun(stuckSnap.secretary.sessionId, followUp.runId!).ok).toBe(false);
			expect((await ctrl.resumeInterruptedRun(stuckSnap.secretary.sessionId, followUp.runId!)).ok).toBe(false);

			// User clicks 跳过并继续 on the exact interrupted notice head
			const blockerRunId = stuckSnap.secretary.blockingRun!.runId;
			const skipRes = ctrl.skipInterruptedRun(stuckSnap.secretary.sessionId, blockerRunId);
			expect(skipRes.ok).toBe(true);

			// Duplicate/stale skip or resume rejected
			expect(ctrl.skipInterruptedRun(stuckSnap.secretary.sessionId, blockerRunId).ok).toBe(false);
			expect((await ctrl.resumeInterruptedRun(stuckSnap.secretary.sessionId, blockerRunId)).ok).toBe(false);

			// Both queued completion notice AND user follow-up complete in order!
			await waitFor(() => {
				const items = ctrl.getSnapshot().chat.filter((c) => c.kind === "assistant");
				const hasComplete = items.some((i) => i.text.includes("后台已完成汇总并写入 report_a.md"));
				const hasReply = items.some((i) => i.text.includes("REPLY_OK"));
				return hasComplete && hasReply ? true : undefined;
			}, "completion notice and follow-up reply");

			const rt = getInternalRuntime(ctrl);
			const workers = rt.listSessions({ parentSessionId: stuckSnap.secretary.sessionId, role: "worker" });
			const writeExecs = workers.flatMap((w) =>
				rt
					.getToolExecutions(w.id)
					.filter((t) => t.toolName === "file_write" && t.status === "completed" && !t.isError),
			);
			expect(writeExecs).toHaveLength(1);
			expect(ctrl.getSnapshot().secretary.blockingRun).toBeUndefined();
			expect(ctrl.getSnapshot().secretary.status).toBe("idle");
		} finally {
			await ctrl.dispose();
			await gw.close();
		}
	});

	it("timing B (resume blocker first, then approve): clears queue, preserves approval, writes once", async () => {
		const root = makeTmp("mb-rec-b-");
		const ud = path.join(root, "ud");
		const readDir = path.join(root, "read");
		const writeDir = path.join(root, "write");
		for (const d of [ud, readDir, writeDir]) fs.mkdirSync(d, { recursive: true });
		const gw = await startControlledGateway("report_b.md");
		gw.setHoldMode("waiting_approval_notice");
		writeConfig(ud, gw.baseUrl, readDir, writeDir);

		let ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
		try {
			await ctrl.init();
			expect(ctrl.sendMessage("请帮我整理简报").ok).toBe(true);
			await gw.waitHeld();
			await ctrl.dispose();
			gw.destroyHeld();

			gw.setHoldMode("none");
			ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
			await ctrl.init();

			const reopenSnap = ctrl.getSnapshot();
			const blocker = reopenSnap.secretary.blockingRun!;
			expect(blocker.canResume).toBe(true);
			const card = reopenSnap.chat.find((c) => c.kind === "decision" && c.decisionKind === "approval");
			if (!card || card.kind !== "decision") throw new Error("missing approval card");

			// Clear blocker FIRST via resumeInterruptedRun
			const resumeRes = await ctrl.resumeInterruptedRun(reopenSnap.secretary.sessionId, blocker.runId);
			expect(resumeRes.ok).toBe(true);
			await waitFor(() => (!ctrl.getSnapshot().secretary.blockingRun ? true : undefined), "blocker cleared");
			expect(fs.readdirSync(writeDir)).toEqual([]);

			// Now approve and verify normal end-to-end completion + follow-up
			expect(ctrl.decideApproval(card.sessionId, card.askId, true).ok).toBe(true);
			await waitFor(() => (fs.existsSync(path.join(writeDir, "report_b.md")) ? true : undefined), "report_b.md");
			await waitFor(
				() =>
					ctrl
						.getSnapshot()
						.chat.find((c) => c.kind === "assistant" && c.text.includes("后台已完成汇总并写入 report_b.md")),
				"completion reply",
			);
			expect(ctrl.sendMessage("很好，继续下一步").ok).toBe(true);
			await waitFor(
				() => ctrl.getSnapshot().chat.find((c) => c.kind === "assistant" && c.text.includes("REPLY_OK")),
				"follow-up reply",
			);
		} finally {
			await ctrl.dispose();
			await gw.close();
		}
	});

	it("interrupted user request supports resume and redacts secrets/multiline formatting in summary", async () => {
		const root = makeTmp("mb-rec-user-");
		const ud = path.join(root, "ud");
		const readDir = path.join(root, "read");
		const writeDir = path.join(root, "write");
		for (const d of [ud, readDir, writeDir]) fs.mkdirSync(d, { recursive: true });
		const gw = await startControlledGateway("unused.md");
		gw.setHoldMode("user_message");
		writeConfig(ud, gw.baseUrl, readDir, writeDir);

		let ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
		try {
			await ctrl.init();
			const first = ctrl.sendMessage("第一行 🚀 你好\n第二行 sk-testSecretKey1234567890123456");
			expect(first.ok).toBe(true);
			await gw.waitHeld();
			await ctrl.dispose();
			gw.destroyHeld();

			gw.setHoldMode("none");
			ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
			await ctrl.init();

			const snap = ctrl.getSnapshot();
			expect(snap.secretary.status).toBe("interrupted");
			expect(snap.secretary.blockingRun?.inputKind).toBe("user");
			expect(snap.secretary.blockingRun?.summary).toContain("第一行");
			expect(snap.secretary.blockingRun?.summary).not.toContain("sk-testSecretKey1234567890123456");

			// Queue 3 trailing messages and verify count updates accurately
			ctrl.sendMessage("排队消息 1");
			ctrl.sendMessage("排队消息 2");
			ctrl.sendMessage("排队消息 3");
			expect(ctrl.getSnapshot().secretary.blockingRun?.queuedAfterCount).toBe(3);

			const res = await ctrl.resumeInterruptedRun(snap.secretary.sessionId, snap.secretary.blockingRun!.runId);
			expect(res.ok).toBe(true);
			await waitFor(() => {
				const assistants = ctrl
					.getSnapshot()
					.chat.filter((c) => c.kind === "assistant" && c.text.includes("REPLY_OK"));
				return assistants.length >= 4 ? true : undefined;
			}, "all 4 replies");
			expect(ctrl.getSnapshot().secretary.status).toBe("idle");
		} finally {
			await ctrl.dispose();
			await gw.close();
		}
	});

	it("blocks blind resume when an interrupted run has an unfinished NEVER-replay tool intent (UNKNOWN safety)", async () => {
		const root = makeTmp("mb-rec-unk-");
		const ud = path.join(root, "ud");
		const readDir = path.join(root, "read");
		const writeDir = path.join(root, "write");
		for (const d of [ud, readDir, writeDir]) fs.mkdirSync(d, { recursive: true });
		const gw = await startControlledGateway("never_replay.md");
		gw.setHoldMode("user_message");
		writeConfig(ud, gw.baseUrl, readDir, writeDir);

		let ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
		try {
			await ctrl.init();
			const first = ctrl.sendMessage("执行不可重放步骤");
			await gw.waitHeld();
			await ctrl.dispose();
			gw.destroyHeld();

			gw.setHoldMode("none");
			ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
			await ctrl.init();

			const rt = getInternalRuntime(ctrl);
			const store = (
				rt as unknown as {
					store: {
						recordToolIntentAtomic: (args: unknown) => void;
						appendMessage: (sid: string, msg: AssistantMessage, runId: string, authSource: string) => void;
					};
				}
			).store;
			const secId = ctrl.getActiveSessionId();
			const interruptedRunId = first.runId!;
			const fakeAssistant: AssistantMessage = {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call_unk_1", name: "file_write", arguments: { path: "never_replay.md" } },
				],
				api: "openai-responses",
				provider: "custom",
				model: "recovery-test-model",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			};
			store.appendMessage(secId, fakeAssistant, interruptedRunId, "keyless");
			store.recordToolIntentAtomic({
				id: "tex_unk_1",
				sessionId: secId,
				runId: interruptedRunId,
				toolCallId: "call_unk_1",
				toolName: "file_write",
				argsHash: "deadbeef",
				argsSummary: { path: "never_replay.md" },
				replayPolicy: "never",
			});

			const snap = ctrl.getSnapshot();
			expect(snap.secretary.blockingRun?.unknownToolCount).toBe(1);
			expect(snap.secretary.blockingRun?.canResume).toBe(false);

			const blocked = await ctrl.resumeInterruptedRun(secId, interruptedRunId);
			expect(blocked.ok).toBe(false);
			expect(blocked.status).toBe("blocked_unknown");
			expect(fs.readdirSync(writeDir)).toEqual([]);

			expect(ctrl.sendMessage("跳过那个后继续聊").ok).toBe(true);
			expect(ctrl.skipInterruptedRun(secId, interruptedRunId).ok).toBe(true);
			await waitFor(
				() => ctrl.getSnapshot().chat.find((c) => c.kind === "assistant" && c.text.includes("REPLY_OK")),
				"follow-up after skip",
			);
			expect(fs.readdirSync(writeDir)).toEqual([]);
		} finally {
			await ctrl.dispose();
			await gw.close();
		}
	});

	it("deny decision leaves writeDir empty with zero file_write executions", async () => {
		const root = makeTmp("mb-rec-deny-");
		const ud = path.join(root, "ud");
		const readDir = path.join(root, "read");
		const writeDir = path.join(root, "write");
		for (const d of [ud, readDir, writeDir]) fs.mkdirSync(d, { recursive: true });
		const gw = await startControlledGateway("denied.md");
		gw.setHoldMode("waiting_approval_notice");
		writeConfig(ud, gw.baseUrl, readDir, writeDir);

		let ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
		try {
			await ctrl.init();
			ctrl.sendMessage("请帮我整理简报");
			await gw.waitHeld();
			await ctrl.dispose();
			gw.destroyHeld();

			gw.setHoldMode("none");
			ctrl = new DesktopController({ userDataDir: ud, onPush: () => {} });
			await ctrl.init();
			const card = ctrl.getSnapshot().chat.find((c) => c.kind === "decision" && c.decisionKind === "approval");
			if (!card || card.kind !== "decision") throw new Error("missing approval");
			expect(ctrl.decideApproval(card.sessionId, card.askId, false, "不要创建").ok).toBe(true);
			await new Promise((r) => setTimeout(r, 200));
			expect(fs.readdirSync(writeDir)).toEqual([]);
		} finally {
			await ctrl.dispose();
			await gw.close();
		}
	});
});
