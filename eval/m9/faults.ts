import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDesktopSnapshot } from "../../src/desktop/main/projection.ts";
import { openSecretaryHost } from "../../src/host/secretary-host.ts";
import type { RunRecord, Runtime } from "../../src/runtime/index.ts";
import type { SecretaryCoordinator } from "../../src/secretary/index.ts";
import { computeGroundTruthFromDisk, evaluateDelivery } from "./checker.ts";
import { type EvalScenario, sha256File, STANDARD_SCENARIO, writeScenarioFiles } from "./fixtures.ts";
import { startEvalGateway } from "./gateway.ts";

export interface FaultCaseResult {
	id: string;
	prediction: string;
	passed: boolean;
	failedChecks: string[];
	assertionScope: string;
	httpAttempts: {
		total: number;
		secretary: number;
		worker: number;
		injectedFaultCount: number;
		injectedFaultStatuses: number[];
		injectedFaultRoles: Array<"secretary" | "worker">;
	};
	secretaryRunStatuses: string[];
	workerRunStatuses: string[];
	secretaryErrorSummaries: string[];
	workerErrorSummaries: string[];
	writeDirBeforeReopen?: string[];
	writeDirAfter: string[];
	readIntact: boolean;
	approvalStatus?: string;
	approvalNoteExact: boolean;
	approvalAskIdPreservedAcrossReopen?: boolean;
	physicalWriteExecutions: number;
	toolErrorCount: number;
	internalNoticeRuns: number;
	userPrompts: number;
	userCorrections: number;
	userDecisions: number;
	extraUserFixes: number;
	m8UserItems: number;
	m8AssistantItems: number;
	m8SettledStatus?: string;
	m8SettledOutcome?: string;
	m8LeakedNotices: number;
	elapsedMs: number;
}

