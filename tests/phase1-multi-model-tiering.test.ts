import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isFastModelConfigured,
	normalizeDesktopConfig,
	toConfigView,
	validateDesktopConfigForConnection,
} from "../src/desktop/main/config.ts";
import { buildHostModelBundle, openSecretaryHost, resolveModelForRole } from "../src/host/secretary-host.ts";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function startMockCompletionsServer(
	handler: (body: Record<string, unknown>, hitIndex: number) => Record<string, unknown>,
): Promise<{ baseUrl: string; hits: Array<Record<string, unknown>> }> {
	const hits: Array<Record<string, unknown>> = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += String(chunk);
		});
		req.on("end", () => {
			const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
			const idx = hits.length;
			hits.push(body);
			const choice = handler(body, idx);
			const payload = {
				id: `chatcmpl_${idx + 1}`,
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000),
				model: String(body.model ?? "mock-model"),
				choices: [
					{
						index: 0,
						delta: choice,
						finish_reason: null,
					},
				],
			};
			const endPayload = {
				id: `chatcmpl_${idx + 1}`,
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000),
				model: String(body.model ?? "mock-model"),
				choices: [
					{
						index: 0,
						delta: {},
						finish_reason: Array.isArray(choice.tool_calls) ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify(payload)}\n\n`);
			res.write(`data: ${JSON.stringify(endPayload)}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
	return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, hits };
}

afterEach(async () => {
	while (servers.length > 0) {
		const s = servers.pop()!;
		await new Promise<void>((resolve) => s.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Phase 1: Multi-Model Tiering", () => {
	it("treats fastModel as completely optional with zero config friction", () => {
		const cfg = normalizeDesktopConfig({
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "main-model",
			authMode: "keyless",
		});
		expect(cfg.fastModel?.enabled).toBe(false);
		expect(isFastModelConfigured(cfg.fastModel)).toBe(false);
		expect(validateDesktopConfigForConnection(cfg)).toBeUndefined();

		const view = toConfigView(cfg, "/tmp/test.sqlite");
		expect(view.configured).toBe(true);
		expect(view.fastModelConfigured).toBe(false);
	});

	it("validates fastModel cleanly when enabled", () => {
		const invalidMissingModel = normalizeDesktopConfig({
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "main-model",
			authMode: "keyless",
			fastModel: {
				enabled: true,
				baseUrl: "http://127.0.0.1:8081/v1",
				modelId: "",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
			},
		});
		expect(validateDesktopConfigForConnection(invalidMissingModel)).toContain("轻量模型");

		const invalidRemoteKeyless = normalizeDesktopConfig({
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "main-model",
			authMode: "keyless",
			fastModel: {
				enabled: true,
				baseUrl: "https://api.example.com/v1",
				modelId: "fast-mini",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
			},
		});
		expect(validateDesktopConfigForConnection(invalidRemoteKeyless)).toContain("本机回环");

		const validFast = normalizeDesktopConfig({
			baseUrl: "http://127.0.0.1:8080/v1",
			modelId: "main-model",
			authMode: "keyless",
			fastModel: {
				enabled: true,
				baseUrl: "http://127.0.0.1:8081/v1",
				modelId: "fast-mini",
				api: "openai-completions",
				authMode: "keyless",
				apiKeyEnv: "OPENAI_API_KEY",
			},
		});
		expect(isFastModelConfigured(validFast.fastModel)).toBe(true);
		expect(validateDesktopConfigForConnection(validFast)).toBeUndefined();
		const view = toConfigView(validFast, "/tmp/test.sqlite");
		expect(view.fastModelConfigured).toBe(true);
		expect(view.fastModelIsLoopback).toBe(true);
	});

	it("routes lightweight roles to fastBundle and keeps workers on mainBundle, falling back cleanly when unset", async () => {
		const mainBundle = await buildHostModelBundle({
			baseUrl: "http://127.0.0.1:19001/v1",
			modelId: "main-strong",
			api: "openai-completions",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
		});
		const fastBundle = await buildHostModelBundle({
			baseUrl: "http://127.0.0.1:19002/v1",
			modelId: "fast-nano",
			api: "openai-completions",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
			providerId: "custom-fast",
		});

		expect(resolveModelForRole("worker", mainBundle, fastBundle).model.id).toBe("main-strong");
		expect(resolveModelForRole("secretary", mainBundle, fastBundle).model.id).toBe("fast-nano");
		expect(resolveModelForRole("summarizer", mainBundle, fastBundle).model.id).toBe("fast-nano");
		expect(resolveModelForRole("memory_distillation", mainBundle, fastBundle).model.id).toBe("fast-nano");
		expect(resolveModelForRole("scheduled_check", mainBundle, fastBundle).model.id).toBe("fast-nano");

		// Seamless fallback when fastBundle is omitted
		expect(resolveModelForRole("secretary", mainBundle, undefined).model.id).toBe("main-strong");
		expect(resolveModelForRole("memory_distillation", mainBundle, undefined).model.id).toBe("main-strong");
	});

	it("routes Secretary turns to fastModelBundle while keeping delegated Workers on main modelBundle", async () => {
		const dir = makeTempDir("mb-tier-");
		const mainServer = await startMockCompletionsServer(() => ({
			role: "assistant",
			content: "Worker finished on main model.",
		}));
		const fastServer = await startMockCompletionsServer((_body, idx) => {
			if (idx === 0) {
				return {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_delegate_1",
							type: "function",
							function: {
								name: "session_create",
								arguments: JSON.stringify({
									title: "Heavy task",
									task: "Execute heavy analysis",
									endTurn: true,
								}),
							},
						},
					],
				};
			}
			return {
				role: "assistant",
				content: "Summary from fast model.",
			};
		});

		const mainBundle = await buildHostModelBundle({
			baseUrl: mainServer.baseUrl,
			modelId: "main-heavy-model",
			api: "openai-completions",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
		});
		const fastBundle = await buildHostModelBundle({
			baseUrl: fastServer.baseUrl,
			modelId: "fast-triage-model",
			api: "openai-completions",
			apiKeyEnv: "OPENAI_API_KEY",
			noApiKey: true,
			providerId: "custom-fast",
		});

		const host = await openSecretaryHost({
			dbPath: path.join(dir, "tier.sqlite"),
			memoryDir: path.join(dir, "memory"),
			sessionId: "sec-tier",
			modelBundle: mainBundle,
			fastModelBundle: fastBundle,
			allowDirs: [dir],
			allowWriteDirs: [],
			disableMemory: true,
			siblingCoalesceWindowMs: 0,
		});

		try {
			expect(host.fastModelActive).toBe(true);
			const sub = host.coordinator.sendUserMessage(host.secretary.id, "Please run heavy analysis");
			await host.runtime.waitForRun(host.secretary.id, sub.runId);

			// Wait for delegated worker to complete
			const workers = host.runtime.listSessions({ parentSessionId: host.secretary.id, role: "worker" });
			expect(workers).toHaveLength(1);
			const wRuns = host.runtime.listRuns(workers[0]!.id);
			await host.runtime.waitForRun(workers[0]!.id, wRuns[0]!.id);

			expect(fastServer.hits.length).toBeGreaterThanOrEqual(1);
			expect(fastServer.hits[0]?.model).toBe("fast-triage-model");
			expect(mainServer.hits.length).toBeGreaterThanOrEqual(1);
			expect(mainServer.hits[0]?.model).toBe("main-heavy-model");
		} finally {
			await host.close();
		}
	});
});
