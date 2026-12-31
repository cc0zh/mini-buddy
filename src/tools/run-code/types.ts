export const RUN_CODE_TOOL_NAME = "run_code";

/**
 * Default strict read-only tool allowlist that `run_code` may bridge IF and ONLY IF
 * the tool is actually granted in the current Worker's binding, has `replay: "safe"`,
 * and does NOT require human approval.
 */
export const RUN_CODE_ALLOWED_READONLY_TOOLS: ReadonlySet<string> = new Set([
	"file_list",
	"glob",
	"grep",
	"file_read",
	"calculate",
	"web_search",
	"web_fetch",
	"skill_read",
]);

/**
 * Explicitly forbidden inside `run_code` regardless of any future allowlist change.
 * These must only be called directly at the top level (or are forbidden for Workers altogether).
 */
export const RUN_CODE_DENIED_TOOLS: ReadonlySet<string> = new Set([
	"shell",
	"bash",
	"powershell",
	"exec",
	"file_write",
	"file_patch",
	"file_delete",
	"file_edit",
	"run_code",
	"codemode",
	"subagent",
	"ask_user",
	"plan_update",
	"history_read",
	"memory_write",
	"memory_delete",
	"memory_search",
	"memory_read",
	"schedule_create",
	"schedule_list",
	"schedule_update",
	"schedule_cancel",
	"schedule_report",
	"session_create",
	"session_send",
	"session_read",
	"session_list",
	"session_answer",
]);

export interface RunCodeLimits {
	/** Maximum JS source code size in UTF-8 bytes. */
	maxCodeBytes: number;
	/** QuickJS WASM linear heap limit in bytes. */
	maxHeapBytes: number;
	/** Synchronous JS CPU compute budget across all eval/microtask slices in ms. */
	maxComputeMs: number;
	/** Total wall-clock time including tool bridge awaits in ms. */
	maxWallClockMs: number;
	/** Maximum total bridged child tool calls per `run_code` invocation. */
	maxToolCalls: number;
	/** Maximum simultaneous in-flight child tool calls per `run_code` invocation. */
	maxConcurrentToolCalls: number;
	/** Maximum concurrent active `run_code` Worker VMs per host factory. */
	maxConcurrentExecutions: number;
	/** Maximum UTF-8 bytes for a single bridge request or response payload. */
	maxBridgeMessageBytes: number;
	/** Maximum cumulative UTF-8 bytes across all bridge messages in one invocation. */
	maxTotalBridgeBytes: number;
	/** Maximum UTF-8 bytes retained from `console.*` output. */
	maxConsoleBytes: number;
	/** Maximum UTF-8 bytes for the JSON-serialized return value. */
	maxResultBytes: number;
	/** Consecutive invalid argument/path errors on the same tool inside one script before circuit-breaking. */
	maxConsecutiveInvalidCalls?: number;
}

export const DEFAULT_RUN_CODE_LIMITS: Readonly<RunCodeLimits> = Object.freeze({
	maxCodeBytes: 64 * 1024,
	maxHeapBytes: 32 * 1024 * 1024,
	maxComputeMs: 5_000,
	maxWallClockMs: 30_000,
	maxToolCalls: 24,
	maxConcurrentToolCalls: 4,
	maxConcurrentExecutions: 2,
	maxBridgeMessageBytes: 512 * 1024,
	maxTotalBridgeBytes: 2 * 1024 * 1024,
	maxConsoleBytes: 16 * 1024,
	maxResultBytes: 32 * 1024,
	maxConsecutiveInvalidCalls: 3,
});

export const MAX_RUN_CODE_WALL_CLOCK_MS = 60_000;
export const MIN_RUN_CODE_WALL_CLOCK_MS = 200;

