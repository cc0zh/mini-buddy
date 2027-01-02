import fsSync from "node:fs";
import path from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { AgentTool } from "../engine/index.ts";
import { McpManager, type TrustedMcpServerDefinition } from "../mcp/manager.ts";
import { MemoryDistiller, MemoryStore } from "../memory/index.ts";
import {
	createCustomOpenAIProvider,
	createModelRegistry,
	type SupportedCustomApi,
	selectConfiguredModel,
} from "../model/index.ts";
import type { ToolBindingEntry } from "../runtime/index.ts";
import {
	openRuntime,
	type RecoverySummary,
	type Runtime,
	type RuntimeToolSpec,
	type SessionExecutionBinding,
	type SessionRecord,
	type SubagentHostBridge,
} from "../runtime/index.ts";
import { type ScheduleNotificationEvent, Scheduler } from "../scheduler/index.ts";
import {
	DEFAULT_MAX_AUTO_ROUNDS,
	type DirectApprovalEvent,
	type RoleCapabilities,
	SecretaryCoordinator,
} from "../secretary/index.ts";
import {
	type BrowserEmbeddedCdpProvider,
	BrowserSessionManager,
	cleanupShellSpillFiles,
	createBrowserTool,
	createCalculateTool,
	createFileCheckpointRestoreTool,
	createFileListTool,
	createFilePatchApprovalDescriber,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileReadTool,
	createFileWriteTool,
	createGitDiffTool,
	createGitLogTool,
	createGitStatusTool,
	createGlobTool,
	createGrepTool,
	createRunCodeToolSpec,
	createShellToolSpec,
	createSkillReadTool,
	createSubagentToolSpec,
	createWebFetchTool,
	createWebSearchTool,
	DEFAULT_RUN_CODE_LIMITS,
	DEFAULT_SUBAGENT_LIMITS,
	describeFileWriteApproval,
	type FileCheckpointRestoreDetails,
	FileCheckpointStore,
	getReservedBuiltinToolNames,
	type HostResolver,
	isLoopbackBaseUrl,
	loadTrustedSkillCatalog,
	nativeSearchKindFor,
	resolveEligibleSubagentTools,
	resolveShellExecutable,
	restoreFileCheckpoint,
	SHELL_SPILL_DIR,
	type SkillEntry,
	SubagentSemaphore,
	type WebFetchFn,
	type WebSearchAuth,
	type WebSearchModel,
} from "../tools/index.ts";

export interface BuildRoleCapabilitiesInput {
	allowDirs: readonly string[];
	allowWriteDirs: readonly string[];
	enableCalculate: boolean;
	enableWeb: boolean;
	enableBrowser?: boolean;
	enableShell?: boolean;
	enableRunCode?: boolean;
	enableSubagent?: boolean;
	allowDomains?: readonly string[];
	model: Model<Api>;
	skillCatalog: readonly SkillEntry[];
	extraTools?: readonly { name: string; label?: string; description: string }[];
	schedulerEnabled?: boolean;
}

export function buildRoleCapabilities(input: BuildRoleCapabilitiesInput): RoleCapabilities {
	const allReadRoots = [...input.allowDirs, ...input.allowWriteDirs];
	const enableShell = input.enableShell === true;
	const enableBrowser = input.enableBrowser === true;
	const enableRunCode = input.enableRunCode === true;
	const enableSubagent = input.enableSubagent !== false;
	const extraTools = input.extraTools ?? [];
	const hasSubagent =
		enableSubagent &&
		(allReadRoots.length > 0 ||
			input.enableCalculate ||
			input.enableWeb ||
			input.skillCatalog.length > 0 ||
			extraTools.length > 0);
	return {
		hasFileList: allReadRoots.length > 0,
		hasGlob: allReadRoots.length > 0,
		hasGrep: allReadRoots.length > 0,
		hasFileRead: allReadRoots.length > 0,
		hasFileWrite: input.allowWriteDirs.length > 0,
		hasFilePatch: input.allowWriteDirs.length > 0,
		hasGit: allReadRoots.length > 0,
		hasCheckpointRestore: input.allowWriteDirs.length > 0,
		hasCalculate: input.enableCalculate,
		hasShell: enableShell && allReadRoots.length > 0,
		shellDialectLabel: enableShell ? resolveShellExecutable().dialectLabel : undefined,
		hasRunCode: enableRunCode,
		hasSubagent,
		hasWebSearch: input.enableWeb,
		hasWebFetch: input.enableWeb,
		hasBrowser: enableBrowser,
		nativeSearchKind: input.enableWeb ? nativeSearchKindFor(input.model.api, input.model.baseUrl) : undefined,
		allowedDomains: [...(input.allowDomains ?? [])],
		allowedRootLabels: input.allowDirs.map((d) => path.basename(d)),
		writableRootLabels: input.allowWriteDirs.map((d) => path.basename(d)),
		availableSkills: input.skillCatalog.map((s) => ({ name: s.name, description: s.description })),
		...(extraTools.length > 0 ? { extraTools: [...extraTools] } : {}),
		schedulerEnabled: input.schedulerEnabled ?? true,
	};
}

