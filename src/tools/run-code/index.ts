import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolCall } from "../../engine/index.ts";
import { runToolCall } from "../../engine/index.ts";
import { getToolExecutionContext } from "../../runtime/tool-runner.ts";
import type { RuntimeToolSpec } from "../../runtime/types.ts";
import { executeQuickJsInWorker, type QuickJsRuntimeAssets } from "./executor.ts";
import {
	countRawToolEnvelopes,
	looksLikeListingDisplayLine,
	projectToolResult,
	type RunCodeCompleteness,
	type RunCodeProjectedResult,
	type RunCodeStructuredError,
} from "./projection.ts";
import {
	DEFAULT_RUN_CODE_LIMITS,
	isAllowedReadOnlyToolName,
	MAX_RUN_CODE_WALL_CLOCK_MS,
	MIN_RUN_CODE_WALL_CLOCK_MS,
	mergeRunCodeLimits,
	RUN_CODE_DENIED_TOOLS,
	RUN_CODE_TOOL_NAME,
	type RunCodeChildCallSummary,
	type RunCodeDetails,
	type RunCodeLimits,
	type RunCodeNestedBudgetSummary,
} from "./types.ts";

export { executeQuickJsInWorker, type QuickJsRuntimeAssets, resolveQuickJsAssets } from "./executor.ts";
export {
	countRawToolEnvelopes,
	looksLikeListingDisplayLine,
	projectToolResult,
	type RunCodeCompleteness,
	type RunCodeProjectedResult,
	type RunCodeStructuredError,
};
export {
	DEFAULT_RUN_CODE_LIMITS,
	isAllowedReadOnlyToolName,
	MAX_RUN_CODE_WALL_CLOCK_MS,
	MIN_RUN_CODE_WALL_CLOCK_MS,
	mergeRunCodeLimits,
	RUN_CODE_ALLOWED_READONLY_TOOLS,
	RUN_CODE_DENIED_TOOLS,
	RUN_CODE_TOOL_NAME,
	type RunCodeChildCallSummary,
	type RunCodeDetails,
	type RunCodeLimits,
	type RunCodeNestedBudgetSummary,
} from "./types.ts";

export interface RunCodeToolOptions {
	/**
	 * Resolves the currently bound tool specs for this Worker session.
	 * Only tools present here AND explicitly allowed read-only AND `replay === "safe"`
	 * AND NOT `requiresApproval` are bridged into QuickJS.
	 */
	getCandidateTools: () => readonly RuntimeToolSpec[];
	/** Live enablement check (re-evaluated on every `run_code` invocation and child bridge call). */
	isEnabled: () => boolean;
	/** Optional extra read-only tool names allowed (still must be present, safe, non-approval, non-denied). */
	extraAllowedReadOnlyTools?: ReadonlySet<string>;
	/** Optional secret redactor applied to console output and return text. */
	redactText?: (text: string, maxChars?: number) => string;
	/** Optional execution limit overrides. */
	limits?: Partial<RunCodeLimits>;
	/** Optional Worker/WASM asset override (useful in tests). */
	assets?: QuickJsRuntimeAssets;
}

class ExecutionSemaphore {
	private active = 0;
	private readonly max: number;

	constructor(max: number) {
		this.max = max;
	}

	tryAcquire(): (() => void) | undefined {
		if (this.active >= this.max) return undefined;
		this.active++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active--;
		};
	}
}

export function resolveEligibleRunCodeTools(
	candidates: readonly RuntimeToolSpec[],
	extraAllowed?: ReadonlySet<string>,
): Map<string, RuntimeToolSpec> {
	const eligible = new Map<string, RuntimeToolSpec>();
	for (const spec of candidates) {
		const name = spec.tool.name;
		if (spec.requiresApproval) continue;
		const replay = spec.replay ?? (spec.tool.replay === "safe" ? "safe" : "never");
		if (replay !== "safe") continue;
		if (!isAllowedReadOnlyToolName(name, extraAllowed)) continue;
		eligible.set(name, spec);
	}
	return eligible;
}

