import type { SecretaryHostHandle } from "../../host/secretary-host.ts";
import { createRedactor, type RuntimeEvent } from "../../runtime/index.ts";
import type { TelegramBridgeStatusView } from "../shared/contracts.ts";

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
export const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";
const DEFAULT_POLL_TIMEOUT_SEC = 25;
const DEFAULT_MIN_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const TELEGRAM_SESSION_PREFIX = "tg-";
const TELEGRAM_CHAT_ID_RE = /^-?\d{1,20}$/;

export interface TelegramUser {
	id: number;
	is_bot?: boolean;
	first_name?: string;
	username?: string;
}

export interface TelegramChat {
	id: number;
	type?: string;
	title?: string;
	username?: string;
	first_name?: string;
}

export interface TelegramMessage {
	message_id: number;
	from?: TelegramUser;
	chat: TelegramChat;
	date: number;
	text?: string;
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
}

interface TelegramApiResponse<T> {
	ok: boolean;
	result?: T;
	error_code?: number;
	description?: string;
	parameters?: {
		retry_after?: number;
	};
}

export class TelegramApiError extends Error {
	readonly statusCode?: number;
	readonly retryAfterSec?: number;

	constructor(message: string, opts?: { statusCode?: number; retryAfterSec?: number }) {
		super(message);
		this.name = "TelegramApiError";
		this.statusCode = opts?.statusCode;
		this.retryAfterSec = opts?.retryAfterSec;
	}
}

export function telegramSessionIdForChat(chatId: number | string): string {
	return `${TELEGRAM_SESSION_PREFIX}${String(chatId).trim()}`;
}

export function parseTelegramChatIdFromSessionId(sessionId: string): string | undefined {
	if (!sessionId.startsWith(TELEGRAM_SESSION_PREFIX)) return undefined;
	const raw = sessionId.slice(TELEGRAM_SESSION_PREFIX.length);
	return TELEGRAM_CHAT_ID_RE.test(raw) ? raw : undefined;
}

/**
 * Strict fail-closed allowlist check for inbound Telegram chats.
 * An empty allowlist ALWAYS returns false so the local desktop runtime is never silently exposed.
 */
export function isTelegramChatAllowed(
	chatId: number | string,
	userId: number | string | undefined,
	chatType: string | undefined,
	allowedChatIds: readonly string[],
): boolean {
	if (allowedChatIds.length === 0) return false;
	const allowed = new Set(allowedChatIds.map((id) => id.trim()).filter(Boolean));
	if (allowed.size === 0) return false;
	if (allowed.has(String(chatId))) return true;
	if (chatType === "private" && userId !== undefined && allowed.has(String(userId))) {
		return true;
	}
	return false;
}

/**
 * Splits a message into chunks that strictly fit within Telegram's 4096-char limit,
 * preferring paragraph, line, and word boundaries when possible.
 */
export function splitTelegramMessage(text: string, maxLen = TELEGRAM_MAX_MESSAGE_LENGTH): string[] {
	const limit = Math.max(1, Math.floor(maxLen));
	const trimmed = text.trim();
	if (!trimmed) return [];
	if (trimmed.length <= limit) return [trimmed];

	const chunks: string[] = [];
	let remaining = trimmed;
	const minBoundary = Math.floor(limit * 0.4);

	while (remaining.length > limit) {
		const slice = remaining.slice(0, limit);
		let splitAt = -1;

		const paraIdx = slice.lastIndexOf("\n\n");
		if (paraIdx >= minBoundary) {
			splitAt = paraIdx;
		} else {
			const lineIdx = slice.lastIndexOf("\n");
			if (lineIdx >= minBoundary) {
				splitAt = lineIdx;
			} else {
				const spaceIdx = slice.lastIndexOf(" ");
				if (spaceIdx >= minBoundary) {
					splitAt = spaceIdx;
				}
			}
		}

		if (splitAt <= 0) {
			splitAt = limit;
		}

		const chunk = remaining.slice(0, splitAt).trimEnd();
		if (chunk.length > 0) {
			chunks.push(chunk);
		}
		remaining = remaining.slice(splitAt).trimStart();
	}

	if (remaining.length > 0) {
		chunks.push(remaining);
	}
	return chunks;
}

