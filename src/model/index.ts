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
		input: ["text"],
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

/**
 * Construct an `Agent` (the existing vendored Pi 1.12.0 execution kernel) wired
 * directly to pi-ai's `Models.streamSimple` — or an injected `StreamFn` for
 * deterministic offline testing / mock stream injection.
 *
 * Does not introduce a second agent loop.
 */
export function createConversationAgent(options: CreateConversationAgentOptions): Agent {
	const resolvedStreamFn: StreamFn =
		options.streamFn ??
		((model, context, streamOptions) =>
			options.models.streamSimple(
				model,
				context,
				options.fetch ? { ...streamOptions, fetch: options.fetch } : streamOptions,
			));

	return new Agent({
		initialState: {
			model: options.model,
			...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
			tools: options.tools ?? [],
		},
		streamFn: resolvedStreamFn,
		onPayload: options.onPayload,
		onResponse: options.onResponse,
	});
}
