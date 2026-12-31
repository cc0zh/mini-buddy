/**
 * Metered HTTP/SSE transport wrapper, usage accounting, protocol audit, and hard request budget.
 * Ensures:
 * - Zero ambient credentials are probed or leaked
 * - PI_CACHE_RETENTION=short is honored and verified on outbound payloads
 * - Forwarded model id, returned model id, failure reason, latency, and token usage are recorded
 * - Optional hard HTTP request cap applies across ALL roles (secretary, worker, judge, probes)
 * - Outbound payloads never leak workspace paths or secrets when configured in strict mode
 */

import type { FetchFunction } from "@earendil-works/pi-ai";
import {
	extractOutboundToolNames,
	type HandoffFingerprinter,
	inferObservedRole,
	type SecretaryHandoffObservation,
} from "./observability.ts";

export interface ModelCallRecord {
	seq: number;
	role: string;
	/** Observed role refined from non-stored request markers (e.g. distinguishes `subagent` from `worker`). */
	observedRole?: string;
	purpose: "agent" | "judge" | "calibration" | "probe";
	requestedModel?: string;
	returnedModel?: string;
	url: string;
	status?: number;
	ok: boolean;
	error?: string;
	faultKind?: "http_error" | "aborted" | "timeout" | "privacy_blocked" | "budget_exceeded" | "network_or_other";
	/** True only once the call crosses the real `baseFetch` send boundary; false for pre-send rejections. */
	sent?: boolean;
	durationMs: number;
	/** Monotonic per-trial SQLite event id observed at request initiation (same axis as tool.completed event ids). */
	initiatedEventId?: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	usageKnown: boolean;
	/** Per-field server presence flags so omitted fields are never confused with an explicit `0`. */
	inputKnown?: boolean;
	outputKnown?: boolean;
	cacheReadKnown?: boolean;
	cacheWriteKnown?: boolean;
	hasLongCacheField: boolean;
	requestBytes: number;
	/** Tool names declared on the outbound request (`tools[].function.name`). */
	exposedToolNames?: string[];
	/** Redacted per-trial irreversible Secretary handoff observation (zero raw text/secrets/paths). */
	handoffObservation?: SecretaryHandoffObservation;
	/** Snapshot of tool names & message roles visible BEFORE the model decided. */
	visibleToolResultCount: number;
	visibleToolResults: Array<{ toolName: string; isError: boolean; preview: string }>;
	responseToolCalls: Array<{ name: string; argsPreview: string }>;
	responseHasText: boolean;
	timestampMs: number;
}

export interface UsageTotals {
	requests: number;
	failedRequests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	unknownUsageCount: number;
	totalDurationMs: number;
	requestBytes: number;
	longCacheFieldCount: number;
}

export class RequestBudgetExceededError extends Error {
	readonly limit: number;
	readonly used: number;
	constructor(limit: number, used: number) {
		super(`HTTP request budget exceeded: used ${used}/${limit}.`);
		this.name = "RequestBudgetExceededError";
		this.limit = limit;
		this.used = used;
	}
}

export interface RequestBudget {
	readonly limit: number;
	readonly used: number;
	consume(): number;
	remaining(): number;
}

export function createRequestBudget(limit: number): RequestBudget {
	if (!Number.isInteger(limit) || limit < 1) {
		throw new Error(`Invalid request budget limit: ${limit}`);
	}
	let used = 0;
	return {
		get limit() {
			return limit;
		},
		get used() {
			return used;
		},
		consume() {
			if (used >= limit) {
				throw new RequestBudgetExceededError(limit, used);
			}
			used++;
			return used;
		},
		remaining() {
			return Math.max(0, limit - used);
		},
	};
}

