import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { RunCodeLimits, WorkerInboundMessage, WorkerOutboundMessage } from "./types.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TERMINATE_GRACE_MS = 250;

export interface QuickJsRuntimeAssets {
	workerUrl: URL;
	wasmPath?: string;
}

/**
 * Resolve the QuickJS worker entry + WASM asset across:
 *   1. Packaged Electron (`process.resourcesPath/mini-buddy/ptc/`)
 *   2. Built Electron dev (`dist/desktop/resources/ptc/`)
 *   3. Source / Vitest runs (`src/tools/run-code/worker.ts`)
 */
export function resolveQuickJsAssets(): QuickJsRuntimeAssets {
	const packagedRoot =
		typeof (process as { resourcesPath?: unknown }).resourcesPath === "string"
			? path.join((process as { resourcesPath: string }).resourcesPath, "mini-buddy", "ptc")
			: undefined;

	const candidates = [
		...(packagedRoot ? [packagedRoot] : []),
		path.join(THIS_DIR, "resources", "ptc"),
		path.resolve(THIS_DIR, "..", "..", "resources", "ptc"),
	];

	for (const dir of candidates) {
		const workerFile = path.join(dir, "quickjs-worker.mjs");
		const wasmFile = path.join(dir, "emscripten-module.wasm");
		if (fs.existsSync(workerFile) && fs.statSync(workerFile).isFile()) {
			return {
				workerUrl: new URL(`file:///${workerFile.replace(/\\/g, "/").replace(/^\/+/, "")}`),
				...(fs.existsSync(wasmFile) ? { wasmPath: wasmFile } : {}),
			};
		}
	}

	return {
		workerUrl: new URL("./worker.ts", import.meta.url),
	};
}

export interface ExecuteQuickJsRequest {
	code: string;
	allowedToolNames: string[];
	deniedToolNames: string[];
	limits: RunCodeLimits;
	signal?: AbortSignal;
	assets?: QuickJsRuntimeAssets;
	onToolCall: (input: {
		requestId: string;
		name: string;
		argsJson: string;
		signal: AbortSignal;
	}) => Promise<{ ok: true; resultJson: string } | { ok: false; errorCode: string; errorMessage: string }>;
}

export interface ExecuteQuickJsOutcome {
	ok: boolean;
	code?: string;
	errorMessage?: string;
	hasValue: boolean;
	valueJson?: string;
	consoleText: string;
	consoleTruncated: boolean;
	computeMs: number;
	wallClockMs: number;
	bridgeBytesUsed: number;
	pendingRequestIds: string[];
}

const encoder = new TextEncoder();