function buildDeniedList(
	candidates: readonly RuntimeToolSpec[],
	eligible: ReadonlyMap<string, RuntimeToolSpec>,
): string[] {
	const denied = new Set<string>(RUN_CODE_DENIED_TOOLS);
	for (const spec of candidates) {
		if (!eligible.has(spec.tool.name)) {
			denied.add(spec.tool.name);
		}
	}
	return [...denied].sort();
}

function buildRunCodeDescription(allowedNames: readonly string[], limits: RunCodeLimits): string {
	const toolsText =
		allowedNames.length > 0
			? `Callable read-only tools via \`await tools.<name>(args)\`: ${allowedNames.join(", ")}.`
			: "No read-only tools are currently callable inside this sandbox.";
	return [
		"Isolated QuickJS WASM for batch filter/dedup/compute/conflict extraction over granted read-only tools. Use direct tools for 1-2 reads.",
		"No FS, env, Node, or raw network. Shell/write/patch/approval/memory/schedule/delegation/nested run_code forbidden.",
		toolsText,
		"Returns `{ ok, isError, data, completeness?, error? }` (plus non-enumerable `text`/`details` for built-in read/search/calc tools): read `data.paths`/`readPath`, `data.content`, `data.value`, check `completeness` & `ok`/`error.code`.",
		"Return compact facts, conflicts, and source `readPath` via `return ...;`.",
		`Limits: heap=${Math.round(limits.maxHeapBytes / (1024 * 1024))}MiB, compute=${limits.maxComputeMs}ms, wallClock=${limits.maxWallClockMs}ms, maxCalls=${limits.maxToolCalls}, maxConcurrent=${limits.maxConcurrentToolCalls}, maxConcurrentSandboxes=${limits.maxConcurrentExecutions}, maxBridgeMsg=${Math.round(limits.maxBridgeMessageBytes / 1024)}KiB, maxTotalBridge=${Math.round(limits.maxTotalBridgeBytes / 1024)}KiB, maxConsole=${Math.round(limits.maxConsoleBytes / 1024)}KiB, maxResult=${Math.round(limits.maxResultBytes / 1024)}KiB.`,
	].join(" ");
}

const runCodeParameters = obj({
	code: str({
		minLength: 1,
		maxLength: DEFAULT_RUN_CODE_LIMITS.maxCodeBytes,
		description:
			"Async-capable JavaScript body executed inside QuickJS WASM (top-level `await` and `return` supported). Access granted read-only tools via `await tools.<name>(args)`.",
	}),
	description: opt(
		str({
			minLength: 1,
			maxLength: 240,
			description: "Short human-readable summary of what this script aggregates or computes.",
		}),
	),
	timeoutMs: opt(
		int({
			minimum: MIN_RUN_CODE_WALL_CLOCK_MS,
			maximum: MAX_RUN_CODE_WALL_CLOCK_MS,
			description: `Optional wall-clock timeout in ms (default ${DEFAULT_RUN_CODE_LIMITS.maxWallClockMs}, max ${MAX_RUN_CODE_WALL_CLOCK_MS}).`,
		}),
	),
});

function extractTextFromContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join("\n");
}

function previewArgs(argsJson: string, redactText?: (t: string, max?: number) => string): string {
	try {
		const raw = redactText ? redactText(argsJson, 200) : argsJson;
		return raw.length > 200 ? `${raw.slice(0, 197)}...` : raw;
	} catch {
		return "[REDACTION_ERROR]";
	}
}

const MAX_BRIDGE_REDACT_DEPTH = 16;
const PATH_FIELDS = new Set(["path", "readPath", "disambiguatePath"]);

