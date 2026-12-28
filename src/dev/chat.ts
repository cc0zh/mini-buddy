import readline from "node:readline";
import { pathToFileURL } from "node:url";
import type { Api, FetchFunction, Model, Models } from "@earendil-works/pi-ai";
import type { Agent, AgentEvent, AgentMessage, AgentTool, StreamFn } from "../engine/index.ts";
import {
	type AgentLimitReached,
	createConversationAgent,
	createCustomOpenAIProvider,
	createModelRegistry,
	DEFAULT_MAX_TOOL_CALLS,
	DEFAULT_MAX_TURNS,
	listProvidersWithAuth,
	listToolCapableModels,
	type SupportedCustomApi,
	selectConfiguredModel,
} from "../model/index.ts";
import { createCalculateTool, createFileReadTool } from "../tools/index.ts";

export interface DevChatArgs {
	provider?: string;
	modelId?: string;
	baseUrl?: string;
	api?: SupportedCustomApi;
	apiKeyEnv?: string;
	systemPrompt?: string;
	prompt?: string;
	/** Explicitly granted local directories for read-only `file_read` (repeatable). */
	allowDirs: string[];
	/** Enable `calculate` tool even when no `--allow-dir` is passed. */
	enableCalculate: boolean;
	/** Per-run maximum model turns (defaults to `DEFAULT_MAX_TURNS`). */
	maxTurns: number;
	/** Per-run maximum validated tool calls (defaults to `DEFAULT_MAX_TOOL_CALLS`). */
	maxToolCalls: number;
	listProviders: boolean;
	listModels: boolean;
	help: boolean;
}

export interface DevChatRunOptions {
	args: DevChatArgs;
	input?: NodeJS.ReadableStream;
	output?: NodeJS.WritableStream;
	errorOutput?: NodeJS.WritableStream;
	env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
	/** Optional pre-built registry (for tests / custom providers). */
	models?: Models;
	/** Optional pre-selected model override (for mock stream injection in tests). */
	modelOverride?: Model<Api>;
	/** Optional mock/offline stream injection. */
	streamFn?: StreamFn;
	/** Optional custom fetch passed to `models.streamSimple` (for local SSE tests). */
	fetch?: FetchFunction;
	/** Optional explicit tool array override (otherwise assembled from `allowDirs` / `enableCalculate`). */
	tools?: AgentTool<any>[];
	/** Optional external abort signal to cancel the active turn. */
	signal?: AbortSignal;
	/** Optional hook called once the underlying `Agent` is constructed. */
	onAgentCreated?: (agent: Agent) => void;
}

const USAGE = [
	"mini-buddy M1-B minimal dev chat entry (with M1-C tools)",
	"",
	"Usage:",
	"  pnpm run dev:chat [options]",
	"  node src/dev/chat.ts [options]",
	"",
	"Note: Under pnpm 10, pass flags directly without an extra `--`.",
	"",
	"Options:",
	"  --provider <id>         Provider id (env: MINI_BUDDY_PROVIDER)",
	"  --model <id>            Model id (env: MINI_BUDDY_MODEL)",
	"  --base-url <url>        Custom OpenAI-compatible base URL (env: MINI_BUDDY_BASE_URL)",
	"  --api <kind>            openai-completions | openai-responses (env: MINI_BUDDY_API)",
	"  --api-key-env <name>    Env var NAME holding the API key for --base-url (env: MINI_BUDDY_API_KEY_ENV)",
	"  --allow-dir <path>      Grant read-only file_read access to <path> (repeatable; also enables calculate)",
	"  --enable-calculate      Enable restricted arithmetic calculate tool without granting file access",
	`  --max-turns <n>         Max model turns per run (default: ${DEFAULT_MAX_TURNS})`,
	`  --max-tool-calls <n>    Max validated tool calls per run (default: ${DEFAULT_MAX_TOOL_CALLS})`,
	"  --system <text>         Optional system prompt",
	"  --prompt <text>         Run a single turn and exit (streaming to stdout)",
	"  --list-providers        List providers and non-secret local auth status",
	"  --list-models           List tool-capable chat models (optionally filtered by --provider)",
	"  --help, -h              Show this help",
	"",
	"Interactive commands:",
	"  <text>    Send a message (while running, queues as a steering message for the next step)",
	"  /models   List tool-capable models for the active provider",
	"  /cancel   Abort the active streaming response",
	"  /reset    Clear conversation history",
	"  /history  Print message count and roles in the current session",
	"  /exit     Quit (/quit also works)",
	"  Ctrl+C    Cancel while streaming, or exit when idle",
].join("\n");