export function summarizeUsage(calls: readonly ModelCallRecord[]): UsageTotals {
	let failedRequests = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let unknownUsageCount = 0;
	let totalDurationMs = 0;
	let requestBytes = 0;
	let longCacheFieldCount = 0;
	for (const c of calls) {
		if (!c.ok) failedRequests++;
		inputTokens += c.inputTokens;
		outputTokens += c.outputTokens;
		cacheReadTokens += c.cacheReadTokens;
		cacheWriteTokens += c.cacheWriteTokens;
		totalTokens += c.totalTokens;
		if (!c.usageKnown) unknownUsageCount++;
		totalDurationMs += c.durationMs;
		requestBytes += c.requestBytes;
		if (c.hasLongCacheField) longCacheFieldCount++;
	}
	return {
		requests: calls.length,
		failedRequests,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		unknownUsageCount,
		totalDurationMs,
		requestBytes,
		longCacheFieldCount,
	};
}

function detectLongCacheField(body: unknown): boolean {
	if (!body || typeof body !== "object") return false;
	const rec = body as Record<string, unknown>;
	if (typeof rec.prompt_cache_retention === "string" && rec.prompt_cache_retention !== "short" && rec.prompt_cache_retention !== "in_memory") {
		return true;
	}
	if (rec.cache_control && typeof rec.cache_control === "object") {
		const cc = rec.cache_control as Record<string, unknown>;
		if (typeof cc.ttl === "string" && /1h|24h|long/i.test(cc.ttl)) return true;
	}
	return false;
}

function extractVisibleToolResults(body: unknown): Array<{ toolName: string; isError: boolean; preview: string }> {
	if (!body || typeof body !== "object") return [];
	const messages = (body as { messages?: unknown }).messages;
	if (!Array.isArray(messages)) return [];
	const callIdToName = new Map<string, string>();
	const results: Array<{ toolName: string; isError: boolean; preview: string }> = [];
	for (const m of messages) {
		if (!m || typeof m !== "object") continue;
		const msg = m as Record<string, unknown>;
		if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
			for (const tc of msg.tool_calls) {
				if (tc && typeof tc === "object") {
					const tcr = tc as { id?: unknown; function?: { name?: unknown } };
					if (typeof tcr.id === "string" && typeof tcr.function?.name === "string") {
						callIdToName.set(tcr.id, tcr.function.name);
					}
				}
			}
		}
		if (msg.role === "tool") {
			const id = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
			const toolName = (typeof msg.name === "string" ? msg.name : undefined) ?? callIdToName.get(id) ?? "unknown";
			const rawContent = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
			const isError = /^Error\b|"isError":\s*true/i.test(rawContent);
			results.push({ toolName, isError, preview: rawContent.slice(0, 600) });
		}
	}
	return results;
}