function sanitizeBridgeDetails(
	input: unknown,
	redactText: (t: string, max?: number) => string,
	maxStringChars: number,
): { value: unknown; changed: boolean } {
	let changed = false;
	const seen = new WeakSet<object>();
	const walk = (val: unknown, depth: number): unknown => {
		if (val === null || val === undefined || typeof val === "number" || typeof val === "boolean") {
			return val;
		}
		if (typeof val === "string") {
			const scrubbed = redactText(val, maxStringChars);
			if (scrubbed !== val) changed = true;
			return scrubbed;
		}
		if (typeof val === "bigint") {
			changed = true;
			return val.toString();
		}
		if (typeof val !== "object") {
			changed = true;
			return redactText(String(val), maxStringChars);
		}
		if (seen.has(val as object)) {
			changed = true;
			return "[Circular]";
		}
		if (depth >= MAX_BRIDGE_REDACT_DEPTH) {
			changed = true;
			return "[MaxDepth]";
		}
		seen.add(val as object);
		if (Array.isArray(val)) {
			return val.map((item) => walk(item, depth + 1));
		}
		const out: Record<string, unknown> = {};
		let pathChanged = false;
		for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
			const safeKey = redactText(k, maxStringChars);
			if (safeKey !== k) changed = true;
			if (typeof v === "string" && PATH_FIELDS.has(k)) {
				const scrubbed = redactText(v, maxStringChars);
				if (scrubbed !== v) {
					changed = true;
					pathChanged = true;
				}
				out[safeKey] = scrubbed;
			} else {
				out[safeKey] = walk(v, depth + 1);
			}
		}
		// Never hand a redacted path string as a followable `readPath` / `disambiguatePath`
		// (prevents accidentally reading a different file whose real name contains `[REDACTED]`).
		if (pathChanged) {
			out.redactedPath = true;
			delete out.readPath;
			delete out.disambiguatePath;
		}
		return out;
	};
	return {
		value: walk(input, 0),
		changed,
	};
}

function formatRunCodeOutput(input: {
	ok: boolean;
	code?: string;
	errorMessage?: string;
	hasValue: boolean;
	valueJson?: string;
	consoleText: string;
	consoleTruncated: boolean;
	toolCallCount: number;
	deniedCallCount: number;
	computeMs: number;
	wallClockMs: number;
	bridgeBytesUsed: number;
	maxConsoleBytes: number;
	maxResultBytes: number;
	redactText?: (t: string, max?: number) => string;
}): string {
	const safeRedact = (value: string, maxChars: number): string => {
		if (!input.redactText) return value;
		try {
			return input.redactText(value, maxChars);
		} catch {
			return "[REDACTION_ERROR]";
		}
	};
	const header = `[run_code ${input.ok ? "ok" : `error=${input.code ?? "FAILED"}`} calls=${input.toolCallCount}${input.deniedCallCount > 0 ? ` denied=${input.deniedCallCount}` : ""} computeMs=${input.computeMs} wallMs=${input.wallClockMs} bridgeBytes=${input.bridgeBytesUsed}]`;
	const parts: string[] = [header];
	if (!input.ok && input.errorMessage) {
		const safeErr = safeRedact(input.errorMessage, 2048);
		parts.push(safeErr);
	}
	if (input.consoleText.length > 0) {
		const safeConsole = safeRedact(input.consoleText, input.maxConsoleBytes);
		parts.push(`--- console${input.consoleTruncated ? " (truncated)" : ""} ---\n${safeConsole.trimEnd()}`);
	}
	if (input.ok) {
		if (input.hasValue && input.valueJson !== undefined) {
			const safeVal = safeRedact(input.valueJson, input.maxResultBytes);
			parts.push(safeVal);
		} else if (input.consoleText.length === 0) {
			parts.push("(no return value)");
		}
	}
	return parts.join("\n");
}

