import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { MemoryStore } from "../memory/index.ts";
import {
	createCustomOpenAIProvider,
	createModelRegistry,
	formatMissingConfigHint,
	type SupportedCustomApi,
	selectConfiguredModel,
} from "../model/index.ts";
import { openRuntime, type Runtime, type SessionExecutionBinding } from "../runtime/index.ts";
import { formatNotificationLine, Scheduler } from "../scheduler/index.ts";
import { DEFAULT_MAX_AUTO_ROUNDS, deletePersonalMemory, SecretaryCoordinator } from "../secretary/index.ts";
import {
	createCalculateTool,
	createFileListTool,
	createFilePatchApprovalDescriber,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileReadTool,
	createFileWriteTool,
	createSkillReadTool,
	createWebFetchTool,
	createWebSearchTool,
	describeFileWriteApproval,
	loadTrustedSkillCatalog,
	resolveWebSearchProvider,
	type WebSearchProviderKind,
} from "../tools/index.ts";

export interface SecretaryCliOptions {
	dbPath: string;
	sessionId: string;
	allowDirs: string[];
	allowWriteDirs: string[];
	skillDirs: string[];
	enableCalculate: boolean;
	enableWeb: boolean;
	disableMemory: boolean;
	memoryList: boolean;
	memoryDeleteKey?: string;
	scheduleList: boolean;
	scheduleAdd: boolean;
	scheduleName?: string;
	scheduleAction?: "notify" | "run";
	scheduleMessage?: string;
	scheduleAt?: string;
	scheduleAfterMs?: number;
	scheduleCron?: string;
	scheduleTz?: string;
	schedulePauseId?: string;
	scheduleResumeId?: string;
	scheduleCancelId?: string;
	allowDomains: string[];
	searchProvider: WebSearchProviderKind;
	searchApiKeyEnv?: string;
	provider?: string;
	modelId?: string;
	baseUrl?: string;
	api: SupportedCustomApi;
	apiKeyEnv: string;
	noApiKey: boolean;
	maxConcurrentRuns: number;
	maxAutoRounds: number;
	maxTurns: number;
	maxToolCalls: number;
	prompt?: string;
	approveAskId?: string;
	denyAskId?: string;
	answerAskId?: string;
	answerText?: string;
	decisionNote?: string;
	status: boolean;
	resumePending: boolean;
	help: boolean;
}

export const DEFAULT_SECRETARY_MAX_CONCURRENT = 3;

export function resolveChildConcurrencyCap(maxConcurrentRuns: number): number | undefined {
	return maxConcurrentRuns > 1 ? maxConcurrentRuns - 1 : undefined;
}