export const DEFAULT_SECRETARY_MAX_CONCURRENT = 3;

export function resolveChildConcurrencyCap(maxConcurrentRuns: number): number | undefined {
	return maxConcurrentRuns > 1 ? maxConcurrentRuns - 1 : undefined;
}

export { isLoopbackBaseUrl };

export interface HostModelOptions {
	provider?: string;
	/** Optional custom provider ID when building multiple custom model bundles (e.g. "custom-fast"). */
	providerId?: string;
	modelId?: string;
	baseUrl?: string;
	api: SupportedCustomApi;
	apiKeyEnv: string;
	noApiKey: boolean;
	/** Optional decrypted in-memory API key (e.g. from Electron safeStorage); injected into private env map only. */
	resolvedApiKey?: string;
	/** Explicit opt-in for custom OpenAI-compatible models that support image input blocks. */
	supportsVision?: boolean;
	env?: Record<string, string | undefined>;
}

export interface HostModelBundle {
	models: Models;
	model: Model<Api>;
	authSource: string;
}

export type ModelTierRole = "secretary" | "worker" | "summarizer" | "memory_distillation" | "scheduled_check";

/**
 * Route each runtime role to the appropriate model tier:
 * - Complex execution (`worker`) always stays on the primary `mainBundle`.
 * - Lightweight roles (`secretary`, `summarizer`, `memory_distillation`, `scheduled_check`)
 *   use `fastBundle` when configured, seamlessly falling back to `mainBundle` otherwise.
 */
export function resolveModelForRole(
	role: ModelTierRole,
	mainBundle: HostModelBundle,
	fastBundle?: HostModelBundle,
): HostModelBundle {
	if (role === "worker") return mainBundle;
	return fastBundle ?? mainBundle;
}

export async function buildHostModelBundle(opts: HostModelOptions): Promise<HostModelBundle> {
	const env: Record<string, string | undefined> = { ...(opts.env ?? process.env) };
	const providers = [];
	let provider = opts.provider;
	const modelId = opts.modelId?.trim() || undefined;

	if (opts.baseUrl?.trim()) {
		if (!modelId) {
			throw new Error("--model is required when using --base-url.");
		}
		let keyEnv = opts.apiKeyEnv;
		if (opts.noApiKey) {
			keyEnv = "__MINI_BUDDY_LOCAL_KEYLESS__";
			env[keyEnv] = "local-keyless-placeholder";
		} else if (opts.resolvedApiKey?.trim()) {
			keyEnv = "__MINI_BUDDY_STORED_KEY__";
			env[keyEnv] = opts.resolvedApiKey.trim();
		}
		const customProviderId = opts.providerId?.trim() || "custom";
		providers.push(
			createCustomOpenAIProvider({
				id: customProviderId,
				baseUrl: opts.baseUrl.trim(),
				modelId,
				api: opts.api,
				apiKeyEnv: keyEnv,
				...(opts.supportsVision ? { input: ["text", "image"] } : {}),
			}),
		);
		provider = customProviderId;
	}

	const models = createModelRegistry({ env, providers });
	const selected = await selectConfiguredModel(models, { provider, modelId });
	return { models, model: selected.model, authSource: selected.authSource };
}

