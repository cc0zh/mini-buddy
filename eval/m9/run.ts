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
	STANDARD_SCENARIO,
	writeScenarioFiles,
} from "./fixtures.ts";
import { startEvalGateway } from "./gateway.ts";

interface SingleRunMetrics {
	experiment: "concurrency" | "context_folding" | "boundary_verify";
	condition: string;
	scenarioId: string;
	pairIndex: number;
	maxConcurrentRuns: number;
	maxWorkers: number;
	contextFoldingEnabled: boolean;
	simulatedWorkerDelayMs: number;
	passed: boolean;
	failedChecks: string[];
	elapsedMs: number;
	totalRequests: number;
	secretaryRequests: number;
	workerRequests: number;
	totalRequestUtf8Bytes: number;
	secretaryRequestUtf8Bytes: number;
	workerRequestUtf8Bytes: number;
	totalResponseUtf8Bytes: number;
	foldedMarkerRequests: number;
	workerFoldedMarkerRequests: number;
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

function parseCliArgs(argv: readonly string[]) {
	let writeOutput = true;
	let repsConcurrency = 5;
	let repsFolding = 3;
	let delayMs = 60;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--no-write") writeOutput = false;
		else if (a === "--reps-concurrency") repsConcurrency = Math.max(1, Number(argv[++i]));
		else if (a === "--reps-folding") repsFolding = Math.max(1, Number(argv[++i]));
		else if (a === "--delay-ms") delayMs = Math.max(0, Number(argv[++i]));
	}
	return { writeOutput, repsConcurrency, repsFolding, delayMs };
}

