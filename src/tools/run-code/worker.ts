import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import {
	newQuickJSWASMModule,
	type QuickJSContext,
	type QuickJSDeferredPromise,
	type QuickJSHandle,
	type QuickJSSyncVariant,
	type QuickJSWASMModule,
	RELEASE_SYNC,
} from "quickjs-emscripten";
import { countRawToolEnvelopes, projectToolResult, type RunCodeRawResultEnvelope } from "./projection.ts";
import type { WorkerInboundMessage, WorkerOutboundMessage } from "./types.ts";

if (!parentPort) {
	throw new Error("run_code QuickJS worker must be started inside worker_threads.");
}

const port = parentPort;
const encoder = new TextEncoder();

function post(msg: WorkerOutboundMessage): void {
	port.postMessage(msg);
}

let started = false;
let aborted = false;
let abortReason = "Execution aborted.";
let activeResolveReply: ((msg: Extract<WorkerInboundMessage, { type: "tool_result" }>) => void) | undefined;

port.on("message", (msg: WorkerInboundMessage) => {
	if (msg.type === "start") {
		if (started) return;
		started = true;
		void executeProgram(msg);
		return;
	}
	if (msg.type === "tool_result") {
		activeResolveReply?.(msg);
		return;
	}
	if (msg.type === "abort") {
		aborted = true;
		abortReason = msg.reason || "Execution aborted.";
	}
});

post({ type: "ready" });

function loadWasmVariant(wasmPath: string | undefined): QuickJSSyncVariant {
	if (!wasmPath) return RELEASE_SYNC;
	if (!fs.existsSync(wasmPath)) {
		throw new Error(`QuickJS WASM asset not found at "${wasmPath}".`);
	}
	const wasmBinary = fs.readFileSync(wasmPath);
	return {
		type: "sync",
		importFFI: RELEASE_SYNC.importFFI,
		importModuleLoader: async () => {
			const loaded = await RELEASE_SYNC.importModuleLoader();
			const unwrap = (v: unknown): ((opts: Record<string, unknown>) => unknown) => {
				if (typeof v === "function") return v as (opts: Record<string, unknown>) => unknown;
				if (v && typeof v === "object" && "default" in v) {
					return unwrap((v as { default: unknown }).default);
				}
				throw new Error("QuickJS Emscripten module loader is invalid.");
			};
			const loader = unwrap(loaded);
			return ((options: Record<string, unknown>) => loader({ ...options, wasmBinary })) as any;
		},
	};
}

function safeDispose(handle: QuickJSHandle | undefined): void {
	if (!handle) return;
	try {
		if (handle.alive) handle.dispose();
	} catch {
		// Ignore teardown errors during forced abort / OOM.
	}
}

function formatGuestError(
	ctx: QuickJSContext,
	errorHandle: QuickJSHandle | undefined,
	computeExceeded: boolean,
	memoryExceeded: boolean,
	wasAborted: boolean,
): { code: string; message: string } {
	if (wasAborted) {
		return { code: "CANCELLED", message: abortReason };
	}
	if (memoryExceeded) {
		return { code: "MEMORY_LIMIT_EXCEEDED", message: "JavaScript heap memory limit exceeded." };
	}
	if (computeExceeded) {
		return { code: "CPU_TIME_EXCEEDED", message: "JavaScript compute time limit exceeded." };
	}
	let name = "Error";
	let message = "";
	let stack = "";
	try {
		const dumped = errorHandle ? (ctx.dump(errorHandle) as unknown) : undefined;
		if (dumped && typeof dumped === "object") {
			const rec = dumped as Record<string, unknown>;
			if (typeof rec.name === "string") name = rec.name;
			if (typeof rec.message === "string") message = rec.message;
			if (typeof rec.stack === "string") stack = rec.stack;
		} else {
			message = String(dumped);
		}
	} catch {
		message = "Guest error could not be serialized.";
	}
	const full = message ? `${name}: ${message}` : name;
	if (/out of memory|memory limit/i.test(full)) {
		return { code: "MEMORY_LIMIT_EXCEEDED", message: full.slice(0, 1024) };
	}
	if (/interrupted/i.test(full)) {
		return {
			code: wasAborted ? "CANCELLED" : "CPU_TIME_EXCEEDED",
			message: wasAborted ? abortReason : "JavaScript execution was interrupted (CPU budget exceeded).",
		};
	}
	const withStack = stack && !full.includes(stack) ? `${full}\n${stack.slice(0, 1024)}` : full;
	const code = name === "SyntaxError" ? "SYNTAX_ERROR" : "GUEST_ERROR";
	return { code, message: withStack.slice(0, 2048) };
}