export function parseSecretaryArgs(argv: readonly string[]): SecretaryCliOptions {
	const opts: SecretaryCliOptions = {
		dbPath: path.join(os.tmpdir(), "mini-buddy-secretary.sqlite"),
		sessionId: "secretary-main",
		allowDirs: [],
		allowWriteDirs: [],
		skillDirs: [],
		enableCalculate: false,
		enableWeb: false,
		disableMemory: false,
		memoryList: false,
		scheduleList: false,
		scheduleAdd: false,
		allowDomains: [],
		searchProvider: "auto",
		api: "openai-responses",
		apiKeyEnv: "OPENAI_API_KEY",
		noApiKey: false,
		maxConcurrentRuns: DEFAULT_SECRETARY_MAX_CONCURRENT,
		maxAutoRounds: DEFAULT_MAX_AUTO_ROUNDS,
		maxTurns: 12,
		maxToolCalls: 24,
		status: false,
		resumePending: false,
		help: false,
	};

	const takeValue = (idx: number, flag: string): string => {
		const val = argv[idx + 1];
		if (!val || val.startsWith("--")) {
			throw new Error(`Missing value for ${flag}`);
		}
		return val;
	};
	const takeNonBlankValue = (idx: number, flag: string): string => {
		const val = takeValue(idx, flag).trim();
		if (val.length === 0) {
			throw new Error(`Value for ${flag} must not be empty or whitespace-only.`);
		}
		return val;
	};
	const seenApprove = { count: 0 };
	const seenDeny = { count: 0 };
	const seenAsk = { count: 0 };
	const takePosInt = (idx: number, flag: string): number => {
		const raw = takeValue(idx, flag);
		const num = Number(raw);
		if (!Number.isSafeInteger(num) || num <= 0) {
			throw new Error(`Invalid value for ${flag}: expected positive integer, got "${raw}".`);
		}
		return num;
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--help":
			case "-h":
				opts.help = true;
				break;
			case "--db":
				opts.dbPath = path.resolve(takeValue(i++, arg));
				break;
			case "--session-id":
				opts.sessionId = takeValue(i++, arg).trim();
				break;
			case "--allow-dir":
				opts.allowDirs.push(path.resolve(takeValue(i++, arg)));
				opts.enableCalculate = true;
				break;
			case "--allow-write-dir":
				opts.allowWriteDirs.push(path.resolve(takeValue(i++, arg)));
				opts.enableCalculate = true;
				break;
			case "--skill-dir":
				opts.skillDirs.push(path.resolve(takeValue(i++, arg)));
				break;
			case "--enable-web":
				opts.enableWeb = true;
				break;
			case "--allow-domain":
				opts.allowDomains.push(takeValue(i++, arg));
				break;
			case "--search-provider": {
				const sp = takeValue(i++, arg);
				if (sp !== "auto" && sp !== "bing-rss" && sp !== "brave" && sp !== "tavily" && sp !== "none") {
					throw new Error(`Invalid --search-provider "${sp}". Expected auto|bing-rss|brave|tavily|none.`);
				}
				opts.searchProvider = sp;
				break;
			}
			case "--search-api-key-env":
				opts.searchApiKeyEnv = takeValue(i++, arg);
				break;
			case "--enable-calculate":
				opts.enableCalculate = true;
				break;
			case "--no-memory":
				opts.disableMemory = true;
				break;
			case "--memory-list":
				opts.memoryList = true;
				break;
			case "--memory-delete":
				opts.memoryDeleteKey = takeNonBlankValue(i++, arg);
				break;
			case "--schedules":
				opts.scheduleList = true;
				break;
			case "--schedule-add":
				opts.scheduleAdd = true;
				break;
			case "--schedule-name":
				opts.scheduleName = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-action": {
				const act = takeNonBlankValue(i++, arg);
				if (act !== "notify" && act !== "run") {
					throw new Error(`Invalid --schedule-action "${act}". Expected notify or run.`);
				}
				opts.scheduleAction = act;
				break;
			}
			case "--schedule-message":
				opts.scheduleMessage = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-at":
				opts.scheduleAt = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-after-ms":
				opts.scheduleAfterMs = takePosInt(i++, arg);
				break;
			case "--schedule-cron":
				opts.scheduleCron = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-tz":
				opts.scheduleTz = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-pause":
				opts.schedulePauseId = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-resume":
				opts.scheduleResumeId = takeNonBlankValue(i++, arg);
				break;
			case "--schedule-cancel":
				opts.scheduleCancelId = takeNonBlankValue(i++, arg);
				break;
			case "--approve":
				seenApprove.count++;
				if (seenApprove.count > 1) {
					throw new Error("Duplicate --approve flag is not allowed.");
				}
				opts.approveAskId = takeNonBlankValue(i++, arg);
				break;
			case "--deny":
				seenDeny.count++;
				if (seenDeny.count > 1) {
					throw new Error("Duplicate --deny flag is not allowed.");
				}
				opts.denyAskId = takeNonBlankValue(i++, arg);
				break;
			case "--note":
				opts.decisionNote = takeValue(i++, arg);
				break;
			case "--ask":
				seenAsk.count++;
				if (seenAsk.count > 1) {
					throw new Error("Duplicate --ask flag is not allowed.");
				}
				opts.answerAskId = takeNonBlankValue(i++, arg);
				break;
			case "--text":
				opts.answerText = takeValue(i++, arg);
				break;
			case "--provider":
				opts.provider = takeValue(i++, arg);
				break;
			case "--model":
				opts.modelId = takeValue(i++, arg);
				break;
			case "--base-url":
				opts.baseUrl = takeValue(i++, arg);
				break;
			case "--api": {
				const api = takeValue(i++, arg);
				if (api !== "openai-responses" && api !== "openai-completions") {
					throw new Error(`Invalid --api "${api}". Expected openai-responses or openai-completions.`);
				}
				opts.api = api;
				break;
			}
			case "--api-key-env":
				opts.apiKeyEnv = takeValue(i++, arg);
				break;
			case "--no-api-key":
				opts.noApiKey = true;
				break;
			case "--max-concurrent":
				opts.maxConcurrentRuns = takePosInt(i++, arg);
				break;
			case "--max-auto-rounds":
				opts.maxAutoRounds = takePosInt(i++, arg);
				break;
			case "--max-turns":
				opts.maxTurns = takePosInt(i++, arg);
				break;
			case "--max-tool-calls":
				opts.maxToolCalls = takePosInt(i++, arg);
				break;
			case "--prompt":
				opts.prompt = takeValue(i++, arg);
				break;
			case "--status":
				opts.status = true;
				break;
			case "--resume-pending":
				opts.resumePending = true;
				break;
			default:
				throw new Error(`Unknown option: ${arg}`);
		}
	}
	if (opts.approveAskId && opts.denyAskId) {
		throw new Error("Conflicting flags: --approve and --deny cannot be specified together.");
	}
	const actionCount =
		(opts.approveAskId ? 1 : 0) +
		(opts.denyAskId ? 1 : 0) +
		(opts.answerAskId ? 1 : 0) +
		(opts.prompt !== undefined ? 1 : 0) +
		(opts.status ? 1 : 0) +
		(opts.memoryList ? 1 : 0) +
		(opts.memoryDeleteKey ? 1 : 0) +
		(opts.scheduleList ? 1 : 0) +
		(opts.scheduleAdd ? 1 : 0) +
		(opts.schedulePauseId ? 1 : 0) +
		(opts.scheduleResumeId ? 1 : 0) +
		(opts.scheduleCancelId ? 1 : 0);
	if (actionCount > 1) {
		throw new Error(
			"Conflicting action flags: specify only one action flag per invocation (e.g. --prompt, --status, --schedules, --schedule-add/pause/resume/cancel, --memory-list/delete, --approve/deny/ask).",
		);
	}
	return opts;
}

