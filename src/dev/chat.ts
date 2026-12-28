import readline from "node:readline";
import { pathToFileURL } from "node:url";
import type { Api, FetchFunction, Model, Models } from "@earendil-works/pi-ai";
import type { Agent, AgentEvent, AgentMessage, StreamFn } from "../engine/index.ts";
import {
	createConversationAgent,
	createCustomOpenAIProvider,
	createModelRegistry,
	listProvidersWithAuth,
	listToolCapableModels,
	type SupportedCustomApi,
	selectConfiguredModel,
} from "../model/index.ts";

export interface DevChatArgs {
	provider?: string;
	modelId?: string;
	baseUrl?: string;
	api?: SupportedCustomApi;
	apiKeyEnv?: string;
	systemPrompt?: string;
	prompt?: string;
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
	/** Optional external abort signal to cancel the active turn. */
	signal?: AbortSignal;
	/** Optional hook called once the underlying `Agent` is constructed. */
	onAgentCreated?: (agent: Agent) => void;
}

const USAGE = [
	"mini-buddy M1-B minimal dev chat entry",
	"",
	"Usage:",
	"  node src/dev/chat.ts [options]",
	"",
	"Options:",
	"  --provider <id>         Provider id (env: MINI_BUDDY_PROVIDER)",
	"  --model <id>            Model id (env: MINI_BUDDY_MODEL)",
	"  --base-url <url>        Custom OpenAI-compatible base URL (env: MINI_BUDDY_BASE_URL)",
	"  --api <kind>            openai-completions | openai-responses (env: MINI_BUDDY_API)",
	"  --api-key-env <name>    Env var NAME holding the API key for --base-url (env: MINI_BUDDY_API_KEY_ENV)",
	"  --system <text>         Optional system prompt",
	"  --prompt <text>         Run a single turn and exit (streaming to stdout)",
	"  --list-providers        List providers and non-secret local auth status",
	"  --list-models           List tool-capable chat models (optionally filtered by --provider)",
	"  --help, -h              Show this help",
	"",
	"Interactive commands:",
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

	const agent = createConversationAgent({
		models,
		model: selectedModel,
		systemPrompt: args.systemPrompt,
		streamFn: options.streamFn,
		fetch: options.fetch,
	});
	options.onAgentCreated?.(agent);

	let wroteAnyDelta = false;
	let sawError = false;
	let lastStopReason: string | undefined;
	let lastErrorMessage: string | undefined;

	agent.subscribe((event: AgentEvent) => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			output.write(event.assistantMessageEvent.delta);
			wroteAnyDelta = true;
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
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
		sawError = false;
		lastStopReason = undefined;
		lastErrorMessage = undefined;

		try {
			await agent.prompt(promptText);
		} finally {
			// Release turn lock before emitting completion markers so callers observing
			// stdout/stderr completion can immediately submit the next turn without racing.
			onSettled?.();
		}

		if (wroteAnyDelta) {
			output.write("\n");
		}
		if (lastStopReason === "aborted") {
			writeLine(errorOutput, `[aborted]${lastErrorMessage ? ` ${lastErrorMessage}` : ""}`);
		} else if (lastStopReason === "error") {
			writeLine(errorOutput, `[error] ${lastErrorMessage ?? "Request failed"}`);
		} else if (lastStopReason && lastStopReason !== "stop" && lastStopReason !== "toolUse") {
			writeLine(errorOutput, `[stopReason=${lastStopReason}]`);
		}
	};

	const externalAbort = options.signal;
	const onExternalAbort = () => {
		if (agent.state.isStreaming) {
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
		writeLine(output, "Type a message and press Enter. Commands: /models, /cancel, /reset, /history, /exit");

		const rl = readline.createInterface({
			input,
			output,
			terminal: Boolean("isTTY" in input && input.isTTY),
		});

		let closed = false;

		rl.on("SIGINT", () => {
			if (agent.state.isStreaming) {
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
						agent.abort();
					}
					rl.close();
					return;
				}
				if (trimmed === "/cancel") {
					if (agent.state.isStreaming) {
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
					writeLine(errorOutput, "A response is still streaming. Use /cancel (or Ctrl+C) to abort.");
					return;
				}

				const thisTurn = runTurn(line, () => {
					if (activeTurn === thisTurn) {
						activeTurn = undefined;
					}
				})
					.catch((error) => {
						writeLine(errorOutput, `[error] ${error instanceof Error ? error.message : String(error)}`);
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