function isAbortError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const name = "name" in error ? String((error as { name?: unknown }).name) : "";
	return name === "AbortError";
}

function isMarkdownParseError(error: unknown): boolean {
	if (!(error instanceof TelegramApiError)) return false;
	if (error.statusCode !== 400) return false;
	const msg = error.message.toLowerCase();
	return msg.includes("can't parse entities") || msg.includes("can't find end") || msg.includes("parse");
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted || ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export interface TelegramApiClientOptions {
	token: string;
	apiBaseUrl?: string;
	fetchFn?: typeof fetch;
	redactText?: (text: string, maxChars?: number) => string;
}

export class TelegramApiClient {
	private readonly token: string;
	private readonly apiBaseUrl: string;
	private readonly fetchFn: typeof fetch;
	private readonly redactText: (text: string, maxChars?: number) => string;

	constructor(opts: TelegramApiClientOptions) {
		this.token = opts.token.trim();
		this.apiBaseUrl = (opts.apiBaseUrl?.trim() || DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, "");
		this.fetchFn = opts.fetchFn ?? globalThis.fetch;
		if (opts.redactText) {
			this.redactText = opts.redactText;
		} else {
			const fallbackRedactor = createRedactor([this.token]);
			this.redactText = (text, maxChars) => fallbackRedactor.text(text, maxChars);
		}
	}

	private scrub(raw: string, maxChars = 400): string {
		const withoutToken = this.token ? raw.split(this.token).join("[REDACTED]") : raw;
		return this.redactText(withoutToken, maxChars);
	}

	async call<T>(method: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
		const url = `${this.apiBaseUrl}/bot${this.token}/${method}`;
		let response: Response;
		try {
			response = await this.fetchFn(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload ?? {}),
				signal,
			});
		} catch (error) {
			if (isAbortError(error) || signal?.aborted) {
				throw error;
			}
			const rawMsg = error instanceof Error ? error.message : String(error);
			throw new TelegramApiError(`Telegram 网络请求失败：${this.scrub(rawMsg)}`);
		}

		let parsed: TelegramApiResponse<T> | undefined;
		try {
			parsed = (await response.json()) as TelegramApiResponse<T>;
		} catch {
			parsed = undefined;
		}

		if (!response.ok || !parsed?.ok) {
			const statusCode = parsed?.error_code ?? response.status;
			const retryAfterSec = parsed?.parameters?.retry_after;
			const desc = parsed?.description ?? `HTTP ${response.status}`;
			throw new TelegramApiError(this.scrub(desc), { statusCode, retryAfterSec });
		}

		return parsed.result as T;
	}

	async getMe(signal?: AbortSignal): Promise<TelegramUser> {
		return this.call<TelegramUser>("getMe", undefined, signal);
	}

	async getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
		return this.call<TelegramUpdate[]>(
			"getUpdates",
			{
				offset,
				timeout: timeoutSec,
				allowed_updates: ["message"],
			},
			signal,
		);
	}

	async sendMessage(
		chatId: number | string,
		text: string,
		opts?: { parseMode?: "Markdown" | "HTML"; signal?: AbortSignal },
	): Promise<TelegramMessage> {
		const safeText = this.scrub(text, TELEGRAM_MAX_MESSAGE_LENGTH);
		const payload: Record<string, unknown> = {
			chat_id: chatId,
			text: safeText,
		};
		if (opts?.parseMode) {
			payload.parse_mode = opts.parseMode;
		}
		try {
			return await this.call<TelegramMessage>("sendMessage", payload, opts?.signal);
		} catch (error) {
			if (opts?.parseMode && isMarkdownParseError(error)) {
				return this.call<TelegramMessage>("sendMessage", { chat_id: chatId, text: safeText }, opts?.signal);
			}
			throw error;
		}
	}

	async sendChatAction(chatId: number | string, action: "typing", signal?: AbortSignal): Promise<void> {
		try {
			await this.call<boolean>("sendChatAction", { chat_id: chatId, action }, signal);
		} catch {
			// Best-effort typing indicator; never fail user flow.
		}
	}
}