function requireFlagValue(flag: string, value: string | undefined): string {
	if (value === undefined) {
		throw new Error(`Option ${flag} requires a value.`);
	}
	return value;
}

function parsePositiveIntFlag(flag: string, raw: string): number {
	if (!/^\d+$/.test(raw.trim())) {
		throw new Error(`Option ${flag} requires a positive integer, got "${raw}".`);
	}
	const parsed = Number(raw.trim());
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new Error(`Option ${flag} requires a positive integer, got "${raw}".`);
	}
	return parsed;
}

export function parseDevChatArgs(
	argv: readonly string[],
	env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): DevChatArgs {
	const parsed: DevChatArgs = {
		provider: env.MINI_BUDDY_PROVIDER?.trim() || undefined,
		modelId: env.MINI_BUDDY_MODEL?.trim() || undefined,
		baseUrl: env.MINI_BUDDY_BASE_URL?.trim() || undefined,
		api: parseCustomApi(env.MINI_BUDDY_API?.trim() || undefined),
		apiKeyEnv: env.MINI_BUDDY_API_KEY_ENV?.trim() || undefined,
		allowDirs: [],
		enableCalculate: false,
		maxTurns: DEFAULT_MAX_TURNS,
		maxToolCalls: DEFAULT_MAX_TOOL_CALLS,
		listProviders: false,
		listModels: false,
		help: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		switch (token) {
			case "--help":
			case "-h":
				parsed.help = true;
				break;
			case "--list-providers":
				parsed.listProviders = true;
				break;
			case "--list-models":
				parsed.listModels = true;
				break;
			case "--enable-calculate":
				parsed.enableCalculate = true;
				break;
			case "--allow-dir":
				parsed.allowDirs.push(requireFlagValue(token, argv[++i]));
				break;
			case "--max-turns":
				parsed.maxTurns = parsePositiveIntFlag(token, requireFlagValue(token, argv[++i]));
				break;
			case "--max-tool-calls":
				parsed.maxToolCalls = parsePositiveIntFlag(token, requireFlagValue(token, argv[++i]));
				break;
			case "--provider":
				parsed.provider = requireFlagValue(token, argv[++i]);
				break;
			case "--model":
				parsed.modelId = requireFlagValue(token, argv[++i]);
				break;
			case "--base-url":
				parsed.baseUrl = requireFlagValue(token, argv[++i]);
				break;
			case "--api":
				parsed.api = parseCustomApi(requireFlagValue(token, argv[++i]));
				break;
			case "--api-key-env":
				parsed.apiKeyEnv = requireFlagValue(token, argv[++i]);
				break;
			case "--system":
				parsed.systemPrompt = requireFlagValue(token, argv[++i]);
				break;
			case "--prompt":
				parsed.prompt = requireFlagValue(token, argv[++i]);
				break;
			default:
				throw new Error(`Unknown option: ${token}. Run with --help for usage.`);
		}
	}

	return parsed;
}

function parseCustomApi(raw: string | undefined): SupportedCustomApi | undefined {
	if (!raw) return undefined;
	if (raw === "openai-completions" || raw === "openai-responses") {
		return raw;
	}
	throw new Error(`Unsupported --api value "${raw}". Expected "openai-completions" or "openai-responses".`);
}

