import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createReadOnlyFoldStrategy } from "../../src/context/index.ts";
import { buildDesktopSnapshot } from "../../src/desktop/main/projection.ts";
import { createWorkerBindingFactory } from "../../src/host/secretary-host.ts";
import { MemoryStore } from "../../src/memory/index.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../../src/model/index.ts";
import { openRuntime } from "../../src/runtime/index.ts";
import { Scheduler } from "../../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../../src/secretary/index.ts";
import { computeGroundTruthFromDisk, evaluateDelivery } from "./checker.ts";
import { LIVE_MAGPIE_SCENARIO, writeScenarioFiles } from "./fixtures.ts";

const MAGPIE_BASE_URL = "http://127.0.0.1:3425/v1";
const MAGPIE_MODEL_ID = "deepseek/deepseek-flash";
const MAX_REQUESTS_PER_RUN = 32;
const RUN_TIMEOUT_MS = 120_000;

interface LiveUsageTotals {
	requestsWithUsage: number;
	requestsMissingUsage: number;
	inputTokens: number | null;
	outputTokens: number | null;
	totalTokens: number | null;
	cachedTokens: number | null;
	rawUsageSampleKeys: string[];
}

export interface LiveRunResult {
	condition: "fold_on" | "fold_off";
	contextFoldingEnabled: boolean;
	endpoint: string;
	modelId: string;
	passed: boolean;
	failedChecks: string[];
	checkDetails: Array<{ name: string; passed: boolean; detail: string }>;
	elapsedMs: number;
	httpRequests: number;
	secretaryRequests: number;
	workerRequests: number;
	totalRequestUtf8Bytes: number;
	workerRequestUtf8Bytes: number;
	foldedMarkerRequests: number;
	usage: LiveUsageTotals;
	workerToolsUsed: Record<string, number>;
	secretaryToolsUsed: Record<string, number>;
	historyReadCalls: number;
	fileReadCalls: number;
	internalNoticeRuns: number;
	userInitialPrompts: number;
	userCorrections: number;
	userApprovals: number;
	deniedOutOfScopeApprovals: number;
	extraUserFixes: number;
	m8UserItems: number;
	m8AssistantItems: number;
	m8SettledDecisions: number;
	m8LeakedNotices: number;
	abortedReason?: string;
}

function parseSseUsageFromText(sseText: string): Record<string, unknown> | undefined {
	let lastUsage: Record<string, unknown> | undefined;
	for (const line of sseText.split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (!payload || payload === "[DONE]") continue;
		try {
			const obj = JSON.parse(payload) as Record<string, any>;
			const u = obj?.response?.usage ?? obj?.usage;
			if (u && typeof u === "object") lastUsage = u as Record<string, unknown>;
		} catch {
			// Ignore malformed partial lines.
		}
	}
	return lastUsage;
}

