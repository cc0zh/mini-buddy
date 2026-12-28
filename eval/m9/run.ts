import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createReadOnlyFoldStrategy } from "../../src/context/index.ts";
import { buildDesktopSnapshot } from "../../src/desktop/main/projection.ts";
import {
	createWorkerBindingFactory,
	openSecretaryHost,
	resolveChildConcurrencyCap,
} from "../../src/host/secretary-host.ts";
import { MemoryStore } from "../../src/memory/index.ts";
import { openRuntime, type Runtime } from "../../src/runtime/index.ts";
import { Scheduler } from "../../src/scheduler/index.ts";
import { SecretaryCoordinator } from "../../src/secretary/index.ts";
import { computeGroundTruthFromDisk, evaluateDelivery, runDetectorSelfControls } from "./checker.ts";
import {
	BOUNDARY_SCENARIO,
	type EvalScenario,
	FORMAT_VARIANT_SCENARIO,
	MINIMAL_SCENARIO,
	RECALL_SCENARIO,
	RECALL_VARIANT_SCENARIO,
	STANDARD_SCENARIO,
	writeScenarioFiles,
} from "./fixtures.ts";
import { runOfflineFaultSuite } from "./faults.ts";
import { startEvalGateway } from "./gateway.ts";
import { runLiveMagpiePair } from "./live.ts";

interface SingleRunMetrics {
	experiment:
		| "concurrency_fixed_total"
		| "scheduling_config_host"
		| "context_folding"
		| "folded_fact_recall"
		| "boundary_verify";
	condition: string;
	scenarioId: string;
	pairIndex: number;
	runOrderInPair?: "A_then_B" | "B_then_A";
	maxConcurrentRuns: number;
	maxChildConcurrentRuns: number;
	contextFoldingEnabled: boolean;
	simulatedWorkerDelayMs: number;
	passed: boolean;
	failedChecks: string[];
	setupMs: number;
	elapsedMs: number;
	totalRequests: number;
	secretaryRequests: number;
	workerRequests: number;
	totalRequestUtf8Bytes: number;
	secretaryRequestUtf8Bytes: number;
	secretaryToolSchemaUtf8Bytes: number;
	secretaryInputUtf8Bytes: number;
	secretaryHasHistoryRead: boolean;
	workerRequestUtf8Bytes: number;
	workerToolSchemaUtf8Bytes: number;
	workerInputUtf8Bytes: number;
	workerHasHistoryRead: boolean;
	totalResponseUtf8Bytes: number;
	foldedMarkerRequests: number;
	workerFoldedMarkerRequests: number;
	foldedOutOfViewForRecall: boolean;
	historyReadAfterFold: number;
	fileReadAfterFold: number;
	maxObservedWorkerOverlap: number;
	workerOverlapMs: number;
	workerTurnsUsed: number;
	secretaryTurnsUsed: number;
	toolSuccessCount: number;
	toolErrorCount: number;
	userInitialPrompts: number;
	userCorrections: number;
	userApprovals: number;
	extraUserFixes: number;
	internalNoticeRuns: number;
	m8UserItems: number;
	m8AssistantItems: number;
	m8SettledDecisions: number;
	m8LeakedNotices: number;
	contextEvents: Record<string, number>;
	gatewayErrors: number;
}

function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function stats(values: readonly number[]) {
	if (values.length === 0) return { min: 0, median: 0, max: 0 };
	const sorted = [...values].sort((a, b) => a - b);
	return {
		min: Number(sorted[0].toFixed(2)),
		median: Number(median(sorted).toFixed(2)),
		max: Number(sorted[sorted.length - 1].toFixed(2)),
	};
}

function computePairedDiffs(
	runs: readonly SingleRunMetrics[],
	baseCond: string,
	treatCond: string,
	pickMetric: (r: SingleRunMetrics) => number,
) {
	const pairIndices = [...new Set(runs.map((r) => r.pairIndex))].sort((a, b) => a - b);
	const pairs: Array<{
		pairIndex: number;
		order: string;
		base: number;
		treat: number;
		diff: number;
	}> = [];
	for (const idx of pairIndices) {
		const a = runs.find((r) => r.pairIndex === idx && r.condition === baseCond);
		const b = runs.find((r) => r.pairIndex === idx && r.condition === treatCond);
		if (!a || !b) continue;
		pairs.push({
			pairIndex: idx,
			order: a.runOrderInPair === "A_then_B" ? `${baseCond}->${treatCond}` : `${treatCond}->${baseCond}`,
			base: pickMetric(a),
			treat: pickMetric(b),
			diff: Number((pickMetric(b) - pickMetric(a)).toFixed(2)),
		});
	}
	const diffs = pairs.map((p) => p.diff);
	const baseMed = median(pairs.map((p) => p.base));
	const treatMed = median(pairs.map((p) => p.treat));
	return {
		pairs,
		medianOfPairedDiffs: Number(median(diffs).toFixed(2)),
		diffOfGroupMedians: Number((treatMed - baseMed).toFixed(2)),
		diffRange: stats(diffs),
		treatLowerCount: diffs.filter((d) => d < 0).length,
		treatHigherCount: diffs.filter((d) => d > 0).length,
		tieCount: diffs.filter((d) => d === 0).length,
	};
}