function writeLine(stream: NodeJS.WritableStream, text: string): void {
	stream.write(`${text}\n`);
}

function extractHttpStatus(message: string): number | undefined {
	const match =
		message.match(/^\s*(\d{3})\b/) ??
		message.match(/\bHTTP\s+(\d{3})\b/i) ??
		message.match(/\bstatus(?:\s+code)?\s*[:=]\s*(\d{3})\b/i);
	if (!match) return undefined;
	const code = Number(match[1]);
	return Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
}

/**
 * Format an external provider or stream failure for terminal display without
 * printing raw response bodies or potentially sensitive error details.
 */
export function formatSafeProviderError(rawMessage: string | undefined, authSource?: string): string {
	const message = rawMessage ?? "";
	const envHint = authSource && authSource !== "injected-stream" && authSource !== "local" ? ` (${authSource})` : "";
	const status = extractHttpStatus(message);

	if (status !== undefined) {
		switch (status) {
			case 401:
				return `HTTP 401 authentication failed. Check the configured credential${envHint}. (Raw provider error details suppressed.)`;
			case 403:
				return `HTTP 403 permission denied. Check credential scope and model access${envHint}. (Raw provider error details suppressed.)`;
			case 404:
				return "HTTP 404 endpoint or model not found. Check --base-url, --api, and --model. (Raw provider error details suppressed.)";
			case 408:
				return "HTTP 408 request timeout. Try again or check gateway latency.";
			case 429:
				return "HTTP 429 rate limit or quota exceeded. Wait and retry or check provider quota.";
			case 400:
			case 422:
				return `HTTP ${status} invalid request. Check model parameters and --api mode. (Raw provider error details suppressed.)`;
			default:
				if (status >= 500) {
					return `HTTP ${status} provider or gateway server error. Try again later. (Raw provider error details suppressed.)`;
				}
				return `HTTP ${status} request rejected by provider. (Raw provider error details suppressed.)`;
		}
	}

	if (/no api key|provider is not configured/i.test(message)) {
		return `Missing provider credentials${envHint}. Set the required API key environment variable.`;
	}
	if (/timeout|timed out|etimedout/i.test(message)) {
		return "Request timed out. Check gateway latency and try again.";
	}
	if (/econnrefused|connection refused/i.test(message)) {
		return "Connection refused. Check --base-url and whether the gateway is running.";
	}
	if (/enotfound|getaddrinfo/i.test(message)) {
		return "Host lookup failed. Check --base-url.";
	}
	if (/econnreset|socket hang up|terminated|fetch failed|network/i.test(message)) {
		return "Network connection failed while calling the provider. Check connectivity and --base-url.";
	}
	if (/json|parse|unexpected end|stream/i.test(message)) {
		return "Provider returned a malformed or interrupted stream. (Raw provider error details suppressed.)";
	}
	return "Provider request failed. (Raw provider error details suppressed.)";
}