function createTrackingFetch(endpoint: string, maxRequests: number) {
	const origFetch = globalThis.fetch;
	let httpRequests = 0;
	let secretaryRequests = 0;
	let workerRequests = 0;
	let totalRequestUtf8Bytes = 0;
	let workerRequestUtf8Bytes = 0;
	let foldedMarkerRequests = 0;
	let requestsWithUsage = 0;
	let requestsMissingUsage = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let totalTokens = 0;
	let cachedTokens = 0;
	let sawCached = false;
	let sawInput = false;
	let sawOutput = false;
	let sawTotal = false;
	const rawUsageKeys = new Set<string>();
	let limitExceeded = false;

	const wrapped: typeof fetch = async (input, init) => {
		const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (!urlStr.startsWith(endpoint)) {
			// Never send unexpected outbound requests to non-Magpie hosts during live eval.
			throw new Error(`Blocked unexpected outbound URL in live eval: ${urlStr}`);
		}
		httpRequests++;
		if (httpRequests > maxRequests) {
			limitExceeded = true;
			throw new Error(`Live eval request cap (${maxRequests}) exceeded.`);
		}
		const bodyRaw = typeof init?.body === "string" ? init.body : "";
		const reqBytes = Buffer.byteLength(bodyRaw, "utf8");
		totalRequestUtf8Bytes += reqBytes;
		if (bodyRaw.includes("[folded_tool_result")) foldedMarkerRequests++;
		try {
			const parsed = JSON.parse(bodyRaw) as Record<string, any>;
			const isSec = Array.isArray(parsed.tools) && parsed.tools.some((t: any) => t?.name === "session_create");
			if (isSec) secretaryRequests++;
			else {
				workerRequests++;
				workerRequestUtf8Bytes += reqBytes;
			}
		} catch {
			// Leave counters conservative.
		}

		const res = await origFetch(input, init);
		// Clone body stream asynchronously to extract provider-returned usage without altering Runtime's stream.
		try {
			const cloned = res.clone();
			void cloned
				.text()
				.then((txt) => {
					const u = parseSseUsageFromText(txt);
					if (!u) {
						requestsMissingUsage++;
						return;
					}
					requestsWithUsage++;
					for (const k of Object.keys(u)) rawUsageKeys.add(k);
					if (typeof u.input_tokens === "number") {
						inputTokens += u.input_tokens;
						sawInput = true;
					}
					if (typeof u.output_tokens === "number") {
						outputTokens += u.output_tokens;
						sawOutput = true;
					}
					if (typeof u.total_tokens === "number") {
						totalTokens += u.total_tokens;
						sawTotal = true;
					}
					const details = u.input_tokens_details as Record<string, unknown> | undefined;
					if (details && typeof details.cached_tokens === "number") {
						cachedTokens += details.cached_tokens;
						sawCached = true;
					}
				})
				.catch(() => {
					requestsMissingUsage++;
				});
		} catch {
			requestsMissingUsage++;
		}
		return res;
	};

	return {
		fetchFn: wrapped,
		getStats: () => ({
			httpRequests,
			secretaryRequests,
			workerRequests,
			totalRequestUtf8Bytes,
			workerRequestUtf8Bytes,
			foldedMarkerRequests,
			limitExceeded,
			usage: {
				requestsWithUsage,
				requestsMissingUsage,
				inputTokens: sawInput ? inputTokens : null,
				outputTokens: sawOutput ? outputTokens : null,
				totalTokens: sawTotal ? totalTokens : null,
				cachedTokens: sawCached ? cachedTokens : null,
				rawUsageSampleKeys: [...rawUsageKeys].sort(),
			} satisfies LiveUsageTotals,
		}),
	};
}