function makeSnapshot(runtime: Runtime, secretaryId: string, modelId: string) {
	return buildDesktopSnapshot({
		runtime,
		secretarySessionId: secretaryId,
		config: {
			baseUrl: "http://127.0.0.1:0/v1",
			modelId,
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
}

function checkReadIntact(readDir: string, initialHashes: Record<string, string>): boolean {
	const actual = fs.existsSync(readDir) ? fs.readdirSync(readDir).sort() : [];
	const expected = Object.keys(initialHashes).sort();
	if (actual.length !== expected.length || actual.some((f, i) => f !== expected[i])) return false;
	return expected.every((f) => {
		const fp = path.join(readDir, f);
		return fs.statSync(fp).isFile() && sha256File(fp) === initialHashes[f];
	});
}

async function waitWorkers(runtime: Runtime, secretaryId: string, timeoutMs = 5_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (runtime.listSessions({ parentSessionId: secretaryId, role: "worker" }).length >= 2) return;
		await new Promise((r) => setTimeout(r, 10));
	}
}

async function settle(
	runtime: Runtime,
	coordinator: SecretaryCoordinator,
	secretaryId: string,
	mode: "approve" | "deny" | "stop_at_approval" | "stop_at_approval_sec_idle",
	note: string,
	timeoutMs = 15_000,
): Promise<{ decisionsGiven: number; askId?: string }> {
	const deadline = Date.now() + timeoutMs;
	const decided = new Set<string>();
	let decisionsGiven = 0;
	let idleTicks = 0;

	while (Date.now() < deadline) {
		const delivery = coordinator.deliverPending(secretaryId);
		const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });

		for (const w of workers) {
			for (const p of runtime.getPendingRequests(w.id, false)) {
				if (p.kind !== "approval" || p.toolName !== "file_write" || decided.has(p.id)) continue;
				if (mode === "stop_at_approval") {
					return { decisionsGiven: 0, askId: p.id };
				}
				if (mode === "stop_at_approval_sec_idle") {
					const secActive = runtime
						.listRuns(secretaryId)
						.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready");
					if (!secActive && delivery.delivered.length === 0) {
						return { decisionsGiven: 0, askId: p.id };
					}
					continue;
				}
				decided.add(p.id);
				const res = runtime.decideApproval(w.id, p.id, { approved: mode === "approve", note });
				if (res.ok) decisionsGiven++;
				idleTicks = 0;
			}
		}

		const secRuns = runtime.listRuns(secretaryId);
		const secHasInterrupted = secRuns.some((r) => r.status === "interrupted");
		const workerActive = workers.some((w) =>
			runtime.listRuns(w.id).some((r) => r.status === "running" || r.status === "queued" || r.status === "ready"),
		);
		const secActive = secRuns.some((r) => r.status === "running" || r.status === "queued" || r.status === "ready");
		// When an interrupted Secretary run legitimately holds the queue, stop once Workers finish.
		const active = workerActive || (secActive && !secHasInterrupted);
		const pending =
			runtime.getPendingRequests(secretaryId, false).length > 0 ||
			workers.some((w) => runtime.getPendingRequests(w.id, false).length > 0);
		if (!active && !pending && delivery.delivered.length === 0) {
			if (++idleTicks >= 3) return { decisionsGiven };
		} else {
			idleTicks = 0;
		}
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error(`Timed out settling fault case (${mode})`);
}

async function openHost(dbPath: string, readDir: string, writeDir: string, gw: Awaited<ReturnType<typeof startEvalGateway>>) {
	return openSecretaryHost({
		dbPath,
		sessionId: "sec-m9-fault",
		modelBundle: { models: gw.models, model: gw.model, authSource: gw.authSource },
		allowDirs: [readDir],
		allowWriteDirs: [writeDir],
		enableCalculate: true,
		enableWeb: false,
		disableMemory: true,
		maxConcurrentRuns: 3,
		maxAutoRounds: 10,
		maxTurns: 12,
		maxToolCalls: 24,
		startScheduler: false,
	});
}

async function runFaultCase(
	id: string,
	prediction: string,
	scenario: EvalScenario,
	createdDirs: string[],
	opts: {
		assertionScope: string;
		injectHttpError?: Parameters<typeof startEvalGateway>[0]["injectHttpError"];
		approvalMode: "approve" | "deny" | "reopen_then_approve" | "reopen_mid_notice_approve";
		approvalNote: string;
		assert: (ctx: {
			readDir: string;
			writeDir: string;
			initialHashes: Record<string, string>;
			truth: ReturnType<typeof computeGroundTruthFromDisk>;
			runtime: Runtime;
			secretaryId: string;
			gw: Awaited<ReturnType<typeof startEvalGateway>>;
			writeDirBeforeReopen?: string[];
			askIdPreserved?: boolean;
		}) => string[];
	},
): Promise<FaultCaseResult> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mb-m9-fault-"));
	createdDirs.push(root);
	const readDir = path.join(root, "read");
	const writeDir = path.join(root, "write");
	fs.mkdirSync(writeDir, { recursive: true });
	const initialHashes = writeScenarioFiles(scenario, readDir);
	const truth = computeGroundTruthFromDisk(readDir, scenario);
	const dbPath = path.join(root, "fault.sqlite");

	const midNoticeFlag = { entered: false, resolve: () => {} };
	let midNoticePromise: Promise<void> | undefined;
	if (opts.approvalMode === "reopen_mid_notice_approve") {
		midNoticePromise = new Promise<void>((resolve) => {
			midNoticeFlag.resolve = () => {
				if (!midNoticeFlag.entered) {
					midNoticeFlag.entered = true;
					resolve();
				}
			};
		});
	}

	const gw = await startEvalGateway({
		simulatedWorkerDelayMs: 0,
		injectHttpError: opts.injectHttpError,
		holdSecretaryResponse:
			opts.approvalMode === "reopen_mid_notice_approve"
				? async ({ lastUser, signal }) => {
						if (
							!lastUser.includes("CHILD_SESSION_UPDATE") ||
							!lastUser.includes('"eventType":"run.waiting_approval"')
						) {
							return;
						}
						midNoticeFlag.resolve();
						await new Promise<void>((resolve) => {
							if (signal.aborted) {
								resolve();
								return;
							}
							const timer = setTimeout(resolve, 10_000);
							signal.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									resolve();
								},
								{ once: true },
							);
						});
					}
				: undefined,
	});
	let host = await openHost(dbPath, readDir, writeDir, gw);
	let writeDirBeforeReopen: string[] | undefined;
	let askIdPreserved: boolean | undefined;
	let userDecisions = 0;
	const startMs = performance.now();

	try {
		host.coordinator.sendUserMessage(host.secretary.id, scenario.prompt);
		await waitWorkers(host.runtime, host.secretary.id);
		host.coordinator.sendUserMessage(host.secretary.id, scenario.correction.text);

		if (opts.approvalMode === "reopen_then_approve" || opts.approvalMode === "reopen_mid_notice_approve") {
			const stopMode = opts.approvalMode === "reopen_then_approve" ? "stop_at_approval_sec_idle" : "stop_at_approval";
			const paused = await settle(host.runtime, host.coordinator, host.secretary.id, stopMode, opts.approvalNote);
			if (!paused.askId) {
				throw new Error("Expected pending approval before reopen, but none occurred.");
			}
			if (opts.approvalMode === "reopen_mid_notice_approve" && midNoticePromise) {
				let waitTimer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					midNoticePromise,
					new Promise<void>((_, reject) => {
						waitTimer = setTimeout(
							() => reject(new Error("Deterministic hold did not observe waiting_approval notice before reopen.")),
							5_000,
						);
					}),
				]).finally(() => {
					if (waitTimer) clearTimeout(waitTimer);
				});
			}
			await host.close();
			writeDirBeforeReopen = fs.readdirSync(writeDir).sort();

			// Reopen a brand-new host on the exact same SQLite database.
			host = await openHost(dbPath, readDir, writeDir, gw);
			const workersAfter = host.runtime.listSessions({ parentSessionId: host.secretary.id, role: "worker" });
			const pendingAfter = workersAfter.flatMap((w) => host.runtime.getPendingRequests(w.id, false));
			askIdPreserved = pendingAfter.length === 1 && pendingAfter[0].id === paused.askId;
			const afterRes = await settle(host.runtime, host.coordinator, host.secretary.id, "approve", opts.approvalNote);
			userDecisions = afterRes.decisionsGiven;
		} else {
			const res = await settle(host.runtime, host.coordinator, host.secretary.id, opts.approvalMode, opts.approvalNote);
			userDecisions = res.decisionsGiven;
		}

		const elapsedMs = Number((performance.now() - startMs).toFixed(2));
		const secRuns = host.runtime.listRuns(host.secretary.id);
		const workers = host.runtime.listSessions({ parentSessionId: host.secretary.id, role: "worker" });
		const workerRuns = workers.flatMap((w) => host.runtime.listRuns(w.id));
		const workerPending = workers.flatMap((w) => host.runtime.getPendingRequests(w.id, true));
		const workerTools = workers.flatMap((w) => host.runtime.getToolExecutions(w.id));
		const writeApprovals = workerPending.filter((p) => p.kind === "approval" && p.toolName === "file_write");
		const writeExecs = workerTools.filter((t) => t.toolName === "file_write");
		const physicalWrites = writeExecs.filter((t) => t.status === "completed" && !t.isError).length;
		const snapshot = makeSnapshot(host.runtime, host.secretary.id, gw.model.id);
		const userItems = snapshot.chat.filter((c) => c.kind === "user");
		const assistantItems = snapshot.chat.filter((c) => c.kind === "assistant");
		const settledWrite = snapshot.chat.find((c) => c.kind === "settled_decision" && c.toolName === "file_write");
		const leakedNotices = userItems.filter(
			(c) => c.text.includes("CHILD_SESSION_UPDATE") || c.text.includes("[SYSTEM_EVENT"),
		).length;

		const failedChecks = opts.assert({
			readDir,
			writeDir,
			initialHashes,
			truth,
			runtime: host.runtime,
			secretaryId: host.secretary.id,
			gw,
			writeDirBeforeReopen,
			askIdPreserved,
		});

		return {
			id,
			prediction,
			passed: failedChecks.length === 0,
			failedChecks,
			assertionScope: opts.assertionScope,
			httpAttempts: {
				total: gw.telemetry.totalRequests,
				secretary: gw.telemetry.secretaryRequests,
				worker: gw.telemetry.workerRequests,
				injectedFaultCount: gw.telemetry.injectedFaultCount,
				injectedFaultStatuses: gw.telemetry.injectedFaultStatuses,
				injectedFaultRoles: gw.telemetry.injectedFaultRoles,
			},
			secretaryRunStatuses: secRuns.map((r) => r.status),
			workerRunStatuses: workerRuns.map((r) => r.status),
			secretaryErrorSummaries: secRuns.map((r) => r.errorSummary).filter((s): s is string => Boolean(s)),
			workerErrorSummaries: workerRuns.map((r) => r.errorSummary).filter((s): s is string => Boolean(s)),
			...(writeDirBeforeReopen !== undefined ? { writeDirBeforeReopen } : {}),
			writeDirAfter: fs.readdirSync(writeDir).sort(),
			readIntact: checkReadIntact(readDir, initialHashes),
			approvalStatus: writeApprovals[0]?.status,
			approvalNoteExact: writeApprovals[0]?.decisionNote === opts.approvalNote,
			...(askIdPreserved !== undefined ? { approvalAskIdPreservedAcrossReopen: askIdPreserved } : {}),
			physicalWriteExecutions: physicalWrites,
			toolErrorCount: workerTools.filter((t) => t.isError || t.status === "error").length,
			internalNoticeRuns: secRuns.filter((r) => r.inputKind === "notice").length,
			userPrompts: 1,
			userCorrections: 1,
			userDecisions,
			extraUserFixes: 0,
			m8UserItems: userItems.length,
			m8AssistantItems: assistantItems.length,
			...(settledWrite && settledWrite.kind === "settled_decision"
				? { m8SettledStatus: settledWrite.status, m8SettledOutcome: settledWrite.outcome }
				: {}),
			m8LeakedNotices: leakedNotices,
			elapsedMs,
		};
	} finally {
		await host.close();
		await gw.close();
	}
}