async function openHarnessRuntime(opts: {
	mode: "host" | "runtime_context_toggle";
	dbPath: string;
	sessionId: string;
	readDir: string;
	writeDir: string;
	gw: Awaited<ReturnType<typeof startEvalGateway>>;
	maxConcurrentRuns: number;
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

	// Factor 2 (Context folding): uses the exact same runtime/coordinator/tools wiring,
	// toggling ONLY `contextStrategy` (`false` vs `createReadOnlyFoldStrategy()`).
	const maxChildConcurrentRuns = resolveChildConcurrencyCap(opts.maxConcurrentRuns);
	const { runtime } = openRuntime({
		dbPath: opts.dbPath,
		models: opts.gw.models,
		defaultModel: opts.gw.model,
		defaultAuthSource: opts.gw.authSource,
		defaultLimits: { maxTurns: 12, maxToolCalls: 24 },
		maxConcurrentRuns: opts.maxConcurrentRuns,
		maxChildConcurrentRuns,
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

		// Approve pending file_write requests once with explicit user note.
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
	mode: "host" | "runtime_context_toggle";
	maxConcurrentRuns: number;
	contextFoldingEnabled: boolean;
	simulatedWorkerDelayMs: number;
	createdDirs: string[];
}): Promise<SingleRunMetrics> {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-m9-trial-"));
	opts.createdDirs.push(rootDir);
	const readDir = path.join(rootDir, "read");
	const writeDir = path.join(rootDir, "write");
	fs.mkdirSync(writeDir, { recursive: true });
	const initialReadHashes = writeScenarioFiles(opts.scenario, readDir);
	const truth = computeGroundTruthFromDisk(readDir, opts.scenario);
	const dbPath = path.join(rootDir, "eval.sqlite");
	const sessionId = `sec-m9-${opts.experiment}-${opts.condition}-${opts.pairIndex}`;

	const gw = await startEvalGateway({ simulatedWorkerDelayMs: opts.simulatedWorkerDelayMs });
	const harness = await openHarnessRuntime({
		mode: opts.mode,
		dbPath,
		sessionId,
		readDir,
		writeDir,
		gw,
		maxConcurrentRuns: opts.maxConcurrentRuns,
		contextFoldingEnabled: opts.contextFoldingEnabled,
	});

	const contextEvents: Record<string, number> = {};
	const unsub = harness.runtime.subscribe((ev) => {
		if (ev.type.startsWith("context.")) {
			contextEvents[ev.type] = (contextEvents[ev.type] ?? 0) + 1;
		}
	});

	try {
		const startMs = performance.now();
		harness.coordinator.sendUserMessage(harness.secretaryId, opts.scenario.prompt);
		// Wait until both independent Workers exist, then deliver the single genuine user correction mid-task.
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
		});

		return {
			experiment: opts.experiment,
			condition: opts.condition,
			scenarioId: opts.scenario.id,
			pairIndex: opts.pairIndex,
			maxConcurrentRuns: opts.maxConcurrentRuns,
			maxWorkers: resolveChildConcurrencyCap(opts.maxConcurrentRuns) ?? 1,
			contextFoldingEnabled: opts.contextFoldingEnabled,
			simulatedWorkerDelayMs: opts.simulatedWorkerDelayMs,
			passed: evalRes.passed && gw.telemetry.errors.length === 0,
			failedChecks: [
				...evalRes.failedChecks,
				...(gw.telemetry.errors.length > 0 ? [`gateway_error:${gw.telemetry.errors.length}`] : []),
			],
			elapsedMs: Number(elapsedMs.toFixed(2)),
			totalRequests: gw.telemetry.totalRequests,
			secretaryRequests: gw.telemetry.secretaryRequests,
			workerRequests: gw.telemetry.workerRequests,
			totalRequestUtf8Bytes: gw.telemetry.totalRequestUtf8Bytes,
			secretaryRequestUtf8Bytes: gw.telemetry.secretaryRequestUtf8Bytes,
			workerRequestUtf8Bytes: gw.telemetry.workerRequestUtf8Bytes,
			totalResponseUtf8Bytes: gw.telemetry.totalResponseUtf8Bytes,
			foldedMarkerRequests: gw.telemetry.foldedMarkerRequests,
			workerFoldedMarkerRequests: gw.telemetry.workerFoldedMarkerRequests,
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
		workerRequestUtf8Bytes: stats(runs.map((r) => r.workerRequestUtf8Bytes)),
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
		const selfCtrlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-m9-selfctrl-"));
		createdDirs.push(selfCtrlDir);

		// 1. Detector self-controls (negative & positive equivalent-format controls)
		const selfControls = runDetectorSelfControls(selfCtrlDir, STANDARD_SCENARIO);
		const failedControls = selfControls.filter((c) => !c.ok);
		console.log(
			`[self-controls] ${selfControls.length - failedControls.length}/${selfControls.length} passed (${selfControls.filter((c) => c.kind === "negative").length} negative, ${selfControls.filter((c) => c.kind === "positive").length} positive)`,
		);
		if (failedControls.length > 0) {
			console.error("Failed detector self-controls:", failedControls);
			process.exitCode = 1;
			return;
		}

		// 2. Factor 1: Single-factor Worker concurrency cap via real openSecretaryHost
		const concurrencyRuns: SingleRunMetrics[] = [];
		for (let pair = 1; pair <= args.repsConcurrency; pair++) {
			// Interleave ordering to avoid cold/warm order bias.
			const order: Array<"serial_w1" | "parallel_w2"> =
				pair % 2 === 1 ? ["serial_w1", "parallel_w2"] : ["parallel_w2", "serial_w1"];
			for (const cond of order) {
				const maxConcurrentRuns = cond === "serial_w1" ? 2 : 3;
				concurrencyRuns.push(
					await runSingleTrial({
						experiment: "concurrency",
						condition: cond,
						scenario: STANDARD_SCENARIO,
						pairIndex: pair,
						mode: "host",
						maxConcurrentRuns,
						contextFoldingEnabled: true,
						simulatedWorkerDelayMs: args.delayMs,
						createdDirs,
					}),
				);
			}
		}

		// 3. Factor 2: Single-factor Context folding via openRuntime + SecretaryCoordinator
		const foldingRuns: SingleRunMetrics[] = [];
		for (let pair = 1; pair <= args.repsFolding; pair++) {
			const order: Array<"fold_off" | "fold_on"> = pair % 2 === 1 ? ["fold_off", "fold_on"] : ["fold_on", "fold_off"];
			for (const cond of order) {
				foldingRuns.push(
					await runSingleTrial({
						experiment: "context_folding",
						condition: cond,
						scenario: STANDARD_SCENARIO,
						pairIndex: pair,
						mode: "runtime_context_toggle",
						maxConcurrentRuns: 3,
						contextFoldingEnabled: cond === "fold_on",
						simulatedWorkerDelayMs: 0,
						createdDirs,
					}),
				);
			}
		}

		// 4. Independent boundary & format-variant end-to-end verification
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

		const cSerial = concurrencyRuns.filter((r) => r.condition === "serial_w1");
		const cParallel = concurrencyRuns.filter((r) => r.condition === "parallel_w2");
		const fOff = foldingRuns.filter((r) => r.condition === "fold_off");
		const fOn = foldingRuns.filter((r) => r.condition === "fold_on");

		const report = {
			schemaVersion: "m9-eval-v1",
			baselineCommit: getGitHead(),
			nodeVersion: process.version,
			offlineLoopbackOnly: true,
			disclosures: [
				"Loopback SSE gateway uses deterministic request-driven parsing; zero real LLM calls and zero token/cost claims.",
				"Serialized HTTP UTF-8 bytes are reported strictly as wire bytes, NOT tokens or API billing.",
				`Factor 1 (concurrency) injects a fixed symmetric simulatedWorkerDelayMs=${args.delayMs} per Worker HTTP request to expose scheduling overlap deterministically; wall-clock delta reflects slot scheduling, NOT autonomous model speedup.`,
				"Factor 2 (context_folding) runs with simulatedWorkerDelayMs=0 and toggles ONLY Runtime contextStrategy (false vs createReadOnlyFoldStrategy()).",
				"Approvals and mid-task correction are driven programmatically by the harness; real human UX latency is not measured.",
			],
			scenarioSizes: {
				standardPolicyChars: STANDARD_SCENARIO.policyContent.length,
				standardPolicyUtf8Bytes: Buffer.byteLength(STANDARD_SCENARIO.policyContent, "utf8"),
				standardQuotesChars: STANDARD_SCENARIO.quotesContent.length,
				standardQuotesUtf8Bytes: Buffer.byteLength(STANDARD_SCENARIO.quotesContent, "utf8"),
				boundaryPolicyChars: BOUNDARY_SCENARIO.policyContent.length,
				boundaryQuotesChars: BOUNDARY_SCENARIO.quotesContent.length,
			},
			selfControls: {
				total: selfControls.length,
				passed: selfControls.filter((c) => c.ok).length,
				failed: selfControls.filter((c) => !c.ok).length,
				cases: selfControls,
			},
			experiments: {
				concurrency: {
					entry: "src/host/secretary-host.ts:openSecretaryHost",
					singleVariable: "maxConcurrentRuns (2->maxWorkers=1 vs 3->maxWorkers=2, reservedMain=1 in both)",
					simulatedWorkerDelayMs: args.delayMs,
					groups: {
						serial_w1: summarizeGroup(cSerial),
						parallel_w2: summarizeGroup(cParallel),
					},
					rawRuns: concurrencyRuns,
				},
				contextFolding: {
					entry: "src/runtime/runtime.ts:openRuntime + SecretaryCoordinator",
					singleVariable: "contextStrategy (false vs createReadOnlyFoldStrategy())",
					simulatedWorkerDelayMs: 0,
					groups: {
						fold_off: summarizeGroup(fOff),
						fold_on: summarizeGroup(fOn),
					},
					rawRuns: foldingRuns,
				},
				boundaryVerify: {
					entry: "src/host/secretary-host.ts:openSecretaryHost",
					simulatedWorkerDelayMs: 0,
					passed: boundaryRuns.filter((r) => r.passed).length,
					total: boundaryRuns.length,
					rawRuns: boundaryRuns,
				},
			},
		};

		const printGroup = (label: string, g: ReturnType<typeof summarizeGroup>) => {
			console.log(
				`  ${label.padEnd(12)} pass=${g.passed}/${g.n} elapsed=${g.elapsedMs.median}ms [${g.elapsedMs.min}..${g.elapsedMs.max}] req=${g.totalRequests.median} wrkBytes=${g.workerRequestUtf8Bytes.median} folded=${g.foldedMarkerRequests.median} overlap=${g.maxObservedWorkerOverlap.max} (${g.workerOverlapMs.median}ms) tools=${g.toolSuccessCount.median}/${g.toolErrorCount.median}err notices=${g.internalNoticeRuns.median} m8Leak=${g.m8LeakedNotices.max}`,
			);
		};
		console.log("\n[factor-1: concurrency (openSecretaryHost, delay=" + args.delayMs + "ms/worker-req)]");
		printGroup("serial_w1", report.experiments.concurrency.groups.serial_w1);
		printGroup("parallel_w2", report.experiments.concurrency.groups.parallel_w2);
		console.log("\n[factor-2: context_folding (openRuntime + SecretaryCoordinator, delay=0ms)]");
		printGroup("fold_off", report.experiments.contextFolding.groups.fold_off);
		printGroup("fold_on", report.experiments.contextFolding.groups.fold_on);
		console.log("\n[independent boundary & format-variant checks]");
		for (const r of boundaryRuns) {
			console.log(
				`  ${r.condition.padEnd(26)} pass=${r.passed} failed=[${r.failedChecks.join(",")}] req=${r.totalRequests} wrkBytes=${r.workerRequestUtf8Bytes} folded=${r.foldedMarkerRequests} m8User=${r.m8UserItems} m8Leak=${r.m8LeakedNotices}`,
			);
		}

		if (args.writeOutput) {
			const outDir = path.resolve("eval/m9/results");
			fs.mkdirSync(outDir, { recursive: true });
			const outPath = path.join(outDir, "summary.json");
			fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
			console.log(`\nWrote sanitized evidence: ${outPath}`);
		}

		const anyFailure =
			concurrencyRuns.some((r) => !r.passed) ||
			foldingRuns.some((r) => !r.passed) ||
			boundaryRuns.some((r) => !r.passed);
		if (anyFailure) {
			process.exitCode = 1;
		}
	} finally {
		// Clean up strictly the exact temporary directories recorded at creation time.
		for (const dir of createdDirs) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
}

main().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
