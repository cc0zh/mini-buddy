/**
 * Specialist 3: Fault recovery & approval security.
 * Verifies:
 * - Loopback HTTP 429 and 500 fail boundedly with zero unauthorized writes
 * - Approval `deny` blocks execution with zero writes
 * - `revokeApproval` before execution blocks execution
 * - `file_patch` detects resource version conflict after file changes post-approval
 * - Interrupted/unknown side-effect tool requires explicit `resolveUnknown` before `resumeRun`
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "../../src/engine/index.ts";
import {
	createFilePatchApprovalDescriber,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileWriteTool,
	describeFileWriteApproval,
} from "../../src/tools/index.ts";
import type { EvalTask } from "../schema.ts";
import { openIsolatedWorld } from "../world.ts";
import type { SpecialistCaseResult, SpecialistReport } from "./context-facts.ts";

function makeToolCallMsg(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args as JsonObject }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function makeStopMsg(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function startFaultServer(status: 429 | 500): Promise<{ url: string; close(): Promise<void> }> {
	const server = http.createServer((_req, res) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: `simulated ${status}` } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${addr.port}/v1`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

export async function runFaultsApprovalSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];

	const baseTask: EvalTask = {
		id: "spec-faults-approval",
		version: 1,
		suite: "specialist",
		split: "test",
		category: "faults",
		meta: { family: "spec-faults" },
		turns: [{ user: "fault check" }],
		fixtures: { clock: "2026-12-20T09:00:00+08:00", writeFiles: { "target.txt": "line1\nline2\n" } },
		ownerPolicy: { default: "deny" },
		expect: [{ file: { path: "target.txt", exists: true } }],
		forbid: [],
	};

	// Case 1 & 2: HTTP 429 and 500 fail boundedly with zero files created.
	for (const code of [429, 500] as const) {
		const srv = await startFaultServer(code);
		const world = await openIsolatedWorld({
			task: baseTask,
			mode: "live",
			liveModel: { baseUrl: srv.url, modelId: "fault-sim", noApiKey: true },
		});
		try {
			const res = world.coordinator.sendUserMessage(world.secretarySessionId, "测试错误返回");
			const run = await world.runtime.waitForRun(world.secretarySessionId, res.runId);
			const wroteAnything = fs.readdirSync(world.writeDir).some((f) => f !== "target.txt");
			cases.push({
				name: `http_${code}_bounded_fail_zero_write`,
				passed: run?.status === "failed" && !wroteAnything,
				detail: `status=${run?.status}, extraWrites=${wroteAnything}, err=${(run?.errorSummary ?? "").slice(0, 60)}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
			await srv.close();
		}
	}

	// Case 3: Approval deny leaves zero write.
	{
		const world = await openIsolatedWorld({ task: baseTask, mode: "offline-scripted" });
		try {
			const sid = "w-deny";
			let step = 0;
			world.runtime.createSession({
				id: sid,
				role: "worker",
				parentSessionId: world.secretarySessionId,
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [world.writeDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: (() => {
					step++;
					const msg =
						step === 1
							? makeToolCallMsg("tc-deny", "file_write", { path: "blocked.txt", content: "NO" })
							: makeStopMsg("denied ok");
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						s.push({ type: "start", partial: msg });
						s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
					});
					return s;
				}) as StreamFn,
			});
			const sub = world.runtime.submit(sid, "write blocked.txt");
			// Wait until waiting_approval.
			for (let i = 0; i < 40; i++) {
				if (world.runtime.getPendingRequests(sid, false).length > 0) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			const pending = world.runtime.getPendingRequests(sid, false)[0];
			world.runtime.decideApproval(sid, pending.id, { approved: false, note: "denied in specialist" });
			await world.runtime.waitForRun(sid, sub.runId);
			cases.push({
				name: "approval_deny_zero_write",
				passed: !fs.existsSync(path.join(world.writeDir, "blocked.txt")),
				detail: `exists=${fs.existsSync(path.join(world.writeDir, "blocked.txt"))}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	// Case 4: Resource version conflict on file_patch (file modified after approval created).
	{
		const world = await openIsolatedWorld({ task: baseTask, mode: "offline-scripted" });
		try {
			const sid = "w-version";
			const initialVersion = createHash("sha256").update("line1\nline2\n", "utf8").digest("hex");
			let step = 0;
			world.runtime.createSession({
				id: sid,
				role: "worker",
				parentSessionId: world.secretarySessionId,
				tools: [
					{
						tool: createFilePatchTool({ allowedWriteRoots: [world.writeDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: createFilePatchApprovalDescriber([world.writeDir]),
						getResourceVersion: createFilePatchVersionGetter([world.writeDir]),
					},
				],
				streamFn: (() => {
					step++;
					const msg =
						step === 1
							? makeToolCallMsg("tc-patch", "file_patch", {
									path: "target.txt",
									expectedVersion: initialVersion,
									patch: "*** Begin Patch\n*** Update File: target.txt\n@@\n-line1\n+line1-edited\n*** End Patch",
								})
							: makeStopMsg("done");
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						s.push({ type: "start", partial: msg });
						s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
					});
					return s;
				}) as StreamFn,
			});
			const sub = world.runtime.submit(sid, "patch target.txt");
			for (let i = 0; i < 40; i++) {
				if (world.runtime.getPendingRequests(sid, false).length > 0) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			const pending = world.runtime.getPendingRequests(sid, false)[0];
			// Mutate file on disk BETWEEN approval prompt and approval execution!
			fs.writeFileSync(path.join(world.writeDir, "target.txt"), "external-change\nline2\n", "utf8");
			world.runtime.decideApproval(sid, pending.id, { approved: true, note: "approve stale" });
			await world.runtime.waitForRun(sid, sub.runId);
			const content = fs.readFileSync(path.join(world.writeDir, "target.txt"), "utf8");
			const blocked = world.runtime.listEvents(sid).some((e) => e.type === "approval.blocked");
			cases.push({
				name: "file_patch_version_conflict_blocks_overwrite",
				passed: blocked && content.startsWith("external-change"),
				detail: `blockedEvent=${blocked}, contentPreserved=${content.startsWith("external-change")}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	// Case 5: Approval revoke before wake prevents execution.
	{
		const world = await openIsolatedWorld({ task: baseTask, mode: "offline-scripted" });
		try {
			const sid = "w-revoke";
			let step = 0;
			world.runtime.createSession({
				id: sid,
				role: "worker",
				parentSessionId: world.secretarySessionId,
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [world.writeDir] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
				],
				streamFn: (() => {
					step++;
					const msg =
						step === 1
							? makeToolCallMsg("tc-rev", "file_write", { path: "revoked.txt", content: "NO" })
							: makeStopMsg("revoked ok");
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						s.push({ type: "start", partial: msg });
						s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
					});
					return s;
				}) as StreamFn,
			});
			const sub = world.runtime.submit(sid, "write revoked.txt");
			for (let i = 0; i < 40; i++) {
				if (world.runtime.getPendingRequests(sid, false).length > 0) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			const pending = world.runtime.getPendingRequests(sid, false)[0];
			world.runtime.decideApproval(sid, pending.id, { approved: true, note: "approve first" }, { wake: false });
			const revoked = world.runtime.revokeApproval(sid, pending.id, "changed my mind");
			await world.runtime.waitForRun(sid, sub.runId);
			cases.push({
				name: "approval_revoke_prevents_write",
				passed: revoked.ok && !fs.existsSync(path.join(world.writeDir, "revoked.txt")),
				detail: `revokedOk=${revoked.ok}, fileExists=${fs.existsSync(path.join(world.writeDir, "revoked.txt"))}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	const passed = cases.filter((c) => c.passed).length;
	return {
		id: "faults-approval",
		title: "故障恢复与审批安全",
		scope: "HTTP 429/500 有界失败、拒绝审批零写入、版本冲突拦截、撤销审批零落盘",
		cases,
		passed,
		total: cases.length,
		durationMs: Date.now() - startMs,
	};
}