export interface WorkerBindingFactoryOptions {
	allowDirs: readonly string[];
	allowWriteDirs: readonly string[];
	/** Optional shared host-scoped checkpoint store so checkpoints survive Worker rebinding. */
	checkpointStore?: FileCheckpointStore;
	enableCalculate: boolean;
	enableWeb: boolean;
	isWebEnabled?: () => boolean;
	enableBrowser?: boolean;
	isBrowserEnabled?: () => boolean;
	browserManager?: BrowserSessionManager;
	enableShell?: boolean;
	isShellEnabled?: () => boolean;
	enableRunCode?: boolean;
	isRunCodeEnabled?: () => boolean;
	enableSubagent?: boolean;
	isSubagentEnabled?: () => boolean;
	subagentBridge?: SubagentHostBridge;
	maxConcurrentSubagents?: number;
	maxSubagentsPerParentRun?: number;
	redactText?: (text: string, maxChars?: number) => string;
	allowDomains: readonly string[];
	webFetchFn?: WebFetchFn;
	webResolveHost?: HostResolver;
	resolveSearchAuth?: (model: WebSearchModel) => Promise<WebSearchAuth>;
	getSearchCandidates?: () => readonly WebSearchModel[] | undefined;
	skillCatalog: readonly SkillEntry[];
	extraTools?: readonly AgentTool<any, any>[] | (() => readonly AgentTool<any, any>[]);
	models?: Models;
	model: Model<Api>;
	authSource: string;
	maxTurns: number;
	maxToolCalls: number;
	/**
	 * Optional explicit run-wide cap on nested `run_code` child calls.
	 * Left undefined by default so existing callers keep the strict shared `maxToolCalls` pool.
	 * When set, outer `maxToolCalls` counts model-emitted calls while nested calls use this cap.
	 */
	maxNestedToolCalls?: number;
	shouldRequireApproval?: (ctx: { sessionId: string; toolName: string; args?: unknown }) => boolean;
}