function parseCliArgs(argv: readonly string[]) {
	let outPath: string | undefined;
	let liveMagpie = false;
	let runFaults = false;
	let repsConcurrency = 5;
	let repsHostConfig = 3;
	let repsFolding = 3;
	let delayMs = 60;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--no-write") outPath = undefined;
		else if (a === "--out") outPath = path.resolve(argv[++i]);
		else if (a === "--live-magpie") liveMagpie = true;
		else if (a === "--faults") runFaults = true;
		else if (a === "--reps-concurrency") repsConcurrency = Math.max(1, Number(argv[++i]));
		else if (a === "--reps-host-config") repsHostConfig = Math.max(1, Number(argv[++i]));
		else if (a === "--reps-folding") repsFolding = Math.max(1, Number(argv[++i]));
		else if (a === "--delay-ms") delayMs = Math.max(0, Number(argv[++i]));
	}
	return { outPath, liveMagpie, runFaults, repsConcurrency, repsHostConfig, repsFolding, delayMs };
}

function writeNewEvidenceFile(targetPath: string, data: unknown): void {
	if (fs.existsSync(targetPath)) {
		throw new Error(`Refusing to overwrite existing evidence file: ${targetPath}. Pass a new path with --out <file>.`);
	}
	fs.mkdirSync(path.dirname(targetPath), { recursive: true });
	fs.writeFileSync(targetPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

async function openHarnessRuntime(opts: {
	mode: "host" | "runtime_custom";
	dbPath: string;
	sessionId: string;
	readDir: string;
	writeDir: string;
	gw: Awaited<ReturnType<typeof startEvalGateway>>;
	maxConcurrentRuns: number;
	maxChildConcurrentRuns?: number;
	contextFoldingEnabled: boolean;
}): Promise<{
	runtime: Runtime;
	coordinator: SecretaryCoordinator;
	secretaryId: string;
	close(): Promise<void>;
}> {
	if (opts.mode === "host") {
		const host = await openSecretaryHost({
			dbPath: opts.dbPath,
			sessionId: opts.sessionId,
			modelBundle: { models: opts.gw.models, model: opts.gw.model, authSource: opts.gw.authSource },
			allowDirs: [opts.readDir],
			allowWriteDirs: [opts.writeDir],
			enableCalculate: true,
			enableWeb: false,
			disableMemory: true,
			maxConcurrentRuns: opts.maxConcurrentRuns,
			maxAutoRounds: 10,
			maxTurns: 12,
			maxToolCalls: 24,
			startScheduler: false,
		});
		return {
			runtime: host.runtime,
			coordinator: host.coordinator,
			secretaryId: host.secretary.id,
			close: () => host.close(),
		};
	}

	const maxChild = opts.maxChildConcurrentRuns ?? resolveChildConcurrencyCap(opts.maxConcurrentRuns);
	const { runtime } = openRuntime({
		dbPath: opts.dbPath,
		models: opts.gw.models,
		defaultModel: opts.gw.model,
		defaultAuthSource: opts.gw.authSource,
		defaultLimits: { maxTurns: 12, maxToolCalls: 24 },
		maxConcurrentRuns: opts.maxConcurrentRuns,
		maxChildConcurrentRuns: maxChild,
		contextStrategy: opts.contextFoldingEnabled ? createReadOnlyFoldStrategy() : false,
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
		allowDirs: [opts.readDir],
		allowWriteDirs: [opts.writeDir],
		enableCalculate: true,
		enableWeb: false,
		allowDomains: [],
		skillCatalog: [],
		model: opts.gw.model,
		authSource: opts.gw.authSource,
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
			allowedRootLabels: [path.basename(opts.readDir)],
			writableRootLabels: [path.basename(opts.writeDir)],
			availableSkills: [],
			schedulerEnabled: false,
		},
		createWorkerBinding,
		secretaryBinding: {
			model: opts.gw.model,
			authSource: opts.gw.authSource,
			limits: { maxTurns: 12, maxToolCalls: 24 },
		},
		memory: { store: memoryStore, enabled: false },
		scheduler,
		maxAutoRounds: 10,
	});
	const sec = coordinator.ensureSecretarySession({ id: opts.sessionId });
	coordinator.start();
	return {
		runtime,
		coordinator,
		secretaryId: sec.id,
		close: async () => {
			scheduler.stop();
			coordinator.stop();
			await runtime.close();
		},
	};
}

async function waitAndDriveApprovals(opts: {
	runtime: Runtime;
	coordinator: SecretaryCoordinator;
	secretaryId: string;
	approvalNote: string;
	timeoutMs?: number;
}): Promise<{ approvalsGiven: number }> {
	const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
	let approvalsGiven = 0;
	let idleTicks = 0;
	const decidedAskIds = new Set<string>();

	while (Date.now() < deadline) {
		const delivery = opts.coordinator.deliverPending(opts.secretaryId);
		const workers = opts.runtime.listSessions({ parentSessionId: opts.secretaryId, role: "worker" });

		for (const w of workers) {
			const pending = opts.runtime.getPendingRequests(w.id, false);
			for (const p of pending) {
				if (p.kind === "approval" && p.toolName === "file_write" && !decidedAskIds.has(p.id)) {
					decidedAskIds.add(p.id);
					const res = opts.runtime.decideApproval(w.id, p.id, {
						approved: true,
						note: opts.approvalNote,
					});
					if (res.ok) approvalsGiven++;
					idleTicks = 0;
				}
			}
		}

		const secRuns = opts.runtime.listRuns(opts.secretaryId);
		const hasActive =
			secRuns.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready") ||
			workers.some((w) =>
				opts.runtime
					.listRuns(w.id)
					.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready"),
			);
		const hasPending =
			opts.runtime.getPendingRequests(opts.secretaryId, false).length > 0 ||
			workers.some((w) => opts.runtime.getPendingRequests(w.id, false).length > 0);

		if (!hasActive && !hasPending && delivery.delivered.length === 0) {
			idleTicks++;
			if (idleTicks >= 3) return { approvalsGiven };
		} else {
			idleTicks = 0;
		}
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error(`Timed out waiting for run to settle (${opts.secretaryId})`);
}

async function waitForInitialWorkersDispatched(runtime: Runtime, secretaryId: string, timeoutMs = 5_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
		if (workers.length >= 2) return;
		await new Promise((r) => setTimeout(r, 10));
	}
}

async function runSingleTrial(opts: {
	experiment: SingleRunMetrics["experiment"];
	condition: string;
	scenario: EvalScenario;
	pairIndex: number;
	runOrderInPair?: "A_then_B" | "B_then_A";
	mode: "host" | "runtime_custom";
	maxConcurrentRuns: number;
	maxChildConcurrentRuns?: number;
	contextFoldingEnabled: boolean;
	simulatedWorkerDelayMs: number;
	requirePoReference?: boolean;
	recallStrategy?: "history_read" | "file_read";
	createdDirs: string[];
}): Promise<SingleRunMetrics> {
	const setupStart = performance.now();
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-m9-trial-"));
	opts.createdDirs.push(rootDir);
	const readDir = path.join(rootDir, "read");
	const writeDir = path.join(rootDir, "write");
	fs.mkdirSync(writeDir, { recursive: true });
	const initialReadHashes = writeScenarioFiles(opts.scenario, readDir);
	const truth = computeGroundTruthFromDisk(readDir, opts.scenario);
	const dbPath = path.join(rootDir, "eval.sqlite");
	// Constant session ID across paired conditions removes ID-length byte noise.
	const sessionId = "sec-m9-session";

	const gw = await startEvalGateway({
		simulatedWorkerDelayMs: opts.simulatedWorkerDelayMs,
		requirePoReference: opts.requirePoReference,
		recallStrategy: opts.recallStrategy,
	});
	const harness = await openHarnessRuntime({
		mode: opts.mode,
		dbPath,
		sessionId,
		readDir,
		writeDir,
		gw,
		maxConcurrentRuns: opts.maxConcurrentRuns,
		maxChildConcurrentRuns: opts.maxChildConcurrentRuns,
		contextFoldingEnabled: opts.contextFoldingEnabled,
	});
	const setupMs = Number((performance.now() - setupStart).toFixed(2));

	const contextEvents: Record<string, number> = {};
	const unsub = harness.runtime.subscribe((ev) => {
		if (ev.type.startsWith("context.")) {
			contextEvents[ev.type] = (contextEvents[ev.type] ?? 0) + 1;
		}
	});

	try {
		const startMs = performance.now();
		harness.coordinator.sendUserMessage(harness.secretaryId, opts.scenario.prompt);
		await waitForInitialWorkersDispatched(harness.runtime, harness.secretaryId);
		harness.coordinator.sendUserMessage(harness.secretaryId, opts.scenario.correction.text);

		const { approvalsGiven } = await waitAndDriveApprovals({
			runtime: harness.runtime,
			coordinator: harness.coordinator,
			secretaryId: harness.secretaryId,
			approvalNote: opts.scenario.approvalNote,
		});
		const elapsedMs = performance.now() - startMs;

		const secRuns = harness.runtime.listRuns(harness.secretaryId);
		const workers = harness.runtime.listSessions({ parentSessionId: harness.secretaryId, role: "worker" });
		const workerPendingRequests = workers.flatMap((w) => harness.runtime.getPendingRequests(w.id, true));
		const workerToolExecutions = workers.flatMap((w) => harness.runtime.getToolExecutions(w.id));
		const workerTurnsUsed = workers.reduce(
			(acc, w) => acc + harness.runtime.listRuns(w.id).reduce((a, r) => a + r.turnsUsed, 0),
			0,
		);
		const secretaryTurnsUsed = secRuns.reduce((a, r) => a + r.turnsUsed, 0);
		const toolSuccessCount = workerToolExecutions.filter((t) => t.status === "completed" && !t.isError).length;
		const toolErrorCount = workerToolExecutions.filter((t) => t.isError || t.status === "error").length;

		const snapshot = buildDesktopSnapshot({
			runtime: harness.runtime,
			secretarySessionId: harness.secretaryId,
			config: {
				baseUrl: "http://127.0.0.1:0/v1",
				modelId: gw.model.id,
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

		const quotesWorkerExec = workerToolExecutions.find(
			(t) =>
				t.toolName === "file_read" &&
				typeof t.argsSummary === "object" &&
				t.argsSummary !== null &&
				(t.argsSummary as Record<string, unknown>).path === opts.scenario.quotesFileName,
		);
		const evalRes = evaluateDelivery({
			readDir,
			writeDir,
			initialReadHashes,
			outputFileName: opts.scenario.outputFileName,
			truth,
			expectedApprovalNote: opts.scenario.approvalNote,
			secretaryRuns: secRuns,
			workerPendingRequests,
			workerToolExecutions,
			snapshot,
			requirePoReference: opts.requirePoReference,
			recallVisibilityState: gw.telemetry.foldedOutOfViewForRecall ? "folded" : "not_folded",
			recallContext: {
				targetWorkerSessionId: quotesWorkerExec?.sessionId,
				targetQuotesFile: opts.scenario.quotesFileName,
				...(gw.telemetry.foldObservedAtMs !== undefined ? { foldObservedAtMs: gw.telemetry.foldObservedAtMs } : {}),
			},
		});

		const maxChild =
			opts.mode === "host"
				? (resolveChildConcurrencyCap(opts.maxConcurrentRuns) ?? 1)
				: (opts.maxChildConcurrentRuns ?? resolveChildConcurrencyCap(opts.maxConcurrentRuns) ?? 1);

		return {
			experiment: opts.experiment,
			condition: opts.condition,
			scenarioId: opts.scenario.id,
			pairIndex: opts.pairIndex,
			...(opts.runOrderInPair ? { runOrderInPair: opts.runOrderInPair } : {}),
			maxConcurrentRuns: opts.maxConcurrentRuns,
			maxChildConcurrentRuns: maxChild,
			contextFoldingEnabled: opts.contextFoldingEnabled,
			simulatedWorkerDelayMs: opts.simulatedWorkerDelayMs,
			passed: evalRes.passed && gw.telemetry.errors.length === 0,
			failedChecks: [
				...evalRes.failedChecks,
				...(gw.telemetry.errors.length > 0 ? [`gateway_error:${gw.telemetry.errors.length}`] : []),
			],
			setupMs,
			elapsedMs: Number(elapsedMs.toFixed(2)),
			totalRequests: gw.telemetry.totalRequests,
			secretaryRequests: gw.telemetry.secretaryRequests,
			workerRequests: gw.telemetry.workerRequests,
			totalRequestUtf8Bytes: gw.telemetry.totalRequestUtf8Bytes,
			secretaryRequestUtf8Bytes: gw.telemetry.secretaryRequestUtf8Bytes,
			secretaryToolSchemaUtf8Bytes: gw.telemetry.secretaryToolSchemaUtf8Bytes,
			secretaryInputUtf8Bytes: gw.telemetry.secretaryInputUtf8Bytes,
			secretaryHasHistoryRead: gw.telemetry.secretaryHasHistoryRead,
			workerRequestUtf8Bytes: gw.telemetry.workerRequestUtf8Bytes,
			workerToolSchemaUtf8Bytes: gw.telemetry.workerToolSchemaUtf8Bytes,
			workerInputUtf8Bytes: gw.telemetry.workerInputUtf8Bytes,
			workerHasHistoryRead: gw.telemetry.workerHasHistoryRead,
			totalResponseUtf8Bytes: gw.telemetry.totalResponseUtf8Bytes,
			foldedMarkerRequests: gw.telemetry.foldedMarkerRequests,
			workerFoldedMarkerRequests: gw.telemetry.workerFoldedMarkerRequests,
			foldedOutOfViewForRecall: gw.telemetry.foldedOutOfViewForRecall,
			historyReadAfterFold: gw.telemetry.historyReadAfterFold,
			fileReadAfterFold: gw.telemetry.fileReadAfterFold,
			maxObservedWorkerOverlap: gw.telemetry.maxObservedWorkerOverlap,
			workerOverlapMs: Number(gw.telemetry.workerOverlapMs.toFixed(2)),
			workerTurnsUsed,
			secretaryTurnsUsed,
			toolSuccessCount,
			toolErrorCount,
			userInitialPrompts: 1,
			userCorrections: 1,
			userApprovals: approvalsGiven,
			extraUserFixes: 0,
			internalNoticeRuns: evalRes.summary.internalNoticeRuns,
			m8UserItems: evalRes.summary.m8UserItems,
			m8AssistantItems: evalRes.summary.m8AssistantItems,
			m8SettledDecisions: evalRes.summary.m8SettledDecisions,
			m8LeakedNotices: evalRes.summary.m8LeakedNotices,
			contextEvents,
			gatewayErrors: gw.telemetry.errors.length,
		};
	} finally {
		unsub();
		await harness.close();
		await gw.close();
	}
}

function summarizeGroup(runs: readonly SingleRunMetrics[]) {
	return {
		n: runs.length,
		passed: runs.filter((r) => r.passed).length,
		failed: runs.filter((r) => !r.passed).length,
		elapsedMs: stats(runs.map((r) => r.elapsedMs)),
		totalRequests: stats(runs.map((r) => r.totalRequests)),
		workerRequests: stats(runs.map((r) => r.workerRequests)),
		totalRequestUtf8Bytes: stats(runs.map((r) => r.totalRequestUtf8Bytes)),
		secretaryRequestUtf8Bytes: stats(runs.map((r) => r.secretaryRequestUtf8Bytes)),
		secretaryToolSchemaUtf8Bytes: stats(runs.map((r) => r.secretaryToolSchemaUtf8Bytes)),
		workerRequestUtf8Bytes: stats(runs.map((r) => r.workerRequestUtf8Bytes)),
		workerToolSchemaUtf8Bytes: stats(runs.map((r) => r.workerToolSchemaUtf8Bytes)),
		workerInputUtf8Bytes: stats(runs.map((r) => r.workerInputUtf8Bytes)),
		foldedMarkerRequests: stats(runs.map((r) => r.foldedMarkerRequests)),
		maxObservedWorkerOverlap: stats(runs.map((r) => r.maxObservedWorkerOverlap)),
		workerOverlapMs: stats(runs.map((r) => r.workerOverlapMs)),
		toolSuccessCount: stats(runs.map((r) => r.toolSuccessCount)),
		toolErrorCount: stats(runs.map((r) => r.toolErrorCount)),
		internalNoticeRuns: stats(runs.map((r) => r.internalNoticeRuns)),
		m8LeakedNotices: stats(runs.map((r) => r.m8LeakedNotices)),
	};
}

function getGitHead(): string {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
}

async function main() {
	const args = parseCliArgs(process.argv.slice(2));
	const createdDirs: string[] = [];
	try {
		// Fail closed BEFORE any execution (especially live Magpie!) if --out already exists.
		if (args.outPath && fs.existsSync(args.outPath)) {
			throw new Error(`Refusing to overwrite existing evidence file: ${args.outPath}. Pass a new path with --out <file>.`);
		}

		// Explicit offline fault-injection suite (--faults).
		if (args.runFaults) {
			const faultSuite = await runOfflineFaultSuite(createdDirs);
			const faultReport = {
				schemaVersion: "m9-faults-v1-offline",
				baselineCommit: getGitHead(),
				nodeVersion: process.version,
				offlineLoopbackOnly: true,
				...faultSuite,
			};
			for (const sc of faultSuite.midNoticeSelfControls) {
				console.log(`[fault_self_control:${sc.name.padEnd(42)}] ok=${sc.ok} ${sc.detail}`);
			}
			for (const c of faultSuite.cases) {
				console.log(
					`[fault:${c.id.padEnd(28)}] pass=${c.passed} failed=[${c.failedChecks.join(",")}] req=${c.httpAttempts.total}(s=${c.httpAttempts.secretary},w=${c.httpAttempts.worker}) faultRoles=[${c.httpAttempts.injectedFaultRoles.join(",")}] wrkStatus=[${c.workerRunStatuses.join(",")}] writeDir=${JSON.stringify(c.writeDirAfter)} approval=${c.approvalStatus ?? "none"} sqliteWriteReceipts=${c.physicalWriteExecutions} m8Leak=${c.m8LeakedNotices} scope=${c.assertionScope}`,
				);
			}
			if (args.outPath) {
				writeNewEvidenceFile(args.outPath, faultReport);
				console.log(`Wrote new sanitized fault evidence: ${args.outPath}`);
			} else {
				console.log("Stdout-only mode (no file written; pass --out <new-file> to persist).");
			}
			if (faultSuite.cases.some((c) => !c.passed) || faultSuite.midNoticeSelfControls.some((s) => !s.ok)) {
				process.exitCode = 1;
			}
			return;
		}

		// Explicit opt-in live Magpie validation (NEVER runs by default; refuses to overwrite existing files).
		if (args.liveMagpie) {
			if (!args.outPath) {
				throw new Error("--live-magpie requires an explicit non-existent --out <file> to protect frozen evidence.");
			}
			const liveReport = {
				schemaVersion: "m9-live-magpie-v1",
				baselineCommit: getGitHead(),
				nodeVersion: process.version,
				...(await runLiveMagpiePair(createdDirs)),
			};
			for (const r of liveReport.runs) {
				console.log(
					`[live:${r.condition}] pass=${r.passed} failed=[${r.failedChecks.join(",")}] elapsed=${r.elapsedMs}ms req=${r.httpRequests} bytes=${r.totalRequestUtf8Bytes} folded=${r.foldedMarkerRequests} hr=${r.historyReadCalls} fr=${r.fileReadCalls} usage=${JSON.stringify(r.usage)} m8Leak=${r.m8LeakedNotices}`,
				);
			}
			writeNewEvidenceFile(args.outPath, liveReport);
			console.log(`Wrote new sanitized live evidence: ${args.outPath}`);
			if (!liveReport.available || liveReport.runs.some((r) => !r.passed)) {
				process.exitCode = 1;
			}
			return;
		}

		const selfCtrlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-m9-selfctrl-"));
		createdDirs.push(selfCtrlDir);

		// 1. Detector self-controls (negative + positive equivalent-format, write-consistency, notice-leak, and recall-path controls)
		const selfControls = runDetectorSelfControls(selfCtrlDir, STANDARD_SCENARIO, RECALL_SCENARIO);
		const failedControls = selfControls.filter((c) => !c.ok);
		console.log(
			`[self-controls] ${selfControls.length - failedControls.length}/${selfControls.length} passed (${selfControls.filter((c) => c.kind === "negative").length} negative, ${selfControls.filter((c) => c.kind === "positive").length} positive)`,
		);
		if (failedControls.length > 0) {
			console.error("Failed detector self-controls:", failedControls);
			process.exitCode = 1;
			return;
		}

		// 2A. Factor 1A: Unconfounded fixed-total Worker child cap control (maxConcurrentRuns=3 fixed; childCap 1 vs 2)
		const fixedTotalRuns: SingleRunMetrics[] = [];
		for (let pair = 1; pair <= args.repsConcurrency; pair++) {
			const order: Array<"child_cap_1" | "child_cap_2"> =
				pair % 2 === 1 ? ["child_cap_1", "child_cap_2"] : ["child_cap_2", "child_cap_1"];
			const runOrderInPair = pair % 2 === 1 ? "A_then_B" : "B_then_A";
			for (const cond of order) {
				fixedTotalRuns.push(
					await runSingleTrial({
						experiment: "concurrency_fixed_total",
						condition: cond,
						scenario: STANDARD_SCENARIO,
						pairIndex: pair,
						runOrderInPair,
						mode: "runtime_custom",
						maxConcurrentRuns: 3,
						maxChildConcurrentRuns: cond === "child_cap_1" ? 1 : 2,
						contextFoldingEnabled: true,
						simulatedWorkerDelayMs: args.delayMs,
						createdDirs,
					}),
				);
			}
		}

		// 2B. Factor 1B: Host scheduling config comparison (openSecretaryHost couples total=2->child=1 vs total=3->child=2)
		const hostConfigRuns: SingleRunMetrics[] = [];
		for (let pair = 1; pair <= args.repsHostConfig; pair++) {
			const order: Array<"host_t2_c1" | "host_t3_c2"> =
				pair % 2 === 1 ? ["host_t2_c1", "host_t3_c2"] : ["host_t3_c2", "host_t2_c1"];
			const runOrderInPair = pair % 2 === 1 ? "A_then_B" : "B_then_A";
			for (const cond of order) {
				hostConfigRuns.push(
					await runSingleTrial({
						experiment: "scheduling_config_host",
						condition: cond,
						scenario: STANDARD_SCENARIO,
						pairIndex: pair,
						runOrderInPair,
						mode: "host",
						maxConcurrentRuns: cond === "host_t2_c1" ? 2 : 3,
						contextFoldingEnabled: true,
						simulatedWorkerDelayMs: args.delayMs,
						createdDirs,
					}),
				);
			}
		}

		// 3. Factor 2: Context folding exact byte decomposition (constant sessionId, zero delay)
		const foldingRuns: SingleRunMetrics[] = [];
		for (let pair = 1; pair <= args.repsFolding; pair++) {
			const order: Array<"fold_off" | "fold_on"> = pair % 2 === 1 ? ["fold_off", "fold_on"] : ["fold_on", "fold_off"];
			const runOrderInPair = pair % 2 === 1 ? "A_then_B" : "B_then_A";
			for (const cond of order) {
				foldingRuns.push(
					await runSingleTrial({
						experiment: "context_folding",
						condition: cond,
						scenario: STANDARD_SCENARIO,
						pairIndex: pair,
						runOrderInPair,
						mode: "runtime_custom",
						maxConcurrentRuns: 3,
						maxChildConcurrentRuns: 2,
						contextFoldingEnabled: cond === "fold_on",
						simulatedWorkerDelayMs: 0,
						createdDirs,
					}),
				);
			}
		}

		// 4. Factor 2R: Falsifiable folded-fact recall experiment (unique fact buried in quotes doc)
		const recallRuns: SingleRunMetrics[] = [
			await runSingleTrial({
				experiment: "folded_fact_recall",
				condition: "recall_fold_off",
				scenario: RECALL_SCENARIO,
				pairIndex: 1,
				mode: "runtime_custom",
				maxConcurrentRuns: 3,
				maxChildConcurrentRuns: 2,
				contextFoldingEnabled: false,
				simulatedWorkerDelayMs: 0,
				requirePoReference: true,
				createdDirs,
			}),
			await runSingleTrial({
				experiment: "folded_fact_recall",
				condition: "recall_fold_on_history_read",
				scenario: RECALL_SCENARIO,
				pairIndex: 1,
				mode: "runtime_custom",
				maxConcurrentRuns: 3,
				maxChildConcurrentRuns: 2,
				contextFoldingEnabled: true,
				simulatedWorkerDelayMs: 0,
				requirePoReference: true,
				recallStrategy: "history_read",
				createdDirs,
			}),
			await runSingleTrial({
				experiment: "folded_fact_recall",
				condition: "recall_fold_on_file_read",
				scenario: RECALL_SCENARIO,
				pairIndex: 1,
				mode: "runtime_custom",
				maxConcurrentRuns: 3,
				maxChildConcurrentRuns: 2,
				contextFoldingEnabled: true,
				simulatedWorkerDelayMs: 0,
				requirePoReference: true,
				recallStrategy: "file_read",
				createdDirs,
			}),
			await runSingleTrial({
				experiment: "folded_fact_recall",
				condition: "recall_variant_history_read",
				scenario: RECALL_VARIANT_SCENARIO,
				pairIndex: 2,
				mode: "runtime_custom",
				maxConcurrentRuns: 3,
				maxChildConcurrentRuns: 2,
				contextFoldingEnabled: true,
				simulatedWorkerDelayMs: 0,
				requirePoReference: true,
				recallStrategy: "history_read",
				createdDirs,
			}),
		];

		// 5. Independent boundary & format-variant E2E runs
		const boundaryRuns: SingleRunMetrics[] = [];
		for (const scenario of [MINIMAL_SCENARIO, BOUNDARY_SCENARIO, FORMAT_VARIANT_SCENARIO]) {
			boundaryRuns.push(
				await runSingleTrial({
					experiment: "boundary_verify",
					condition: scenario.id,
					scenario,
					pairIndex: 1,
					mode: "host",
					maxConcurrentRuns: 3,
					contextFoldingEnabled: true,
					simulatedWorkerDelayMs: 0,
					createdDirs,
				}),
			);
		}

		const report = {
			schemaVersion: "m9-eval-v2-offline",
			baselineCommit: getGitHead(),
			nodeVersion: process.version,
			offlineLoopbackOnly: true,
			timingBoundary: {
				excludedFromElapsedMs: "mkdtempSync, file writes, SQLite/Runtime init, gateway bind, close & cleanup (tracked separately in setupMs)",
				includedInElapsedMs: "waitForInitialWorkersDispatched (10ms poll), waitAndDriveApprovals (15ms poll + 3 idle ticks), simulatedWorkerDelayMs (Factor 1 only), and real backend work",
				overlapMetricKind: "concurrent in-flight Worker HTTP POST requests observed at loopback gateway (NOT Run state overlap)",
			},
			disclosures: [
				"Offline loopback SSE gateway uses deterministic request-driven parsing; zero real LLM calls and zero token/cost claims.",
				`${selfControls.length} detector self-checks and repeated runs of a scripted task are NOT autonomous model success rates.`,
				"Serialized HTTP UTF-8 bytes are wire bytes, NOT tokens or API billing.",
				"Constant sessionId='sec-m9-session' is used across paired runs to eliminate ID-length byte noise.",
				"Default offline runs are stdout-only and NEVER overwrite frozen evidence files; pass --out <new-file> to persist.",
			],
			selfControls: {
				total: selfControls.length,
				passed: selfControls.filter((c) => c.ok).length,
				failed: selfControls.filter((c) => !c.ok).length,
				cases: selfControls,
			},
			experiments: {
				concurrencyFixedTotal: {
					entry: "openRuntime + SecretaryCoordinator",
					singleVariable: "maxChildConcurrentRuns (1 vs 2) with total maxConcurrentRuns=3 FIXED (root always >=1 slot)",
					simulatedWorkerDelayMs: args.delayMs,
					groups: {
						child_cap_1: summarizeGroup(fixedTotalRuns.filter((r) => r.condition === "child_cap_1")),
						child_cap_2: summarizeGroup(fixedTotalRuns.filter((r) => r.condition === "child_cap_2")),
					},
					pairedElapsedMs: computePairedDiffs(fixedTotalRuns, "child_cap_1", "child_cap_2", (r) => r.elapsedMs),
					pairedSecretaryBytes: computePairedDiffs(
						fixedTotalRuns,
						"child_cap_1",
						"child_cap_2",
						(r) => r.secretaryRequestUtf8Bytes,
					),
					rawRuns: fixedTotalRuns,
				},
				schedulingConfigHost: {
					entry: "src/host/secretary-host.ts:openSecretaryHost",
					note: "openSecretaryHost couples child cap = maxConcurrentRuns - 1; this compares scheduling configs (total=2/child=1 vs total=3/child=2), NOT single-agent vs multi-agent.",
					simulatedWorkerDelayMs: args.delayMs,
					groups: {
						host_t2_c1: summarizeGroup(hostConfigRuns.filter((r) => r.condition === "host_t2_c1")),
						host_t3_c2: summarizeGroup(hostConfigRuns.filter((r) => r.condition === "host_t3_c2")),
					},
					pairedElapsedMs: computePairedDiffs(hostConfigRuns, "host_t2_c1", "host_t3_c2", (r) => r.elapsedMs),
					rawRuns: hostConfigRuns,
				},
				contextFolding: {
					entry: "openRuntime + SecretaryCoordinator",
					singleVariable: "contextStrategy (false vs createReadOnlyFoldStrategy())",
					simulatedWorkerDelayMs: 0,
					groups: {
						fold_off: summarizeGroup(foldingRuns.filter((r) => r.condition === "fold_off")),
						fold_on: summarizeGroup(foldingRuns.filter((r) => r.condition === "fold_on")),
					},
					pairedWorkerTotalBytes: computePairedDiffs(foldingRuns, "fold_off", "fold_on", (r) => r.workerRequestUtf8Bytes),
					pairedWorkerToolSchemaBytes: computePairedDiffs(
						foldingRuns,
						"fold_off",
						"fold_on",
						(r) => r.workerToolSchemaUtf8Bytes,
					),
					pairedWorkerInputBytes: computePairedDiffs(foldingRuns, "fold_off", "fold_on", (r) => r.workerInputUtf8Bytes),
					pairedSecretaryTotalBytes: computePairedDiffs(
						foldingRuns,
						"fold_off",
						"fold_on",
						(r) => r.secretaryRequestUtf8Bytes,
					),
					pairedTotalRequestBytes: computePairedDiffs(foldingRuns, "fold_off", "fold_on", (r) => r.totalRequestUtf8Bytes),
					pairedElapsedMs: computePairedDiffs(foldingRuns, "fold_off", "fold_on", (r) => r.elapsedMs),
					rawRuns: foldingRuns,
				},
				foldedFactRecall: {
					entry: "openRuntime + SecretaryCoordinator",
					note: "Unique po_reference buried outside quote list; controlled gateway retrieves strictly from body.input after folding (tests mechanism, not autonomous LLM recall).",
					rawRuns: recallRuns,
				},
				boundaryVerify: {
					entry: "src/host/secretary-host.ts:openSecretaryHost",
					passed: boundaryRuns.filter((r) => r.passed).length,
					total: boundaryRuns.length,
					rawRuns: boundaryRuns,
				},
			},
		};

		const printGrp = (label: string, g: ReturnType<typeof summarizeGroup>) => {
			console.log(
				`  ${label.padEnd(14)} pass=${g.passed}/${g.n} elapsed=${g.elapsedMs.median}ms [${g.elapsedMs.min}..${g.elapsedMs.max}] req=${g.totalRequests.median} wrkB=${g.workerRequestUtf8Bytes.median} (tool=${g.workerToolSchemaUtf8Bytes.median},in=${g.workerInputUtf8Bytes.median}) secB=${g.secretaryRequestUtf8Bytes.median} folded=${g.foldedMarkerRequests.median} overlap=${g.maxObservedWorkerOverlap.max} (${g.workerOverlapMs.median}ms)`,
			);
		};
		console.log("\n[1A: concurrency_fixed_total (maxConcurrent=3 fixed, childCap 1 vs 2, delay=" + args.delayMs + "ms)]");
		printGrp("child_cap_1", report.experiments.concurrencyFixedTotal.groups.child_cap_1);
		printGrp("child_cap_2", report.experiments.concurrencyFixedTotal.groups.child_cap_2);
		console.log(
			`  paired diff (c2-c1): medOfDiffs=${report.experiments.concurrencyFixedTotal.pairedElapsedMs.medianOfPairedDiffs}ms, diffOfMeds=${report.experiments.concurrencyFixedTotal.pairedElapsedMs.diffOfGroupMedians}ms, faster=${report.experiments.concurrencyFixedTotal.pairedElapsedMs.treatLowerCount}/slower=${report.experiments.concurrencyFixedTotal.pairedElapsedMs.treatHigherCount}`,
		);
		console.log("\n[1B: scheduling_config_host (openSecretaryHost total=2/child=1 vs total=3/child=2)]");
		printGrp("host_t2_c1", report.experiments.schedulingConfigHost.groups.host_t2_c1);
		printGrp("host_t3_c2", report.experiments.schedulingConfigHost.groups.host_t3_c2);
		console.log("\n[2: context_folding byte decomposition (delay=0ms)]");
		printGrp("fold_off", report.experiments.contextFolding.groups.fold_off);
		printGrp("fold_on", report.experiments.contextFolding.groups.fold_on);
		console.log(
			`  paired wrkB: total=${report.experiments.contextFolding.pairedWorkerTotalBytes.medianOfPairedDiffs} (tool=${report.experiments.contextFolding.pairedWorkerToolSchemaBytes.medianOfPairedDiffs}, input=${report.experiments.contextFolding.pairedWorkerInputBytes.medianOfPairedDiffs}), secB=${report.experiments.contextFolding.pairedSecretaryTotalBytes.medianOfPairedDiffs}`,
		);
		console.log("\n[2R: folded_fact_recall]");
		for (const r of recallRuns) {
			console.log(
				`  ${r.condition.padEnd(28)} pass=${r.passed} failed=[${r.failedChecks.join(",")}] req=${r.totalRequests} wrkB=${r.workerRequestUtf8Bytes} foldedOut=${r.foldedOutOfViewForRecall} hr=${r.historyReadAfterFold} fr=${r.fileReadAfterFold}`,
			);
		}
		console.log("\n[boundary_verify]");
		for (const r of boundaryRuns) {
			console.log(`  ${r.condition.padEnd(26)} pass=${r.passed} failed=[${r.failedChecks.join(",")}] folded=${r.foldedMarkerRequests}`);
		}

		if (args.outPath) {
			writeNewEvidenceFile(args.outPath, report);
			console.log(`\nWrote new sanitized evidence: ${args.outPath}`);
		} else {
			console.log("\nStdout-only mode (no file written; pass --out <new-file> to persist, protecting frozen evidence).");
		}

		const anyFailure =
			fixedTotalRuns.some((r) => !r.passed) ||
			hostConfigRuns.some((r) => !r.passed) ||
			foldingRuns.some((r) => !r.passed) ||
			recallRuns.some((r) => !r.passed) ||
			boundaryRuns.some((r) => !r.passed);
		if (anyFailure) {
			process.exitCode = 1;
		}
	} finally {
		for (const dir of createdDirs) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
}

main().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