function printHelp(): void {
	console.log(`Usage: node src/dev/secretary.ts [options]

Options:
  --db <path>              SQLite path (default: temp mini-buddy-secretary.sqlite)
  --session-id <id>        Secretary session id (default: secretary-main)
  --allow-dir <dir>        Grant read-only directory to Workers (repeatable; also enables calculate)
  --allow-write-dir <dir>  Grant separate writable directory for file_write/file_patch (refuses overwrite)
  --skill-dir <dir>        Register explicit host-trusted skill directory for skill_read (repeatable)
  --enable-web             Enable read-only public web_fetch and web_search for Workers
  --allow-domain <host>    Restrict web_fetch and web_search results to domain/subdomains (repeatable)
  --search-provider <id>   auto (default: keyless bing-rss; never auto-consumes BRAVE/TAVILY keys) | bing-rss | brave | tavily | none
  --search-api-key-env <n> Optional env var name for explicit --search-provider brave|tavily
  --enable-calculate       Enable restricted calculate tool for Workers
  --approve <askId>        User approval for a pending Worker write/patch request
  --deny <askId>           User denial for a pending Worker write/patch request
  --note <text>            Optional note for --approve/--deny
  --ask <askId> --text <t> Answer a pending Secretary question
  --provider <id>          Built-in provider id
  --model <id>             Model id
  --base-url <url>         Custom OpenAI-compatible gateway URL
  --api <mode>             openai-responses (default) | openai-completions
  --api-key-env <name>     Env var name holding API key (default: OPENAI_API_KEY)
  --no-api-key             Use a non-secret placeholder for keyless local gateways (e.g. 127.0.0.1)
  --max-concurrent <n>     Total max concurrent runs across Secretary and Workers (default: 3).
                           When n > 1, Workers are capped at n - 1 so 1 slot stays reserved for the main Secretary chat.
                           When n = 1, Secretary and Workers run serially with queueing (no deadlock).
  --max-auto-rounds <n>    Max consecutive notice-triggered Secretary runs (default: 6)
  --max-turns <n>          Max model turns per run (default: 12)
  --max-tool-calls <n>     Max tool calls per run (default: 24)
  --prompt <text>          Run a single natural-language turn, wait for workers/review, and exit
  --status                 Read-only inspection of persisted Secretary/Worker state (0 model calls)
  --no-memory              Disable personal memory injection and memory_* tools (preserves stored data)
  --memory-list            Read-only listing of active personal memories (0 model calls)
  --memory-delete <key>    Delete an active personal memory by key (0 model calls)
  --schedules              Read-only listing of schedules and recent delivery records (0 model calls, no lock)
  --schedule-add           Add a schedule (host action, 0 model calls; does not start timers)
    --schedule-action <m>  notify (default, zero-model reminder) | run (scheduled Worker execution)
    --schedule-name <t>    Title (required with --schedule-add)
    --schedule-message <t> Reminder display text (required with --schedule-add)
    --schedule-at <t>      Once target (ISO-8601 w/ offset, "YYYY-MM-DD HH:mm(:ss)?", or epoch ms)
    --schedule-after-ms <n> Once relative delay in ms (mutually exclusive with --schedule-at / --schedule-cron)
    --schedule-cron <expr> 5-field Vixie cron expression (min hour dom month dow)
    --schedule-tz <iana>   Optional IANA timezone (default: system local IANA)
  --schedule-pause <id>    Pause a reminder (0 model calls)
  --schedule-resume <id>   Resume a reminder (0 model calls)
  --schedule-cancel <id>   Cancel a reminder (preserves history, 0 model calls)
  --resume-pending         Explicitly resume pending runs and replay undelivered child events
  --help                   Show this help`);
}