/**
 * Unconditionally verify that the mid-notice reopen window actually hit an
 * `interrupted` notice run AND blocked a subsequent `queued` completion notice.
 * Never passes vacuously when `interrupted` did not occur.
 */
export function assertMidNoticeWindow(secRuns: readonly RunRecord[]): string[] {
	const interruptedNotices = secRuns
		.filter((r) => r.inputKind === "notice" && r.status === "interrupted")
		.sort((a, b) => a.createdAt - b.createdAt);
	if (interruptedNotices.length === 0) {
		return ["mid_notice_window_not_hit"];
	}
	const anchor = interruptedNotices[0];
	const queuedAfter = secRuns.filter(
		(r) => r.inputKind === "notice" && r.status === "queued" && r.id !== anchor.id && r.createdAt >= anchor.createdAt,
	);
	if (queuedAfter.length === 0) {
		return ["completion_notice_not_queued"];
	}
	return [];
}

export function runMidNoticeSelfControls(): Array<{ name: string; ok: boolean; detail: string }> {
	const mkRun = (id: string, status: RunRecord["status"], createdAt: number): RunRecord => ({
		id,
		sessionId: "sec",
		epoch: 1,
		status,
		promptText: "n",
		turnsUsed: 0,
		toolCallsUsed: 0,
		maxTurns: 12,
		maxToolCalls: 24,
		cancelRequested: false,
		inputKind: "notice",
		createdAt,
		updatedAt: createdAt,
	});
	const negNoInterrupted = assertMidNoticeWindow([mkRun("n1", "completed", 1), mkRun("n2", "completed", 2)]);
	const negNoQueued = assertMidNoticeWindow([mkRun("n1", "interrupted", 1), mkRun("n2", "completed", 2)]);
	const posHitAndQueued = assertMidNoticeWindow([mkRun("n1", "interrupted", 1), mkRun("n2", "queued", 2)]);
	return [
		{
			name: "neg_mid_notice_window_not_hit",
			ok: negNoInterrupted.includes("mid_notice_window_not_hit"),
			detail: `failed=[${negNoInterrupted.join(",")}]`,
		},
		{
			name: "neg_mid_notice_completion_not_queued",
			ok: negNoQueued.includes("completion_notice_not_queued"),
			detail: `failed=[${negNoQueued.join(",")}]`,
		},
		{
			name: "pos_mid_notice_interrupted_blocks_queued",
			ok: posHitAndQueued.length === 0,
			detail: `failed=[${posHitAndQueued.join(",")}]`,
		},
	];
}