export function createWorkerBindingFactory(opts: WorkerBindingFactoryOptions): () => SessionExecutionBinding {
	const allReadRoots = [...opts.allowDirs, ...opts.allowWriteDirs];
	const fileReadRoots = [...allReadRoots];
	if (opts.enableShell && allReadRoots.length > 0) {
		try {
			fsSync.mkdirSync(SHELL_SPILL_DIR, { recursive: true });
			fileReadRoots.push(SHELL_SPILL_DIR);
		} catch {
			// Best-effort: if spill dir cannot be created, skip whitelisting it.
		}
	}
	const shellEnabledFn = opts.isShellEnabled ?? (() => Boolean(opts.enableShell));
	const runCodeEnabledFn = opts.isRunCodeEnabled ?? (() => Boolean(opts.enableRunCode));
	const subagentEnabledFn = opts.isSubagentEnabled ?? (() => opts.enableSubagent !== false);
	const sharedSubagentSemaphore = new SubagentSemaphore(
		opts.maxConcurrentSubagents ?? DEFAULT_SUBAGENT_LIMITS.maxConcurrentSubagents,
	);
	return (): SessionExecutionBinding => {
		const tools: ToolBindingEntry[] = [];
		if (allReadRoots.length > 0) {
			tools.push(createFileListTool({ readRoots: opts.allowDirs, writeRoots: opts.allowWriteDirs }));
			tools.push(createGlobTool({ readRoots: opts.allowDirs, writeRoots: opts.allowWriteDirs }));
			tools.push(createGrepTool({ readRoots: opts.allowDirs, writeRoots: opts.allowWriteDirs }));
			tools.push(
				createFileReadTool({
					allowedRoots: fileReadRoots,
					supportsImage: () => Array.isArray(opts.model.input) && opts.model.input.includes("image"),
				}),
			);
			tools.push(createGitStatusTool({ allowedRoots: allReadRoots, redactText: opts.redactText }));
			tools.push(createGitDiffTool({ allowedRoots: allReadRoots, redactText: opts.redactText }));
			tools.push(createGitLogTool({ allowedRoots: allReadRoots, redactText: opts.redactText }));
		}
		if (opts.allowWriteDirs.length > 0) {
			const checkpointStore = opts.checkpointStore ?? new FileCheckpointStore();
			tools.push({
				tool: createFileWriteTool({ allowedWriteRoots: opts.allowWriteDirs, checkpointStore }),
				replay: "never" as const,
				requiresApproval: opts.shouldRequireApproval
					? (ctx) =>
							opts.shouldRequireApproval!({ sessionId: ctx.sessionId, toolName: ctx.toolName, args: ctx.args })
					: true,
				describeApproval: describeFileWriteApproval,
			});
			tools.push({
				tool: createFilePatchTool({ allowedWriteRoots: opts.allowWriteDirs, checkpointStore }),
				replay: "never" as const,
				requiresApproval: opts.shouldRequireApproval
					? (ctx) =>
							opts.shouldRequireApproval!({ sessionId: ctx.sessionId, toolName: ctx.toolName, args: ctx.args })
					: true,
				describeApproval: createFilePatchApprovalDescriber(opts.allowWriteDirs),
				getResourceVersion: createFilePatchVersionGetter(opts.allowWriteDirs),
			});
			tools.push({
				tool: createFileCheckpointRestoreTool({ allowedWriteRoots: opts.allowWriteDirs, checkpointStore }),
				replay: "never" as const,
			});
		}
		if (opts.enableCalculate) {
			tools.push(createCalculateTool());
		}
		if (opts.enableWeb) {
			const sessionUnsupported = new Set<string>();
			const searchModel: WebSearchModel = {
				provider: opts.model.provider,
				api: opts.model.api,
				baseUrl: opts.model.baseUrl,
				id: opts.model.id,
				...(opts.model.headers ? { headers: opts.model.headers } : {}),
			};
			tools.push(
				createWebFetchTool({
					enabled: true,
					isEnabled: opts.isWebEnabled,
					allowedDomains: opts.allowDomains,
					fetch: opts.webFetchFn,
					resolveHost: opts.webResolveHost,
				}),
			);
			tools.push(
				createWebSearchTool({
					enabled: true,
					isEnabled: opts.isWebEnabled,
					allowedDomains: opts.allowDomains,
					getModel: () => searchModel,
					getCandidates: opts.getSearchCandidates,
					resolveAuth: opts.resolveSearchAuth,
					unsupported: sessionUnsupported,
					fetch: opts.webFetchFn,
					resolveHost: opts.webResolveHost,
				}),
			);
		}
		if (opts.enableBrowser && opts.browserManager) {
			tools.push(
				createBrowserTool({
					enabled: true,
					isEnabled: opts.isBrowserEnabled,
					manager: opts.browserManager,
					supportsImage: () => Array.isArray(opts.model.input) && opts.model.input.includes("image"),
					redactText: opts.redactText,
				}),
			);
		}
		if (opts.skillCatalog.length > 0) {
			tools.push(createSkillReadTool(opts.skillCatalog));
		}
		if (opts.extraTools) {
			const extras = typeof opts.extraTools === "function" ? opts.extraTools() : opts.extraTools;
			const usedNames = new Set(tools.map((t) => (typeof t === "object" && "tool" in t ? t.tool.name : t.name)));
			for (const ext of extras) {
				if (!usedNames.has(ext.name)) {
					tools.push(ext);
					usedNames.add(ext.name);
				}
			}
		}
		// Snapshot an immutable copy of read-only candidate specs before adding `shell` / `run_code`
		// so subsequent pushes to `tools` can never mutate the array visible to QuickJS.
		const candidateSpecs: readonly RuntimeToolSpec[] = Object.freeze(
			tools.map((entry) =>
				typeof entry === "object" && entry !== null && "tool" in entry ? entry : { tool: entry },
			),
		);
		const getCandidateSpecs = () => candidateSpecs;
		if (opts.enableShell && allReadRoots.length > 0) {
			const shellSpec = createShellToolSpec({
				allowedRoots: allReadRoots,
				isEnabled: shellEnabledFn,
				redactText: opts.redactText,
			});
			tools.push(
				opts.shouldRequireApproval
					? {
							...shellSpec,
							requiresApproval: (ctx) =>
								opts.shouldRequireApproval!({
									sessionId: ctx.sessionId,
									toolName: ctx.toolName,
									args: ctx.args,
								}),
						}
					: shellSpec,
			);
		}
		if (opts.enableRunCode) {
			const perScriptCap =
				opts.maxNestedToolCalls !== undefined
					? Math.max(1, Math.min(DEFAULT_RUN_CODE_LIMITS.maxToolCalls, opts.maxNestedToolCalls))
					: undefined;
			tools.push(
				createRunCodeToolSpec({
					getCandidateTools: getCandidateSpecs,
					isEnabled: runCodeEnabledFn,
					redactText: opts.redactText,
					...(perScriptCap !== undefined ? { limits: { maxToolCalls: perScriptCap } } : {}),
				}),
			);
		}
		if (opts.enableSubagent !== false && opts.subagentBridge) {
			const eligibleReadOnly = resolveEligibleSubagentTools(getCandidateSpecs());
			if (eligibleReadOnly.size > 0) {
				tools.push(
					createSubagentToolSpec({
						getCandidateTools: getCandidateSpecs,
						bridge: opts.subagentBridge,
						isEnabled: subagentEnabledFn,
						redactText: opts.redactText,
						acquireSlot: () => sharedSubagentSemaphore.tryAcquire(),
						limits: {
							...(opts.maxConcurrentSubagents !== undefined
								? { maxConcurrentSubagents: opts.maxConcurrentSubagents }
								: {}),
							...(opts.maxSubagentsPerParentRun !== undefined
								? { maxSubagentsPerParentRun: opts.maxSubagentsPerParentRun }
								: {}),
						},
					}),
				);
			}
		}
		return {
			tools,
			...(opts.models ? { models: opts.models } : {}),
			model: opts.model,
			authSource: opts.authSource,
			limits: {
				maxTurns: opts.maxTurns,
				maxToolCalls: opts.maxToolCalls,
				...(opts.maxNestedToolCalls !== undefined ? { maxNestedToolCalls: opts.maxNestedToolCalls } : {}),
			},
		};
	};
}