export interface TelegramBotBridgeOptions {
	host: SecretaryHostHandle;
	token: string;
	allowedChatIds: readonly string[];
	apiBaseUrl?: string;
	fetchFn?: typeof fetch;
	pollTimeoutSec?: number;
	minBackoffMs?: number;
	maxBackoffMs?: number;
	onStatusChange?: (status: TelegramBridgeStatusView) => void;
	onActivity?: () => void;
}

export class TelegramBotBridge {
	private readonly host: SecretaryHostHandle;
	private readonly allowedChatIds: readonly string[];
	private readonly client: TelegramApiClient;
	private readonly pollTimeoutSec: number;
	private readonly minBackoffMs: number;
	private readonly maxBackoffMs: number;
	private readonly onStatusChange?: (status: TelegramBridgeStatusView) => void;
	private readonly onActivity?: () => void;

	private status: TelegramBridgeStatusView = { state: "disconnected" };
	private abortController?: AbortController;
	private loopPromise?: Promise<void>;
	private unsubRuntime?: () => void;
	private stopped = false;
	private started = false;
	private nextOffset = 0;
	private readonly sentRunIds = new Set<string>();
	private readonly sendQueues = new Map<string, Promise<void>>();

	constructor(opts: TelegramBotBridgeOptions) {
		this.host = opts.host;
		this.allowedChatIds = [...opts.allowedChatIds];
		this.pollTimeoutSec = opts.pollTimeoutSec ?? DEFAULT_POLL_TIMEOUT_SEC;
		this.minBackoffMs = opts.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
		this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
		this.onStatusChange = opts.onStatusChange;
		this.onActivity = opts.onActivity;

		// Register bot token immediately with the runtime redactor so it can never leak into logs or transcripts.
		this.host.runtime.getRedactor().addSecrets([opts.token]);
		this.client = new TelegramApiClient({
			token: opts.token,
			apiBaseUrl: opts.apiBaseUrl,
			fetchFn: opts.fetchFn,
			redactText: (t, max) => this.host.runtime.getRedactor().text(t, max),
		});
	}

	getStatus(): TelegramBridgeStatusView {
		return { ...this.status };
	}

	private setStatus(next: TelegramBridgeStatusView): void {
		this.status = next;
		this.onStatusChange?.({ ...next });
	}

	start(): void {
		if (this.started || this.stopped) return;
		this.started = true;
		this.abortController = new AbortController();
		this.setStatus({ state: "connecting" });

		this.unsubRuntime = this.host.runtime.subscribe((ev) => {
			this.handleRuntimeEvent(ev);
		});

		this.loopPromise = this.runPollingLoop(this.abortController.signal).catch(() => {
			// Errors are captured into bridge status inside runPollingLoop.
		});
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		this.unsubRuntime?.();
		this.unsubRuntime = undefined;
		this.abortController?.abort();
		if (this.loopPromise) {
			await this.loopPromise.catch(() => {});
			this.loopPromise = undefined;
		}
		await Promise.allSettled(Array.from(this.sendQueues.values()));
		this.sendQueues.clear();
		this.setStatus({ state: "disconnected" });
	}

	private enqueueSend(chatId: string, text: string, parseMode?: "Markdown" | "HTML"): void {
		if (this.stopped) return;
		const redacted = this.host.runtime.getRedactor().text(text);
		const chunks = splitTelegramMessage(redacted, TELEGRAM_MAX_MESSAGE_LENGTH);
		if (chunks.length === 0) return;

		const prev = this.sendQueues.get(chatId) ?? Promise.resolve();
		const next = prev
			.catch(() => {})
			.then(async () => {
				for (const chunk of chunks) {
					if (this.stopped) return;
					try {
						await this.client.sendMessage(chatId, chunk, {
							parseMode,
							signal: this.abortController?.signal,
						});
					} catch {
						// Best-effort delivery; avoid unhandled rejections if Telegram is unreachable.
						return;
					}
				}
			});
		this.sendQueues.set(chatId, next);
	}

