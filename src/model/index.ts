import {
	type Api,
	type AuthContext,
	createProvider,
	type FetchFunction,
	type Model,
	type Models,
	type MutableModels,
	type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { Agent, type AgentTool, type StreamFn } from "../engine/index.ts";

export type SupportedCustomApi = "openai-completions" | "openai-responses";

export interface ModelRegistryOptions {
	/** Environment source for local credential lookup. Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
	/** Additional providers (for custom OpenAI-compatible gateways or test doubles). */
	providers?: readonly Provider[];
}

export interface ProviderAvailability {
	id: string;
	name: string;
	configured: boolean;
	/** Non-secret auth source label (e.g. env var name), never a secret value. */
	source?: string;
	modelCount: number;
}

export interface CustomOpenAIProviderConfig {
	id: string;
	name?: string;
	baseUrl: string;
	modelId: string;
	modelName?: string;
	api?: SupportedCustomApi;
	/** Name of the local env var holding the API key. Defaults to `"OPENAI_API_KEY"`. */
	apiKeyEnv?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	/** Input modalities accepted by this custom model. Defaults to `["text"]`. */
	input?: ("text" | "image")[];
}

export interface SelectModelOptions {
	provider?: string;
	modelId?: string;
}

export interface SelectedModel {
	model: Model<Api>;
	/** Non-secret auth source label (e.g. env var name). */
	authSource: string;
}

export const DEFAULT_MAX_TURNS = 8;
export const DEFAULT_MAX_TOOL_CALLS = 16;

export interface AgentExecutionLimits {
	/** Maximum model requests (turns) allowed per single run. Defaults to 8. */
	maxTurns?: number;
	/** Maximum validated tool executions allowed per single run. Defaults to 16. */
	maxToolCalls?: number;
}

export interface AgentLimitReached {
	kind: "max_turns" | "max_tool_calls";
	limit: number;
	used: number;
	/** True when unconsumed queued steering/follow-up messages were cleared on stop. */
	hadQueuedMessages: boolean;
}

export interface AgentExternalBudget {
	/** Authoritative total turns already charged for the active logical run (including auxiliary calls). */
	getTurnsUsed(): number;
	/** Authoritative total tool calls already charged for the active logical run. */
	getToolCallsUsed(): number;
}

export interface CreateConversationAgentOptions {
	models: Models;
	model: Model<Api>;
	systemPrompt?: string;
	tools?: AgentTool<any>[];
	/**
	 * Optional stream override for deterministic offline / faux stream injection.
	 * When omitted, uses `models.streamSimple` directly.
	 */
	streamFn?: StreamFn;
	/**
	 * Optional custom `fetch` passed through to `models.streamSimple`
	 * (useful for local controllable HTTP/SSE gateways or tracing tests).
	 */
	fetch?: FetchFunction;
	/** Per-run finite execution limits (defaults to maxTurns=8, maxToolCalls=16). */
	limits?: AgentExecutionLimits;
	/**
	 * Optional single-source-of-truth budget reader owned by an outer coordinator (e.g. Runtime).
	 * When provided, `createConversationAgent` enforces `limits` against these counts instead of
	 * maintaining competing private counters (so auxiliary summary calls, approvals, and resumes
	 * share one unified cap).
	 */
	externalBudget?: AgentExternalBudget;
	/** Optional callback invoked when a run stops due to hitting an execution limit. */
	onLimitReached?: (limit: AgentLimitReached) => void;
	/** Optional non-secret payload hook forwarded to `Agent`. */
	onPayload?: Agent["onPayload"];
	/** Optional response metadata hook forwarded to `Agent`. */
	onResponse?: Agent["onResponse"];
}

/**
 * AuthContext that reads credentials strictly from the provided env map
 * (defaulting to `process.env`) and never probes ambient files on disk
 * (such as gcloud ADC files or personal home directories).
 */
export function createEnvOnlyAuthContext(
	env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): AuthContext {
	return {
		async env(name: string): Promise<string | undefined> {
			const value = env[name];
			return typeof value === "string" && value.trim().length > 0 ? value : undefined;
		},
		async fileExists(): Promise<boolean> {
			return false;
		},
	};
}

/**
 * Create a pi-ai `Models` registry backed by all built-in providers using
 * env-only runtime auth lookup (no disk credential probing or stored secrets).
 */
export function createModelRegistry(options?: ModelRegistryOptions): MutableModels {
	const models = builtinModels({
		authContext: createEnvOnlyAuthContext(options?.env),
	});
	for (const provider of options?.providers ?? []) {
		models.setProvider(provider);
	}
	return models;
}

/**
 * Register a custom OpenAI-compatible provider (e.g. local HTTP/SSE gateway or
 * self-hosted endpoint) using pi-ai's real OpenAI transport.
 *
 * Only the *name* of the env var (`apiKeyEnv`) is stored; the credential value
 * is read at request time through the registry's `AuthContext`.
 */
export function createCustomOpenAIProvider(config: CustomOpenAIProviderConfig): Provider {
	const apiKind: SupportedCustomApi = config.api ?? "openai-completions";
	const apiKeyEnv = config.apiKeyEnv ?? "OPENAI_API_KEY";
	const baseUrl = config.baseUrl.trim();
	if (!baseUrl) {
		throw new Error("Custom provider baseUrl must not be empty.");
	}
	const modelId = config.modelId.trim();
	if (!modelId) {
		throw new Error("Custom provider modelId must not be empty.");
	}

	const model: Model<SupportedCustomApi> = {
		id: modelId,
		name: config.modelName ?? modelId,
		api: apiKind,
		provider: config.id,
		baseUrl,
		reasoning: config.reasoning ?? false,
		input: config.input && config.input.length > 0 ? [...config.input] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: config.contextWindow ?? 128_000,
		maxTokens: config.maxTokens ?? 4096,
	};

	const apiImpl = apiKind === "openai-responses" ? openAIResponsesApi() : openAICompletionsApi();

	return createProvider({
		id: config.id,
		name: config.name ?? config.id,
		baseUrl,
		auth: {
			apiKey: {
				name: `${config.name ?? config.id} API key (${apiKeyEnv})`,
				login: async () => {
					throw new Error(
						`Interactive login is not enabled for ${config.id}. Set ${apiKeyEnv} in your environment.`,
					);
				},
				resolve: async ({ ctx, signal }) => {
					signal.throwIfAborted();
					const value = await ctx.env(apiKeyEnv);
					signal.throwIfAborted();
					return value ? { auth: { apiKey: value }, source: apiKeyEnv } : undefined;
				},
			},
		},
		models: [model],
		api: apiImpl,
	});
}

/**
 * List built-in and registered providers along with non-secret auth status.
 */
export async function listProvidersWithAuth(models: Models): Promise<ProviderAvailability[]> {
	const providers = models.getProviders();
	return Promise.all(
		providers.map(async (provider) => {
			const auth = await models.checkAuth(provider.id);
			return {
				id: provider.id,
				name: provider.name,
				configured: auth !== undefined,
				...(auth ? { source: auth.source } : {}),
				modelCount: provider.getModels().length,
			};
		}),
	);
}

/**
 * List tool-capable chat models known to the registry.
 * pi-ai's chat catalog includes only models supporting tool calling.
 */
export function listToolCapableModels(models: Models, providerId?: string): Model<Api>[] {
	return [...models.getModels(providerId)];
}

/**
 * Return concise, non-secret configuration guidance when no provider is configured.
 */
export function formatMissingConfigHint(providerId?: string): string {
	if (providerId) {
		return [
			`Provider "${providerId}" has no configured local credentials.`,
			"Set the provider's API key environment variable in your shell (for example OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY).",
			"For a custom OpenAI-compatible gateway, pass --base-url <url> --model <id> --api-key-env <ENV_VAR_NAME>.",
		].join(" ");
	}
	return [
		"No model provider credentials are configured in the current process environment.",
		"Set a supported provider key (for example OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY),",
		"or use --base-url <url> --model <id> --api-key-env <ENV_VAR_NAME> for an OpenAI-compatible gateway.",
		"Credentials are read only at runtime and must not be committed to git or passed on the command line.",
	].join(" ");
}

/**
 * Select a tool-capable chat model whose provider has configured local auth.
 * Never returns or logs secret credential values.
 */
export async function selectConfiguredModel(models: Models, options: SelectModelOptions = {}): Promise<SelectedModel> {
	const requestedProvider = options.provider?.trim() || undefined;
	const requestedModelId = options.modelId?.trim() || undefined;

	if (requestedProvider) {
		const provider = models.getProvider(requestedProvider);
		if (!provider) {
			throw new Error(`Unknown provider "${requestedProvider}". Run with --list-providers to see available ids.`);
		}
		const auth = await models.checkAuth(provider.id);
		if (!auth) {
			throw new Error(formatMissingConfigHint(provider.id));
		}
		const providerModels = provider.getModels();
		if (providerModels.length === 0) {
			throw new Error(`Provider "${provider.id}" has no tool-capable chat models registered.`);
		}
		if (requestedModelId) {
			const exact = providerModels.find((m) => m.id === requestedModelId);
			if (!exact) {
				throw new Error(
					`Model "${requestedModelId}" not found under provider "${provider.id}". Run with --list-models --provider ${provider.id} to inspect available ids.`,
				);
			}
			return { model: exact, authSource: auth.source ?? "local" };
		}
		const defaultId = provider.getDefaultModelId?.();
		const chosen = (defaultId ? providerModels.find((m) => m.id === defaultId) : undefined) ?? providerModels[0];
		return { model: chosen, authSource: auth.source ?? "local" };
	}

	// No explicit provider: pick the first configured provider that has tool-capable chat models.
	const providers = models.getProviders();
	for (const provider of providers) {
		const auth = await models.checkAuth(provider.id);
		if (!auth) continue;
		const providerModels = provider.getModels();
		if (providerModels.length === 0) continue;

		if (requestedModelId) {
			const exact = providerModels.find((m) => m.id === requestedModelId);
			if (exact) {
				return { model: exact, authSource: auth.source ?? "local" };
			}
			continue;
		}
		const defaultId = provider.getDefaultModelId?.();
		const chosen = (defaultId ? providerModels.find((m) => m.id === defaultId) : undefined) ?? providerModels[0];
		return { model: chosen, authSource: auth.source ?? "local" };
	}

	if (requestedModelId) {
		throw new Error(
			`Model "${requestedModelId}" was not found among configured providers. ${formatMissingConfigHint()}`,
		);
	}
	throw new Error(formatMissingConfigHint());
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
 * Format an external provider or stream failure for display or persistence
 * without leaking raw response bodies or potentially sensitive error details.
 */
export const SAFE_CONTEXT_OVERFLOW_ERRORS = {
	RETRY_EXHAUSTED: "CONTEXT_OVERFLOW: Input exceeded the model context window after one bounded reduction retry.",
	NO_REDUCTION:
		"CONTEXT_OVERFLOW: Input exceeded the model context window and no further safe reduction is available.",
} as const;

const SAFE_CONTEXT_OVERFLOW_ERROR_SET: ReadonlySet<string> = new Set(Object.values(SAFE_CONTEXT_OVERFLOW_ERRORS));

export function formatSafeProviderError(rawMessage: string | undefined, authSource?: string): string {
	const message = rawMessage ?? "";
	// Allowlist ONLY exact locally-generated non-secret overflow codes (prevents provider prefix spoofing!).
	if (SAFE_CONTEXT_OVERFLOW_ERROR_SET.has(message)) {
		return message;
	}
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

function normalizePositiveLimit(value: number | undefined, fallback: number, name: string): number {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved <= 0) {
		throw new Error(`Invalid execution limit ${name}: expected a positive safe integer.`);
	}
	return resolved;
}

/**
 * Construct an `Agent` (the existing vendored Pi 1.12.0 execution kernel) wired
 * directly to pi-ai's `Models.streamSimple` — or an injected `StreamFn` for
 * deterministic offline testing / mock stream injection.
 *
 * Enforces per-run finite `maxTurns` and `maxToolCalls` budgets through Pi's
 * native lifecycle hooks (`prepareRequest`, `beforeToolCall`, `finishTurn`).
 * Each new run resets its own budget; separate instances remain isolated.
 */
export function createConversationAgent(options: CreateConversationAgentOptions): Agent {
	const maxTurns = normalizePositiveLimit(options.limits?.maxTurns, DEFAULT_MAX_TURNS, "maxTurns");
	const maxToolCalls = normalizePositiveLimit(options.limits?.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, "maxToolCalls");

	const resolvedStreamFn: StreamFn =
		options.streamFn ??
		((model, context, streamOptions) =>
			options.models.streamSimple(
				model,
				context,
				options.fetch ? { ...streamOptions, fetch: options.fetch } : streamOptions,
			));

	const externalBudget = options.externalBudget;
	let turnsUsed = 0;
	let toolCallsUsed = 0;
	let limitHit: { kind: "max_turns" | "max_tool_calls"; limit: number; used: number } | undefined;
	let limitNotified = false;

	const currentTurnsUsed = () => (externalBudget ? externalBudget.getTurnsUsed() : turnsUsed);
	const currentToolCallsUsed = () => (externalBudget ? externalBudget.getToolCallsUsed() : toolCallsUsed);

	const resetBudget = () => {
		turnsUsed = 0;
		toolCallsUsed = 0;
		limitHit = undefined;
		limitNotified = false;
	};

	const notifyLimitOnce = (targetAgent: Agent) => {
		if (!limitHit || limitNotified) return;
		limitNotified = true;
		const hadQueuedMessages = targetAgent.hasQueuedMessages();
		if (hadQueuedMessages) {
			targetAgent.clearAllQueues();
		}
		options.onLimitReached?.({ ...limitHit, hadQueuedMessages });
	};

	const agent = new Agent({
		initialState: {
			model: options.model,
			...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
			tools: options.tools ?? [],
		},
		streamFn: resolvedStreamFn,
		onPayload: options.onPayload,
		onResponse: options.onResponse,
		prepareRequest: async (_request, signal) => {
			if (signal?.aborted) return undefined;
			if (!externalBudget) {
				turnsUsed++;
			}
			return undefined;
		},
		beforeToolCall: async (_context, signal) => {
			if (signal?.aborted) return undefined;
			const usedTools = currentToolCallsUsed();
			if (usedTools >= maxToolCalls) {
				limitHit = { kind: "max_tool_calls", limit: maxToolCalls, used: usedTools };
				return {
					block: true,
					reason: `Execution limit reached: maximum tool calls (${maxToolCalls}) exceeded.`,
					terminate: true,
				};
			}
			if (!externalBudget) {
				toolCallsUsed++;
			}
			return undefined;
		},
		finishTurn: async (turn, signal) => {
			if (signal?.aborted) return undefined;
			if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") {
				return undefined;
			}
			if (limitHit) {
				notifyLimitOnce(agent);
				return { action: "end" };
			}
			const usedTurns = currentTurnsUsed();
			const needsAnotherTurn = turn.toolResults.length > 0 || agent.hasQueuedMessages();
			if (usedTurns >= maxTurns && needsAnotherTurn) {
				limitHit = { kind: "max_turns", limit: maxTurns, used: usedTurns };
				notifyLimitOnce(agent);
				return { action: "end" };
			}
			return undefined;
		},
	});

	agent.subscribe((event) => {
		if (event.type === "agent_start") {
			resetBudget();
		}
	});

	return agent;
}