export function createRunCodeTool(opts: RunCodeToolOptions): AgentTool<typeof runCodeParameters, RunCodeDetails> {
	const baseLimits = mergeRunCodeLimits(opts.limits);
	const semaphore = new ExecutionSemaphore(baseLimits.maxConcurrentExecutions);
	const initialEligible = resolveEligibleRunCodeTools(opts.getCandidateTools(), opts.extraAllowedReadOnlyTools);
	const initialAllowedNames = [...initialEligible.keys()].sort();

	return {
		name: RUN_CODE_TOOL_NAME,
		label: "Run Code (QuickJS Sandbox)",
		replay: "safe",
		description: buildRunCodeDescription(initialAllowedNames, baseLimits),
		parameters: runCodeParameters,
		execute: async (toolCallId, params, signal) => {
			if (!opts.isEnabled()) {
				return {
					content: [
						{ type: "text", text: "Error (RUN_CODE_DISABLED): Code execution sandbox is disabled in settings." },
					],
					details: {
						ok: false,
						code: "RUN_CODE_DISABLED",
						toolCallCount: 0,
						deniedCallCount: 0,
						bridgeBytesUsed: 0,
						computeMs: 0,
						wallClockMs: 0,
						childCalls: [],
						allowedTools: [],
						sandbox: "quickjs-wasm-worker",
					},
					isError: true,
				};
			}

			const releaseSlot = semaphore.tryAcquire();
			if (!releaseSlot) {
				return {
					content: [
						{
							type: "text",
							text: `Error (CONCURRENCY_LIMIT): Too many concurrent run_code executions (limit ${baseLimits.maxConcurrentExecutions}).`,
						},
					],
					details: {
						ok: false,
						code: "CONCURRENCY_LIMIT",
						toolCallCount: 0,
						deniedCallCount: 0,
						bridgeBytesUsed: 0,
						computeMs: 0,
						wallClockMs: 0,
						childCalls: [],
						allowedTools: [],
						sandbox: "quickjs-wasm-worker",
					},
					isError: true,
				};
			}

			const execCtx = getToolExecutionContext();
			const nestedHooks = execCtx?.nestedCall;
			const childCalls: RunCodeChildCallSummary[] = [];
			let toolCallCount = 0;
			let deniedCallCount = 0;
			let seq = 0;
			const consecutiveInvalidByTool = new Map<string, number>();
			let latestNestedBudget: RunCodeNestedBudgetSummary | undefined;

			try {
				const candidates = opts.getCandidateTools();
				const eligible = resolveEligibleRunCodeTools(candidates, opts.extraAllowedReadOnlyTools);
				const allowedToolNames = [...eligible.keys()].sort();
				const deniedToolNames = buildDeniedList(candidates, eligible);
				const limits = mergeRunCodeLimits({
					...baseLimits,
					...(params.timeoutMs !== undefined ? { maxWallClockMs: params.timeoutMs } : {}),
				});

				const outcome = await executeQuickJsInWorker({
					code: params.code,
					allowedToolNames,
					deniedToolNames,
					limits,
					signal,
					assets: opts.assets,
					onToolCall: async ({ name, argsJson, signal: childSignal }) => {
						const subCallId = `${toolCallId}:sub:${++seq}`;
						const argsPreview = previewArgs(argsJson, opts.redactText);
						const started = performance.now();

						const recordBlocked = (
							errorCode: string,
							errorMessage: string,
							argsForAudit: unknown = argsPreview,
							replayPolicy: "safe" | "never" = "safe",
						) => {
							deniedCallCount++;
							const durationMs = Math.round(performance.now() - started);
							nestedHooks?.recordSubCallAudit({
								subCallId,
								toolName: name,
								args: argsForAudit,
								replayPolicy,
								status: "blocked",
								isError: true,
								durationMs,
								errorSummary: `${errorCode}: ${errorMessage}`,
							});
							childCalls.push({
								subCallId,
								toolName: name,
								argsPreview,
								status: "blocked",
								executed: false,
								isError: true,
								durationMs,
								responseBytes: 0,
								errorCode,
							});
							return { ok: false as const, errorCode, errorMessage };
						};

						if (!opts.isEnabled()) {
							return recordBlocked("RUN_CODE_DISABLED", "Code execution sandbox was disabled.");
						}

						// Re-resolve live tool binding on every child call to honor revocations immediately.
						const liveEligible = resolveEligibleRunCodeTools(
							opts.getCandidateTools(),
							opts.extraAllowedReadOnlyTools,
						);
						const spec = liveEligible.get(name);
						if (!spec) {
							return recordBlocked(
								"TOOL_FORBIDDEN",
								`Tool "${name}" is not granted or not permitted inside run_code.`,
								argsPreview,
								"never",
							);
						}

						if (childSignal.aborted || signal?.aborted) {
							return recordBlocked("CANCELLED", "Execution cancelled.");
						}

						if (toolCallCount >= limits.maxToolCalls) {
							return recordBlocked(
								"TOOL_CALL_LIMIT",
								`Maximum bridged tool calls (${limits.maxToolCalls}) exceeded.`,
							);
						}

						const prevInvalid = consecutiveInvalidByTool.get(name) ?? 0;
						const maxInvalid =
							limits.maxConsecutiveInvalidCalls ?? DEFAULT_RUN_CODE_LIMITS.maxConsecutiveInvalidCalls ?? 3;
						if (prevInvalid >= maxInvalid) {
							return recordBlocked(
								"REPEATED_INVALID_CALL",
								`Stopped batch after ${prevInvalid} consecutive invalid calls to "${name}". Use structured r.data.paths / r.details.entries[i].readPath instead of parsing display text or repeating bad arguments.`,
								argsPreview,
							);
						}

						let parsedArgs: Record<string, unknown>;
						try {
							const v = JSON.parse(argsJson) as unknown;
							if (!v || typeof v !== "object" || Array.isArray(v)) {
								return recordBlocked("INVALID_ARGS", "Tool arguments must be a JSON object.");
							}
							parsedArgs = v as Record<string, unknown>;
						} catch {
							return recordBlocked("INVALID_ARGS", "Invalid JSON tool arguments.");
						}

						if (spec.verifyPermission) {
							const perm = await spec.verifyPermission(parsedArgs);
							if (perm !== true) {
								const reason = typeof perm === "string" ? perm : "permission denied";
								return recordBlocked("PERMISSION_DENIED", reason, parsedArgs);
							}
						}

						// Charge real Runtime maxToolCalls budget if running inside Runtime!
						if (nestedHooks) {
							const budget = nestedHooks.chargeBudget();
							if (!budget.ok) {
								return recordBlocked(budget.code, budget.reason, parsedArgs);
							}
							if (budget.mode && typeof budget.used === "number" && typeof budget.limit === "number") {
								latestNestedBudget = {
									mode: budget.mode,
									used: budget.used,
									limit: budget.limit,
									remaining: Math.max(0, budget.limit - budget.used),
								};
							}
						}

						toolCallCount++;
						nestedHooks?.recordSubCallAudit({
							subCallId,
							toolName: name,
							args: parsedArgs,
							replayPolicy: "safe",
							status: "intent",
							isError: false,
						});

						// Execute through Pi's `runToolCall` so schema parameter validation matches top-level calls identically.
						const fakeTc: AgentToolCall = {
							type: "toolCall",
							id: subCallId,
							name,
							arguments: parsedArgs as any,
						};
						const combinedSignal = signal ? AbortSignal.any([childSignal, signal]) : childSignal;
						const callOutcome = await runToolCall(fakeTc, {
							tools: [spec.tool],
							assistantMessage: {
								role: "assistant",
								content: [fakeTc],
								api: "openai-responses",
								provider: "internal",
								model: "run_code",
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
							},
							context: { messages: [], tools: [spec.tool] },
							signal: combinedSignal,
						});

						const durationMs = Math.round(performance.now() - started);
						const rawText = extractTextFromContent(callOutcome.result.content);
						let text: string;
						let detailsForBridge: unknown = callOutcome.result.details ?? null;
						try {
							if (opts.redactText) {
								text = opts.redactText(rawText, limits.maxBridgeMessageBytes);
								const sanitized = sanitizeBridgeDetails(
									detailsForBridge,
									opts.redactText,
									limits.maxBridgeMessageBytes,
								);
								detailsForBridge = sanitized.value;
								if (
									detailsForBridge &&
									typeof detailsForBridge === "object" &&
									!Array.isArray(detailsForBridge) &&
									"rootPath" in detailsForBridge
								) {
									const clone = { ...(detailsForBridge as Record<string, unknown>) };
									delete clone.rootPath;
									detailsForBridge = clone;
								}
								if (
									(rawText !== text || sanitized.changed) &&
									detailsForBridge &&
									typeof detailsForBridge === "object" &&
									!Array.isArray(detailsForBridge) &&
									"bodyStartOffset" in detailsForBridge
								) {
									const clone = { ...(detailsForBridge as Record<string, unknown>) };
									if (text.startsWith("[file_read] ")) {
										const firstNl = text.indexOf("\n");
										clone.bodyStartOffset = firstNl >= 0 ? firstNl + 1 : text.length;
									} else {
										delete clone.bodyStartOffset;
									}
									detailsForBridge = clone;
								}
							} else {
								text = rawText;
							}
						} catch (err) {
							const msg = err instanceof Error ? err.message : String(err);
							nestedHooks?.recordSubCallAudit({
								subCallId,
								toolName: name,
								args: parsedArgs,
								replayPolicy: "safe",
								status: "error",
								isError: true,
								durationMs,
								errorSummary: `REDACTION_ERROR: ${msg.slice(0, 180)}`,
							});
							return {
								ok: false as const,
								errorCode: "REDACTION_ERROR",
								errorMessage: "Tool result could not be safely sanitized before entering sandbox.",
							};
						}
						const isError = callOutcome.isError;
						const payload = JSON.stringify({
							ok: !isError,
							isError,
							text,
							details: detailsForBridge,
						});
						const responseBytes = Buffer.byteLength(payload, "utf8");
						const errorCode =
							isError &&
							callOutcome.result.details &&
							typeof (callOutcome.result.details as { code?: unknown }).code === "string"
								? (callOutcome.result.details as { code: string }).code
								: isError
									? "TOOL_ERROR"
									: undefined;

						if (!isError) {
							consecutiveInvalidByTool.delete(name);
						} else if (errorCode === "INVALID_PATH" || errorCode === "INVALID_ARGS") {
							consecutiveInvalidByTool.set(name, (consecutiveInvalidByTool.get(name) ?? 0) + 1);
						}

						nestedHooks?.recordSubCallAudit({
							subCallId,
							toolName: name,
							args: parsedArgs,
							replayPolicy: "safe",
							status: isError ? "error" : "completed",
							isError,
							durationMs,
							...(isError ? { errorSummary: text.slice(0, 240) } : {}),
						});
						childCalls.push({
							subCallId,
							toolName: name,
							argsPreview,
							status: isError ? "error" : "completed",
							executed: true,
							isError,
							durationMs,
							responseBytes,
							...(errorCode ? { errorCode } : {}),
						});
						return { ok: true, resultJson: payload };
					},
				});

				const outputText = formatRunCodeOutput({
					ok: outcome.ok,
					code: outcome.code,
					errorMessage: outcome.errorMessage,
					hasValue: outcome.hasValue,
					valueJson: outcome.valueJson,
					consoleText: outcome.consoleText,
					consoleTruncated: outcome.consoleTruncated,
					toolCallCount,
					deniedCallCount,
					computeMs: outcome.computeMs,
					wallClockMs: outcome.wallClockMs,
					bridgeBytesUsed: outcome.bridgeBytesUsed,
					maxConsoleBytes: limits.maxConsoleBytes,
					maxResultBytes: limits.maxResultBytes,
					redactText: opts.redactText,
				});

				return {
					content: [{ type: "text", text: outputText }],
					details: {
						ok: outcome.ok,
						...(outcome.code ? { code: outcome.code } : {}),
						toolCallCount,
						deniedCallCount,
						bridgeBytesUsed: outcome.bridgeBytesUsed,
						computeMs: outcome.computeMs,
						wallClockMs: outcome.wallClockMs,
						...(outcome.consoleTruncated ? { consoleTruncated: true } : {}),
						childCalls,
						allowedTools: allowedToolNames,
						sandbox: "quickjs-wasm-worker",
						...(latestNestedBudget ? { nestedBudget: latestNestedBudget } : {}),
					},
					isError: !outcome.ok,
				};
			} finally {
				releaseSlot();
			}
		},
	};
}

export function createRunCodeToolSpec(opts: RunCodeToolOptions): RuntimeToolSpec {
	return {
		tool: createRunCodeTool(opts),
		replay: "safe",
		requiresApproval: false,
		verifyPermission: () => (opts.isEnabled() ? true : "code execution sandbox is disabled in settings"),
	};
}