	forwardNotification(ownerSessionId: string, title: string, body: string): void {
		if (this.stopped) return;
		const chatId = parseTelegramChatIdFromSessionId(ownerSessionId);
		if (!chatId) return;
		if (!isTelegramChatAllowed(chatId, undefined, undefined, this.allowedChatIds)) return;
		const text = `🔔 ${title}\n${body}`;
		this.enqueueSend(chatId, text);
	}

	private async runPollingLoop(signal: AbortSignal): Promise<void> {
		let backoffMs = this.minBackoffMs;
		let botUsername: string | undefined;
		let botId: number | undefined;

		while (!signal.aborted && !this.stopped) {
			if (botId === undefined) {
				try {
					const me = await this.client.getMe(signal);
					if (signal.aborted || this.stopped) return;
					botUsername = me.username;
					botId = me.id;
					backoffMs = this.minBackoffMs;
					this.setStatus({
						state: "connected",
						botUsername,
						botId,
						lastPollAt: Date.now(),
					});
				} catch (error) {
					if (signal.aborted || this.stopped || isAbortError(error)) return;
					const msg = this.host.runtime
						.getRedactor()
						.text(error instanceof Error ? error.message : String(error), 300);
					this.setStatus({ state: "error", error: msg });
					// Do not spin forever on invalid/revoked bot tokens (401/403).
					if (error instanceof TelegramApiError && (error.statusCode === 401 || error.statusCode === 403)) {
						return;
					}
					const waitMs =
						error instanceof TelegramApiError && error.retryAfterSec ? error.retryAfterSec * 1_000 : backoffMs;
					backoffMs = Math.min(this.maxBackoffMs, backoffMs * 2);
					await sleepAbortable(waitMs, signal);
					continue;
				}
			}

			try {
				const updates = await this.client.getUpdates(this.nextOffset, this.pollTimeoutSec, signal);
				if (signal.aborted || this.stopped) return;
				backoffMs = this.minBackoffMs;
				this.setStatus({
					state: "connected",
					botUsername,
					botId,
					lastPollAt: Date.now(),
				});

				for (const update of updates) {
					if (signal.aborted || this.stopped) return;
					this.nextOffset = Math.max(this.nextOffset, update.update_id + 1);
					await this.handleUpdate(update, botUsername);
				}
			} catch (error) {
				if (signal.aborted || this.stopped || isAbortError(error)) return;
				const msg = this.host.runtime
					.getRedactor()
					.text(error instanceof Error ? error.message : String(error), 300);
				this.setStatus({
					state: "error",
					botUsername,
					botId,
					error: msg,
					lastPollAt: this.status.lastPollAt,
				});
				if (error instanceof TelegramApiError && (error.statusCode === 401 || error.statusCode === 403)) {
					return;
				}
				const waitMs =
					error instanceof TelegramApiError && error.retryAfterSec ? error.retryAfterSec * 1_000 : backoffMs;
				backoffMs = Math.min(this.maxBackoffMs, backoffMs * 2);
				await sleepAbortable(waitMs, signal);
			}
		}
	}