export function mergeRunCodeLimits(overrides?: Partial<RunCodeLimits>): RunCodeLimits {
	const merged: RunCodeLimits = {
		...DEFAULT_RUN_CODE_LIMITS,
		...(overrides ?? {}),
	};
	merged.maxWallClockMs = Math.min(
		MAX_RUN_CODE_WALL_CLOCK_MS,
		Math.max(MIN_RUN_CODE_WALL_CLOCK_MS, Math.trunc(merged.maxWallClockMs)),
	);
	merged.maxComputeMs = Math.max(50, Math.min(merged.maxWallClockMs, Math.trunc(merged.maxComputeMs)));
	merged.maxHeapBytes = Math.max(4 * 1024 * 1024, Math.trunc(merged.maxHeapBytes));
	merged.maxToolCalls = Math.max(1, Math.min(64, Math.trunc(merged.maxToolCalls)));
	merged.maxConcurrentToolCalls = Math.max(1, Math.min(8, Math.trunc(merged.maxConcurrentToolCalls)));
	merged.maxConcurrentExecutions = Math.max(1, Math.min(4, Math.trunc(merged.maxConcurrentExecutions)));
	merged.maxCodeBytes = Math.max(256, Math.trunc(merged.maxCodeBytes));
	merged.maxBridgeMessageBytes = Math.max(1024, Math.trunc(merged.maxBridgeMessageBytes));
	merged.maxTotalBridgeBytes = Math.max(merged.maxBridgeMessageBytes, Math.trunc(merged.maxTotalBridgeBytes));
	merged.maxConsoleBytes = Math.max(256, Math.trunc(merged.maxConsoleBytes));
	merged.maxResultBytes = Math.max(256, Math.trunc(merged.maxResultBytes));
	merged.maxConsecutiveInvalidCalls = Math.max(
		1,
		Math.min(
			16,
			Math.trunc(merged.maxConsecutiveInvalidCalls ?? DEFAULT_RUN_CODE_LIMITS.maxConsecutiveInvalidCalls ?? 3),
		),
	);
	return merged;
}

export function isAllowedReadOnlyToolName(name: string, extraAllowed?: ReadonlySet<string>): boolean {
	if (RUN_CODE_DENIED_TOOLS.has(name)) return false;
	if (RUN_CODE_ALLOWED_READONLY_TOOLS.has(name)) return true;
	if (extraAllowed?.has(name)) return true;
	return false;
}

export interface RunCodeChildCallSummary {
	subCallId: string;
	toolName: string;
	argsPreview: string;
	status: "completed" | "error" | "blocked";
	/** True only when the underlying child tool actually started executing. */
	executed: boolean;
	isError: boolean;
	durationMs: number;
	responseBytes: number;
	errorCode?: string;
}

export interface RunCodeNestedBudgetSummary {
	mode: "shared" | "separate";
	used: number;
	limit: number;
	remaining: number;
}

export interface RunCodeDetails {
	ok: boolean;
	code?: string;
	toolCallCount: number;
	deniedCallCount: number;
	bridgeBytesUsed: number;
	computeMs: number;
	wallClockMs: number;
	consoleTruncated?: boolean;
	childCalls: RunCodeChildCallSummary[];
	allowedTools: string[];
	sandbox: "quickjs-wasm-worker";
	nestedBudget?: RunCodeNestedBudgetSummary;
}

export type WorkerInboundMessage =
	| {
			type: "start";
			code: string;
			allowedToolNames: string[];
			deniedToolNames: string[];
			limits: RunCodeLimits;
			wasmPath?: string;
	  }
	| {
			type: "tool_result";
			requestId: string;
			ok: boolean;
			resultJson?: string;
			errorCode?: string;
			errorMessage?: string;
	  }
	| {
			type: "abort";
			reason: string;
	  };

export type WorkerOutboundMessage =
	| { type: "ready" }
	| {
			type: "tool_call";
			requestId: string;
			name: string;
			argsJson: string;
	  }
	| {
			type: "console";
			text: string;
			truncated?: boolean;
	  }
	| {
			type: "completed";
			valueJson?: string;
			hasValue: boolean;
			computeMs: number;
			pendingRequestIds: string[];
	  }
	| {
			type: "failed";
			code: string;
			message: string;
			computeMs: number;
			pendingRequestIds: string[];
	  };
