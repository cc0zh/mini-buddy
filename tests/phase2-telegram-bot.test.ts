import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadDesktopConfig,
	normalizeDesktopConfig,
	resolveTelegramBotToken,
	saveDesktopConfig,
	toConfigView,
	validateTelegramConfig,
} from "../src/desktop/main/config.ts";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { isTelegramChatAllowed, splitTelegramMessage, TelegramApiClient } from "../src/desktop/main/telegram-bridge.ts";
import { createRedactor } from "../src/runtime/index.ts";

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const envKeysToRestore = new Map<string, string | undefined>();

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setTempEnv(key: string, value: string | undefined): void {
	if (!envKeysToRestore.has(key)) {
		envKeysToRestore.set(key, process.env[key]);
	}
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, intervalMs = 25): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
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
				choices: [{ index: 0, delta: choice, finish_reason: null }],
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
	if (!addr || typeof addr === "string") throw new Error("Failed to bind mock OpenAI server");
	return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, hits };
}

interface SentTelegramMessage {
	chat_id: string | number;
	text: string;
	parse_mode?: string;
}

async function startMockTelegramServer(opts: {
	expectedToken: string;
	botUsername?: string;
	botId?: number;
	failMarkdownOnce?: boolean;
}) {
	const queuedUpdates: Array<Record<string, unknown>> = [];
	const sentMessages: SentTelegramMessage[] = [];
	const chatActions: Array<{ chat_id: string | number; action: string }> = [];
	let markdownFailedOnce = false;
	let pollCount = 0;

	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += String(chunk);
		});
		req.on("end", () => {
			const url = req.url ?? "";
			const prefix = `/bot${opts.expectedToken}/`;
			if (!url.startsWith(prefix)) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
				return;
			}
			const method = url.slice(prefix.length);
			const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

			if (method === "getMe") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						result: {
							id: opts.botId ?? 999001,
							is_bot: true,
							first_name: "Mini Buddy",
							username: opts.botUsername ?? "mini_buddy_test_bot",
						},
					}),
				);
				return;
			}

			if (method === "getUpdates") {
				pollCount++;
				const offset = Number(body.offset ?? 0);
				const matching = queuedUpdates.filter((u) => Number(u.update_id) >= offset);
				if (matching.length > 0) {
					queuedUpdates.length = 0;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, result: matching }));
					return;
				}
				// Short delay on empty poll so loop doesn't spin in tight CPU loop during test.
				setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ ok: true, result: [] }));
					}
				}, 30);
				return;
			}

			if (method === "sendMessage") {
				if (opts.failMarkdownOnce && body.parse_mode === "Markdown" && !markdownFailedOnce) {
					markdownFailedOnce = true;
					res.writeHead(400, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							ok: false,
							error_code: 400,
							description: "Bad Request: can't parse entities: Can't find end of the entity",
						}),
					);
					return;
				}
				sentMessages.push({
					chat_id: body.chat_id as string | number,
					text: String(body.text ?? ""),
					...(typeof body.parse_mode === "string" ? { parse_mode: body.parse_mode } : {}),
				});
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						result: {
							message_id: sentMessages.length,
							chat: { id: Number(body.chat_id) || 0, type: "private" },
							date: Math.floor(Date.now() / 1000),
							text: String(body.text ?? ""),
						},
					}),
				);
				return;
			}

			if (method === "sendChatAction") {
				chatActions.push({
					chat_id: body.chat_id as string | number,
					action: String(body.action ?? ""),
				});
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, result: true }));
				return;
			}

			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: false, error_code: 404, description: `Unknown method ${method}` }));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Failed to bind mock Telegram server");
	return {
		apiBaseUrl: `http://127.0.0.1:${addr.port}`,
		pushUpdate(update: Record<string, unknown>) {
			queuedUpdates.push(update);
		},
		sentMessages,
		chatActions,
		getPollCount: () => pollCount,
	};
}