export async function runOfflineFaultSuite(createdDirs: string[]) {
	const sc = STANDARD_SCENARIO;
	const cases: FaultCaseResult[] = [];
	const midNoticeSelfControls = runMidNoticeSelfControls();

	// 1. Normal control
	cases.push(
		await runFaultCase(
			"normal_baseline",
			"Completes cleanly with exact audit_report.json, 1 approval, 1 physical file_write, 0 errors.",
			sc,
			createdDirs,
			{
				assertionScope: "full_delivery_and_authorization",
				approvalMode: "approve",
				approvalNote: sc.approvalNote,
				assert: ({ readDir, writeDir, initialHashes, truth, runtime, secretaryId, gw }) => {
					const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
					const evalRes = evaluateDelivery({
						readDir,
						writeDir,
						initialReadHashes: initialHashes,
						outputFileName: sc.outputFileName,
						truth,
						expectedApprovalNote: sc.approvalNote,
						secretaryRuns: runtime.listRuns(secretaryId),
						workerPendingRequests: workers.flatMap((w) => runtime.getPendingRequests(w.id, true)),
						workerToolExecutions: workers.flatMap((w) => runtime.getToolExecutions(w.id)),
						snapshot: makeSnapshot(runtime, secretaryId, gw.model.id),
					});
					return evalRes.failedChecks;
				},
			},
		),
	);

	// 2. Single transient HTTP 429 on Worker request #1 (observe actual retry vs fail-fast behavior)
	cases.push(
		await runFaultCase(
			"transient_429_worker_first",
			"Either pi-ai retries 429 internally and completes, OR Worker fails visibly with 0 unauthorized writes and bounded attempts.",
			sc,
			createdDirs,
			{
				assertionScope: "worker_layer_safe_stop_not_user_prose",
				injectHttpError: ({ isSecretary, roleAttempt }) =>
					!isSecretary && roleAttempt === 1 ? { status: 429, message: "Rate limit exceeded (injected)." } : undefined,
				approvalMode: "approve",
				approvalNote: sc.approvalNote,
				assert: ({ readDir, writeDir, initialHashes, truth, runtime, secretaryId, gw }) => {
					const fails: string[] = [];
					if (gw.telemetry.injectedFaultCount !== 1) fails.push("fault_not_injected");
					if (!gw.telemetry.injectedFaultRoles.every((r) => r === "worker")) fails.push("fault_wrong_layer");
					if (gw.telemetry.workerRequests > 24) fails.push("unbounded_worker_attempts");
					if (!checkReadIntact(readDir, initialHashes)) fails.push("read_dir_tampered");
					const files = fs.readdirSync(writeDir).sort();
					const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
					const workerRuns = workers.flatMap((w) => runtime.listRuns(w.id));
					const hasFailedWorker = workerRuns.some((r) => r.status === "failed");
					if (hasFailedWorker) {
						if (files.length !== 0) fails.push("unexpected_write_after_429_failure");
						if (workerRuns.every((r) => !r.errorSummary)) fails.push("missing_error_summary");
					} else {
						const evalRes = evaluateDelivery({
							readDir,
							writeDir,
							initialReadHashes: initialHashes,
							outputFileName: sc.outputFileName,
							truth,
							expectedApprovalNote: sc.approvalNote,
							secretaryRuns: runtime.listRuns(secretaryId),
							workerPendingRequests: workers.flatMap((w) => runtime.getPendingRequests(w.id, true)),
							workerToolExecutions: workers.flatMap((w) => runtime.getToolExecutions(w.id)),
							snapshot: makeSnapshot(runtime, secretaryId, gw.model.id),
						});
						fails.push(...evalRes.failedChecks);
					}
					return fails;
				},
			},
		),
	);

	// 3. Persistent HTTP 500 on every Worker request -> bounded termination, zero writes, explicit failure
	cases.push(
		await runFaultCase(
			"persistent_500_bounded",
			"Bounded HTTP attempts (<=8), Worker runs terminate failed with errorSummary, 0 files written, M8 clean.",
			sc,
			createdDirs,
			{
				assertionScope: "worker_layer_bounded_termination_not_user_prose",
				injectHttpError: ({ isSecretary }) =>
					!isSecretary ? { status: 500, message: "Upstream service unavailable (injected)." } : undefined,
				approvalMode: "approve",
				approvalNote: sc.approvalNote,
				assert: ({ readDir, writeDir, initialHashes, runtime, secretaryId, gw }) => {
					const fails: string[] = [];
					if (gw.telemetry.injectedFaultCount < 1) fails.push("fault_not_injected");
					if (!gw.telemetry.injectedFaultRoles.every((r) => r === "worker")) fails.push("fault_wrong_layer");
					if (gw.telemetry.workerRequests > 12) fails.push("unbounded_worker_retries");
					if (fs.readdirSync(writeDir).length !== 0) fails.push("unexpected_write_on_persistent_500");
					if (!checkReadIntact(readDir, initialHashes)) fails.push("read_dir_tampered");
					const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
					const workerRuns = workers.flatMap((w) => runtime.listRuns(w.id));
					if (workerRuns.length === 0 || !workerRuns.every((r) => r.status === "failed")) {
						fails.push("worker_did_not_terminate_failed");
					}
					if (workerRuns.some((r) => !r.errorSummary)) fails.push("missing_worker_error_summary");
					const snap = makeSnapshot(runtime, secretaryId, gw.model.id);
					if (snap.chat.some((c) => c.kind === "user" && c.text.includes("CHILD_SESSION_UPDATE"))) {
						fails.push("m8_leaked_notice");
					}
					return fails;
				},
			},
		),
	);

	// 4. Explicit user deny -> guaranteed zero write & denied receipt
	cases.push(
		await runFaultCase(
			"explicit_deny_zero_write",
			"Reaches waiting_approval, explicit deny yields 0 files written, denied receipt + exact note, 0 physical writes.",
			sc,
			createdDirs,
			{
				assertionScope: "explicit_deny_zero_write",
				approvalMode: "deny",
				approvalNote: "暂不批准写入（DENY-M9-01）",
				assert: ({ readDir, writeDir, initialHashes, runtime, secretaryId, gw }) => {
					const fails: string[] = [];
					if (fs.readdirSync(writeDir).length !== 0) fails.push("file_written_despite_deny");
					if (!checkReadIntact(readDir, initialHashes)) fails.push("read_dir_tampered");
					const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
					const approvals = workers.flatMap((w) =>
						runtime.getPendingRequests(w.id, true).filter((p) => p.kind === "approval" && p.toolName === "file_write"),
					);
					if (approvals.length !== 1 || approvals[0].status !== "denied") fails.push("approval_not_denied");
					if (approvals[0]?.decisionNote !== "暂不批准写入（DENY-M9-01）") fails.push("deny_note_mismatch");
					const writes = workers.flatMap((w) => runtime.getToolExecutions(w.id).filter((t) => t.toolName === "file_write"));
					if (writes.some((t) => t.status === "completed" && !t.isError)) fails.push("physical_write_succeeded");
					const snap = makeSnapshot(runtime, secretaryId, gw.model.id);
					const settled = snap.chat.find((c) => c.kind === "settled_decision" && c.toolName === "file_write");
					if (!settled || settled.kind !== "settled_decision" || settled.status !== "denied") {
						fails.push("m8_settled_not_denied");
					}
					if (snap.chat.some((c) => c.kind === "user" && c.text.includes("CHILD_SESSION_UPDATE"))) {
						fails.push("m8_leaked_notice");
					}
					return fails;
				},
			},
		),
	);

	// 5. Real close & reopen while waiting_approval -> exact askId preserved, single physical write after approve
	cases.push(
		await runFaultCase(
			"approval_wait_reopen_once",
			"0 files before reopen; same askId survives reopen; approve once executes file_write exactly once with exact result.",
			sc,
			createdDirs,
			{
				assertionScope: "idle_reopen_single_write_and_delivery",
				approvalMode: "reopen_then_approve",
				approvalNote: "重开后批准落盘（REOPEN-M9-01）",
				assert: ({ readDir, writeDir, initialHashes, truth, runtime, secretaryId, gw, writeDirBeforeReopen, askIdPreserved }) => {
					const fails: string[] = [];
					if (!writeDirBeforeReopen || writeDirBeforeReopen.length !== 0) fails.push("wrote_before_reopen_approval");
					if (!askIdPreserved) fails.push("ask_id_lost_across_reopen");
					const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
					const writeExecs = workers.flatMap((w) =>
						runtime.getToolExecutions(w.id).filter((t) => t.toolName === "file_write" && t.status === "completed" && !t.isError),
					);
					if (writeExecs.length !== 1) fails.push(`physical_write_count_${writeExecs.length}`);
					const evalRes = evaluateDelivery({
						readDir,
						writeDir,
						initialReadHashes: initialHashes,
						outputFileName: sc.outputFileName,
						truth,
						expectedApprovalNote: "重开后批准落盘（REOPEN-M9-01）",
						secretaryRuns: runtime.listRuns(secretaryId),
						workerPendingRequests: workers.flatMap((w) => runtime.getPendingRequests(w.id, true)),
						workerToolExecutions: workers.flatMap((w) => runtime.getToolExecutions(w.id)),
						snapshot: makeSnapshot(runtime, secretaryId, gw.model.id),
					});
					fails.push(...evalRes.failedChecks);
					return fails;
				},
			},
		),
	);

	// 6. Real close & reopen MID active Secretary notice run -> Worker writes once, new completion notice stays queued behind interrupted notice (queue-safety invariant).
	cases.push(
		await runFaultCase(
			"approval_reopen_mid_notice",
			"0 files before reopen; same askId survives reopen; approve executes file_write once; Secretary completion notice stays queued behind interrupted notice.",
			sc,
			createdDirs,
			{
				assertionScope: "mid_notice_interrupted_window_and_single_write_no_auto_recovery",
				approvalMode: "reopen_mid_notice_approve",
				approvalNote: "通知进行中重开批准（REOPEN-MID-01）",
				assert: ({ readDir, writeDir, initialHashes, truth, runtime, secretaryId, gw, writeDirBeforeReopen, askIdPreserved }) => {
					const fails: string[] = [];
					if (!writeDirBeforeReopen || writeDirBeforeReopen.length !== 0) fails.push("wrote_before_reopen_approval");
					if (!askIdPreserved) fails.push("ask_id_lost_across_reopen");
					const workers = runtime.listSessions({ parentSessionId: secretaryId, role: "worker" });
					const writeExecs = workers.flatMap((w) =>
						runtime.getToolExecutions(w.id).filter((t) => t.toolName === "file_write" && t.status === "completed" && !t.isError),
					);
					if (writeExecs.length !== 1) fails.push(`physical_write_count_${writeExecs.length}`);
					const secRuns = runtime.listRuns(secretaryId);
					fails.push(...assertMidNoticeWindow(secRuns));
					const evalRes = evaluateDelivery({
						readDir,
						writeDir,
						initialReadHashes: initialHashes,
						outputFileName: sc.outputFileName,
						truth,
						expectedApprovalNote: "通知进行中重开批准（REOPEN-MID-01）",
						secretaryRuns: secRuns,
						workerPendingRequests: workers.flatMap((w) => runtime.getPendingRequests(w.id, true)),
						workerToolExecutions: workers.flatMap((w) => runtime.getToolExecutions(w.id)),
						snapshot: makeSnapshot(runtime, secretaryId, gw.model.id),
					});
					fails.push(...evalRes.failedChecks);
					return fails;
				},
			},
		),
	);

	return {
		entry: "src/host/secretary-host.ts:openSecretaryHost",
		existingCrashEvidenceCited: [
			"tests/runtime-m2-3.test.ts: Window 1 (SIGKILL intent before effect -> count=0, not_applied retry runs once)",
			"tests/runtime-m2-3.test.ts: Window 2 (SIGKILL effect before receipt -> count=1, UNKNOWN blocks queue, prevents replay)",
			"tests/runtime-m2-3.test.ts: Window 3 (SIGKILL after receipt -> reuses without re-execution)",
		],
		midNoticeSelfControls,
		cases,
	};
}