async function executeProgram(startMsg: Extract<WorkerInboundMessage, { type: "start" }>): Promise<void> {
	const { code, allowedToolNames, deniedToolNames, limits, wasmPath } = startMsg;
	let totalComputeMs = 0;
	let computeExceeded = false;
	let memoryExceeded = false;
	let module: QuickJSWASMModule | undefined;
	const pending = new Map<string, QuickJSDeferredPromise>();
	const pendingToolNames = new Map<string, string>();
	let nextReqSeq = 0;
	let consoleBytesUsed = 0;
	let consoleTruncated = false;

	const emitConsole = (level: string, parts: unknown[]) => {
		if (consoleTruncated) return;
		const formatted = parts
			.map((p) => {
				if (typeof p === "string") return p;
				try {
					return JSON.stringify(p);
				} catch {
					return String(p);
				}
			})
			.join(" ");
		const line = level === "log" ? `${formatted}\n` : `[${level}] ${formatted}\n`;
		const bytes = encoder.encode(line);
		if (consoleBytesUsed + bytes.byteLength <= limits.maxConsoleBytes) {
			consoleBytesUsed += bytes.byteLength;
			post({ type: "console", text: line });
			return;
		}
		consoleTruncated = true;
		const remaining = Math.max(0, limits.maxConsoleBytes - consoleBytesUsed);
		const clipped = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, remaining));
		consoleBytesUsed = limits.maxConsoleBytes;
		post({ type: "console", text: clipped, truncated: true });
	};

	const withComputeBudget = <T>(fn: () => T): T => {
		const sliceStart = performance.now();
		try {
			return fn();
		} finally {
			totalComputeMs += Math.max(0, performance.now() - sliceStart);
			if (totalComputeMs >= limits.maxComputeMs) {
				computeExceeded = true;
			}
		}
	};

	try {
		const variant = loadWasmVariant(wasmPath);
		module = await newQuickJSWASMModule(variant);
		const runtime = module.newRuntime();
		runtime.setMemoryLimit(limits.maxHeapBytes);
		runtime.setMaxStackSize(512 * 1024);

		let interruptCtx: QuickJSContext | undefined;

		// Compute-budget & heap-budget interrupt handler.
		// Also checks `computeMemoryUsage()` periodically and at every slice boundary because
		// QuickJS 0.31.0's `malloc_limit` alone can miss bulk Array/TypedArray/String allocations.
		const isHeapExceeded = (): boolean => {
			if (!interruptCtx) return false;
			try {
				const usageHandle = runtime.computeMemoryUsage();
				const usedHandle = interruptCtx.getProp(usageHandle, "memory_used_size");
				const used = interruptCtx.getNumber(usedHandle);
				safeDispose(usedHandle);
				safeDispose(usageHandle);
				if (used > limits.maxHeapBytes) {
					memoryExceeded = true;
					return true;
				}
			} catch {
				// Ignore if runtime is already shutting down or OOM.
			}
			return false;
		};
		let sliceStartedAt = performance.now();
		let lastMemCheckAt = performance.now();
		runtime.setInterruptHandler(() => {
			if (aborted) return true;
			const now = performance.now();
			const elapsed = totalComputeMs + (now - sliceStartedAt);
			if (elapsed >= limits.maxComputeMs) {
				computeExceeded = true;
				return true;
			}
			if (now - lastMemCheckAt >= 5) {
				lastMemCheckAt = now;
				if (isHeapExceeded()) return true;
			}
			return false;
		});

		const ctx = runtime.newContext();
		interruptCtx = ctx;
		let outerSettled:
			| { ok: true; hasValue: boolean; valueJson?: string }
			| { ok: false; code: string; message: string }
			| undefined;
		let outerDoneResolver: (() => void) | undefined;
		let toolCallCount = 0;

		const hideDuplicatesRes = ctx.evalCode(
			'(o) => { if (!o || typeof o !== "object") return o; Object.defineProperty(o, "text", { value: o.text, enumerable: false, writable: false, configurable: false }); Object.defineProperty(o, "details", { value: o.details, enumerable: false, writable: false, configurable: false }); return o; }',
			"host-dedupe.js",
		);
		const hideDuplicatesFn = "value" in hideDuplicatesRes ? hideDuplicatesRes.value : undefined;
		if ("error" in hideDuplicatesRes) {
			safeDispose(hideDuplicatesRes.error);
		}

		const settleReply = (reply: Extract<WorkerInboundMessage, { type: "tool_result" }>) => {
			const deferred = pending.get(reply.requestId);
			if (!deferred) return;
			pending.delete(reply.requestId);
			const toolName = pendingToolNames.get(reply.requestId) ?? "";
			pendingToolNames.delete(reply.requestId);
			if (reply.ok && reply.resultJson !== undefined) {
				let payloadJson = reply.resultJson;
				let dedupeTextDetails = false;
				try {
					const parsed = JSON.parse(reply.resultJson) as RunCodeRawResultEnvelope;
					const projected = projectToolResult(toolName, parsed);
					dedupeTextDetails = projected.dedupeTextDetails === true;
					delete projected.dedupeTextDetails;
					payloadJson = JSON.stringify(projected);
				} catch {
					// Keep raw JSON if projection fails unexpectedly.
				}
				const jsonStr = ctx.newString(payloadJson);
				const parseRes = ctx.evalCode("JSON.parse", "host-parse.js");
				if ("value" in parseRes) {
					const callRes = ctx.callFunction(parseRes.value, ctx.undefined, jsonStr);
					safeDispose(parseRes.value);
					safeDispose(jsonStr);
					if ("value" in callRes) {
						if (dedupeTextDetails && hideDuplicatesFn) {
							const applied = ctx.callFunction(hideDuplicatesFn, ctx.undefined, callRes.value);
							if ("value" in applied) safeDispose(applied.value);
							else safeDispose(applied.error);
						}
						deferred.resolve(callRes.value);
						safeDispose(callRes.value);
					} else {
						const errObj = ctx.newError("Failed to parse tool result JSON inside QuickJS.");
						deferred.reject(errObj);
						safeDispose(errObj);
						safeDispose(callRes.error);
					}
				} else {
					safeDispose(jsonStr);
					safeDispose(parseRes.error);
					const errObj = ctx.newError("Internal JSON parser unavailable.");
					deferred.reject(errObj);
					safeDispose(errObj);
				}
			} else {
				const msg = `${reply.errorCode ? `[${reply.errorCode}] ` : ""}${reply.errorMessage ?? "Tool call failed."}`;
				const errObj = ctx.newError(msg);
				deferred.reject(errObj);
				safeDispose(errObj);
			}
			drainPendingJobs();
		};

		activeResolveReply = settleReply;

		const drainPendingJobs = () => {
			while (!aborted && !computeExceeded && !memoryExceeded) {
				sliceStartedAt = performance.now();
				const jobRes = withComputeBudget(() => runtime.executePendingJobs());
				isHeapExceeded();
				if ("error" in jobRes) {
					const formatted = formatGuestError(ctx, jobRes.error, computeExceeded, memoryExceeded, aborted);
					safeDispose(jobRes.error);
					if (!outerSettled) {
						outerSettled = { ok: false, ...formatted };
						outerDoneResolver?.();
					}
					return;
				}
				if (memoryExceeded) {
					if (!outerSettled) {
						outerSettled = {
							ok: false,
							code: "MEMORY_LIMIT_EXCEEDED",
							message: "JavaScript heap memory limit exceeded.",
						};
						outerDoneResolver?.();
					}
					return;
				}
				if (jobRes.value === 0) return;
			}
			if (!outerSettled) {
				outerSettled = aborted
					? { ok: false, code: "CANCELLED", message: abortReason }
					: memoryExceeded
						? { ok: false, code: "MEMORY_LIMIT_EXCEEDED", message: "JavaScript heap memory limit exceeded." }
						: { ok: false, code: "CPU_TIME_EXCEEDED", message: "JavaScript compute time limit exceeded." };
				outerDoneResolver?.();
			}
		};

		// Install bounded console object on globalThis (frozen).
		const consoleObj = ctx.newObject();
		for (const level of ["log", "info", "warn", "error"] as const) {
			const fn = ctx.newFunction(level, (...argHandles) => {
				const vals = argHandles.map((h) => {
					try {
						return ctx.dump(h);
					} catch {
						return "[unserializable]";
					}
				});
				emitConsole(level, vals);
			});
			ctx.setProp(consoleObj, level, fn);
			safeDispose(fn);
		}
		ctx.setProp(ctx.global, "console", consoleObj);

		// Install frozen `tools` namespace with ONLY granted read-only tools.
		const toolsObj = ctx.newObject();
		const allowedSet = new Set(allowedToolNames);
		const deniedSet = new Set(deniedToolNames);

		for (const name of allowedToolNames) {
			const fn = ctx.newFunction(name, (rawArgsHandle) => {
				if (aborted) {
					const deferred = ctx.newPromise();
					const err = ctx.newError(abortReason);
					deferred.reject(err);
					safeDispose(err);
					return deferred.handle;
				}
				if (toolCallCount >= limits.maxToolCalls) {
					const deferred = ctx.newPromise();
					const err = ctx.newError(
						`[TOOL_CALL_LIMIT] Maximum bridged tool calls (${limits.maxToolCalls}) exceeded.`,
					);
					deferred.reject(err);
					safeDispose(err);
					return deferred.handle;
				}
				let argsJson = "{}";
				if (rawArgsHandle !== undefined) {
					const dumped = ctx.dump(rawArgsHandle);
					if (dumped !== undefined) {
						if (typeof dumped !== "object" || dumped === null || Array.isArray(dumped)) {
							const deferred = ctx.newPromise();
							const err = ctx.newError(`[INVALID_ARGS] Tool "${name}" expects a plain JSON object argument.`);
							deferred.reject(err);
							safeDispose(err);
							return deferred.handle;
						}
						try {
							argsJson = JSON.stringify(dumped);
						} catch {
							const deferred = ctx.newPromise();
							const err = ctx.newError(`[INVALID_ARGS] Tool "${name}" arguments are not JSON-serializable.`);
							deferred.reject(err);
							safeDispose(err);
							return deferred.handle;
						}
					}
				}
				const argBytes = encoder.encode(argsJson).byteLength;
				if (argBytes > limits.maxBridgeMessageBytes) {
					const deferred = ctx.newPromise();
					const err = ctx.newError(
						`[BRIDGE_MESSAGE_TOO_LARGE] Tool "${name}" arguments (${argBytes} bytes) exceed limit (${limits.maxBridgeMessageBytes}).`,
					);
					deferred.reject(err);
					safeDispose(err);
					return deferred.handle;
				}
				toolCallCount++;
				const requestId = `req_${++nextReqSeq}`;
				const deferred = ctx.newPromise();
				pending.set(requestId, deferred);
				pendingToolNames.set(requestId, name);
				post({ type: "tool_call", requestId, name, argsJson });
				return deferred.handle;
			});
			ctx.setProp(toolsObj, name, fn);
			safeDispose(fn);
		}

		// Explicitly register clear rejections for known denied tools so calling tools.shell(...)
		// returns a diagnostic permission refusal instead of a vague TypeError.
		for (const deniedName of deniedSet) {
			if (allowedSet.has(deniedName)) continue;
			const fn = ctx.newFunction(deniedName, () => {
				const deferred = ctx.newPromise();
				const err = ctx.newError(
					`[TOOL_FORBIDDEN] Tool "${deniedName}" is forbidden inside run_code. Only granted read-only tools are callable programmatically.`,
				);
				deferred.reject(err);
				safeDispose(err);
				return deferred.handle;
			});
			ctx.setProp(toolsObj, deniedName, fn);
			safeDispose(fn);
		}

		// Bind settlement hooks hidden inside closure via internal functions.
		const onResolve = ctx.newFunction("__mbResolve", (valHandle) => {
			if (outerSettled) return;
			try {
				const dumped = valHandle ? ctx.dump(valHandle) : undefined;
				if (dumped === undefined) {
					outerSettled = { ok: true, hasValue: false };
				} else {
					const serialized = JSON.stringify(dumped);
					if (serialized === undefined) {
						outerSettled = { ok: true, hasValue: false };
					} else {
						const bytes = encoder.encode(serialized).byteLength;
						if (bytes > limits.maxResultBytes) {
							const envCount = countRawToolEnvelopes(dumped);
							const hint =
								envCount > 0
									? ` Detected ${envCount} raw tool-result envelope(s) ({ok,isError,text,details,data}) in return value; extract only needed fields (e.g. data.content snippets, counts, conflicts, source readPath) instead of returning full tool responses.`
									: " Filter or aggregate further before returning.";
							outerSettled = {
								ok: false,
								code: "RESULT_TOO_LARGE",
								message: `Return value (${bytes} bytes) exceeds maxResultBytes (${limits.maxResultBytes}).${hint}`,
							};
						} else {
							outerSettled = { ok: true, hasValue: true, valueJson: serialized };
						}
					}
				}
			} catch (err) {
				outerSettled = {
					ok: false,
					code: "SERIALIZATION_ERROR",
					message: `Return value is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
			outerDoneResolver?.();
		});
		const onReject = ctx.newFunction("__mbReject", (errHandle) => {
			if (outerSettled) return;
			const formatted = formatGuestError(ctx, errHandle, computeExceeded, memoryExceeded, aborted);
			outerSettled = { ok: false, ...formatted };
			outerDoneResolver?.();
		});

		ctx.setProp(ctx.global, "tools", toolsObj);
		ctx.setProp(ctx.global, "__mbResolve", onResolve);
		ctx.setProp(ctx.global, "__mbReject", onReject);
		safeDispose(onResolve);
		safeDispose(onReject);

		// Freeze `tools`, `console`, lock down global property descriptors, and hide internal hooks.
		const lockCode = `
			(() => {
				const _resolve = globalThis.__mbResolve;
				const _reject = globalThis.__mbReject;
				delete globalThis.__mbResolve;
				delete globalThis.__mbReject;
				Object.freeze(globalThis.tools);
				Object.freeze(globalThis.console);
				Object.defineProperty(globalThis, "tools", { value: globalThis.tools, writable: false, configurable: false, enumerable: true });
				Object.defineProperty(globalThis, "console", { value: globalThis.console, writable: false, configurable: false, enumerable: true });
				return { _resolve, _reject };
			})()
		`;
		const lockRes = ctx.evalCode(lockCode, "sandbox-init.js");
		if ("error" in lockRes) {
			const formatted = formatGuestError(ctx, lockRes.error, computeExceeded, memoryExceeded, aborted);
			safeDispose(lockRes.error);
			post({ type: "failed", ...formatted, computeMs: Math.round(totalComputeMs), pendingRequestIds: [] });
			return;
		}
		const hooksHandle = lockRes.value;
		const resolveFnHandle = ctx.getProp(hooksHandle, "_resolve");
		const rejectFnHandle = ctx.getProp(hooksHandle, "_reject");
		safeDispose(hooksHandle);
		safeDispose(toolsObj);
		safeDispose(consoleObj);

		// Build user async wrapper with safe access to frozen `tools` and `console`.
		const wrappedSource = `(async (tools, console) => {\n${code}\n})(globalThis.tools, globalThis.console)`;

		const donePromise = new Promise<void>((resolve) => {
			outerDoneResolver = resolve;
		});

		sliceStartedAt = performance.now();
		const evalRes = withComputeBudget(() => ctx.evalCode(wrappedSource, "user-program.js"));
		isHeapExceeded();
		if (memoryExceeded && !("error" in evalRes)) {
			safeDispose(evalRes.value);
			safeDispose(resolveFnHandle);
			safeDispose(rejectFnHandle);
			safeDispose(hideDuplicatesFn);
			ctx.dispose();
			runtime.dispose();
			post({
				type: "failed",
				code: "MEMORY_LIMIT_EXCEEDED",
				message: "JavaScript heap memory limit exceeded.",
				computeMs: Math.round(totalComputeMs),
				pendingRequestIds: [...pending.keys()],
			});
			return;
		}
		if ("error" in evalRes) {
			const formatted = formatGuestError(ctx, evalRes.error, computeExceeded, memoryExceeded, aborted);
			safeDispose(evalRes.error);
			safeDispose(resolveFnHandle);
			safeDispose(rejectFnHandle);
			safeDispose(hideDuplicatesFn);
			ctx.dispose();
			runtime.dispose();
			post({
				type: "failed",
				...formatted,
				computeMs: Math.round(totalComputeMs),
				pendingRequestIds: [...pending.keys()],
			});
			return;
		}

		// Attach .then(__mbResolve, __mbReject) using handles captured before deleting globals.
		const thenFn = ctx.getProp(evalRes.value, "then");
		const attached = ctx.callFunction(thenFn, evalRes.value, resolveFnHandle, rejectFnHandle);
		safeDispose(thenFn);
		safeDispose(evalRes.value);
		safeDispose(resolveFnHandle);
		safeDispose(rejectFnHandle);
		if ("error" in attached) {
			const formatted = formatGuestError(ctx, attached.error, computeExceeded, memoryExceeded, aborted);
			safeDispose(attached.error);
			outerSettled = { ok: false, ...formatted };
		} else {
			safeDispose(attached.value);
		}

		drainPendingJobs();
		if (!outerSettled) {
			// Periodically notice abort even if no tool_result arrives.
			const abortPoll = setInterval(() => {
				if (aborted && !outerSettled) {
					outerSettled = { ok: false, code: "CANCELLED", message: abortReason };
					outerDoneResolver?.();
				}
			}, 25);
			abortPoll.unref?.();
			try {
				await donePromise;
			} finally {
				clearInterval(abortPoll);
			}
		}

		const pendingIds = [...pending.keys()];
		for (const def of pending.values()) {
			def.dispose();
		}
		pending.clear();
		pendingToolNames.clear();

		safeDispose(hideDuplicatesFn);
		try {
			ctx.dispose();
		} catch {
			// Best-effort cleanup
		}
		try {
			runtime.dispose();
		} catch {
			// Best-effort cleanup
		}

		const finalOutcome = outerSettled ?? {
			ok: false as const,
			code: "NO_RESULT",
			message: "Program exited without settling.",
		};
		if (finalOutcome.ok) {
			post({
				type: "completed",
				hasValue: finalOutcome.hasValue,
				...(finalOutcome.valueJson !== undefined ? { valueJson: finalOutcome.valueJson } : {}),
				computeMs: Math.round(totalComputeMs),
				pendingRequestIds: pendingIds,
			});
		} else {
			post({
				type: "failed",
				code: finalOutcome.code,
				message: finalOutcome.message,
				computeMs: Math.round(totalComputeMs),
				pendingRequestIds: pendingIds,
			});
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const isOom = /out of memory|memory limit/i.test(msg);
		post({
			type: "failed",
			code: isOom ? "MEMORY_LIMIT_EXCEEDED" : aborted ? "CANCELLED" : "WORKER_ERROR",
			message: msg.slice(0, 1024),
			computeMs: Math.round(totalComputeMs),
			pendingRequestIds: [...pending.keys()],
		});
	} finally {
		activeResolveReply = undefined;
		void module;
	}
}
