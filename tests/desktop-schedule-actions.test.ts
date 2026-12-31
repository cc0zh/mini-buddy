import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createScheduleFromForm,
	listAllSchedules,
	updateScheduleFromForm,
} from "../src/desktop/main/schedule-service.ts";
import { buildHostModelBundle, openSecretaryHost } from "../src/host/secretary-host.ts";
import type { ScheduleNotificationEvent } from "../src/scheduler/index.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(d);
	return d;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) fs.rmSync(d, { recursive: true, force: true });
	}
});

function writeSseText(res: http.ServerResponse, text: string) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const mid = `msg_${id}`;
	const outItem = {
		id: mid,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of [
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
	]) {
		res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

function writeSseToolCall(res: http.ServerResponse, name: string, args: Record<string, unknown>) {
	const id = `resp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	const callId = `call_${Math.random().toString(16).slice(2, 10)}`;
	const argsStr = JSON.stringify(args);
	const item = {
		id: `fc_${callId}`,
		type: "function_call",
		call_id: callId,
		name,
		arguments: argsStr,
		status: "completed",
	};
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
	for (const ev of [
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
	]) {
		res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

async function waitUntil(fn: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((r) => setTimeout(r, 60));
	}
	throw new Error("Timed out waiting for condition");
}

describe("Desktop schedule action paths (notify vs run)", () => {
	it("notify fires with 0 model calls; run delegates to Worker, quiet stays silent, change notifies, pause stops, and edit/restart preserve action", async () => {
		const dir = makeTmp("mb-sch-act-");
		const readDir = path.join(dir, "docs");
		fs.mkdirSync(readDir, { recursive: true });
		const targetFile = path.join(readDir, "status.txt");
		fs.writeFileSync(targetFile, "v1-unchanged", "utf8");
		const dbPath = path.join(dir, "test.sqlite");

		let modelRequests = 0;
		let lastObservedByWorker = "";
		const server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				modelRequests++;
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				const inputItems = Array.isArray(body.input) ? body.input : [];
				const nonTimeItems = inputItems.filter(
					(it: any) => !(it?.role === "user" && JSON.stringify(it).includes("CURRENT_TIME_VIEW")),
				);
				const last = nonTimeItems[nonTimeItems.length - 1];
				const lastText = JSON.stringify(last ?? "");
				const toolNames = (body.tools ?? []).map((t: { name?: string }) => t.name).filter(Boolean);
				const isSecretary = toolNames.includes("session_create");

				if (isSecretary) {
					if (last?.role === "user" && lastText.includes("SCHEDULED_RUN")) {
						writeSseToolCall(res, "session_create", {
							title: "检查状态文件",
							task: "读取 status.txt 并汇报内容。",
						});
						return;
					}
					if (last?.role === "user" && lastText.includes("CHILD_SESSION_UPDATE")) {
						const changed = lastObservedByWorker.includes("v2-changed");
						writeSseToolCall(res, "schedule_report", {
							outcome: changed ? "notify" : "quiet",
							summary: changed ? "检测到 status.txt 更新为 v2-changed" : "status.txt 无变化",
							observationState: changed ? "v2-changed" : "v1-unchanged",
						});
						return;
					}
					writeSseText(res, "已完成。");
					return;
				}
				// Worker reads status.txt then reports contents
				if (last?.type === "function_call_output") {
					const out = typeof last.output === "string" ? last.output : JSON.stringify(last.output);
					lastObservedByWorker = out;
					writeSseText(res, out.includes("v2-changed") ? "文件内容：v2-changed" : "文件内容：v1-unchanged");
					return;
				}
				writeSseToolCall(res, "file_read", { path: "status.txt" });
			});
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const addr = server.address() as { port: number };
		const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

		const notifications: ScheduleNotificationEvent[] = [];
		const modelBundle = await buildHostModelBundle({
			baseUrl,
			modelId: "mock-sch",
			api: "openai-responses",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
		});

		let fakeNow = Date.UTC(2026, 5, 15, 1, 0, 0);
		let host = await openSecretaryHost({
			dbPath,
			sessionId: "secretary-main",
			modelBundle,
			allowDirs: [readDir],
			allowWriteDirs: [],
			startScheduler: false,
			now: () => fakeNow,
			onNotify: (ev) => {
				notifications.push(ev);
				return true;
			},
		});

		try {
			// 1. Direct notify schedule -> MUST fire with 0 model requests!
			const notifyCreated = createScheduleFromForm(host.scheduler, "secretary-main", {
				name: "直接提醒测试",
				message: "准时准备周会资料",
				action: "notify",
				preset: "once_at",
				at: String(fakeNow + 2_000),
			});
			expect(notifyCreated.ok).toBe(true);
			if (!notifyCreated.ok) return;
			fakeNow = (notifyCreated.schedule.nextRunAtMs ?? fakeNow + 2_000) + 100;
			host.scheduler.tick();
			expect(modelRequests).toBe(0);
			expect(notifications).toHaveLength(1);
			expect(notifications[0].action).toBe("notify");
			expect(notifications[0].message).toContain("准时准备周会资料");

			// 2. Conditional run schedule -> create, edit (preserve action='run'), tick quiet -> change -> tick notify -> pause stops!
			const runCreated = createScheduleFromForm(host.scheduler, "secretary-main", {
				name: "状态文件检查",
				message: "检查 status.txt，有变化再通知",
				action: "run",
				preset: "custom_cron",
				cron: "* * * * *",
			});
			expect(runCreated.ok).toBe(true);
			if (!runCreated.ok) return;
			expect(runCreated.schedule.action).toBe("run");

			// Edit message WITHOUT touching action -> must preserve action='run'!
			const updated = updateScheduleFromForm(
				host.scheduler,
				"secretary-main",
				runCreated.schedule.id,
				runCreated.schedule.revision,
				{ message: "检查 status.txt 是否有改动，有改动再提醒" },
			);
			expect(updated.ok).toBe(true);
			if (!updated.ok) return;
			expect(updated.schedule.action).toBe("run");

			// Tick 1: unchanged file -> quiet -> NO new notification!
			fakeNow = (updated.schedule.nextRunAtMs ?? fakeNow + 60_000) + 100;
			host.scheduler.tick();
			await waitUntil(() => {
				const view = listAllSchedules(host.runtime, host.scheduler).find((s) => s.id === runCreated.schedule.id);
				return view?.latestRun?.status === "quiet";
			});
			expect(modelRequests).toBeGreaterThan(0);
			expect(notifications).toHaveLength(1); // still only the direct reminder

			// Modify file -> Tick 2: changed -> emits notify!
			fs.writeFileSync(targetFile, "v2-changed", "utf8");
			fakeNow += 60_000;
			host.scheduler.tick();
			await waitUntil(() => notifications.length === 2);
			expect(notifications[1].action).toBe("run");
			expect(notifications[1].message).toContain("v2-changed");

			// Pause schedule -> Tick 3 does NOT invoke model or emit notification!
			const beforePauseView = listAllSchedules(host.runtime, host.scheduler).find(
				(s) => s.id === runCreated.schedule.id,
			)!;
			const paused = updateScheduleFromForm(
				host.scheduler,
				"secretary-main",
				runCreated.schedule.id,
				beforePauseView.revision,
				{ enabled: false },
			);
			expect(paused.ok).toBe(true);
			const reqsAfterPause = modelRequests;
			fakeNow += 120_000;
			host.scheduler.tick();
			expect(modelRequests).toBe(reqsAfterPause);

			// Reopen DB -> action='run', paused state, and latest receipt all persist accurately!
			await host.close();
			host = await openSecretaryHost({
				dbPath,
				sessionId: "secretary-main",
				modelBundle,
				allowDirs: [readDir],
				allowWriteDirs: [],
				startScheduler: false,
				now: () => fakeNow,
			});
			const reloaded = listAllSchedules(host.runtime, host.scheduler).find((s) => s.id === runCreated.schedule.id)!;
			expect(reloaded.action).toBe("run");
			expect(reloaded.enabled).toBe(false);
			expect(reloaded.latestRun).toBeDefined();
			expect(reloaded.latestRun?.status).toMatch(/delivered|notified/);
		} finally {
			await host.close().catch(() => {});
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