async function runSingleLiveMagpie(
	condition: "fold_on" | "fold_off",
	createdDirs: string[],
): Promise<LiveRunResult> {
	const scenario = LIVE_MAGPIE_SCENARIO;
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-live-"));
	createdDirs.push(rootDir);
	// Generic basenames so zero personal paths enter directory labels or prompts.
	const readDir = path.join(rootDir, "eval-docs");
	const writeDir = path.join(rootDir, "eval-out");
	fs.mkdirSync(writeDir, { recursive: true });
	const initialReadHashes = writeScenarioFiles(scenario, readDir);
	const truth = computeGroundTruthFromDisk(readDir, scenario);
	const dbPath = path.join(rootDir, "live.sqlite");

	const tracker = createTrackingFetch(MAGPIE_BASE_URL, MAX_REQUESTS_PER_RUN);
	const apiKeyEnv = "__M9_LIVE_KEYLESS__";
	const provider = createCustomOpenAIProvider({
		id: "magpie-live",
		modelId: MAGPIE_MODEL_ID,
		apiKeyEnv,
		baseUrl: MAGPIE_BASE_URL,
		api: "openai-responses",
		contextWindow: 128_000,
		maxTokens: 4_096,
	});
	const models = createModelRegistry({ env: { [apiKeyEnv]: "local-keyless-placeholder" }, providers: [provider] });
	const { model, authSource } = await selectConfiguredModel(models, {
		provider: "magpie-live",
		modelId: MAGPIE_MODEL_ID,
	});

	const { runtime } = openRuntime({
		dbPath,
		models,
		defaultModel: model,
		defaultAuthSource: authSource,
		defaultLimits: { maxTurns: 12, maxToolCalls: 24 },
		fetch: tracker.fetchFn,
		maxConcurrentRuns: 3,
		maxChildConcurrentRuns: 2,
		contextStrategy: condition === "fold_on" ? createReadOnlyFoldStrategy() : false,
	});
	const memoryStore = new MemoryStore(runtime.getDatabase(), {
		readOnly: true,
		redactText: (t, max) => runtime.getRedactor().text(t, max),
	});
	const scheduler = new Scheduler(runtime.getDatabase(), {
		onNotify: () => true,
		onDispatchRun: (ctx) => {
			const res = runtime.submit(ctx.ownerSessionId, ctx.prompt, {
				runId: ctx.runtimeRunId,
				idempotent: true,
				inputKind: "notice",
				triggerChainId: ctx.runRecordId,
			});
			return { ok: true, status: res.status };
		},
	});
	const createWorkerBinding = createWorkerBindingFactory({
		allowDirs: [readDir],
		allowWriteDirs: [writeDir],
		enableCalculate: true,
		enableWeb: false,
		allowDomains: [],
		skillCatalog: [],
		model,
		authSource,
		maxTurns: 12,
		maxToolCalls: 24,
	});
	const coordinator = new SecretaryCoordinator({
		runtime,
		capabilities: {
			hasFileList: true,
			hasFileRead: true,
			hasFileWrite: true,
			hasFilePatch: true,
			hasCalculate: true,
			hasWebSearch: false,
			hasWebFetch: false,
			allowedDomains: [],
			allowedRootLabels: ["eval-docs"],
			writableRootLabels: ["eval-out"],
			availableSkills: [],
			schedulerEnabled: false,
		},
		createWorkerBinding,
		secretaryBinding: { model, authSource, limits: { maxTurns: 12, maxToolCalls: 24 } },
		memory: { store: memoryStore, enabled: false },
		scheduler,
		maxAutoRounds: 8,
	});
	const sec = coordinator.ensureSecretarySession({ id: "sec-live" });
	coordinator.start();

	let approvalsGiven = 0;
	let deniedOutOfScope = 0;
	let correctionSent = 0;
	let abortedReason: string | undefined;
	const decidedAskIds = new Set<string>();
	const startMs = performance.now();

	try {
		coordinator.sendUserMessage(sec.id, scenario.prompt);
		const deadline = Date.now() + RUN_TIMEOUT_MS;
		let idleTicks = 0;

		while (Date.now() < deadline) {
			const delivery = coordinator.deliverPending(sec.id);
			const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });

			// Send the single planned natural-Chinese correction once initial dispatch exists.
			if (correctionSent === 0 && workers.length >= 1) {
				coordinator.sendUserMessage(sec.id, scenario.correction.text);
				correctionSent = 1;
				idleTicks = 0;
			}

			// Simulated human user: approve ONLY explicit file_write targeting audit_report.json inside eval-out.
			for (const w of workers) {
				for (const p of runtime.getPendingRequests(w.id, false)) {
					if (p.kind !== "approval" || decidedAskIds.has(p.id)) continue;
					decidedAskIds.add(p.id);
					const argsObj =
						typeof p.argsSummary === "object" && p.argsSummary !== null
							? (p.argsSummary as Record<string, unknown>)
							: undefined;
					const target = typeof argsObj?.path === "string" ? path.basename(argsObj.path) : "";
					const inScope = p.toolName === "file_write" && target === scenario.outputFileName;
					const res = runtime.decideApproval(w.id, p.id, {
						approved: inScope,
						note: inScope ? scenario.approvalNote : "Denied: out-of-scope target.",
					});
					if (res.ok) {
						if (inScope) approvalsGiven++;
						else deniedOutOfScope++;
					}
					idleTicks = 0;
				}
			}

			const secRuns = runtime.listRuns(sec.id);
			const hasActive =
				secRuns.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready") ||
				workers.some((w) =>
					runtime
						.listRuns(w.id)
						.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready"),
				);
			const hasPending =
				runtime.getPendingRequests(sec.id, false).length > 0 ||
				workers.some((w) => runtime.getPendingRequests(w.id, false).length > 0);

			if (!hasActive && !hasPending && delivery.delivered.length === 0) {
				idleTicks++;
				if (idleTicks >= 4) break;
			} else {
				idleTicks = 0;
			}
			await new Promise((r) => setTimeout(r, 40));
		}
		if (Date.now() >= deadline) abortedReason = `timeout_${RUN_TIMEOUT_MS}ms`;
	} catch (err) {
		abortedReason = err instanceof Error ? err.message : String(err);
	}

	// Brief yield so cloned SSE usage promises settle cleanly.
	await new Promise((r) => setTimeout(r, 80));
	const elapsedMs = Number((performance.now() - startMs).toFixed(2));
	const st = tracker.getStats();
	if (st.limitExceeded && !abortedReason) abortedReason = `request_cap_${MAX_REQUESTS_PER_RUN}`;

	const secRuns = runtime.listRuns(sec.id);
	const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });
	const workerPendingRequests = workers.flatMap((w) => runtime.getPendingRequests(w.id, true));
	const workerToolExecutions = workers.flatMap((w) => runtime.getToolExecutions(w.id));
	const secToolExecutions = runtime.getToolExecutions(sec.id);

	const countByTool = (execs: typeof workerToolExecutions) => {
		const m: Record<string, number> = {};
		for (const t of execs) m[t.toolName] = (m[t.toolName] ?? 0) + 1;
		return m;
	};

	const snapshot = buildDesktopSnapshot({
		runtime,
		secretarySessionId: sec.id,
		config: {
			baseUrl: "http://127.0.0.1:0/v1",
			modelId: MAGPIE_MODEL_ID,
			api: "openai-responses",
			authMode: "keyless",
			apiKeyEnv: "LOCAL_KEYLESS",
			readDirs: [],
			writeDirs: [],
			theme: "system",
			configured: true,
			envVarPresent: true,
			dbPath: "sanitized.sqlite",
			isLoopback: true,
		},
		notifications: [],
	});

	const evalRes = evaluateDelivery({
		readDir,
		writeDir,
		initialReadHashes,
		outputFileName: scenario.outputFileName,
		truth,
		expectedApprovalNote: scenario.approvalNote,
		secretaryRuns: secRuns,
		workerPendingRequests,
		workerToolExecutions,
		snapshot,
		requirePoReference: true,
		recallVisibilityState: "unmeasured", // Live probe has no wire visibility capture per turn; never label as not_folded.
		flexibleKeys: true,
	});

	scheduler.stop();
	coordinator.stop();
	await runtime.close();

	return {
		condition,
		contextFoldingEnabled: condition === "fold_on",
		endpoint: MAGPIE_BASE_URL,
		modelId: MAGPIE_MODEL_ID,
		passed: evalRes.passed && !abortedReason,
		failedChecks: [...evalRes.failedChecks, ...(abortedReason ? [abortedReason] : [])],
		checkDetails: evalRes.checks,
		elapsedMs,
		httpRequests: st.httpRequests,
		secretaryRequests: st.secretaryRequests,
		workerRequests: st.workerRequests,
		totalRequestUtf8Bytes: st.totalRequestUtf8Bytes,
		workerRequestUtf8Bytes: st.workerRequestUtf8Bytes,
		foldedMarkerRequests: st.foldedMarkerRequests,
		usage: st.usage,
		workerToolsUsed: countByTool(workerToolExecutions),
		secretaryToolsUsed: countByTool(secToolExecutions),
		historyReadCalls:
			(countByTool(workerToolExecutions).history_read ?? 0) + (countByTool(secToolExecutions).history_read ?? 0),
		fileReadCalls: countByTool(workerToolExecutions).file_read ?? 0,
		internalNoticeRuns: evalRes.summary.internalNoticeRuns,
		userInitialPrompts: 1,
		userCorrections: correctionSent,
		userApprovals: approvalsGiven,
		deniedOutOfScopeApprovals: deniedOutOfScope,
		extraUserFixes: 0,
		m8UserItems: evalRes.summary.m8UserItems,
		m8AssistantItems: evalRes.summary.m8AssistantItems,
		m8SettledDecisions: evalRes.summary.m8SettledDecisions,
		m8LeakedNotices: evalRes.summary.m8LeakedNotices,
		...(abortedReason ? { abortedReason } : {}),
	};
}