function formatStatusSnapshot(runtime: Runtime, secretaryId: string): string {
	const sec = runtime.getSession(secretaryId);
	if (!sec) {
		return JSON.stringify({ secretarySessionId: secretaryId, exists: false }, null, 2);
	}
	const secRuns = runtime.listRuns(sec.id).map((r) => ({
		runId: r.id,
		status: r.status,
		inputKind: r.inputKind,
		sourceEventId: r.sourceEventId,
		turnsUsed: r.turnsUsed,
		toolCallsUsed: r.toolCallsUsed,
		...(r.errorSummary ? { errorSummary: r.errorSummary } : {}),
		...(r.resultText ? { resultText: r.resultText } : {}),
	}));
	const secPending = runtime.getPendingRequests(sec.id, false).map((p) => ({
		askId: p.id,
		runId: p.runId,
		kind: p.kind,
		prompt: p.prompt,
	}));
	const secSummary = runtime.getSessionSummary(sec.id);
	const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" }).map((w) => {
		const wSum = runtime.getSessionSummary(w.id);
		return {
			sessionId: w.id,
			title: w.title,
			originMessageId: w.originMessageId,
			...(wSum
				? {
						summary: {
							revision: wSum.revision,
							coveredUpToMessageId: wSum.coveredUpToMessageId,
							sourceModel: wSum.sourceModel,
						},
					}
				: {}),
			runs: runtime.listRuns(w.id).map((r) => ({
				runId: r.id,
				status: r.status,
				turnsUsed: r.turnsUsed,
				toolCallsUsed: r.toolCallsUsed,
				...(r.errorSummary ? { errorSummary: r.errorSummary } : {}),
				...(r.resultText ? { resultText: r.resultText } : {}),
			})),
			toolExecutions: runtime.getToolExecutions(w.id).map((t) => ({
				runId: t.runId,
				toolName: t.toolName,
				status: t.status,
				isError: t.isError,
			})),
			pendingRequests: runtime.getPendingRequests(w.id, false).map((p) => ({
				askId: p.id,
				runId: p.runId,
				kind: p.kind,
				prompt: p.prompt,
			})),
		};
	});
	return JSON.stringify(
		{
			secretary: {
				sessionId: sec.id,
				role: sec.role,
				...(secSummary
					? {
							summary: {
								revision: secSummary.revision,
								coveredUpToMessageId: secSummary.coveredUpToMessageId,
								sourceModel: secSummary.sourceModel,
							},
						}
					: {}),
				runs: secRuns,
				pendingRequests: secPending,
			},
			workers,
		},
		null,
		2,
	);
}