	private async handleUpdate(update: TelegramUpdate, botUsername?: string): Promise<void> {
		const msg = update.message;
		if (!msg || typeof msg.text !== "string") return;
		const text = msg.text.trim();
		if (!text) return;

		if (!isTelegramChatAllowed(msg.chat.id, msg.from?.id, msg.chat.type, this.allowedChatIds)) {
			// Strict fail-closed: ignore unauthorized chats completely without leaking runtime info.
			return;
		}

		const chatId = String(msg.chat.id);
		const sessionId = telegramSessionIdForChat(chatId);

		// Parse optional Telegram bot command (e.g. /start, /help, /status, /status@botname).
		if (text.startsWith("/")) {
			const firstToken = text.split(/\s+/, 1)[0] ?? "";
			const [rawCmd, targetBot] = firstToken.split("@");
			if (targetBot && botUsername && targetBot.toLowerCase() !== botUsername.toLowerCase()) {
				return;
			}
			const cmd = rawCmd.toLowerCase();
			if (cmd === "/start") {
				const handle = botUsername ? ` (@${botUsername})` : "";
				this.enqueueSend(
					chatId,
					`你好！Mini Buddy 个人 AI 秘书已连接${handle}。\n直接发送消息即可与秘书对话；发送 /status 查看当前任务状态，发送 /help 查看帮助。`,
				);
				return;
			}
			if (cmd === "/help") {
				this.enqueueSend(
					chatId,
					[
						"Mini Buddy Telegram 机器人指令：",
						"/start - 查看连接状态与欢迎信息",
						"/status - 查看当前会话与后台任务状态",
						"/help - 显示此帮助信息",
						"",
						"直接发送任意文本消息即可由本地 Mini Buddy 秘书处理并回复。涉及文件写入或本机命令的审批仍需在桌面端确认。",
					].join("\n"),
				);
				return;
			}
			if (cmd === "/status") {
				this.enqueueSend(chatId, this.buildStatusSummary(sessionId));
				return;
			}
		}

		const chatLabel = msg.chat.title || msg.chat.username || msg.from?.username || msg.from?.first_name || chatId;
		this.host.coordinator.ensureSecretarySession({
			id: sessionId,
			title: `Telegram · ${chatLabel}`,
		});

		const pending = this.host.runtime.getPendingRequests(sessionId, false);
		if (pending.length > 0) {
			const firstPending = pending[0];
			if (firstPending.kind === "question") {
				void this.client.sendChatAction(chatId, "typing", this.abortController?.signal);
				const res = this.host.runtime.answer(sessionId, firstPending.id, text);
				if (!res.ok) {
					this.enqueueSend(chatId, `无法提交回答：${res.reason ?? "该问题可能已过期或已处理。"}`);
				}
				this.onActivity?.();
				return;
			}
			this.enqueueSend(
				chatId,
				"当前有待确认的操作审批（如文件修改或命令执行），请先在 Mini Buddy 桌面端处理后再发送新消息。",
			);
			return;
		}

		void this.client.sendChatAction(chatId, "typing", this.abortController?.signal);
		try {
			this.host.coordinator.sendUserMessage(sessionId, text);
			this.onActivity?.();
		} catch (error) {
			const errMsg = this.host.runtime
				.getRedactor()
				.text(error instanceof Error ? error.message : String(error), 300);
			this.enqueueSend(chatId, `消息提交失败：${errMsg}`);
		}
	}

	private buildStatusSummary(sessionId: string): string {
		const runtime = this.host.runtime;
		const sess = runtime.getSession(sessionId);
		if (!sess) {
			return "当前会话空闲，暂无运行中的任务。直接发送消息即可开始对话。";
		}
		const runs = runtime.listRuns(sessionId);
		const activeSecRuns = runs.filter((r) => r.status === "running" || r.status === "queued" || r.status === "ready");
		const workers = runtime.listSessions({ parentSessionId: sessionId, role: "worker" });
		let runningWorkers = 0;
		let pendingApprovals = runtime.getPendingRequests(sessionId, false).filter((p) => p.kind === "approval").length;
		let pendingQuestions = runtime.getPendingRequests(sessionId, false).filter((p) => p.kind === "question").length;

		for (const w of workers) {
			const wRuns = runtime.listRuns(w.id);
			if (wRuns.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready")) {
				runningWorkers++;
			}
			const wPending = runtime.getPendingRequests(w.id, false);
			pendingApprovals += wPending.filter((p) => p.kind === "approval").length;
			pendingQuestions += wPending.filter((p) => p.kind === "question").length;
		}

		const lines = [
			"Mini Buddy 状态：",
			`- 秘书状态：${activeSecRuns.length > 0 ? `处理中（${activeSecRuns.length}）` : "空闲"}`,
			`- 后台任务：${runningWorkers} 个运行中 / 共 ${workers.length} 个`,
		];
		if (pendingApprovals > 0) {
			lines.push(`- 待桌面端审批：${pendingApprovals} 项`);
		}
		if (pendingQuestions > 0) {
			lines.push(`- 待回答问题：${pendingQuestions} 项`);
		}
		return lines.join("\n");
	}