export interface OpenSecretaryHostOptions {
	dbPath: string;
	/** Optional directory for structured Markdown+YAML memory files. Defaults to sibling `memory/` next to `dbPath`. */
	memoryDir?: string;
	sessionId: string;
	modelBundle: HostModelBundle;
	/** Optional lightweight/fast model bundle used for Secretary triage, summarization, and background memory distillation. */
	fastModelBundle?: HostModelBundle;
	allowDirs: readonly string[];
	allowWriteDirs: readonly string[];
	skillDirs?: readonly string[];
	mcpDefinitions?: readonly TrustedMcpServerDefinition[];
	mcpEnabledOverrides?: Record<string, boolean>;
	enableCalculate?: boolean;
	/** Enable trailing turn-state view (active workers / schedules) before the latest boundary. */
	enableTurnStateView?: boolean;
	/** Short sibling-Worker aggregation window in ms (default 120). */
	siblingCoalesceWindowMs?: number;
	enableWeb?: boolean;
	isWebEnabled?: () => boolean;
	enableBrowser?: boolean;
	isBrowserEnabled?: () => boolean;
	browserHeadless?: boolean;
	browserUserDataDir?: string;
	browserCdpUrl?: string;
	browserEmbeddedCdpProvider?: BrowserEmbeddedCdpProvider;
	browserIdleTimeoutMs?: number;
	browserManager?: BrowserSessionManager;
	enableShell?: boolean;
	isShellEnabled?: () => boolean;
	enableRunCode?: boolean;
	isRunCodeEnabled?: () => boolean;
	enableSubagent?: boolean;
	isSubagentEnabled?: () => boolean;
	maxConcurrentSubagents?: number;
	maxSubagentsPerParentRun?: number;
	allowDomains?: readonly string[];
	/** Optional host-internal overrides (e.g. deterministic isolated tests; never exposed over IPC). */
	webFetchFn?: WebFetchFn;
	webResolveHost?: HostResolver;
	disableMemory?: boolean;
	maxConcurrentRuns?: number;
	maxAutoRounds?: number;
	maxTurns?: number;
	maxToolCalls?: number;
	/**
	 * Optional explicit run-wide nested `run_code` call budget for Workers.
	 * Left undefined by default so legacy shared `maxToolCalls` enforcement is unchanged.
	 */
	maxNestedToolCalls?: number;
	startScheduler?: boolean;
	now?: () => number;
	onNotify?: (event: ScheduleNotificationEvent) => boolean;
	onDelivery?: (summary: {
		suppressedLimit: Array<{ maxAutoRounds: number; childSessionId: string; childRunId: string }>;
	}) => void;
	/** Optional explicit secrets to register with the runtime redactor (e.g. resolved bot tokens). */
	redactSecrets?: readonly string[];
	/** Optional host-side direct approval consumer (return true to skip redundant Secretary wake-up). */
	onDirectApproval?: (event: DirectApprovalEvent) => boolean;
	/** Optional directory for disk-backed file checkpoints so `/undo` survives restarts. */
	checkpointPersistDir?: string;
	/** Optional dynamic approval policy predicate for Worker tools (`file_write`, `file_patch`, `shell`). */
	shouldRequireApproval?: (ctx: { sessionId: string; toolName: string; args?: unknown }) => boolean;
}

export interface SecretaryHostHandle {
	runtime: Runtime;
	recovery: RecoverySummary;
	memoryStore: MemoryStore;
	scheduler: Scheduler;
	coordinator: SecretaryCoordinator;
	secretary: SessionRecord;
	mcpManager: McpManager;
	skillCatalog: SkillEntry[];
	readRoots: string[];
	writeRoots: string[];
	fastModelActive: boolean;
	secretaryContextWindow?: number;
	getCheckpointStore(): FileCheckpointStore;
	revertCheckpoint(
		checkpointId?: string,
		options?: { force?: boolean; signal?: AbortSignal },
	): Promise<{
		ok: boolean;
		code?: string;
		checkpointId?: string;
		restoredPaths?: string[];
		deletedPaths?: string[];
		conflictPaths?: string[];
		text: string;
	}>;
	close(): Promise<void>;
}