function parseSseOrJsonSummary(rawText: string, contentType: string): {
	returnedModel?: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	usageKnown: boolean;
	inputKnown: boolean;
	outputKnown: boolean;
	cacheReadKnown: boolean;
	cacheWriteKnown: boolean;
	toolCalls: Array<{ name: string; argsPreview: string }>;
	hasText: boolean;
} {
	const summary = {
		returnedModel: undefined as string | undefined,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		usageKnown: false,
		inputKnown: false,
		outputKnown: false,
		cacheReadKnown: false,
		cacheWriteKnown: false,
		toolCalls: [] as Array<{ name: string; argsPreview: string }>,
		hasText: false,
	};
	const toolCallAcc = new Map<number, { name: string; args: string }>();

	const consumeObj = (obj: Record<string, unknown>) => {
		if (!summary.returnedModel && typeof obj.model === "string") {
			summary.returnedModel = obj.model;
		}
		const usage = obj.usage;
		if (usage && typeof usage === "object") {
			const u = usage as Record<string, unknown>;
			const pt = typeof u.prompt_tokens === "number" ? u.prompt_tokens : typeof u.input_tokens === "number" ? u.input_tokens : undefined;
			const ct = typeof u.completion_tokens === "number" ? u.completion_tokens : typeof u.output_tokens === "number" ? u.output_tokens : undefined;
			if (pt !== undefined || ct !== undefined) {
				summary.usageKnown = true;
				if (pt !== undefined) {
					summary.inputKnown = true;
					summary.inputTokens = pt;
				}
				if (ct !== undefined) {
					summary.outputKnown = true;
					summary.outputTokens = ct;
				}
				const details = (u.prompt_tokens_details ?? u.input_tokens_details) as Record<string, unknown> | undefined;
				const rawCached =
					typeof details?.cached_tokens === "number"
						? details.cached_tokens
						: typeof u.cache_read_input_tokens === "number"
							? u.cache_read_input_tokens
							: undefined;
				if (rawCached !== undefined) {
					summary.cacheReadKnown = true;
					summary.cacheReadTokens = rawCached;
				}
				const rawCacheWrite =
					typeof u.cache_creation_input_tokens === "number"
						? u.cache_creation_input_tokens
						: typeof details?.cache_write_tokens === "number"
							? details.cache_write_tokens
							: undefined;
				if (rawCacheWrite !== undefined) {
					summary.cacheWriteKnown = true;
					summary.cacheWriteTokens = rawCacheWrite;
				}
				summary.totalTokens =
					typeof u.total_tokens === "number" ? u.total_tokens : summary.inputTokens + summary.outputTokens;
			}
		}
		const choices = obj.choices;
		if (Array.isArray(choices)) {
			for (const ch of choices) {
				if (!ch || typeof ch !== "object") continue;
				const rec = ch as Record<string, unknown>;
				const container = (rec.delta ?? rec.message) as Record<string, unknown> | undefined;
				if (!container) continue;
				if (typeof container.content === "string" && container.content.length > 0) {
					summary.hasText = true;
				}
				if (Array.isArray(container.tool_calls)) {
					for (const tc of container.tool_calls) {
						if (!tc || typeof tc !== "object") continue;
						const t = tc as { index?: number; function?: { name?: string; arguments?: string } };
						const idx = typeof t.index === "number" ? t.index : toolCallAcc.size;
						const prev = toolCallAcc.get(idx) ?? { name: "", args: "" };
						if (t.function?.name) prev.name += t.function.name;
						if (t.function?.arguments) prev.args += t.function.arguments;
						toolCallAcc.set(idx, prev);
					}
				}
			}
		}
	};

	if (contentType.includes("event-stream") || rawText.includes("\ndata:") || rawText.startsWith("data:")) {
		for (const line of rawText.split(/\r?\n/)) {
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (!payload || payload === "[DONE]") continue;
			try {
				consumeObj(JSON.parse(payload) as Record<string, unknown>);
			} catch {
				// Ignore non-JSON keepalives
			}
		}
	} else {
		try {
			consumeObj(JSON.parse(rawText) as Record<string, unknown>);
		} catch {
			// Leave usageKnown=false
		}
	}

	for (const [, v] of [...toolCallAcc.entries()].sort((a, b) => a[0] - b[0])) {
		summary.toolCalls.push({ name: v.name, argsPreview: v.args.slice(0, 240) });
	}
	return summary;
}

export interface MeteredFetchOptions {
	baseFetch?: FetchFunction;
	budget?: RequestBudget;
	role: string;
	purpose?: ModelCallRecord["purpose"];
	/** Optional substring guard to ensure private paths never leave the machine. */
	forbiddenSubstrings?: readonly string[];
	/** Capture raw parsed outbound bodies for offline protocol inspection (never stored in final reports). */
	onRequestBody?: (body: unknown, url: string) => void;
	/** Optional per-trial irreversible fingerprinter for Secretary outbound handoff telemetry. */
	secretaryHandoffFingerprinter?: HandoffFingerprinter;
	/** Optional monotonic event-id reader sampled at request initiation (avoids mixing virtual and wall clocks). */
	getCurrentEventId?: () => number;
	/** Optional guard returning a stop reason to block any outbound call after trial timeout/abort. */
	shouldReject?: () => string | undefined;
}

export class MeteredFetch {
	readonly calls: ModelCallRecord[] = [];
	private readonly baseFetch: FetchFunction;
	private readonly budget?: RequestBudget;
	private readonly defaultRole: string;
	private readonly defaultPurpose: ModelCallRecord["purpose"];
	private readonly forbiddenSubstrings: readonly string[];
	private readonly onRequestBody?: (body: unknown, url: string) => void;
	private readonly secretaryHandoffFingerprinter?: HandoffFingerprinter;
	private readonly getCurrentEventId?: () => number;
	private readonly shouldReject?: () => string | undefined;
	private seq = 0;