async function waitForSettled(
	runtime: Runtime,
	coordinator: SecretaryCoordinator,
	secretaryId: string,
	timeoutMs = 120_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let idleTicks = 0;
	while (Date.now() < deadline) {
		const delivery = coordinator.deliverPending(secretaryId);
		const secRuns = runtime.listRuns(secretaryId);
		const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
		const hasActive =
			secRuns.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready") ||
			workers.some((w) =>
				runtime.listRuns(w.id).some((r) => r.status === "running" || r.status === "queued" || r.status === "ready"),
			);
		const secWaiting = secRuns.some((r) => r.status === "waiting_input" || r.status === "waiting_approval");
		const workerActive = workers.some((w) =>
			runtime.listRuns(w.id).some((r) => r.status === "running" || r.status === "queued" || r.status === "ready"),
		);
		if (secWaiting && !workerActive) {
			return;
		}
		if (!hasActive && delivery.delivered.length === 0) {
			idleTicks++;
			if (idleTicks >= 3) return;
		} else {
			idleTicks = 0;
		}
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for secretary/workers to settle.`);
}

async function buildModel(opts: SecretaryCliOptions) {
	const env: Record<string, string | undefined> = { ...process.env };
	const providers = [];
	let provider = opts.provider;
	const modelId = opts.modelId;

	if (opts.baseUrl) {
		if (!modelId) {
			throw new Error("--model is required when using --base-url.");
		}
		let keyEnv = opts.apiKeyEnv;
		if (opts.noApiKey) {
			keyEnv = "__MINI_BUDDY_LOCAL_KEYLESS__";
			env[keyEnv] = "local-keyless-placeholder";
		}
		providers.push(
			createCustomOpenAIProvider({
				id: "custom",
				baseUrl: opts.baseUrl,
				modelId,
				api: opts.api,
				apiKeyEnv: keyEnv,
			}),
		);
		provider = "custom";
	}

	const models = createModelRegistry({ env, providers });
	const selected = await selectConfiguredModel(models, { provider, modelId });
	return { models, model: selected.model, authSource: selected.authSource };
}

export async function runSecretaryCli(argv: readonly string[]): Promise<void> {
	const opts = parseSecretaryArgs(argv);
	if (opts.help) {
		printHelp();
		return;
	}

	if (opts.status || opts.memoryList || opts.scheduleList) {
		const dummyModel = {
			id: "readonly",
			name: "readonly",
			api: opts.api,
			provider: "readonly",
			baseUrl: "",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const { runtime } = openRuntime({ dbPath: opts.dbPath, readOnly: true, defaultModel: dummyModel });
		try {
			if (opts.memoryList) {
				const memStore = new MemoryStore(runtime.getDatabase(), { readOnly: true });
				console.log(JSON.stringify({ memories: memStore.listActive() }, null, 2));
			} else if (opts.scheduleList) {
				const sched = new Scheduler(runtime.getDatabase(), { readOnly: true });
				console.log(
					JSON.stringify(
						{
							defaultTimezone: sched.getDefaultTimezone(),
							schedules: sched.list(opts.sessionId, {
								includeCancelled: true,
								includeCompleted: true,
								includeRuns: true,
							}),
						},
						null,
						2,
					),
				);
			} else {
				console.log(formatStatusSnapshot(runtime, opts.sessionId));
			}
		} finally {
			await runtime.close();
		}
		return;
	}

	if (opts.scheduleAdd || opts.schedulePauseId || opts.scheduleResumeId || opts.scheduleCancelId) {
		const dummyModel = {
			id: "local",
			name: "local",
			api: opts.api,
			provider: "local",
			baseUrl: "",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const { runtime } = openRuntime({ dbPath: opts.dbPath, defaultModel: dummyModel });
		try {
			const sched = new Scheduler(runtime.getDatabase());
			const hostAuth = { allowed: true as const, source: "host" as const };
			let res: ReturnType<Scheduler["create"]>;
			if (opts.scheduleAdd) {
				if (!opts.scheduleName || !opts.scheduleMessage) {
					console.error("Missing --schedule-name or --schedule-message for --schedule-add.");
					process.exitCode = 1;
					return;
				}
				const isCron = opts.scheduleCron !== undefined;
				res = sched.create(
					opts.sessionId,
					{
						name: opts.scheduleName,
						message: opts.scheduleMessage,
						kind: isCron ? "cron" : "once",
						action: opts.scheduleAction ?? "notify",
						...(isCron ? { cron: opts.scheduleCron } : {}),
						...(opts.scheduleAt !== undefined ? { at: opts.scheduleAt } : {}),
						...(opts.scheduleAfterMs !== undefined ? { afterMs: opts.scheduleAfterMs } : {}),
						...(opts.scheduleTz !== undefined ? { timezone: opts.scheduleTz } : {}),
					},
					hostAuth,
				);
			} else if (opts.schedulePauseId) {
				res = sched.update(opts.sessionId, { id: opts.schedulePauseId, enabled: false }, hostAuth);
			} else if (opts.scheduleResumeId) {
				res = sched.update(opts.sessionId, { id: opts.scheduleResumeId, enabled: true }, hostAuth);
			} else {
				res = sched.cancel(opts.sessionId, opts.scheduleCancelId!, hostAuth);
			}
			console.log(JSON.stringify(res, null, 2));
			if (!res.ok) process.exitCode = 1;
		} finally {
			await runtime.close();
		}
		return;
	}

	if (opts.memoryDeleteKey) {
		const dummyModel = {
			id: "local",
			name: "local",
			api: opts.api,
			provider: "local",
			baseUrl: "",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const { runtime } = openRuntime({ dbPath: opts.dbPath, defaultModel: dummyModel });
		try {
			const memStore = new MemoryStore(runtime.getDatabase(), {
				redactText: (t, max) => runtime.getRedactor().text(t, max),
			});
			const res = deletePersonalMemory(runtime, memStore, opts.memoryDeleteKey);
			console.log(JSON.stringify(res, null, 2));
			if (!res.ok) process.exitCode = 1;
		} finally {
			await runtime.close();
		}
		return;
	}

	let modelBundle: Awaited<ReturnType<typeof buildModel>>;
	try {
		modelBundle = await buildModel(opts);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		console.error(msg.includes("credential") ? msg : `${msg}\n${formatMissingConfigHint(opts.provider)}`);
		process.exitCode = 1;
		return;
	}

	const maxChildConcurrentRuns = resolveChildConcurrencyCap(opts.maxConcurrentRuns);
	const { runtime, recovery } = openRuntime({
		dbPath: opts.dbPath,
		models: modelBundle.models,
		defaultModel: modelBundle.model,
		defaultAuthSource: modelBundle.authSource,
		defaultLimits: { maxTurns: opts.maxTurns, maxToolCalls: opts.maxToolCalls },
		maxConcurrentRuns: opts.maxConcurrentRuns,
		maxChildConcurrentRuns,
	});

	const allReadRoots = [...opts.allowDirs, ...opts.allowWriteDirs];
	const skillCatalog = opts.skillDirs.length > 0 ? await loadTrustedSkillCatalog(opts.skillDirs) : [];
	const searchProvider = opts.enableWeb
		? resolveWebSearchProvider(opts.searchProvider, { apiKeyEnv: opts.searchApiKeyEnv })
		: undefined;
	const createWorkerBinding = (): SessionExecutionBinding => {
		const tools = [];
		if (allReadRoots.length > 0) {
			tools.push(createFileListTool({ readRoots: opts.allowDirs, writeRoots: opts.allowWriteDirs }));
			tools.push(createFileReadTool({ allowedRoots: allReadRoots }));
		}
		if (opts.allowWriteDirs.length > 0) {
			tools.push({
				tool: createFileWriteTool({ allowedWriteRoots: opts.allowWriteDirs }),
				replay: "never" as const,
				requiresApproval: true,
				describeApproval: describeFileWriteApproval,
			});
			tools.push({
				tool: createFilePatchTool({ allowedWriteRoots: opts.allowWriteDirs }),
				replay: "never" as const,
				requiresApproval: true,
				describeApproval: createFilePatchApprovalDescriber(opts.allowWriteDirs),
				getResourceVersion: createFilePatchVersionGetter(opts.allowWriteDirs),
			});
		}
		if (opts.enableCalculate) {
			tools.push(createCalculateTool());
		}
		if (opts.enableWeb) {
			tools.push(createWebFetchTool({ enabled: true, allowedDomains: opts.allowDomains }));
			if (searchProvider) {
				tools.push(
					createWebSearchTool({ enabled: true, allowedDomains: opts.allowDomains, provider: searchProvider }),
				);
			}
		}
		if (skillCatalog.length > 0) {
			tools.push(createSkillReadTool(skillCatalog));
		}
		return {
			tools,
			model: modelBundle.model,
			authSource: modelBundle.authSource,
			limits: { maxTurns: opts.maxTurns, maxToolCalls: opts.maxToolCalls },
		};
	};

	const memoryStore = new MemoryStore(runtime.getDatabase(), {
		readOnly: opts.disableMemory,
		redactText: (t, max) => runtime.getRedactor().text(t, max),
	});
	const scheduler = new Scheduler(runtime.getDatabase(), {
		onNotify: (event) => {
			console.log(`\n${formatNotificationLine(event)}\n`);
			return true;
		},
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
				isChild: r.sessionId !== opts.sessionId,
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

	const coordinator = new SecretaryCoordinator({
		runtime,
		capabilities: {
			hasFileList: allReadRoots.length > 0,
			hasFileRead: allReadRoots.length > 0,
			hasFileWrite: opts.allowWriteDirs.length > 0,
			hasFilePatch: opts.allowWriteDirs.length > 0,
			hasCalculate: opts.enableCalculate,
			hasWebSearch: opts.enableWeb && searchProvider !== undefined,
			hasWebFetch: opts.enableWeb,
			searchProviderId: searchProvider?.id,
			allowedDomains: opts.allowDomains,
			allowedRootLabels: opts.allowDirs.map((d) => path.basename(d)),
			writableRootLabels: opts.allowWriteDirs.map((d) => path.basename(d)),
			availableSkills: skillCatalog.map((s) => ({ name: s.name, description: s.description })),
			schedulerEnabled: true,
		},
		createWorkerBinding,
		secretaryBinding: {
			model: modelBundle.model,
			authSource: modelBundle.authSource,
			limits: { maxTurns: opts.maxTurns, maxToolCalls: opts.maxToolCalls },
		},
		memory: { store: memoryStore, enabled: !opts.disableMemory },
		scheduler,
		maxAutoRounds: opts.maxAutoRounds,
		onDelivery: (summary) => {
			for (const d of summary.suppressedLimit) {
				console.error(
					`[secretary] auto-round limit (${d.maxAutoRounds}) reached; paused notice for ${d.childSessionId}/${d.childRunId}.`,
				);
			}
		},
	});

	const secretary = coordinator.ensureSecretarySession({ id: opts.sessionId });
	const unsub = runtime.subscribe((ev) => {
		if (ev.type === "run.completed" && ev.sessionId === secretary.id) {
			const run = ev.runId ? runtime.getRun(secretary.id, ev.runId) : undefined;
			// Suppress routine scheduled-run prose so quiet checks never leak intermediate chatter.
			// Explicit user-visible reports go through scheduler.onNotify via schedule_report(outcome="notify").
			if (run?.triggerChainId !== undefined) {
				queueMicrotask(() => {
					if (scheduler.isRunning()) scheduler.reconcileActiveRuns();
				});
				return;
			}
			if (run?.resultText) {
				console.log(`\n[secretary] ${run.resultText}\n`);
			}
		} else if (ev.type === "run.failed" && ev.sessionId === secretary.id) {
			const run = ev.runId ? runtime.getRun(secretary.id, ev.runId) : undefined;
			console.error(
				`\n[secretary:failed] ${run?.errorSummary ?? String(ev.payload.errorSummary ?? "Run failed.")}\n`,
			);
			if (run?.resultText) {
				console.error(`[secretary:truncated_partial] ${run.resultText}\n`);
			}
			if (run?.triggerChainId !== undefined) {
				queueMicrotask(() => {
					if (scheduler.isRunning()) scheduler.reconcileActiveRuns();
				});
			}
		} else if (ev.type === "run.cancelled" && ev.sessionId === secretary.id) {
			const run = ev.runId ? runtime.getRun(secretary.id, ev.runId) : undefined;
			if (run?.triggerChainId !== undefined) {
				queueMicrotask(() => {
					if (scheduler.isRunning()) scheduler.reconcileActiveRuns();
				});
			}
		} else if (ev.type === "run.waiting_input" && ev.sessionId === secretary.id) {
			console.log(`\n[secretary:ask ${String(ev.payload.askId ?? "")}] ${String(ev.payload.prompt ?? "")}\n`);
		} else if (ev.type === "run.waiting_approval" && ev.sessionId !== secretary.id) {
			const askId = String(ev.payload.askId ?? "");
			const req = runtime.getPendingRequests(ev.sessionId, false).find((p) => p.id === askId);
			console.log(
				`\n[worker:approval ${ev.sessionId} run=${ev.runId ?? ""} askId=${askId} tool=${String(ev.payload.toolName ?? "")}]\n${req?.prompt ?? ""}\n`,
			);
		} else if (
			(ev.type === "run.started" ||
				ev.type === "run.completed" ||
				ev.type === "run.failed" ||
				ev.type === "run.cancelled" ||
				ev.type === "run.waiting_input") &&
			ev.sessionId !== secretary.id
		) {
			const childRun = ev.runId ? runtime.getRun(ev.sessionId, ev.runId) : undefined;
			if (childRun?.triggerChainId !== undefined && ev.type !== "run.failed" && ev.type !== "run.waiting_input") {
				return;
			}
			console.error(`[worker ${ev.sessionId}] ${ev.type}${ev.runId ? ` (${ev.runId})` : ""}`);
		}
	});

	coordinator.start();

	try {
		const resolveOwnedApproval = (askId: string, approved: boolean, note?: string) => {
			const workers = runtime.listSessions({ parentSessionId: secretary.id, role: "worker" });
			for (const w of workers) {
				const pending = runtime
					.getPendingRequests(w.id, false)
					.find((p) => p.id === askId && p.kind === "approval");
				if (pending) {
					return runtime.decideApproval(w.id, askId, { approved, note });
				}
			}
			return undefined;
		};

		if (Boolean(opts.approveAskId) === Boolean(opts.denyAskId) && (opts.approveAskId || opts.denyAskId)) {
			console.error("Conflicting flags: --approve and --deny cannot be specified together.");
			process.exitCode = 1;
			return;
		}
		if (opts.approveAskId || opts.denyAskId) {
			const askId = (opts.approveAskId ?? opts.denyAskId)!;
			const approved = Boolean(opts.approveAskId);
			const res = resolveOwnedApproval(askId, approved, opts.decisionNote);
			if (!res) {
				console.error(`Pending approval "${askId}" not found among owned Workers.`);
				process.exitCode = 1;
				return;
			}
			console.error(`[approval] ${JSON.stringify(res)}`);
			if (!res.ok) {
				process.exitCode = 1;
				return;
			}
			await waitForSettled(runtime, coordinator, secretary.id);
			return;
		}

		if (opts.answerAskId) {
			if (!opts.answerText?.trim()) {
				console.error("Missing --text <answer> for --ask.");
				process.exitCode = 1;
				return;
			}
			const res = runtime.answer(secretary.id, opts.answerAskId, opts.answerText);
			console.error(`[answer] ${JSON.stringify(res)}`);
			if (!res.ok) {
				process.exitCode = 1;
				return;
			}
			await waitForSettled(runtime, coordinator, secretary.id);
			return;
		}

		if (opts.resumePending) {
			console.error(`[runtime] recovery=${JSON.stringify(recovery)}`);
			runtime.startPending();
			coordinator.deliverPending(secretary.id);
			await waitForSettled(runtime, coordinator, secretary.id);
		}

		if (opts.prompt !== undefined) {
			const pendingSec = runtime.getPendingRequests(secretary.id, false);
			if (pendingSec.length > 0) {
				const first = pendingSec[0];
				console.error(
					`[secretary] currently waiting (${first.kind}) askId=${first.id}: ${first.prompt}\nResolve the pending request before submitting a new --prompt.`,
				);
				process.exitCode = 1;
				return;
			}
			coordinator.sendUserMessage(secretary.id, opts.prompt);
			await waitForSettled(runtime, coordinator, secretary.id);
			const latest = runtime.getLatestRun(secretary.id);
			if (latest?.status === "failed") {
				process.exitCode = 1;
			}
			return;
		}

		if (opts.resumePending) {
			return;
		}

		const slotSummary =
			maxChildConcurrentRuns !== undefined
				? `maxConcurrent=${opts.maxConcurrentRuns}, maxWorkers=${maxChildConcurrentRuns}, reservedMain=1`
				: "maxConcurrent=1 (serial)";
		// Only start live reminder timers in explicit interactive running mode.
		scheduler.start();
		console.log(
			`mini-buddy secretary ready (session=${secretary.id}, model=${modelBundle.model.provider}/${modelBundle.model.id}, memory=${opts.disableMemory ? "off" : "on"}, tz=${scheduler.getDefaultTimezone()}, ${slotSummary})`,
		);
		console.log(
			"Commands: /workers, /status, /memory, /memory-delete <key>, /schedules [all], /schedule-pause <id>, /schedule-resume <id>, /schedule-cancel <id>, /answer <askId> <text>, /approve <askId> [note], /deny <askId> [note], /stop [sessionId] <runId>, /exit",
		);

		const rl = readline.createInterface({
			input: process.stdin,
			output: process.stdout,
			terminal: process.stdin.isTTY,
		});
		for await (const rawLine of rl) {
			const line = rawLine.trim();
			if (!line) continue;
			if (line === "/exit" || line === "/quit") break;
			if (line === "/status") {
				console.log(formatStatusSnapshot(runtime, secretary.id));
				continue;
			}
			if (line === "/memory") {
				console.log(JSON.stringify({ enabled: !opts.disableMemory, memories: memoryStore.listActive() }, null, 2));
				continue;
			}
			if (line === "/schedules" || line === "/schedules all") {
				const includeAll = line === "/schedules all";
				console.log(
					JSON.stringify(
						{
							defaultTimezone: scheduler.getDefaultTimezone(),
							schedules: scheduler.list(secretary.id, {
								includeCancelled: includeAll,
								includeCompleted: includeAll,
								includeRuns: true,
							}),
						},
						null,
						2,
					),
				);
				continue;
			}
			if (line.startsWith("/schedule-pause ") || line.startsWith("/schedule-resume ")) {
				const isPause = line.startsWith("/schedule-pause ");
				const id = line.slice((isPause ? "/schedule-pause " : "/schedule-resume ").length).trim();
				if (!id) {
					console.error(`Usage: ${isPause ? "/schedule-pause" : "/schedule-resume"} <id>`);
					continue;
				}
				console.log(
					JSON.stringify(
						scheduler.update(secretary.id, { id, enabled: !isPause }, { allowed: true, source: "host" }),
					),
				);
				continue;
			}
			if (line.startsWith("/schedule-cancel ")) {
				const id = line.slice("/schedule-cancel ".length).trim();
				if (!id) {
					console.error("Usage: /schedule-cancel <id>");
					continue;
				}
				console.log(JSON.stringify(scheduler.cancel(secretary.id, id, { allowed: true, source: "host" })));
				continue;
			}
			if (line.startsWith("/memory-delete ")) {
				const key = line.slice("/memory-delete ".length).trim();
				if (!key) {
					console.error("Usage: /memory-delete <key>");
					continue;
				}
				if (opts.disableMemory) {
					console.log(
						JSON.stringify({
							ok: false,
							code: "MEMORY_DISABLED",
							error: "Personal memory is disabled (--no-memory); use --memory-delete <key> to delete directly.",
						}),
					);
					continue;
				}
				console.log(JSON.stringify(deletePersonalMemory(runtime, memoryStore, key, secretary.id)));
				continue;
			}
			if (line === "/workers") {
				const secretaryPending = runtime.getPendingRequests(secretary.id, false).map((p) => ({
					askId: p.id,
					kind: p.kind,
					runId: p.runId,
					prompt: p.prompt,
				}));
				const workers = runtime.listSessions({ parentSessionId: secretary.id, role: "worker" }).map((w) => {
					const allRuns = runtime.listRuns(w.id);
					const latest = runtime.getLatestRun(w.id);
					const activeRun = allRuns.find(
						(r) =>
							r.status === "running" ||
							r.status === "waiting_input" ||
							r.status === "waiting_approval" ||
							r.status === "ready",
					);
					return {
						sessionId: w.id,
						title: w.title,
						originMessageId: w.originMessageId,
						...(activeRun && activeRun.id !== latest?.id
							? { activeRun: { runId: activeRun.id, status: activeRun.status } }
							: {}),
						latestRun: latest ? { runId: latest.id, status: latest.status } : undefined,
						pending: runtime.getPendingRequests(w.id, false).map((p) => ({
							askId: p.id,
							kind: p.kind,
							runId: p.runId,
							toolName: p.toolName,
							prompt: p.prompt,
						})),
					};
				});
				console.log(JSON.stringify({ secretaryPending, workers }, null, 2));
				continue;
			}
			if (line.startsWith("/answer ")) {
				const rest = line.slice("/answer ".length).trim();
				const space = rest.indexOf(" ");
				if (space <= 0) {
					console.error("Usage: /answer <askId> <text>");
					continue;
				}
				const askId = rest.slice(0, space);
				const text = rest.slice(space + 1).trim();
				const res = runtime.answer(secretary.id, askId, text);
				console.log(JSON.stringify(res));
				continue;
			}
			if (line.startsWith("/approve ") || line.startsWith("/deny ")) {
				const isApprove = line.startsWith("/approve ");
				const rest = line.slice(isApprove ? "/approve ".length : "/deny ".length).trim();
				const space = rest.indexOf(" ");
				const askId = space > 0 ? rest.slice(0, space) : rest;
				const note = space > 0 ? rest.slice(space + 1).trim() : undefined;
				const res = resolveOwnedApproval(askId, isApprove, note);
				console.log(
					JSON.stringify(res ?? { ok: false, reason: "Pending approval not found among owned Workers." }),
				);
				continue;
			}
			if (line.startsWith("/stop ")) {
				const parts = line.slice("/stop ".length).trim().split(/\s+/);
				if (parts.length === 2) {
					const [targetSessionId, runId] = parts;
					const owned = runtime
						.listSessions({ parentSessionId: secretary.id, role: "worker" })
						.some((w) => w.id === targetSessionId);
					if (!owned && targetSessionId !== secretary.id) {
						console.log(JSON.stringify({ ok: false, reason: "Target session is not owned by this secretary." }));
						continue;
					}
					console.log(JSON.stringify(runtime.stopRun(targetSessionId, runId)));
					continue;
				}
				const runId = parts[0];
				console.log(JSON.stringify(runtime.stopRun(secretary.id, runId)));
				continue;
			}
			const sub = coordinator.sendUserMessage(secretary.id, line);
			console.error(`[secretary] accepted run=${sub.runId} status=${sub.status}`);
		}
		rl.close();
	} finally {
		scheduler.stop();
		coordinator.stop();
		unsub();
		await runtime.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	runSecretaryCli(process.argv.slice(2)).catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