afterEach(async () => {
	for (const [k, v] of envKeysToRestore.entries()) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	envKeysToRestore.clear();

	while (servers.length > 0) {
		const s = servers.pop()!;
		await new Promise<void>((resolve) => s.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Phase 2: Telegram Bot Config, Redaction, Chunking & Allowlist", () => {
	it("normalizes, validates, and persists env-var-only config without ever storing raw tokens", () => {
		const dir = makeTempDir("mb-tg-cfg-");
		const envName = "MB_TEST_TG_TOKEN";
		const secretToken = "123456789:AAH_super_secret_telegram_token_987654";
		setTempEnv(envName, secretToken);

		// Raw token in tokenEnv must be rejected by validation.
		const rawTokenCfg = normalizeDesktopConfig({
			telegram: { enabled: true, tokenEnv: secretToken, allowedChatIds: ["424242"] },
		});
		expect(validateTelegramConfig(rawTokenCfg.telegram)).toContain("请勿直接填入");

		// Empty allowlist must be rejected when enabled.
		const emptyAllowlistCfg = normalizeDesktopConfig({
			telegram: { enabled: true, tokenEnv: envName, allowedChatIds: [] },
		});
		expect(validateTelegramConfig(emptyAllowlistCfg.telegram)).toContain("Chat ID");

		// Invalid non-numeric chat ID must be rejected.
		const badChatIdCfg = normalizeDesktopConfig({
			telegram: { enabled: true, tokenEnv: envName, allowedChatIds: ["@not_a_numeric_id"] },
		});
		expect(validateTelegramConfig(badChatIdCfg.telegram)).toContain("Chat ID 格式无效");

		// Valid config persists cleanly and never writes raw token to disk.
		const validCfg = normalizeDesktopConfig({
			telegram: { enabled: true, tokenEnv: envName, allowedChatIds: ["424242", "-1001234567890", "424242"] },
		});
		expect(validateTelegramConfig(validCfg.telegram)).toBeUndefined();
		expect(validCfg.telegram?.allowedChatIds).toEqual(["424242", "-1001234567890"]);
		expect(resolveTelegramBotToken(validCfg.telegram)).toBe(secretToken);

		saveDesktopConfig(dir, validCfg);
		const rawFile = fs.readFileSync(path.join(dir, "desktop-config.json"), "utf8");
		expect(rawFile).toContain(envName);
		expect(rawFile).not.toContain(secretToken);

		const reloaded = loadDesktopConfig(dir);
		expect(reloaded.telegram).toEqual({
			enabled: true,
			tokenEnv: envName,
			allowedChatIds: ["424242", "-1001234567890"],
		});

		const view = toConfigView(reloaded, path.join(dir, "mini-buddy.sqlite"));
		expect(view.telegramTokenEnvPresent).toBe(true);
		expect(JSON.stringify(view)).not.toContain(secretToken);
	});

	it("redacts Telegram bot tokens both by pattern and dynamic addSecrets registration", () => {
		const redactor = createRedactor();
		const stdToken = "876543210:AAFakeBotTokenPayload1234567890";
		expect(redactor.text(`Failed calling https://api.telegram.org/bot${stdToken}/getUpdates`)).not.toContain(
			stdToken,
		);
		expect(redactor.text(`Failed calling https://api.telegram.org/bot${stdToken}/getUpdates`)).toContain(
			"[REDACTED]",
		);

		const customSecret = "custom-opaque-bot-secret-xyz";
		redactor.addSecrets([customSecret]);
		expect(redactor.text(`Token leaked: ${customSecret}`)).toBe("Token leaked: [REDACTED]");
	});

	it("splits long Telegram messages cleanly within 4096 chars", () => {
		expect(splitTelegramMessage("   ")).toEqual([]);
		expect(splitTelegramMessage("hello")).toEqual(["hello"]);

		const p1 = "A".repeat(2500);
		const p2 = "B".repeat(2500);
		const chunks = splitTelegramMessage(`${p1}\n\n${p2}`, 4096);
		expect(chunks.length).toBe(2);
		expect(chunks[0]).toBe(p1);
		expect(chunks[1]).toBe(p2);

		const unbroken = "X".repeat(9000);
		const hardChunks = splitTelegramMessage(unbroken, 4096);
		expect(hardChunks.length).toBe(3);
		expect(hardChunks.every((c) => c.length <= 4096)).toBe(true);
		expect(hardChunks.join("")).toBe(unbroken);
	});

	it("enforces fail-closed chat allowlist rules", () => {
		expect(isTelegramChatAllowed(12345, 12345, "private", [])).toBe(false);
		expect(isTelegramChatAllowed(12345, 12345, "private", ["99999"])).toBe(false);
		expect(isTelegramChatAllowed(12345, 12345, "private", ["12345"])).toBe(true);
		expect(isTelegramChatAllowed(-100987654, 12345, "supergroup", ["-100987654"])).toBe(true);
		// Group chat whose chat ID is NOT allowlisted must be rejected even if sender user ID is in allowlist.
		expect(isTelegramChatAllowed(-100555555, 12345, "supergroup", ["12345"])).toBe(false);
	});

	it("falls back from Markdown to plain text on Telegram 400 parse error and scrubs token from network errors", async () => {
		const token = "112233445:AAH_test_fallback_token_abcdef12345";
		const tg = await startMockTelegramServer({ expectedToken: token, failMarkdownOnce: true });
		const client = new TelegramApiClient({ token, apiBaseUrl: tg.apiBaseUrl });

		await client.sendMessage("424242", "Broken *markdown", { parseMode: "Markdown" });
		expect(tg.sentMessages).toHaveLength(1);
		expect(tg.sentMessages[0].text).toBe("Broken *markdown");
		expect(tg.sentMessages[0].parse_mode).toBeUndefined();

		const failingClient = new TelegramApiClient({
			token,
			apiBaseUrl: "http://127.0.0.1:1",
			fetchFn: async (url) => {
				throw new Error(`connect ECONNREFUSED ${String(url)}`);
			},
		});
		await expect(failingClient.getMe()).rejects.toThrow(/\[REDACTED\]/);
		await expect(failingClient.getMe()).rejects.not.toThrow(token);
	});
});

describe("Phase 2: TelegramBotBridge + DesktopController End-to-End Integration", () => {
	it("routes authorized messages through Secretary/Worker, ignores unauthorized chats, redacts secrets, and hot-reloads cleanly", async () => {
		const userDataDir = makeTempDir("mb-tg-ctrl-");
		const envName = "MB_E2E_TG_TOKEN";
		const token = "556677889:AAH_integration_secret_token_99887766";
		setTempEnv(envName, token);

		const tgServer = await startMockTelegramServer({
			expectedToken: token,
			botUsername: "mini_buddy_test_bot",
			botId: 999001,
		});

		const mockModel = await startMockCompletionsServer((body) => {
			const messages = Array.isArray(body.messages) ? body.messages : [];
			const lastUser = [...messages].reverse().find((m) => (m as { role?: string }).role === "user") as
				| { content?: string | Array<{ type?: string; text?: string }> }
				| undefined;
			const prompt =
				typeof lastUser?.content === "string"
					? lastUser.content
					: Array.isArray(lastUser?.content)
						? lastUser.content.map((p) => p.text ?? "").join("")
						: "";
			if (prompt.includes("LONG_REPLY")) {
				return { content: `${"Paragraph1 ".repeat(260)}\n\n${"Paragraph2 ".repeat(260)}` };
			}
			// Intentionally echo the bot token in model output to verify outbound redaction!
			return { content: `秘书已收到你的消息！测试脱敏：${token}` };
		});

		const controller = new DesktopController({
			userDataDir,
			telegramApiBaseUrl: tgServer.apiBaseUrl,
			onPush: () => {},
		});

		try {
			await controller.init();

			// 1. Configure main model (keyless loopback mock).
			const modelRes = await controller.saveConfig({
				baseUrl: mockModel.baseUrl,
				modelId: "mock-secretary",
				api: "openai-completions",
				authMode: "keyless",
			});
			expect(modelRes.ok).toBe(true);
			expect(controller.getSnapshot().telegramStatus?.state).toBe("disabled");

			// 2. Test connection via DesktopController IPC method.
			const testRes = await controller.testTelegramConnection(envName);
			expect(testRes.ok).toBe(true);
			expect(testRes.botUsername).toBe("mini_buddy_test_bot");
			expect(testRes.botId).toBe(999001);

			// 3. Hot-enable Telegram Bot with allowlist ["424242"].
			const enableRes = await controller.saveConfig({
				telegram: {
					enabled: true,
					tokenEnv: envName,
					allowedChatIds: ["424242"],
				},
			});
			expect(enableRes.ok).toBe(true);

			await waitFor(() => controller.getSnapshot().telegramStatus?.state === "connected");
			expect(controller.getSnapshot().telegramStatus?.botUsername).toBe("mini_buddy_test_bot");

			// 4. Unauthorized chat message must be silently ignored.
			tgServer.pushUpdate({
				update_id: 100,
				message: {
					message_id: 1,
					from: { id: 888888, first_name: "Intruder" },
					chat: { id: 888888, type: "private" },
					date: Math.floor(Date.now() / 1000),
					text: "Hack the desktop",
				},
			});
			await waitFor(() => tgServer.getPollCount() >= 2);
			expect(mockModel.hits).toHaveLength(0);
			expect(tgServer.sentMessages).toHaveLength(0);

			// 5. Authorized chat commands (/start, /status).
			tgServer.pushUpdate({
				update_id: 101,
				message: {
					message_id: 2,
					from: { id: 424242, first_name: "Owner" },
					chat: { id: 424242, type: "private" },
					date: Math.floor(Date.now() / 1000),
					text: "/start",
				},
			});
			await waitFor(() => tgServer.sentMessages.length >= 1);
			expect(tgServer.sentMessages[0].text).toContain("@mini_buddy_test_bot");

			// 6. Authorized regular message routes through SecretaryCoordinator and redacts token in outbound reply.
			tgServer.pushUpdate({
				update_id: 102,
				message: {
					message_id: 3,
					from: { id: 424242, first_name: "Owner" },
					chat: { id: 424242, type: "private" },
					date: Math.floor(Date.now() / 1000),
					text: "你好，帮我测试一下连接",
				},
			});
			await waitFor(() => tgServer.sentMessages.length >= 2);
			expect(mockModel.hits.length).toBeGreaterThanOrEqual(1);
			expect(tgServer.sentMessages[1].chat_id).toBe("424242");
			expect(tgServer.sentMessages[1].text).toContain("秘书已收到你的消息");
			expect(tgServer.sentMessages[1].text).toContain("[REDACTED]");
			expect(tgServer.sentMessages[1].text).not.toContain(token);
			expect(tgServer.chatActions.some((a) => a.action === "typing")).toBe(true);

			// 7. Long reply (> 4096 chars) is chunked into multiple Telegram messages.
			const beforeLong = tgServer.sentMessages.length;
			tgServer.pushUpdate({
				update_id: 103,
				message: {
					message_id: 4,
					from: { id: 424242, first_name: "Owner" },
					chat: { id: 424242, type: "private" },
					date: Math.floor(Date.now() / 1000),
					text: "Please send LONG_REPLY",
				},
			});
			await waitFor(() => tgServer.sentMessages.length >= beforeLong + 2);
			const longChunks = tgServer.sentMessages.slice(beforeLong);
			expect(longChunks.length).toBeGreaterThanOrEqual(2);
			expect(longChunks.every((m) => m.text.length <= 4096)).toBe(true);

			// 8. Hot-disable Telegram Bot cleanly stops polling.
			const disableRes = await controller.saveConfig({
				telegram: { enabled: false, tokenEnv: envName, allowedChatIds: ["424242"] },
			});
			expect(disableRes.ok).toBe(true);
			expect(controller.getSnapshot().telegramStatus?.state).toBe("disabled");
		} finally {
			await controller.dispose();
		}
	});
});