	private handleRuntimeEvent(ev: RuntimeEvent): void {
		if (this.stopped) return;
		const runtime = this.host.runtime;
		const sess = runtime.getSession(ev.sessionId);
		if (!sess) return;

		if (sess.role === "secretary" && sess.parentSessionId === undefined) {
			const chatId = parseTelegramChatIdFromSessionId(sess.id);
			if (!chatId) return;

			if (ev.type === "run.completed" && ev.runId) {
				if (this.sentRunIds.has(ev.runId)) return;
				this.sentRunIds.add(ev.runId);
				if (this.sentRunIds.size > 500) {
					const oldest = this.sentRunIds.values().next().value;
					if (oldest) this.sentRunIds.delete(oldest);
				}
				const run = runtime.getRun(ev.sessionId, ev.runId);
				const reply = run?.resultText?.trim();
				if (reply) {
					this.enqueueSend(chatId, reply, "Markdown");
				}
				return;
			}

			if ((ev.type === "run.failed" || ev.type === "run.limit_reached") && ev.runId) {
				if (this.sentRunIds.has(ev.runId)) return;
				this.sentRunIds.add(ev.runId);
				const run = runtime.getRun(ev.sessionId, ev.runId);
				const reason =
					run?.errorSummary?.trim() || (ev.type === "run.limit_reached" ? "已达到执行上限" : "执行失败");
				this.enqueueSend(chatId, `⚠️ 任务未能完成：${reason}`);
				return;
			}

			if (ev.type === "run.waiting_input") {
				const pending = runtime.getPendingRequests(ev.sessionId, false).find((p) => p.kind === "question");
				if (pending) {
					const optsLine =
						pending.options && pending.options.length > 0 ? `\n可选项：${pending.options.join(" / ")}` : "";
					this.enqueueSend(
						chatId,
						`❓ 秘书需要你确认：\n${pending.prompt}${optsLine}\n\n直接回复此消息即可回答。`,
					);
				}
				return;
			}

			if (ev.type === "run.waiting_approval") {
				this.enqueueSend(chatId, "🔐 秘书发起了需要确认的操作，请打开 Mini Buddy 桌面端进行审批。");
				return;
			}
			return;
		}

		// Background Worker events belonging to a Telegram Secretary session:
		// Worker completions are already routed through SecretaryCoordinator -> Secretary reply.
		// Here we only surface typing progress and desktop-approval / input alerts.
		if (sess.role === "worker" && sess.parentSessionId) {
			const chatId = parseTelegramChatIdFromSessionId(sess.parentSessionId);
			if (!chatId) return;

			if (ev.type === "run.started") {
				void this.client.sendChatAction(chatId, "typing", this.abortController?.signal);
				return;
			}
			if (ev.type === "run.waiting_approval") {
				const title = runtime.getRedactor().text(sess.title || "后台任务", 40);
				this.enqueueSend(chatId, `🔐 后台任务「${title}」需要你审批文件或命令改动，请打开 Mini Buddy 桌面端确认。`);
				return;
			}
			if (ev.type === "run.waiting_input") {
				const title = runtime.getRedactor().text(sess.title || "后台任务", 40);
				const pending = runtime.getPendingRequests(ev.sessionId, false).find((p) => p.kind === "question");
				const promptSuffix = pending?.prompt ? `\n${pending.prompt}` : "";
				this.enqueueSend(
					chatId,
					`❓ 后台任务「${title}」需要你回答问题，请在 Mini Buddy 桌面端查看并回复。${promptSuffix}`,
				);
			}
		}
	}
}
