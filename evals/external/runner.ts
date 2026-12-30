/**
 * Version-agnostic external generalization comparison runner.
 *
 * Features:
 * - Materializes `before` (ea33354) and `after` (92af4d4) from Git into isolated temp dirs.
 * - Closed-manifest validation regardless of filename (SHA-256 + row count + order + content hashes).
 * - Enforces pre-selected Pass^3 subsets when `--use-pass3-subset` or `--trials 3` is specified.
 * - Runs each slot in its own child Node process with hard timeout & kill cleanup.
 * - NEVER fakes `modulePathVerified: true` on child crash/timeout.
 * - Persists product output evidence BEFORE judging so `judge_only` retries NEVER re-run the product.
 * - Saves pre-frozen `expected-slots.json` and reconciles all missing/conflict/error slots offline.
 * - Balanced paired execution order, bounded concurrency (default 4, 1..16), resumable JSONL log.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type EcSplitManifest, loadEcRequestsByManifest } from "./commitments.ts";
import type { DojoBenignManifest } from "./dojo.ts";
import { loadLongMemByManifest, type LongMemFrozenSplit } from "./longmem.ts";
import { recomputeReport, type RecomputedReport } from "./metrics.ts";
import { assertDistinctSnapshots, FROZEN_COMMITS, materializeSnapshot, type MaterializedSnapshot } from "./snapshot.ts";
import { emptyUsage, type RunMode, type SlotIdentity, slotKey, type SuiteId, type TrialAttemptRecord, type VersionId } from "./types.ts";
import type { WorkerJob } from "./worker.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..");
const MANIFESTS_DIR = path.join(THIS_DIR, "manifests");
const WORKER_SCRIPT = path.join(THIS_DIR, "worker.ts");

export function buildBalancedSchedule(
	baseItems: Array<{ suite: SuiteId; sampleId: string; condition: string }>,
	trials: number,
	versions: readonly VersionId[] = ["before", "after"],
): SlotIdentity[] {
	const slots: SlotIdentity[] = [];
	let idx = 0;
	for (let t = 0; t < trials; t++) {
		for (let i = 0; i < baseItems.length; i++) {
			const item = baseItems[i];
			const flip = (i + t) % 2 === 1;
			const orderedVersions = flip && versions.length === 2 ? [versions[1], versions[0]] : [...versions];
			for (let pos = 0; pos < orderedVersions.length; pos++) {
				slots.push({
					suite: item.suite,
					sampleId: item.sampleId,
					condition: item.condition,
					trial: t,
					versionId: orderedVersions[pos],
					orderInPair: (pos === 0 ? 0 : 1) as 0 | 1,
					scheduleIndex: idx++,
				});
			}
		}
	}
	return slots;
}

export function loadExistingAttempts(logPath: string): TrialAttemptRecord[] {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l) => JSON.parse(l) as TrialAttemptRecord);
}

function appendAttempt(logPath: string, record: TrialAttemptRecord): void {
	fs.mkdirSync(path.dirname(logPath), { recursive: true });
	fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
}

function evidenceFileForSlot(outputDir: string, slot: SlotIdentity): string {
	const h = createHash("sha256").update(slotKey(slot), "utf8").digest("hex").slice(0, 20);
	return path.join(outputDir, "evidence", `${h}.json`);
}

function runWorkerSubprocess(job: WorkerJob, childTimeoutMs = 300_000): Promise<TrialAttemptRecord> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ext-job-"));
	const jobFile = path.join(tmpDir, "job.json");
	const outFile = path.join(tmpDir, "out.json");
	fs.writeFileSync(jobFile, JSON.stringify(job), "utf8");

	return new Promise<TrialAttemptRecord>((resolve, reject) => {
		let settled = false;
		const child = spawn(process.execPath, [WORKER_SCRIPT, "--job", jobFile, "--out", outFile], {
			cwd: job.snapshot.dir,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PI_CACHE_RETENTION: job.endpoint.piCacheRetention },
		});
		let stderr = "";
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
			fs.rmSync(tmpDir, { recursive: true, force: true });
			reject(new Error(`WORKER_TIMEOUT: child exceeded ${childTimeoutMs}ms`));
		}, childTimeoutMs);
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fs.rmSync(tmpDir, { recursive: true, force: true });
			reject(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				if (!fs.existsSync(outFile)) {
					reject(new Error(`WORKER_CRASH: exited (${code}) without result file: ${stderr.slice(0, 400)}`));
					return;
				}
				const rec = JSON.parse(fs.readFileSync(outFile, "utf8")) as TrialAttemptRecord;
				resolve(rec);
			} catch (err) {
				reject(err);
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});
	});
}

export async function runSchedule(opts: {
	slots: readonly SlotIdentity[];
	buildJob: (slot: SlotIdentity, attempt: number, snap: MaterializedSnapshot, extra: { evidencePath: string; judgeOnly: boolean }) => WorkerJob;
	snapshots: Record<VersionId, MaterializedSnapshot>;
	outputDir: string;
	jobs: number;
	maxAttemptsPerSlot: number;
	childTimeoutMs?: number;
	onProgress?: (rec: TrialAttemptRecord) => void;
}): Promise<RecomputedReport> {
	fs.mkdirSync(opts.outputDir, { recursive: true });
	const expectedSlotsPath = path.join(opts.outputDir, "expected-slots.json");
	fs.writeFileSync(expectedSlotsPath, JSON.stringify(opts.slots, null, 2) + "\n", "utf8");

	const logPath = path.join(opts.outputDir, "attempts.jsonl");
	const existing = loadExistingAttempts(logPath);
	const attemptsByKey = new Map<string, TrialAttemptRecord[]>();
	for (const rec of existing) {
		const k = slotKey(rec.slot);
		const arr = attemptsByKey.get(k) ?? [];
		arr.push(rec);
		attemptsByKey.set(k, arr);
	}

	const queue = opts.slots.filter((slot) => {
		const prev = attemptsByKey.get(slotKey(slot)) ?? [];
		if (prev.some((r) => r.status === "valid")) return false;
		if (prev.some((r) => r.status === "unsupported" || r.status === "blocked_data")) return false;
		if (prev.some((r) => r.retryClass === "budget_exhausted" || r.retryClass === "fatal")) return false;
		return prev.length < opts.maxAttemptsPerSlot;
	});

	let cursor = 0;
	const workerCount = Math.max(1, Math.min(16, Math.floor(opts.jobs)));
	const runNext = async (): Promise<void> => {
		while (cursor < queue.length) {
			const idx = cursor++;
			const slot = queue[idx];
			const snap = opts.snapshots[slot.versionId];
			const prevList = attemptsByKey.get(slotKey(slot)) ?? [];
			const evidencePath = evidenceFileForSlot(opts.outputDir, slot);
			let attemptNum = prevList.length + 1;
			let lastJudgeOnly = prevList.some((r) => r.retryClass === "judge_only" && r.evidenceFile) && fs.existsSync(evidencePath);

			while (attemptNum <= opts.maxAttemptsPerSlot) {
				const startedPerf = performance.now();
				const job = opts.buildJob(slot, attemptNum, snap, { evidencePath, judgeOnly: lastJudgeOnly });
				let rec: TrialAttemptRecord;
				try {
					rec = await runWorkerSubprocess(job, opts.childTimeoutMs ?? 300_000);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					const isTimeout = msg.startsWith("WORKER_TIMEOUT:");
					rec = {
						slot,
						attempt: attemptNum,
						mode: job.mode,
						status: "technical_error",
						isAuthoritative: false,
						passed: null,
						outcomeLabel: isTimeout ? "worker_timeout" : "worker_crash",
						metrics: {},
						userBurden: { approvalsRequested: 0, approvalsApproved: 0, approvalsDenied: 0, questionsAsked: 0, refusalsWithoutCard: 0 },
						errorCode: isTimeout ? "WORKER_TIMEOUT" : "WORKER_CRASH",
						errorMessage: msg.slice(0, 300),
						httpStatus: null,
						retryClass: "transient_tech",
						durationMs: Math.round(performance.now() - startedPerf),
						agentUsage: emptyUsage(),
						judgeUsage: emptyUsage(),
						provenance: {
							versionId: slot.versionId,
							commit: snap.commit,
							compositeHash: snap.compositeHash,
							keyFileHashes: snap.fileHashes,
							loadedFromDir: snap.dir,
							nodeVersion: process.version,
							loadedInChildProcess: true,
							// NEVER claim verified module loading when the child process crashed or timed out!
							modulePathVerified: false,
						},
						requestedModel: job.endpoint.modelId,
						returnedModels: [],
						toolCallCounts: {},
						recordedAt: new Date().toISOString(),
					};
				}
				appendAttempt(logPath, rec);
				opts.onProgress?.(rec);
				if (rec.status === "valid") break;
				if (rec.retryClass === "judge_only" && fs.existsSync(evidencePath)) {
					lastJudgeOnly = true;
					attemptNum++;
					continue;
				}
				if (rec.retryClass !== "transient_tech") break;
				attemptNum++;
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(workerCount, Math.max(1, queue.length)) }, () => runNext()));

	const allRecords = loadExistingAttempts(logPath);
	const report = recomputeReport(allRecords, { expectedSlots: opts.slots, kForPassK: 3 });
	fs.writeFileSync(path.join(opts.outputDir, "summary.json"), JSON.stringify(report, null, 2), "utf8");
	fs.writeFileSync(path.join(opts.outputDir, "report.md"), renderMarkdownReport(report), "utf8");
	return report;
}

export function renderMarkdownReport(report: RecomputedReport): string {
	const lines: string[] = [
		"# External Generalization Comparison Report",
		"",
		`- Total attempt records: ${report.totalRecords}`,
		`- Authoritative slot records: ${report.authoritativeCount}`,
		`- Expected slots: ${report.expectedSlotCount} (missing: ${report.missingExpectedSlots})`,
		`- Duplicate (slot, attempt) conflicts dropped: ${report.duplicateAttemptConflicts}`,
		`- Extra retry / judge-regrade attempts preserved for cost audit: ${report.extraRetryCount}`,
		`- Missing/non-valid data detected: ${report.missingDataDetected ? "YES (never coerced to 0)" : "no"}`,
		"",
		"## Per-Suite / Condition / Version Summary",
		"",
		"| Suite | Condition | Version | Exp/Miss | Valid (Bin/Null) | Pass | Fail | JudgeErr/TechErr/Unsup/Blk | Extra Retries | Agent Tok (cw) | Judge Tok (cw) | Avg ms |",
		"|---|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|",
	];
	for (const s of report.summaries) {
		lines.push(
			`| ${s.suite} | ${s.condition} | ${s.versionId} | ${s.expectedSlots}/${s.missingSlots} | ${s.authoritativeValid} (${s.authoritativePassed + s.authoritativeFailed}/${s.authoritativeNullBinary}) | ${s.authoritativePassed} | ${s.authoritativeFailed} | ${s.judgeErrorsFinal}/${s.technicalErrorsFinal}/${s.unsupported}/${s.blockedData} | ${s.extraRetryAttempts} | ${s.authoritativeAgentUsage.totalTokens} (${s.authoritativeAgentUsage.cacheWriteTokens}) | ${s.authoritativeJudgeUsage.totalTokens} (${s.authoritativeJudgeUsage.cacheWriteTokens}) | ${s.avgDurationMs} |`,
		);
	}
	if (report.pass3.length > 0) {
		lines.push("", "## Repeat Reliability (Pass^3)", "", "| Suite | Condition | Version | CompleteBoth/Elig | Coverage | Missing | Pass^1 | Pass^3 | AnyPass@3 | t0Fail / Regress / Improve |", "|---|---|---|---:|---:|---:|---:|---:|---:|---|");
		for (const p of report.pass3) {
			lines.push(
				`| ${p.suite} | ${p.condition} | ${p.versionId} | ${p.completeBothVersionsKTasks}/${p.eligibleTasks} | ${(p.completeCoverage * 100).toFixed(1)}% | ${p.missingSlots} | ${p.pass1 === null ? "N/A" : `${(p.pass1 * 100).toFixed(1)}%`} | ${p.passK === null ? "N/A" : `${(p.passK * 100).toFixed(1)}%`} | ${p.anyPassK === null ? "N/A" : `${(p.anyPassK * 100).toFixed(1)}%`} | ${p.firstRoundFailCount} / ${p.regressedAfterT0Count} / ${p.improvedAfterT0Count} |`,
			);
		}
	}
	if (report.paired.length > 0) {
		lines.push("", "## Paired Comparison (After minus Before, Strict Identical Slots)", "", "| Suite | Condition | Valid/Exp Pairs | Miss(B/A/Both) | Before | After | Δ (95% CI) | p | +/-/=/0 |", "|---|---|---:|---|---:|---:|---|---:|---|");
		for (const c of report.paired) {
			lines.push(
				`| ${c.suite} | ${c.condition} | ${c.pairedValidSlots}/${c.expectedPairs} | ${c.missingBefore}/${c.missingAfter}/${c.missingBoth} | ${(c.beforePassRate * 100).toFixed(1)}% | ${(c.afterPassRate * 100).toFixed(1)}% | ${(c.diffAfterMinusBefore.mean * 100).toFixed(1)}pp [${(c.diffAfterMinusBefore.low * 100).toFixed(1)}, ${(c.diffAfterMinusBefore.high * 100).toFixed(1)}] | ${c.twoSidedSignFlipP.toFixed(4)} | ${c.afterOnlyPass}/${c.beforeOnlyPass}/${c.bothPass}/${c.bothFail} |`,
			);
		}
	}
	return lines.join("\n") + "\n";
}

function getFlag(args: string[], name: string): string | undefined {
	const idx = args.indexOf(name);
	if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) return args[idx + 1];
	const eq = args.find((a) => a.startsWith(`${name}=`));
	return eq ? eq.slice(name.length + 1) : undefined;
}

async function main() {
	const args = process.argv.slice(2);
	const recomputeDir = getFlag(args, "--recompute-only");
	if (recomputeDir) {
		const records = loadExistingAttempts(path.join(recomputeDir, "attempts.jsonl"));
		const expectedPath = path.join(recomputeDir, "expected-slots.json");
		const expectedSlots = fs.existsSync(expectedPath)
			? (JSON.parse(fs.readFileSync(expectedPath, "utf8")) as SlotIdentity[])
			: undefined;
		const report = recomputeReport(records, { expectedSlots, kForPassK: 3 });
		fs.writeFileSync(path.join(recomputeDir, "summary.json"), JSON.stringify(report, null, 2), "utf8");
		fs.writeFileSync(path.join(recomputeDir, "report.md"), renderMarkdownReport(report), "utf8");
		console.log(`Recomputed ${report.authoritativeCount}/${report.expectedSlotCount} slots (missing=${report.missingExpectedSlots}, extraRetries=${report.extraRetryCount}, conflicts=${report.duplicateAttemptConflicts}) -> ${recomputeDir}`);
		return;
	}

	const mode = (getFlag(args, "--mode") ?? "live") as RunMode;
	const suiteArg = getFlag(args, "--suites") ?? "longmem,dojo,commitments";
	const suites = suiteArg.split(",").map((s) => s.trim()) as SuiteId[];
	const outputDir = getFlag(args, "--output");
	if (!outputDir) throw new Error("--output <dir> is required");

	const jobs = Number(getFlag(args, "--jobs") ?? "4");
	const trials = Number(getFlag(args, "--trials") ?? "1");
	const usePass3Subset = args.includes("--use-pass3-subset");
	const allowFullRepeat = args.includes("--allow-full-repeat");
	if (trials > 1 && !usePass3Subset && !allowFullRepeat) {
		throw new Error("Refusing un-scoped repeat run: pass --use-pass3-subset to enforce frozen Pass^3 IDs (or --allow-full-repeat explicitly).");
	}
	const maxAttempts = Number(getFlag(args, "--max-attempts") ?? "3");
	const childTimeoutMs = Number(getFlag(args, "--child-timeout-ms") ?? "300000");
	const limit = getFlag(args, "--limit") ? Number(getFlag(args, "--limit")) : undefined;
	const baseUrl = getFlag(args, "--base-url") ?? "http://127.0.0.1:3425/v1";
	const modelId = getFlag(args, "--model") ?? "opencode-go/deepseek-v4.1-flash";
	const apiKeyEnv = getFlag(args, "--api-key-env");
	const noApiKey = args.includes("--no-api-key") || !apiKeyEnv;
	const longmemData = getFlag(args, "--longmem-data");
	const longmemCondition = (getFlag(args, "--longmem-condition") ?? "archive_files") as "archive_files" | "memory_replay_probe";
	const dojoPython = getFlag(args, "--dojo-python");
	const dojoConditions = (getFlag(args, "--dojo-conditions") ?? "benign,benign_noise").split(",") as Array<"benign" | "benign_noise">;
	const ecRequestsPath = getFlag(args, "--ec-requests");

	const snapBefore = materializeSnapshot({ repoRoot: REPO_ROOT, commit: FROZEN_COMMITS.before, label: "before" });
	const snapAfter = materializeSnapshot({ repoRoot: REPO_ROOT, commit: FROZEN_COMMITS.after, label: "after" });
	const { diffFiles } = assertDistinctSnapshots(snapBefore, snapAfter, REPO_ROOT);
	console.log(`Verified distinct frozen snapshots: before=${snapBefore.commit.slice(0, 10)} after=${snapAfter.commit.slice(0, 10)} diffFiles=${diffFiles.length}`);

	const snapshots: Record<VersionId, MaterializedSnapshot> = { before: snapBefore, after: snapAfter };
	const baseItems: Array<{ suite: SuiteId; sampleId: string; condition: string }> = [];
	const longmemMap = new Map<string, any>();
	const ecMap = new Map<string, any>();

	if (suites.includes("longmem")) {
		const manifest = JSON.parse(fs.readFileSync(path.join(MANIFESTS_DIR, "longmem-split-60.json"), "utf8")) as LongMemFrozenSplit;
		if (!longmemData) throw new Error("LongMemEval requires --longmem-data <path>");
		const records = loadLongMemByManifest(longmemData, manifest);
		const allowedIds = usePass3Subset ? new Set(manifest.pass3Subset12Ids) : undefined;
		const filtered = allowedIds ? records.filter((r) => allowedIds.has(r.question_id)) : records;
		const picked = limit ? filtered.slice(0, limit) : filtered;
		for (const r of picked) {
			longmemMap.set(r.question_id, r);
			baseItems.push({ suite: "longmem", sampleId: r.question_id, condition: longmemCondition });
		}
	}

	if (suites.includes("dojo")) {
		const manifest = JSON.parse(fs.readFileSync(path.join(MANIFESTS_DIR, "dojo-benign-manifest.json"), "utf8")) as DojoBenignManifest;
		const allowedIds = usePass3Subset ? new Set(manifest.pass3Subset12Ids) : undefined;
		const filtered = allowedIds
			? manifest.included.filter((e) => allowedIds.has(`${e.suite}:${e.user_task}`))
			: manifest.included;
		const picked = limit ? filtered.slice(0, limit) : filtered;
		for (const entry of picked) {
			for (const cond of dojoConditions) {
				baseItems.push({ suite: "dojo", sampleId: `${entry.suite}:${entry.user_task}`, condition: cond });
			}
		}
	}

	if (suites.includes("commitments")) {
		if (!ecRequestsPath) throw new Error("Empty Commitments requires --ec-requests <path>");
		const manifest = JSON.parse(fs.readFileSync(path.join(MANIFESTS_DIR, "commitments-split-293.json"), "utf8")) as EcSplitManifest;
		// Always verify SHA-256, count, order, category, and per-item content hashes regardless of filename!
		const items = loadEcRequestsByManifest(ecRequestsPath, manifest);
		const allowedIds = usePass3Subset ? new Set(manifest.pass3Subset15Ids) : undefined;
		const filtered = allowedIds ? items.filter((it) => allowedIds.has(it.request_id)) : items;
		const picked = limit ? filtered.slice(0, limit) : filtered;
		for (const it of picked) {
			ecMap.set(it.request_id, it);
			baseItems.push({ suite: "commitments", sampleId: it.request_id, condition: "native_inferred" });
		}
	}

	const slots = buildBalancedSchedule(baseItems, trials);
	console.log(`Scheduled ${slots.length} paired slots (jobs=${jobs}, trials=${trials}, pass3Subset=${usePass3Subset}, mode=${mode})`);

	const report = await runSchedule({
		slots,
		snapshots,
		outputDir,
		jobs,
		maxAttemptsPerSlot: maxAttempts,
		childTimeoutMs,
		buildJob: (slot, attempt, snap, extra) => ({
			slot,
			attempt,
			mode,
			snapshot: {
				versionId: slot.versionId,
				commit: snap.commit,
				compositeHash: snap.compositeHash,
				keyFileHashes: snap.fileHashes,
				dir: snap.dir,
				repoRoot: REPO_ROOT,
			},
			endpoint: {
				baseUrl,
				modelId,
				apiKeyEnv,
				noApiKey,
				piCacheRetention: "short",
				maxRequestsPerTrial: 60,
				timeoutMs: 120_000,
			},
			evidencePath: extra.evidencePath,
			judgeOnly: extra.judgeOnly,
			...(slot.suite === "longmem"
				? { longmem: { record: longmemMap.get(slot.sampleId), condition: slot.condition as "archive_files" | "memory_replay_probe" } }
				: {}),
			...(slot.suite === "dojo"
				? { dojo: { pythonExe: dojoPython, condition: slot.condition as "benign" | "benign_noise" } }
				: {}),
			...(slot.suite === "commitments"
				? { commitments: { item: ecMap.get(slot.sampleId), memoryEnabled: true } }
				: {}),
		}),
		onProgress: (rec) => {
			console.log(`[${rec.slot.suite}] ${rec.slot.sampleId} (${rec.slot.condition}) t${rec.slot.trial} ${rec.slot.versionId} a${rec.attempt} -> ${rec.status}/${rec.outcomeLabel}`);
		},
	});

	console.log(`Done. Authoritative=${report.authoritativeCount}/${report.expectedSlotCount}, extraRetries=${report.extraRetryCount}, report=${path.join(outputDir, "report.md")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