function summarizeRoles(messages: readonly AgentMessage[]): string {
	const counts = new Map<string, number>();
	for (const message of messages) {
		counts.set(message.role, (counts.get(message.role) ?? 0) + 1);
	}
	const parts = Array.from(counts.entries()).map(([role, count]) => `${role}=${count}`);
	return `messages=${messages.length}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
}

function resolveModelsRegistry(options: DevChatRunOptions): { models: Models; effectiveProvider?: string } {
	if (options.models) {
		return { models: options.models, effectiveProvider: options.args.provider };
	}

	const customProviders = [];
	let effectiveProvider = options.args.provider;
	if (options.args.baseUrl) {
		const providerId = options.args.provider ?? "custom-openai";
		const modelId = options.args.modelId;
		if (!modelId) {
			throw new Error("When using --base-url, you must also specify --model <id>.");
		}
		customProviders.push(
			createCustomOpenAIProvider({
				id: providerId,
				name: `Custom (${providerId})`,
				baseUrl: options.args.baseUrl,
				modelId,
				api: options.args.api ?? "openai-completions",
				apiKeyEnv: options.args.apiKeyEnv ?? "OPENAI_API_KEY",
			}),
		);
		effectiveProvider = providerId;
	}

	return {
		models: createModelRegistry({
			env: options.env,
			providers: customProviders,
		}),
		effectiveProvider,
	};
}

/**
 * Run the minimal M1-B interactive dev chat entry.
 * Returns a process exit code (`0` on clean exit, `1` on config/runtime failure).
 */
export async function runDevChat(options: DevChatRunOptions): Promise<number> {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const errorOutput = options.errorOutput ?? process.stderr;
	const { args } = options;

	if (args.help) {
		writeLine(output, USAGE);
		return 0;
	}

	let models: Models;
	let effectiveProvider: string | undefined;
	try {
		const resolved = resolveModelsRegistry(options);
		models = resolved.models;
		effectiveProvider = resolved.effectiveProvider;
	} catch (error) {
		writeLine(errorOutput, `Error: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}

	if (args.listProviders) {
		const providers = await listProvidersWithAuth(models);
		for (const p of providers) {
			const status = p.configured ? `configured (${p.source ?? "local"})` : "unconfigured";
			writeLine(output, `${p.id}\t${status}\tmodels=${p.modelCount}\t${p.name}`);
		}
		return 0;
	}

	if (args.listModels) {
		const catalog = listToolCapableModels(models, effectiveProvider);
		if (catalog.length === 0) {
			writeLine(
				errorOutput,
				effectiveProvider ? `No tool-capable models found for "${effectiveProvider}".` : "No models found.",
			);
			return 1;
		}
		for (const m of catalog) {
			writeLine(output, `${m.provider}/${m.id}\tapi=${m.api}\tcontext=${m.contextWindow}`);
		}
		return 0;
	}

	let selectedModel: Model<Api>;
	let authSource: string;
	if (options.modelOverride && options.streamFn) {
		selectedModel = options.modelOverride;
		authSource = "injected-stream";
	} else {
		try {
			const selected = await selectConfiguredModel(models, {
				provider: effectiveProvider,
				modelId: args.modelId,
			});
			selectedModel = selected.model;
			authSource = selected.authSource;
		} catch (error) {
			writeLine(errorOutput, `Error: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
	}

	let tools: AgentTool<any>[];
	if (options.tools) {
		tools = [...options.tools];
	} else {
		tools = [];
		try {
			if (args.allowDirs.length > 0) {
				tools.push(createFileReadTool({ allowedRoots: args.allowDirs }));
				tools.push(createCalculateTool());
			} else if (args.enableCalculate) {
				tools.push(createCalculateTool());
			}
		} catch (error) {
			writeLine(errorOutput, `Error: ${error instanceof Error ? error.message : String(error)}`);
			return 1;
		}
	}

	const turnState: { limitHit?: AgentLimitReached } = {};
	const readLimitHit = (): AgentLimitReached | undefined => turnState.limitHit;
	const agent = createConversationAgent({
		models,
		model: selectedModel,
		systemPrompt: args.systemPrompt,
		tools,
		limits: {
			maxTurns: args.maxTurns,
			maxToolCalls: args.maxToolCalls,
		},
		onLimitReached: (limit) => {
			turnState.limitHit = limit;
		},
		streamFn: options.streamFn,
		fetch: options.fetch,
	});
	options.onAgentCreated?.(agent);

	let wroteAnyDelta = false;
	let needTurnSeparator = false;
	let sawError = false;
	let cancelledThisTurn = false;
	let discardedQueuedThisTurn = false;
	let lastStopReason: string | undefined;
	let lastErrorMessage: string | undefined;
	const emitToolTrace = tools.length > 0;

	const clearQueuedForStop = (): void => {
		if (agent.hasQueuedMessages()) {
			discardedQueuedThisTurn = true;
			agent.clearAllQueues();
		}
	};

	agent.subscribe((event: AgentEvent) => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			if (needTurnSeparator && event.assistantMessageEvent.delta.length > 0) {
				output.write("\n");
				needTurnSeparator = false;
			}
			output.write(event.assistantMessageEvent.delta);
			wroteAnyDelta = true;
			return;
		}
		if (emitToolTrace && event.type === "tool_execution_start") {
			writeLine(errorOutput, `[tool] start ${event.toolName} id=${event.toolCallId}`);
			return;
		}
		if (emitToolTrace && event.type === "tool_execution_end") {
			const status = event.isError ? "error" : "ok";
			const dur = event.durationMs !== undefined ? ` duration=${event.durationMs}ms` : "";
			writeLine(errorOutput, `[tool] end ${event.toolName} id=${event.toolCallId} status=${status}${dur}`);
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			if (wroteAnyDelta) {
				needTurnSeparator = true;
			}
			lastStopReason = event.message.stopReason;
			lastErrorMessage = event.message.errorMessage;
			if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
				sawError = true;
			}
		}
	});

	let activeTurn: Promise<void> | undefined;

	const runTurn = async (promptText: string, onSettled?: () => void): Promise<void> => {
		wroteAnyDelta = false;
		needTurnSeparator = false;
		sawError = false;
		cancelledThisTurn = false;
		discardedQueuedThisTurn = false;
		turnState.limitHit = undefined;
		lastStopReason = undefined;
		lastErrorMessage = undefined;

		try {
			await agent.prompt(promptText);
		} finally {
			if (
				cancelledThisTurn ||
				lastStopReason === "aborted" ||
				lastStopReason === "error" ||
				turnState.limitHit !== undefined
			) {
				clearQueuedForStop();
			}
			// Release turn lock before emitting completion markers so callers observing
			// stdout/stderr completion can immediately submit the next turn without racing.
			onSettled?.();
		}

		const limitHit = readLimitHit();
		if (wroteAnyDelta) {
			output.write("\n");
		}
		if (lastStopReason === "aborted" || cancelledThisTurn) {
			sawError = true;
			writeLine(errorOutput, "[aborted] Request cancelled.");
			if (discardedQueuedThisTurn) {
				writeLine(errorOutput, "[discarded] Queued steering message(s) cleared on cancellation.");
			}
		} else if (lastStopReason === "error") {
			writeLine(errorOutput, `[error] ${formatSafeProviderError(lastErrorMessage, authSource)}`);
			if (discardedQueuedThisTurn) {
				writeLine(errorOutput, "[discarded] Queued steering message(s) cleared on error.");
			}
		} else if (limitHit) {
			sawError = true;
			writeLine(
				errorOutput,
				`[limit] Stopped: reached ${limitHit.kind} limit (${limitHit.used}/${limitHit.limit}).`,
			);
			if (limitHit.hadQueuedMessages || discardedQueuedThisTurn) {
				writeLine(errorOutput, "[discarded] Queued steering message(s) cleared on execution limit.");
			}
		} else if (lastStopReason && lastStopReason !== "stop" && lastStopReason !== "toolUse") {
			writeLine(errorOutput, `[stopReason=${lastStopReason}]`);
		}
	};

	const externalAbort = options.signal;
	const onExternalAbort = () => {
		if (agent.state.isStreaming) {
			cancelledThisTurn = true;
			clearQueuedForStop();
			agent.abort();
		}
	};
	if (externalAbort) {
		if (externalAbort.aborted) {
			writeLine(errorOutput, "[aborted] Request cancelled before start.");
			return 1;
		}
		externalAbort.addEventListener("abort", onExternalAbort, { once: true });
	}

	try {
		if (args.prompt !== undefined) {
			if (args.prompt.trim().length === 0) {
				writeLine(errorOutput, "Error: --prompt must not be empty or whitespace-only.");
				return 1;
			}
			await runTurn(args.prompt);
			return sawError ? 1 : 0;
		}

		writeLine(
			output,
			`Connected model: ${selectedModel.provider}/${selectedModel.id} (api=${selectedModel.api}, auth=${authSource})`,
		);
		if (tools.length > 0) {
			const toolNames = tools.map((t) => t.name).join(", ");
			const scopeNote =
				args.allowDirs.length > 0 && !options.tools ? ` (allowed dirs: ${args.allowDirs.length})` : "";
			writeLine(output, `Tools enabled: ${toolNames}${scopeNote}`);
		}
		writeLine(output, "Type a message and press Enter. Commands: /models, /cancel, /reset, /history, /exit");

		const rl = readline.createInterface({
			input,
			output,
			terminal: Boolean("isTTY" in input && input.isTTY),
		});

		let closed = false;

		rl.on("SIGINT", () => {
			if (agent.state.isStreaming) {
				cancelledThisTurn = true;
				clearQueuedForStop();
				agent.abort();
				writeLine(errorOutput, "\n[cancelling...]");
				return;
			}
			rl.close();
		});

		await new Promise<void>((resolve) => {
			rl.on("close", () => {
				closed = true;
				if (input === process.stdin) {
					process.stdin.pause();
					process.stdin.unref?.();
				}
				resolve();
			});

			rl.on("line", (rawLine: string) => {
				const line = rawLine.replace(/\r$/, "");
				const trimmed = line.trim();

				if (trimmed === "/exit" || trimmed === "/quit") {
					if (agent.state.isStreaming) {
						cancelledThisTurn = true;
						clearQueuedForStop();
						agent.abort();
					}
					rl.close();
					return;
				}
				if (trimmed === "/cancel") {
					if (agent.state.isStreaming) {
						cancelledThisTurn = true;
						clearQueuedForStop();
						agent.abort();
						writeLine(errorOutput, "[cancelling...]");
					} else {
						writeLine(errorOutput, "[idle] No active response to cancel.");
					}
					return;
				}
				if (trimmed === "/reset") {
					if (agent.state.isStreaming) {
						writeLine(errorOutput, "Cannot reset while streaming. Use /cancel first.");
						return;
					}
					agent.reset();
					writeLine(output, "[reset] Conversation history cleared.");
					return;
				}
				if (trimmed === "/history") {
					writeLine(output, `[history] ${summarizeRoles(agent.state.messages)}`);
					return;
				}
				if (trimmed === "/models") {
					const catalog = listToolCapableModels(models, selectedModel.provider);
					for (const m of catalog) {
						const marker = m.id === selectedModel.id ? "*" : " ";
						writeLine(output, `${marker} ${m.provider}/${m.id} (api=${m.api}, context=${m.contextWindow})`);
					}
					return;
				}
				if (trimmed.length === 0) {
					return;
				}
				if (activeTurn) {
					agent.steer({
						role: "user",
						content: [{ type: "text", text: line }],
						timestamp: Date.now(),
					});
					writeLine(errorOutput, "[queued] Steering message queued for the next step.");
					return;
				}

				const thisTurn = runTurn(line, () => {
					if (activeTurn === thisTurn) {
						activeTurn = undefined;
					}
				})
					.catch((error) => {
						writeLine(
							errorOutput,
							`[error] ${formatSafeProviderError(error instanceof Error ? error.message : String(error), authSource)}`,
						);
					})
					.finally(() => {
						if (activeTurn === thisTurn) {
							activeTurn = undefined;
						}
						if (closed) {
							resolve();
						}
					});
				activeTurn = thisTurn;
			});
		});

		if (activeTurn) {
			await activeTurn;
		}
		return 0;
	} finally {
		externalAbort?.removeEventListener("abort", onExternalAbort);
	}
}

async function main(): Promise<void> {
	let args: DevChatArgs;
	try {
		args = parseDevChatArgs(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
		return;
	}
	process.exitCode = await runDevChat({ args });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main();
}