export async function resolveModelSearchAuth(
	modelBundle: HostModelBundle,
	target: WebSearchModel,
): Promise<WebSearchAuth> {
	// Never send the local keyless placeholder as a real credential to any endpoint.
	if (modelBundle.authSource === "__MINI_BUDDY_LOCAL_KEYLESS__") {
		return {};
	}
	const resolved = await modelBundle.models.getAuth(target.provider);
	if (!resolved?.auth) return {};
	const headers = Object.fromEntries(
		Object.entries((resolved.auth as { headers?: Record<string, unknown> }).headers ?? {}).filter(
			(e): e is [string, string] => typeof e[1] === "string",
		),
	);
	const apiKey = (resolved.auth as { apiKey?: unknown }).apiKey;
	return {
		...(typeof apiKey === "string" && apiKey ? { apiKey } : {}),
		...(Object.keys(headers).length > 0 ? { headers } : {}),
	};
}

export async function openSecretaryHost(opts: OpenSecretaryHostOptions): Promise<SecretaryHostHandle> {
	const maxConcurrentRuns = opts.maxConcurrentRuns ?? DEFAULT_SECRETARY_MAX_CONCURRENT;
	const maxAutoRounds = opts.maxAutoRounds ?? DEFAULT_MAX_AUTO_ROUNDS;
	const maxTurns = opts.maxTurns ?? 12;
	const maxToolCalls = opts.maxToolCalls ?? 24;
	const allowDirs = [...opts.allowDirs];
	const allowWriteDirs = [...opts.allowWriteDirs];
	const allowDomains = [...(opts.allowDomains ?? [])];
	const skillDirs = opts.skillDirs ?? [];
	const enableCalculate = opts.enableCalculate ?? (allowDirs.length > 0 || allowWriteDirs.length > 0);
	const enableWeb = opts.enableWeb ?? false;
	const enableBrowser = opts.enableBrowser ?? false;
	const enableShell = opts.enableShell ?? false;
	const enableRunCode = opts.enableRunCode ?? false;
	const enableSubagent = opts.enableSubagent ?? true;
	const disableMemory = opts.disableMemory ?? false;

	const summarizerBundle = resolveModelForRole("summarizer", opts.modelBundle, opts.fastModelBundle);
	const scheduledCheckBundle = resolveModelForRole("scheduled_check", opts.modelBundle, opts.fastModelBundle);
	const maxChildConcurrentRuns = resolveChildConcurrencyCap(maxConcurrentRuns);
	const { runtime, recovery } = openRuntime({
		dbPath: opts.dbPath,
		models: opts.modelBundle.models,
		defaultModel: opts.modelBundle.model,
		defaultAuthSource: opts.modelBundle.authSource,
		...(opts.fastModelBundle
			? {
					summarizerModel: summarizerBundle.model,
					summarizerModels: summarizerBundle.models,
					scheduledCheckModel: scheduledCheckBundle.model,
					scheduledCheckModels: scheduledCheckBundle.models,
				}
			: {}),
		defaultLimits: { maxTurns, maxToolCalls },
		maxConcurrentRuns,
		maxChildConcurrentRuns,
		...(opts.redactSecrets && opts.redactSecrets.length > 0 ? { redactSecrets: opts.redactSecrets } : {}),
		...(opts.now ? { now: opts.now } : {}),
	});

	let mcpManager: McpManager | undefined;
	let browserManager: BrowserSessionManager | undefined;
	let ownsBrowserManager = false;
	let scheduler: Scheduler | undefined;
	let coordinator: SecretaryCoordinator | undefined;

	try {
		const skillCatalog = skillDirs.length > 0 ? await loadTrustedSkillCatalog(skillDirs) : [];
		const reservedToolNames = [...getReservedBuiltinToolNames()];
		const redactText = (t: string, max?: number) => runtime.getRedactor().text(t, max);
		mcpManager = new McpManager({
			definitions: opts.mcpDefinitions ?? [],
			reservedToolNames,
			enabledOverrides: opts.mcpEnabledOverrides,
			redactText,
		});
		await mcpManager.startAll();
		const activeMcpManager = mcpManager;
		const resolveSearchAuth = (target: WebSearchModel): Promise<WebSearchAuth> =>
			resolveModelSearchAuth(opts.modelBundle, target);
		const secretaryBundle = resolveModelForRole("secretary", opts.modelBundle, opts.fastModelBundle);
		const distillerBundle = resolveModelForRole("memory_distillation", opts.modelBundle, opts.fastModelBundle);
		ownsBrowserManager = enableBrowser && !opts.browserManager;
		browserManager = enableBrowser
			? (opts.browserManager ??
				new BrowserSessionManager({
					allowedDomains: allowDomains,
					headless: opts.browserHeadless === true,
					userDataDir: opts.browserUserDataDir,
					cdpUrl: opts.browserCdpUrl,
					embeddedCdpProvider: opts.browserEmbeddedCdpProvider,
					idleTimeoutMs: opts.browserIdleTimeoutMs,
					redactText,
				}))
			: undefined;
		const checkpointStore = new FileCheckpointStore(
			opts.checkpointPersistDir ? { persistDir: opts.checkpointPersistDir } : undefined,
		);
		const createWorkerBinding = createWorkerBindingFactory({
			allowDirs,
			allowWriteDirs,
			checkpointStore,
			...(opts.shouldRequireApproval ? { shouldRequireApproval: opts.shouldRequireApproval } : {}),
			enableCalculate,
			enableWeb,
			isWebEnabled: opts.isWebEnabled,
			enableBrowser,
			isBrowserEnabled: opts.isBrowserEnabled,
			browserManager,
			enableShell,
			isShellEnabled: opts.isShellEnabled,
			enableRunCode,
			isRunCodeEnabled: opts.isRunCodeEnabled,
			enableSubagent,
			isSubagentEnabled: opts.isSubagentEnabled,
			subagentBridge: runtime.createSubagentBridge(),
			maxConcurrentSubagents: opts.maxConcurrentSubagents,
			maxSubagentsPerParentRun: opts.maxSubagentsPerParentRun,
			redactText,
			allowDomains,
			webFetchFn: opts.webFetchFn,
			webResolveHost: opts.webResolveHost,
			resolveSearchAuth,
			skillCatalog,
			extraTools: () => activeMcpManager.getToolBindings().map((b) => b.agentTool),
			models: opts.modelBundle.models,
			model: opts.modelBundle.model,
			authSource: opts.modelBundle.authSource,
			maxTurns,
			maxToolCalls,
			...(opts.maxNestedToolCalls !== undefined ? { maxNestedToolCalls: opts.maxNestedToolCalls } : {}),
		});

		const resolvedMemoryDir =
			opts.memoryDir ??
			(opts.dbPath && opts.dbPath !== ":memory:"
				? path.join(path.dirname(path.resolve(opts.dbPath)), "memory")
				: undefined);
		const memoryStore = new MemoryStore(runtime.getDatabase(), {
			readOnly: disableMemory,
			redactText,
			...(resolvedMemoryDir ? { memoryDir: resolvedMemoryDir } : {}),
		});
		const vault = memoryStore.getVault();
		const memoryDistiller =
			!disableMemory && vault
				? new MemoryDistiller({
						vault,
						model: distillerBundle.model,
						models: distillerBundle.models,
						redactText,
					})
				: undefined;
		scheduler = new Scheduler(runtime.getDatabase(), {
			...(opts.now ? { now: opts.now } : {}),
			onNotify: (event) => (opts.onNotify ? opts.onNotify(event) : true),
			onDispatchRun: (ctx) => {
				const res = runtime.submit(ctx.ownerSessionId, ctx.prompt, {
					runId: ctx.runtimeRunId,
					idempotent: true,
					inputKind: "notice",
					triggerChainId: ctx.runRecordId,
				});
				return { ok: true, status: res.status };
			},
			inspectChainRuns: (triggerChainId) =>
				runtime.listRunsByTriggerChain(triggerChainId).map((r) => ({
					sessionId: r.sessionId,
					runId: r.id,
					status: r.status,
					isChild: runtime.getSession(r.sessionId)?.role === "worker",
					errorSummary: r.errorSummary,
				})),
			stopQueuedRun: (ownerSessionId, runtimeRunId) => {
				const existing = runtime.getRun(ownerSessionId, runtimeRunId);
				if (existing && existing.status === "queued") {
					return runtime.stopRun(ownerSessionId, runtimeRunId).cancelled;
				}
				return false;
			},
		});

		coordinator = new SecretaryCoordinator({
			runtime,
			capabilities: buildRoleCapabilities({
				allowDirs,
				allowWriteDirs,
				enableCalculate,
				enableWeb,
				enableBrowser,
				enableShell,
				enableRunCode,
				enableSubagent,
				allowDomains,
				model: opts.modelBundle.model,
				skillCatalog,
				extraTools: activeMcpManager.getToolBindings().map((b) => ({
					name: b.toolName,
					label: b.label,
					description: b.description,
				})),
				schedulerEnabled: true,
			}),
			createWorkerBinding,
			secretaryBinding: {
				models: secretaryBundle.models,
				model: secretaryBundle.model,
				authSource: secretaryBundle.authSource,
				limits: { maxTurns, maxToolCalls },
			},
			...(opts.enableTurnStateView ? { enableTurnStateView: true } : {}),
			memory: {
				store: memoryStore,
				enabled: !disableMemory,
				pointerRecall: memoryStore.hasStructuredVault(),
				...(memoryDistiller ? { distiller: memoryDistiller } : {}),
			},
			scheduler,
			maxAutoRounds,
			siblingCoalesceWindowMs: opts.siblingCoalesceWindowMs ?? 120,
			onDelivery: (summary) => opts.onDelivery?.(summary),
			...(opts.onDirectApproval ? { onDirectApproval: opts.onDirectApproval } : {}),
		});

		const secretary = coordinator.ensureSecretarySession({ id: opts.sessionId });
		coordinator.start();
		if (opts.startScheduler) {
			scheduler.start();
		}

		const activeScheduler = scheduler;
		const activeCoordinator = coordinator;
		const activeBrowserManager = browserManager;
		let closePromise: Promise<void> | undefined;
		return {
			runtime,
			recovery,
			memoryStore,
			scheduler: activeScheduler,
			coordinator: activeCoordinator,
			secretary,
			mcpManager: activeMcpManager,
			skillCatalog,
			readRoots: allowDirs,
			writeRoots: allowWriteDirs,
			fastModelActive: Boolean(opts.fastModelBundle),
			...(typeof secretaryBundle.model.contextWindow === "number" && secretaryBundle.model.contextWindow > 0
				? { secretaryContextWindow: secretaryBundle.model.contextWindow }
				: {}),
			getCheckpointStore() {
				return checkpointStore;
			},
			async revertCheckpoint(checkpointId?: string, revertOpts?: { force?: boolean; signal?: AbortSignal }) {
				const res = await restoreFileCheckpoint({
					allowedWriteRoots: allowWriteDirs,
					checkpointStore,
					checkpointId,
					force: revertOpts?.force,
					signal: revertOpts?.signal,
				});
				const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
				const det = res.details as FileCheckpointRestoreDetails;
				return {
					ok: det.ok,
					...(det.code ? { code: det.code } : {}),
					...(det.checkpointId ? { checkpointId: det.checkpointId } : {}),
					...(det.restoredPaths ? { restoredPaths: det.restoredPaths } : {}),
					...(det.deletedPaths ? { deletedPaths: det.deletedPaths } : {}),
					...(det.conflictPaths ? { conflictPaths: det.conflictPaths } : {}),
					text,
				};
			},
			close() {
				if (closePromise) return closePromise;
				closePromise = (async () => {
					activeScheduler.stop();
					let raceTimer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							activeCoordinator.stop(),
							new Promise<void>((resolve) => {
								raceTimer = setTimeout(resolve, 5_000);
								raceTimer.unref?.();
							}),
						]);
					} finally {
						if (raceTimer) clearTimeout(raceTimer);
					}
					await runtime.close();
					if (ownsBrowserManager && activeBrowserManager) {
						await activeBrowserManager.close();
					} else if (opts.browserManager) {
						await opts.browserManager.closeActiveSession();
					}
					await activeMcpManager.closeAll();
					await cleanupShellSpillFiles().catch(() => {});
				})();
				return closePromise;
			},
		};
	} catch (error) {
		try {
			scheduler?.stop();
		} catch {
			// Best-effort cleanup on startup failure.
		}
		if (coordinator) {
			await Promise.race([
				coordinator.stop().catch(() => {}),
				new Promise<void>((resolve) => {
					const t = setTimeout(resolve, 5_000);
					t.unref?.();
				}),
			]);
		}
		await runtime.close().catch(() => {});
		if (ownsBrowserManager && browserManager) {
			await browserManager.close().catch(() => {});
		} else if (opts.browserManager) {
			await opts.browserManager.closeActiveSession().catch(() => {});
		}
		await mcpManager?.closeAll().catch(() => {});
		await cleanupShellSpillFiles().catch(() => {});
		throw error;
	}
}