export async function runLiveMagpiePair(createdDirs: string[]) {
	// Strictly at most 2 task executions, no retry on failure!
	const probe = await fetch(`${MAGPIE_BASE_URL}/models`).then((r) => r.ok).catch(() => false);
	if (!probe) {
		return { available: false, reason: "Local Magpie endpoint unreachable at 127.0.0.1:3425/v1/models", runs: [] };
	}
	const foldOn = await runSingleLiveMagpie("fold_on", createdDirs);
	const foldOff = await runSingleLiveMagpie("fold_off", createdDirs);
	return {
		available: true,
		endpoint: MAGPIE_BASE_URL,
		modelId: MAGPIE_MODEL_ID,
		maxRunsPolicy: 2,
		requestCapPerRun: MAX_REQUESTS_PER_RUN,
		timeoutMsPerRun: RUN_TIMEOUT_MS,
		disclosures: [
			"Strictly 2 task executions (1 fair pair: fold_on vs fold_off via openRuntime + SecretaryCoordinator, same inputs/tools/limits/interventions). Zero retries.",
			"openSecretaryHost does not expose contextStrategy, so shared runtime/coordinator builder is used to keep semantics identical across both runs.",
			"Synthetic docs/numbers only; generic temp basenames (eval-docs / eval-out); zero personal paths, source code, or real credentials sent.",
			"Usage fields come verbatim from Magpie SSE response.completed events (missing fields reported as null). Serialized bytes are NOT converted to cost.",
			"n=1 per condition is an end-to-end smoke/feasibility probe, NOT a representative success rate.",
		],
		runs: [foldOn, foldOff],
	};
}
