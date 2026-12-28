import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../../src/model/index.ts";
import { type JsonHandler, startJsonGateway } from "./loopback.ts";

interface Limits {
	contextWindow?: number;
	maxTokens?: number;
}

/** Use the real Responses adapter with a local provider and a synthetic credential. */
export function responsesGateway(
	config: Limits & { id?: string; modelId?: string; apiKeyEnv?: string; key?: string; firstIndex?: number } = {},
) {
	const {
		id = "mock",
		modelId = "mock-model",
		apiKeyEnv = "MOCK_KEY",
		key = "sk-local-mock",
		firstIndex = 0,
		...limits
	} = config;
	return async (handler: JsonHandler, overrides?: Limits) => {
		const gateway = await startJsonGateway((body, res, index, raw) => handler(body, res, index + firstIndex, raw));
		const provider = createCustomOpenAIProvider({
			id,
			modelId,
			apiKeyEnv,
			baseUrl: gateway.baseUrl,
			api: "openai-responses",
			...limits,
			...overrides,
		});
		const models = createModelRegistry({ env: { [apiKeyEnv]: key }, providers: [provider] });
		const { model, authSource } = await selectConfiguredModel(models, { provider: id, modelId });
		return { ...gateway, models, model, authSource };
	};
}

export const startGateway = responsesGateway();
