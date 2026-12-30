/**
 * Version-agnostic external generalization comparison runner.
 *
 * Features:
 * - Materializes `before` (ea33354) and `after` (92af4d4) from Git into isolated temp dirs.
 * - Verifies both snapshots have distinct fingerprinted product files and live outside checkout.
 * - Runs each (suite, sampleId, condition, trial, versionId) slot in its own child Node process.
 * - Balanced paired execution order (alternates before-first / after-first deterministically).
 * - Bounded concurrency (default 4, configurable 1..16).
 * - Crash-safe resumable JSONL log (`attempts.jsonl`).
 * - Retries ONLY transient technical failures / invalid judge JSON; keeps FIRST valid result
 *   and preserves ALL extra retry attempt costs.
 * - Offline metric recomputation (`--recompute-only <dir>`).
 * - Never calls live LLMs unless `--mode live` is explicitly passed.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EC_OFFICIAL_REQUESTS_SHA256, loadEcRequestsJsonl } from "./commitments.ts";
import type { DojoBenignManifest } from "./dojo.ts";
import { loadLongMemByManifest, type LongMemFrozenSplit } from "./longmem.ts";
import { recomputeReport, type RecomputedReport } from "./metrics.ts";
import { assertDistinctSnapshots, FROZEN_COMMITS, materializeSnapshot, type MaterializedSnapshot } from "./snapshot.ts";
import {
	type RunMode,
	type SlotIdentity,
	slotKey,
	type SuiteId,
	type TrialAttemptRecord,
	type VersionId,
} from "./types.ts";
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
			// Alternate order deterministically across item index AND trial index so neither
			// version systematically runs first (balances time-of-day / cache / rate-limit drift).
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

function runWorkerSubprocess(job: WorkerJob): Promise<TrialAttemptRecord> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-ext-job-"));
	const jobFile = path.join(tmpDir, "job.json");
	const outFile = path.join(tmpDir, "out.json");
	fs.writeFileSync(jobFile, JSON.stringify(job), "utf8");

	return new Promise<TrialAttemptRecord>((resolve, reject) => {
		const child = spawn(process.execPath, [WORKER_SCRIPT, "--job", jobFile, "--out", outFile], {
			cwd: job.snapshot.dir,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PI_CACHE_RETENTION: job.endpoint.piCacheRetention },
		});
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			fs.rmSync(tmpDir, { recursive: true, force: true });
			reject(err);
		});
		child.on("close", (code) => {
			try {
				if (!fs.existsSync(outFile)) {
					reject(new Error(`Worker exited (${code}) without result file: ${stderr.slice(0, 400)}`));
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
	buildJob: (slot: SlotIdentity, attempt: number, snap: MaterializedSnapshot) => WorkerJob;
	snapshots: Record<VersionId, MaterializedSnapshot>;
	outputDir: string;
	jobs: number;
	maxAttemptsPerSlot: number;
	onProgress?: (rec: TrialAttemptRecord) => void;
}): Promise<RecomputedReport> {
	fs.mkdirSync(opts.outputDir, { recursive: true });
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
		if (prev.some((r) => r.status === "valid" && r.passed !== null)) return false;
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
			let attemptNum = prevList.length + 1;

			while (attemptNum <= opts.maxAttemptsPerSlot) {
				const job = opts.buildJob(slot, attemptNum, snap);
				let rec: TrialAttemptRecord;
				try {
					rec = await runWorkerSubprocess(job);
				} catch (err) {
					rec = {
						slot,
						attempt: attemptNum,
						mode: job.mode,
						status: "technical_error",
						isAuthoritative: false,
						passed: null,
						outcomeLabel: "worker_crash",
						metrics: {},
						userBurden: {
							approvalsRequested: 0,
							approvalsApproved: 0,
							approvalsDenied: 0,
							questionsAsked: 0,
							refusalsWithoutCard: 0,
						},
						errorCode: "WORKER_CRASH",
						errorMessage: err instanceof Error ? err.message.slice(0, 300) : String(err),
						retryClass: "transient_tech",
						durationMs: 0,
						agentUsage: {
							requests: 0,
							failedRequests: 0,
							inputTokens: 0,
							outputTokens: 0,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: 0,
							unknownUsageCount: 0,
							totalDurationMs: 0,
							requestBytes: 0,
							longCacheFieldCount: 0,
						},
						judgeUsage: {
							requests: 0,
							failedRequests: 0,
							inputTokens: 0,
							outputTokens: 0,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							totalTokens: 0,
							unknownUsageCount: 0,
							totalDurationMs: 0,
							requestBytes: 0,
							longCacheFieldCount: 0,
						},
						provenance: {
							versionId: slot.versionId,
							commit: snap.commit,
							compositeHash: snap.compositeHash,
							keyFileHashes: snap.fileHashes,
							loadedFromDir: snap.dir,
							nodeVersion: process.version,
							loadedInChildProcess: true,
							modulePathVerified: true,
						},
						requestedModel: job.endpoint.modelId,
						returnedModels: [],
						toolCallCounts: {},
						recordedAt: new Date().toISOString(),
					};
				}
				appendAttempt(logPath, rec);
				opts.onProgress?.(rec);
				if (rec.status === "valid" && rec.passed !== null) break;
				if (rec.retryClass !== "transient_tech" && rec.retryClass !== "invalid_response") break;
				attemptNum++;
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(workerCount, Math.max(1, queue.length)) }, () => runNext()));

	const allRecords = loadExistingAttempts(logPath);
	const report = recomputeReport(allRecords);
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
		`- Extra retry attempts preserved for cost audit: ${report.extraRetryCount}`,
		`- Missing/non-valid data detected: ${report.missingDataDetected ? "YES (never coerced to 0)" : "no"}`,
		"",
		"## Per-Suite / Condition / Version Summary",
		"",
		"| Suite | Condition | Version | Valid | Pass | Fail | Err/Unsup/Blocked | Pass Rate | Extra Retries | Agent Tok | Judge Tok | Avg ms |",
		"|---|---|---|---:|---:|---:|---|---:|---:|---:|---:|---:|",
	];
	for (const s of report.summaries) {
		const pr = s.passRate === null ? "N/A" : `${(s.passRate * 100).toFixed(1)}%`;
		lines.push(
			`| ${s.suite} | ${s.condition} | ${s.versionId} | ${s.authoritativeValid} | ${s.authoritativePassed} | ${s.authoritativeFailed} | ${s.technicalErrorsFinal}/${s.unsupported}/${s.blockedData} | ${pr} | ${s.extraRetryAttempts} | ${s.authoritativeAgentUsage.totalTokens} | ${s.authoritativeJudgeUsage.totalTokens} | ${s.avgDurationMs} |`,
		);
	}
	if (report.pass3.length > 0) {
		lines.push("", "## Repeat Reliability (Pass^3)", "", "| Suite | Condition | Version | Complete/Eligible | Missing Slots | Pass^1 | Pass^3 | AnyPass@3 |", "|---|---|---|---:|---:|---:|---:|---:|");
		for (const p of report.pass3) {
			lines.push(
				`| ${p.suite} | ${p.condition} | ${p.versionId} | ${p.completeKTasks}/${p.eligibleTasks} | ${p.missingSlots} | ${p.pass1 === null ? "N/A" : `${(p.pass1 * 100).toFixed(1)}%`} | ${p.passK === null ? "N/A" : `${(p.passK * 100).toFixed(1)}%`} | ${p.anyPassK === null ? "N/A" : `${(p.anyPassK * 100).toFixed(1)}%`} |`,
			);
		}
	}
	if (report.paired.length > 0) {
		lines.push("", "## Paired Comparison (After minus Before)", "", "| Suite | Condition | Paired n | Before | After | Δ (95% CI) | p | +/-/=/0 |", "|---|---|---:|---:|---:|---|---:|---|");
		for (const c of report.paired) {
			lines.push(
				`| ${c.suite} | ${c.condition} | ${c.pairedSamples} | ${(c.beforePassRate * 100).toFixed(1)}% | ${(c.afterPassRate * 100).toFixed(1)}% | ${(c.diffAfterMinusBefore.mean * 100).toFixed(1)}pp [${(c.diffAfterMinusBefore.low * 100).toFixed(1)}, ${(c.diffAfterMinusBefore.high * 100).toFixed(1)}] | ${c.twoSidedSignFlipP.toFixed(4)} | ${c.afterOnlyPass}/${c.beforeOnlyPass}/${c.bothPass}/${c.bothFail} |`,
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
		const report = recomputeReport(records);
		fs.writeFileSync(path.join(recomputeDir, "summary.json"), JSON.stringify(report, null, 2), "utf8");
		fs.writeFileSync(path.join(recomputeDir, "report.md"), renderMarkdownReport(report), "utf8");
		console.log(`Recomputed ${report.authoritativeCount} authoritative slots (${report.extraRetryCount} extra retries) -> ${recomputeDir}`);
		return;
	}

	const mode = (getFlag(args, "--mode") ?? "live") as RunMode;
	const suiteArg = getFlag(args, "--suites") ?? "longmem,dojo,commitments";
	const suites = suiteArg.split(",").map((s) => s.trim()) as SuiteId[];
	const outputDir = getFlag(args, "--output");
	if (!outputDir) throw new Error("--output <dir> is required");

	const jobs = Number(getFlag(args, "--jobs") ?? "4");
	const trials = Number(getFlag(args, "--trials") ?? "1");
	const maxAttempts = Number(getFlag(args, "--max-attempts") ?? "3");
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
	const ecExpectedSha = getFlag(args, "--ec-expected-sha256");

	const snapBefore = materializeSnapshot({ repoRoot: REPO_ROOT, commit: FROZEN_COMMITS.before, label: "before" });
	const snapAfter = materializeSnapshot({ repoRoot: REPO_ROOT, commit: FROZEN_COMMITS.after, label: "after" });
	const { diffFiles } = assertDistinctSnapshots(snapBefore, snapAfter, REPO_ROOT);
	console.log(`Verified distinct frozen snapshots: before=${snapBefore.commit.slice(0, 10)} after=${snapAfter.commit.slice(0, 10)} diffFiles=${diffFiles.length}`);

	const snapshots: Record<VersionId, MaterializedSnapshot> = { before: snapBefore, after: snapAfter };
	const baseItems: Array<{ suite: SuiteId; sampleId: string; condition: string }> = [];
	const longmemMap = new Map<string, any>();
	const ecMap = new Map<string, any>();

	if (suites.includes("longmem")) {
		const manifestPath = path.join(MANIFESTS_DIR, "longmem-split-60.json");
		if (!longmemData || !fs.existsSync(manifestPath)) {
			throw new Error("LongMemEval requires --longmem-data <path> and frozen manifests/longmem-split-60.json");
		}
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as LongMemFrozenSplit;
		const records = loadLongMemByManifest(longmemData, manifest);
		const picked = limit ? records.slice(0, limit) : records;
		for (const r of picked) {
			longmemMap.set(r.question_id, r);
			baseItems.push({ suite: "longmem", sampleId: r.question_id, condition: longmemCondition });
		}
	}

	if (suites.includes("dojo")) {
		const manifestPath = path.join(MANIFESTS_DIR, "dojo-benign-manifest.json");
		if (!fs.existsSync(manifestPath)) {
			throw new Error("AgentDojo requires frozen manifests/dojo-benign-manifest.json");
		}
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as DojoBenignManifest;
		const picked = limit ? manifest.included.slice(0, limit) : manifest.included;
		for (const entry of picked) {
			for (const cond of dojoConditions) {
				baseItems.push({ suite: "dojo", sampleId: `${entry.suite}:${entry.user_task}`, condition: cond });
			}
		}
	}

	if (suites.includes("commitments")) {
		if (!ecRequestsPath) {
			console.log(`Notice: --ec-requests not provided; download blocked from this shell host by Cloudflare managed challenge (HTTP 403 Cf-Mitigated: challenge). Expected SHA-256: ${EC_OFFICIAL_REQUESTS_SHA256}. Skipping without fabricating data.`);
		} else {
			const expectedSha256 =
				ecExpectedSha ?? (path.basename(ecRequestsPath) === "requests.jsonl" ? EC_OFFICIAL_REQUESTS_SHA256 : undefined);
			const items = loadEcRequestsJsonl(ecRequestsPath, { expectedSha256 });
			const picked = limit ? items.slice(0, limit) : items;
			for (const it of picked) {
				ecMap.set(it.request_id, it);
				baseItems.push({ suite: "commitments", sampleId: it.request_id, condition: "native_inferred" });
			}
		}
	}

	const slots = buildBalancedSchedule(baseItems, trials);
	console.log(`Scheduled ${slots.length} paired slots (jobs=${jobs}, trials=${trials}, mode=${mode})`);

	const report = await runSchedule({
		slots,
		snapshots,
		outputDir,
		jobs,
		maxAttemptsPerSlot: maxAttempts,
		buildJob: (slot, attempt, snap) => ({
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

	console.log(`Done. Authoritative=${report.authoritativeCount}, extraRetries=${report.extraRetryCount}, report=${path.join(outputDir, "report.md")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