export async function executeQuickJsInWorker(input: ExecuteQuickJsRequest): Promise<ExecuteQuickJsOutcome> {
	const startedAt = performance.now();
	const codeBytes = encoder.encode(input.code).byteLength;
	if (codeBytes > input.limits.maxCodeBytes) {
		return {
			ok: false,
			code: "CODE_TOO_LARGE",
			errorMessage: `Program source (${codeBytes} bytes) exceeds maxCodeBytes (${input.limits.maxCodeBytes}).`,
			hasValue: false,
			consoleText: "",
			consoleTruncated: false,
			computeMs: 0,
			wallClockMs: 0,
			bridgeBytesUsed: 0,
			pendingRequestIds: [],
		};
	}
	if (input.signal?.aborted) {
		return {
			ok: false,
			code: "CANCELLED",
			errorMessage: "Execution cancelled before starting sandbox.",
			hasValue: false,
			consoleText: "",
			consoleTruncated: false,
			computeMs: 0,
			wallClockMs: 0,
			bridgeBytesUsed: 0,
			pendingRequestIds: [],
		};
	}

	const assets = input.assets ?? resolveQuickJsAssets();
	const workerController = new AbortController();
	let worker: Worker;
	try {
		worker = new Worker(assets.workerUrl, {
			resourceLimits: {
				maxOldGenerationSizeMb: Math.max(64, Math.ceil(input.limits.maxHeapBytes / (1024 * 1024)) + 48),
			},
		});
	} catch (err) {
		return {
			ok: false,
			code: "WORKER_SPAWN_FAILED",
			errorMessage: `Failed to start QuickJS worker: ${err instanceof Error ? err.message : String(err)}`,
			hasValue: false,
			consoleText: "",
			consoleTruncated: false,
			computeMs: 0,
			wallClockMs: Math.round(performance.now() - startedAt),
			bridgeBytesUsed: 0,
			pendingRequestIds: [],
		};
	}

	let finished = false;
	let stopping = false;
	let stopCode: string | undefined;
	let stopMessage: string | undefined;
	let consoleText = "";
	let consoleTruncated = false;
	let bridgeBytesUsed = 0;
	let inFlightCalls = 0;
	const waitQueue: Array<{ run: () => void; requestId: string }> = [];
	const pendingIds = new Set<string>();
	let wallTimer: NodeJS.Timeout | undefined;
	let killTimer: NodeJS.Timeout | undefined;

	const send = (msg: WorkerInboundMessage) => {
		if (finished) return;
		try {
			worker.postMessage(msg);
		} catch {
			// Worker may already be terminating.
		}
	};

	return await new Promise<ExecuteQuickJsOutcome>((resolve) => {
		const drainWaitQueue = () => {
			while (waitQueue.length > 0) {
				const next = waitQueue.shift()!;
				pendingIds.delete(next.requestId);
			}
		};

		const finalize = (outcome: ExecuteQuickJsOutcome) => {
			if (finished) return;
			finished = true;
			clearTimeout(wallTimer);
			clearTimeout(killTimer);
			input.signal?.removeEventListener("abort", onExternalAbort);
			drainWaitQueue();
			workerController.abort();
			const termPromise = worker.terminate().catch(() => {});
			let termTimer: NodeJS.Timeout | undefined;
			const fallback = new Promise<void>((r) => {
				termTimer = setTimeout(r, TERMINATE_GRACE_MS);
				termTimer.unref?.();
			});
			void Promise.race([termPromise, fallback]).finally(() => {
				if (termTimer) clearTimeout(termTimer);
				resolve(outcome);
			});
		};

		const initiateStop = (code: string, message: string) => {
			if (stopping || finished) return;
			stopping = true;
			stopCode = code;
			stopMessage = message;
			drainWaitQueue();
			workerController.abort(message);
			send({ type: "abort", reason: message });
			// Always hard-terminate the Worker thread quickly so synchronous WASM loops or deadlocks cannot hang desktop UI.
			killTimer = setTimeout(() => {
				finalize({
					ok: false,
					code,
					errorMessage: message,
					hasValue: false,
					consoleText,
					consoleTruncated,
					computeMs: 0,
					wallClockMs: Math.round(performance.now() - startedAt),
					bridgeBytesUsed,
					pendingRequestIds: [...pendingIds],
				});
			}, TERMINATE_GRACE_MS);
			killTimer.unref?.();
		};

		const onExternalAbort = () => {
			initiateStop("CANCELLED", "Execution cancelled.");
		};
		input.signal?.addEventListener("abort", onExternalAbort, { once: true });

		wallTimer = setTimeout(() => {
			initiateStop(
				"WALL_CLOCK_EXCEEDED",
				`JavaScript execution exceeded wall-clock timeout (${input.limits.maxWallClockMs}ms).`,
			);
		}, input.limits.maxWallClockMs);
		wallTimer.unref?.();

		const startNextQueued = () => {
			while (!stopping && !finished && inFlightCalls < input.limits.maxConcurrentToolCalls && waitQueue.length > 0) {
				const next = waitQueue.shift()!;
				next.run();
			}
		};

		const runToolCallMessage = async (msg: Extract<WorkerOutboundMessage, { type: "tool_call" }>) => {
			if (stopping || finished) {
				pendingIds.delete(msg.requestId);
				return;
			}
			const reqBytes = encoder.encode(msg.argsJson).byteLength;
			if (reqBytes > input.limits.maxBridgeMessageBytes) {
				pendingIds.delete(msg.requestId);
				send({
					type: "tool_result",
					requestId: msg.requestId,
					ok: false,
					errorCode: "BRIDGE_MESSAGE_TOO_LARGE",
					errorMessage: `Tool "${msg.name}" arguments (${reqBytes} bytes) exceed limit (${input.limits.maxBridgeMessageBytes}).`,
				});
				return;
			}
			if (bridgeBytesUsed + reqBytes > input.limits.maxTotalBridgeBytes) {
				pendingIds.delete(msg.requestId);
				send({
					type: "tool_result",
					requestId: msg.requestId,
					ok: false,
					errorCode: "BRIDGE_BYTES_EXCEEDED",
					errorMessage: `Cumulative bridge data limit (${input.limits.maxTotalBridgeBytes} bytes) exceeded.`,
				});
				return;
			}
			bridgeBytesUsed += reqBytes;
			inFlightCalls++;
			try {
				const res = await input.onToolCall({
					requestId: msg.requestId,
					name: msg.name,
					argsJson: msg.argsJson,
					signal: workerController.signal,
				});
				if (stopping || finished) return;
				if (!res.ok) {
					send({
						type: "tool_result",
						requestId: msg.requestId,
						ok: false,
						errorCode: res.errorCode,
						errorMessage: res.errorMessage,
					});
					return;
				}
				const resBytes = encoder.encode(res.resultJson).byteLength;
				if (resBytes > input.limits.maxBridgeMessageBytes) {
					send({
						type: "tool_result",
						requestId: msg.requestId,
						ok: false,
						errorCode: "BRIDGE_MESSAGE_TOO_LARGE",
						errorMessage: `Tool "${msg.name}" result (${resBytes} bytes) exceeds per-message limit (${input.limits.maxBridgeMessageBytes}). Read smaller slices or pages.`,
					});
					return;
				}
				if (bridgeBytesUsed + resBytes > input.limits.maxTotalBridgeBytes) {
					send({
						type: "tool_result",
						requestId: msg.requestId,
						ok: false,
						errorCode: "BRIDGE_BYTES_EXCEEDED",
						errorMessage: `Cumulative bridge data limit (${input.limits.maxTotalBridgeBytes} bytes) exceeded while receiving "${msg.name}".`,
					});
					return;
				}
				bridgeBytesUsed += resBytes;
				send({
					type: "tool_result",
					requestId: msg.requestId,
					ok: true,
					resultJson: res.resultJson,
				});
			} catch (err) {
				if (stopping || finished) return;
				send({
					type: "tool_result",
					requestId: msg.requestId,
					ok: false,
					errorCode: "BRIDGE_ERROR",
					errorMessage: err instanceof Error ? err.message : String(err),
				});
			} finally {
				inFlightCalls--;
				pendingIds.delete(msg.requestId);
				startNextQueued();
			}
		};

		const handleToolCall = (msg: Extract<WorkerOutboundMessage, { type: "tool_call" }>) => {
			if (stopping || finished) return;
			pendingIds.add(msg.requestId);
			if (inFlightCalls < input.limits.maxConcurrentToolCalls && waitQueue.length === 0) {
				void runToolCallMessage(msg);
				return;
			}
			if (waitQueue.length >= input.limits.maxToolCalls) {
				pendingIds.delete(msg.requestId);
				send({
					type: "tool_result",
					requestId: msg.requestId,
					ok: false,
					errorCode: "CONCURRENCY_LIMIT",
					errorMessage: `Too many queued concurrent tool calls inside run_code (limit ${input.limits.maxConcurrentToolCalls} active / ${input.limits.maxToolCalls} queued).`,
				});
				return;
			}
			waitQueue.push({ requestId: msg.requestId, run: () => void runToolCallMessage(msg) });
		};

		worker.on("message", (msg: WorkerOutboundMessage) => {
			if (msg.type === "ready") {
				send({
					type: "start",
					code: input.code,
					allowedToolNames: input.allowedToolNames,
					deniedToolNames: input.deniedToolNames,
					limits: input.limits,
					...(assets.wasmPath ? { wasmPath: assets.wasmPath } : {}),
				});
				return;
			}
			if (msg.type === "console") {
				consoleText += msg.text;
				if (msg.truncated) consoleTruncated = true;
				return;
			}
			if (msg.type === "tool_call") {
				void handleToolCall(msg);
				return;
			}
			if (msg.type === "completed") {
				finalize({
					ok: true,
					hasValue: msg.hasValue,
					...(msg.valueJson !== undefined ? { valueJson: msg.valueJson } : {}),
					consoleText,
					consoleTruncated,
					computeMs: msg.computeMs,
					wallClockMs: Math.round(performance.now() - startedAt),
					bridgeBytesUsed,
					pendingRequestIds: msg.pendingRequestIds,
				});
				return;
			}
			if (msg.type === "failed") {
				finalize({
					ok: false,
					code: stopCode ?? msg.code,
					errorMessage: stopMessage ?? msg.message,
					hasValue: false,
					consoleText,
					consoleTruncated,
					computeMs: msg.computeMs,
					wallClockMs: Math.round(performance.now() - startedAt),
					bridgeBytesUsed,
					pendingRequestIds: msg.pendingRequestIds,
				});
			}
		});

		worker.on("error", (err) => {
			finalize({
				ok: false,
				code: stopCode ?? "WORKER_ERROR",
				errorMessage: stopMessage ?? (err instanceof Error ? err.message : String(err)),
				hasValue: false,
				consoleText,
				consoleTruncated,
				computeMs: 0,
				wallClockMs: Math.round(performance.now() - startedAt),
				bridgeBytesUsed,
				pendingRequestIds: [...pendingIds],
			});
		});

		worker.on("exit", (exitCode) => {
			if (finished) return;
			finalize({
				ok: false,
				code: stopCode ?? (exitCode === 0 ? "WORKER_EXITED" : "WORKER_CRASHED"),
				errorMessage: stopMessage ?? `QuickJS worker exited unexpectedly with code ${exitCode}.`,
				hasValue: false,
				consoleText,
				consoleTruncated,
				computeMs: 0,
				wallClockMs: Math.round(performance.now() - startedAt),
				bridgeBytesUsed,
				pendingRequestIds: [...pendingIds],
			});
		});
	});
}