	constructor(options: MeteredFetchOptions) {
		this.baseFetch = options.baseFetch ?? globalThis.fetch;
		this.budget = options.budget;
		this.defaultRole = options.role;
		this.defaultPurpose = options.purpose ?? "agent";
		this.forbiddenSubstrings = options.forbiddenSubstrings ?? [];
		this.onRequestBody = options.onRequestBody;
		this.secretaryHandoffFingerprinter = options.secretaryHandoffFingerprinter;
		this.getCurrentEventId = options.getCurrentEventId;
		this.shouldReject = options.shouldReject;
	}

	asFetch(overrides?: { role?: string; purpose?: ModelCallRecord["purpose"]; onCall?: (record: ModelCallRecord) => void }): FetchFunction {
		const role = overrides?.role ?? this.defaultRole;
		const purpose = overrides?.purpose ?? this.defaultPurpose;
		const onCall = overrides?.onCall;
		return async (input, init) => {
			const seq = ++this.seq;
			const startMs = Date.now();
			const initiatedEventId = this.getCurrentEventId?.();
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const rejectReason = this.shouldReject?.();
			if (rejectReason) {
				const stoppedRecord: ModelCallRecord = {
					seq,
					role,
					purpose,
					url: url.replace(/\?.*$/, ""),
					ok: false,
					error: `AbortError: ${rejectReason}`,
					faultKind: "aborted",
					sent: false,
					durationMs: Date.now() - startMs,
					...(initiatedEventId !== undefined ? { initiatedEventId } : {}),
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					usageKnown: false,
					inputKnown: false,
					outputKnown: false,
					cacheReadKnown: false,
					cacheWriteKnown: false,
					hasLongCacheField: false,
					requestBytes: 0,
					visibleToolResultCount: 0,
					visibleToolResults: [],
					responseToolCalls: [],
					responseHasText: false,
					timestampMs: startMs,
				};
				this.calls.push(stoppedRecord);
				onCall?.(stoppedRecord);
				const err = new Error(rejectReason);
				err.name = "AbortError";
				throw err;
			}
			let rawBody = "";
			if (typeof init?.body === "string") {
				rawBody = init.body;
			} else if (init?.body instanceof Uint8Array) {
				rawBody = Buffer.from(init.body).toString("utf8");
			}
			const requestBytes = Buffer.byteLength(rawBody, "utf8");

			const rawBodyLower = rawBody.toLowerCase();
			for (const forbidden of this.forbiddenSubstrings) {
				if (!forbidden) continue;
				const variants = [
					forbidden,
					forbidden.replace(/\\/g, "/"),
					forbidden.replace(/\//g, "\\"),
					forbidden.replace(/\\/g, "\\\\"),
					forbidden.replace(/\\/g, "\\\\\\\\"),
				];
				for (const v of variants) {
					if (v && rawBodyLower.includes(v.toLowerCase())) {
						const blockedMsg = "Outbound privacy guard blocked request containing forbidden marker.";
						const blockedRecord: ModelCallRecord = {
							seq,
							role,
							purpose,
							url: url.replace(/\?.*$/, ""),
							ok: false,
							error: `Error: ${blockedMsg}`,
							faultKind: "privacy_blocked",
							sent: false,
							durationMs: Date.now() - startMs,
							...(initiatedEventId !== undefined ? { initiatedEventId } : {}),
							inputTokens: 0,
							outputTokens: 0,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: 0,
							usageKnown: false,
							inputKnown: false,
							outputKnown: false,
							cacheReadKnown: false,
							cacheWriteKnown: false,
							hasLongCacheField: false,
							requestBytes,
							visibleToolResultCount: 0,
							visibleToolResults: [],
							responseToolCalls: [],
							responseHasText: false,
							timestampMs: startMs,
						};
						this.calls.push(blockedRecord);
						onCall?.(blockedRecord);
						throw new Error(blockedMsg);
					}
				}
			}

			let parsedBody: unknown;
			let requestedModel: string | undefined;
			let hasLongCacheField = false;
			let exposedToolNames: string[] = [];
			let observedRole = role;
			let handoffObservation: SecretaryHandoffObservation | undefined;
			let visibleToolResults: ModelCallRecord["visibleToolResults"] = [];
			if (rawBody) {
				try {
					parsedBody = JSON.parse(rawBody);
					if (parsedBody && typeof parsedBody === "object") {
						const m = (parsedBody as { model?: unknown }).model;
						if (typeof m === "string") requestedModel = m;
					}
					exposedToolNames = extractOutboundToolNames(parsedBody);
					observedRole = inferObservedRole(role, parsedBody, exposedToolNames);
					if (observedRole === "secretary" && this.secretaryHandoffFingerprinter) {
						handoffObservation = this.secretaryHandoffFingerprinter.observe(parsedBody);
					}
					hasLongCacheField = detectLongCacheField(parsedBody);
					visibleToolResults = extractVisibleToolResults(parsedBody);
					this.onRequestBody?.(parsedBody, url);
				} catch {
					// Non-JSON body
				}
			}

			const record: ModelCallRecord = {
				seq,
				role,
				...(observedRole !== role ? { observedRole } : {}),
				purpose,
				requestedModel,
				url: url.replace(/\?.*$/, ""),
				ok: false,
				durationMs: 0,
				...(initiatedEventId !== undefined ? { initiatedEventId } : {}),
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				usageKnown: false,
				inputKnown: false,
				outputKnown: false,
				cacheReadKnown: false,
				cacheWriteKnown: false,
				hasLongCacheField,
				requestBytes,
				...(exposedToolNames.length > 0 ? { exposedToolNames } : {}),
				...(handoffObservation ? { handoffObservation } : {}),
				visibleToolResultCount: visibleToolResults.length,
				visibleToolResults,
				responseToolCalls: [],
				responseHasText: false,
				timestampMs: startMs,
			};

			try {
				this.budget?.consume();
				// Mark the real send boundary right before invoking baseFetch so pre-send errors stay unsent.
				record.sent = true;
				const response = await this.baseFetch(input, init);
				record.status = response.status;
				record.ok = response.ok;
				const contentType = response.headers.get("content-type") ?? "";
				const cloned = response.clone();
				const bodyText = await cloned.text();
				record.durationMs = Date.now() - startMs;
				if (!response.ok) {
					record.error = `HTTP ${response.status}: ${bodyText.slice(0, 200)}`;
					record.faultKind = "http_error";
				} else {
					const parsed = parseSseOrJsonSummary(bodyText, contentType);
					record.returnedModel = parsed.returnedModel;
					record.inputTokens = parsed.inputTokens;
					record.outputTokens = parsed.outputTokens;
					record.cacheReadTokens = parsed.cacheReadTokens;
					record.cacheWriteTokens = parsed.cacheWriteTokens;
					record.totalTokens = parsed.totalTokens;
					record.usageKnown = parsed.usageKnown;
					record.inputKnown = parsed.inputKnown;
					record.outputKnown = parsed.outputKnown;
					record.cacheReadKnown = parsed.cacheReadKnown;
					record.cacheWriteKnown = parsed.cacheWriteKnown;
					record.responseToolCalls = parsed.toolCalls;
					record.responseHasText = parsed.hasText;
				}
				this.calls.push(record);
				onCall?.(record);
				return response;
			} catch (err) {
				record.durationMs = Date.now() - startMs;
				if (record.sent === undefined) record.sent = false;
				record.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
				const errText = record.error;
				if (err instanceof RequestBudgetExceededError) record.faultKind = "budget_exceeded";
				else if (/privacy guard/i.test(errText)) record.faultKind = "privacy_blocked";
				else if (/timeout|timed out/i.test(errText)) record.faultKind = "timeout";
				else if (/AbortError|aborted|cancel/i.test(errText)) record.faultKind = "aborted";
				else record.faultKind = "network_or_other";
				this.calls.push(record);
				onCall?.(record);
				throw err;
			}
		};
	}
}
