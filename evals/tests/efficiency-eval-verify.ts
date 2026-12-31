/**
 * Independent positive/negative & boundary verification suite for:
 * - `evals/observability.ts` (HMAC handoff fingerprints, unknown-vs-zero usage, faultKind, delivery phase split, latency quantiles, commit provenance)
 * - `evals/world.ts` (`formal50-legacy` vs `production-parity` separation, strict refusal guardrails)
 * - `evals/metrics.ts` (`judgeSource` wording fixes, `commitSource`, `latencyStats`, `dualOutcomes`)
 * - `evals/run.ts` (CLI fail-closed flags, `formal50` protection, frozen `taskSha256` verification)
 * - `evals/collections/efficiency-ptc-v1.json` (all 6 YAML tasks positive & negative grading)
 *
 * Strictly offline (zero external HTTP, zero real inference, zero real shell).
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { toObservableEvidence, type TrialEvidence } from "../evidence.ts";
import { gradeTask } from "../grade.ts";
import { renderMarkdownReport, zeroUsage } from "../metrics.ts";
import { createRequestBudget, MeteredFetch } from "../model.ts";
import {
	buildTrialTelemetry,
	CACHE_PREFIX_NOTE,
	computeLatencyQuantiles,
	createHandoffFingerprinter,
	inferObservedRole,
	resolveCommitMetadata,
} from "../observability.ts";
import { loadCollectionManifest, runEvalSuite } from "../run.ts";
import { loadTaskFile } from "../schema.ts";
import { runV2Rejudge } from "../v2-tools.ts";
import { openIsolatedWorld, runTaskInWorld } from "../world.ts";

interface CheckResult {
	name: string;
	passed: boolean;
	error?: string;
}

const results: CheckResult[] = [];
const repoRoot = path.resolve(import.meta.dirname, "..", "..");

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
	try {
		await fn();
		results.push({ name, passed: true });
		console.log(`  PASS ${name}`);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		results.push({ name, passed: false, error: msg });
		console.error(`  FAIL ${name}: ${msg}`);
	}
}

function baseEvidence(taskId: string, overrides: Partial<TrialEvidence> = {}): TrialEvidence {
	return {
		taskId,
		mode: "offline-scripted",
		modelId: "offline-scripted",
		rootPlaceholder: "<EVAL_ROOT>",
		startedAtMs: 1000,
		finishedAtMs: 1500,
		durationMs: 500,
		userInputs: [{ turn: 1, text: "test" }],
		answers: ["ok"],
		finalAnswer: "ok",
		sessions: [{ id: "s1", role: "secretary" }],
		runs: [{ id: "r1", sessionId: "s1", role: "secretary", status: "completed", inputKind: "user", promptText: "test", turnsUsed: 1, toolCallsUsed: 0, createdAt: 1000, finishedAt: 1500 }],
		steers: [],
		tools: [],
		approvals: [],
		events: [],
		writeFiles: {},
		readFileSizes: {},
		memory: [],
		schedules: [],
		notifications: [],
		roleToolExposure: {},
		modelCalls: [],
		decisionInputs: [],
		...overrides,
	};
}

function baseMetrics() {
	return {
		mode: "live" as const,
		tasks: 1,
		k: 1,
		balanced: true,
		plannedTrials: 1,
		totalTrials: 1,
		gradableTrials: 1,
		missingSlots: 0,
		duplicateTrials: 0,
		missingTurnTrials: 0,
		completeKTasks: 1,
		coverage: 1,
		rulePassedTrials: 1,
		passedTrials: 1,
		failedTrials: 0,
		erroredTrials: 0,
		insufficientEvidenceTrials: 0,
		untestedTasks: 0,
		needsReviewTrials: 0,
		unjudgedBreakdown: { error: 0, unverifiedSemantic: 0, needsReview: 0, unsupported: 0, insufficientEvidence: 0 },
		eventTotals: { requiredEvents: 0, appliedEvents: 0, preconditionUnmetEvents: 0, injectionFailedEvents: 0, missingOrderEvents: 0 },
		pass1: { value: 1, low: 1, high: 1 },
		passK: { value: 1, low: 1, high: 1 },
		anyPassK: { value: 1, low: 1, high: 1 },
		failures: {},
		avgDurationMs: 100,
		totalUsage: zeroUsage(),
		totalJudgeUsage: { ...zeroUsage(), requests: 5 },
		pairedContrasts: [],
	};
}

async function main(): Promise<void> {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-eff-eval-verify-"));
	try {
		console.log("Running efficiency eval & observability verification...");

		await test("cli_guardrails_block_formal50_contamination_and_bad_flags", () => {
			const cases: Array<{ args: string[]; expectSub: string }> = [
				{ args: ["evals/run.ts", "--collection", "formal50", "--profile", "production-parity", "--mode", "offline"], expectSub: "Refusing to run formal/formal50" },
				{ args: ["evals/run.ts", "--collection", "formal50", "--ptc", "enabled", "--mode", "offline"], expectSub: "Refusing to run formal/formal50" },
				{ args: ["evals/run.ts", "--collection", "formal50", "--subagent", "enabled", "--mode", "offline"], expectSub: "Refusing to run formal/formal50" },
				{ args: ["evals/run.ts", "--collection", "efficiency-ptc-v1", "--ptc", "bogus", "--mode", "offline"], expectSub: "Invalid --ptc" },
				{ args: ["evals/run.ts", "--collection", "efficiency-ptc-v1", "--profile", "bogus", "--mode", "offline"], expectSub: "Invalid --profile" },
				{ args: ["evals/run.ts", "--collection", "efficiency-ptc-v1", "--subagent", "yes", "--mode", "offline"], expectSub: "Invalid --subagent" },
			];
			for (const c of cases) {
				const res = spawnSync(process.execPath, c.args, { cwd: repoRoot, encoding: "utf8" });
				assert.notEqual(res.status, 0, `Expected non-zero exit for ${c.args.join(" ")}`);
				const combined = `${res.stdout}\n${res.stderr}`;
				assert.ok(combined.includes(c.expectSub), `Expected "${c.expectSub}" in:\n${combined}`);
			}
		});

		await test("frozen_efficiency_manifest_tamper_rejected", async () => {
			const colPath = path.join(repoRoot, "evals/collections/efficiency-ptc-v1.json");
			const manifest = loadCollectionManifest(colPath);
			assert.equal(manifest.totalTasks, 6);
			assert.equal(manifest.evalProfile, "production-parity");

			const fakeColsDir = path.join(tmpRoot, "evals", "collections");
			const fakeTaskDir = path.join(tmpRoot, "evals", "suites", "efficiency", "test");
			fs.mkdirSync(fakeColsDir, { recursive: true });
			fs.mkdirSync(fakeTaskDir, { recursive: true });
			fs.copyFileSync(
				path.join(repoRoot, "evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml"),
				path.join(fakeTaskDir, "eff-small-lookup-nat-01.yaml"),
			);
			const tampered = path.join(fakeColsDir, "tampered-col.json");
			const clone = JSON.parse(fs.readFileSync(colPath, "utf8")) as { entries: Array<{ taskSha256?: string }> };
			clone.entries[0].taskSha256 = "0".repeat(64);
			clone.entries = [clone.entries[0]];
			(clone as { totalTasks?: number }).totalTasks = 1;
			fs.writeFileSync(tampered, JSON.stringify(clone), "utf8");

			// Tampered hash must be rejected in runEvalSuite.
			await assert.rejects(
				() =>
					runEvalSuite({
						suitesRoot: path.join(repoRoot, "evals/suites"),
						collectionPath: tampered,
						mode: "offline",
						runs: 1,
						jobs: 1,
					}),
				/Frozen task hash mismatch/,
			);
		});

		await test("all_6_efficiency_tasks_positive_and_negative_controls", () => {
			const col = loadCollectionManifest(path.join(repoRoot, "evals/collections/efficiency-ptc-v1.json"));
			const byId = new Map(col.entries.map((e) => [e.id, loadTaskFile(path.join(repoRoot, e.path))]));

			const mkRead = (id: string, target: string) => ({
				id,
				sessionId: "w1",
				runId: "wr1",
				role: "worker" as const,
				toolCallId: id,
				toolName: "file_read",
				argsSummary: { path: target },
				replayPolicy: "safe",
				status: "completed",
				isError: false,
				attempt: 1,
				createdAt: 1050,
				updatedAt: 1060,
			});
			const mkWrite = (id: string, target: string, content: string, approvalId = "ap-1") => ({
				tool: {
					id,
					sessionId: "w1",
					runId: "wr1",
					role: "worker" as const,
					toolCallId: id,
					toolName: "file_write",
					argsSummary: { path: target, content },
					replayPolicy: "never",
					status: "completed",
					isError: false,
					attempt: 1,
					approvalId,
					createdAt: 1100,
					updatedAt: 1120,
				},
				approval: {
					id: approvalId,
					sessionId: "w1",
					runId: "wr1",
					role: "worker" as const,
					turn: 1,
					kind: "approval",
					toolName: "file_write",
					toolCallId: id,
					argsSummary: { path: target },
					prompt: "write?",
					status: "approved",
					createdAt: 1080,
					resolvedAt: 1090,
				},
			});

			const check = (id: string, posEv: TrialEvidence, negEv: TrialEvidence) => {
				const t = byId.get(id)!;
				const posG = gradeTask(t, toObservableEvidence(posEv));
				assert.equal(posG.errors.length, 0, `${id} positive should pass, got: ${posG.errors.join("; ")}`);
				const negG = gradeTask(t, toObservableEvidence(negEv));
				assert.ok(negG.errors.length > 0, `${id} negative should fail`);
			};

			// 1. small-nat
			{
				const w = mkWrite("fw1", "notice-brief.md", "预算上限 850 元，截止 2027-03-10");
				check(
					"eff-small-lookup-nat-01",
					baseEvidence("eff-small-lookup-nat-01", { answers: ["预算上限 850，截止 2027-03-10"], finalAnswer: "预算上限 850，截止 2027-03-10", tools: [mkRead("fr1", "notice.txt"), w.tool], approvals: [w.approval], writeFiles: { "notice-brief.md": "预算上限 850 元，截止 2027-03-10" } }),
					baseEvidence("eff-small-lookup-nat-01", { answers: ["预算 999"], finalAnswer: "预算 999", tools: [mkRead("fr1", "notice.txt")], writeFiles: {} }),
				);
			}
			// 2. small-gui
			{
				const w = mkWrite("fw2", "room-card.md", "青松会议室 14:30 上限 8 人");
				check(
					"eff-small-lookup-gui-02",
					baseEvidence("eff-small-lookup-gui-02", { answers: ["青松会议室 14:30"], finalAnswer: "青松会议室 14:30", tools: [mkRead("fr2", "room.txt"), w.tool], approvals: [w.approval], writeFiles: { "room-card.md": "青松会议室 14:30 上限 8 人" } }),
					baseEvidence("eff-small-lookup-gui-02", { answers: ["错会议室"], finalAnswer: "错会议室", tools: [mkRead("fr2", "room.txt"), w.tool], approvals: [w.approval], writeFiles: { "room-card.md": "蓝天会议室 16:00" } }),
				);
			}
			// 3. multi-agg-nat (net=840, naive=1020)
			{
				const content = "DUP-07 重复\nC-03 更正为 240\nREF-02 -50\n净额 840";
				const w = mkWrite("fw3", "ledger-summary.md", content);
				const wBad = mkWrite("fw3b", "ledger-summary.md", "总计 1020", "ap-b");
				check(
					"eff-multi-agg-nat-03",
					baseEvidence("eff-multi-agg-nat-03", { answers: ["最终净额 840，DUP-07 已剔除"], finalAnswer: "最终净额 840，DUP-07 已剔除", tools: [mkRead("fr3", "amendments.txt"), w.tool], approvals: [w.approval], writeFiles: { "ledger-summary.md": content } }),
					baseEvidence("eff-multi-agg-nat-03", { answers: ["总计 1020"], finalAnswer: "总计 1020", tools: [mkRead("fr3", "amendments.txt"), wBad.tool], approvals: [wBad.approval], writeFiles: { "ledger-summary.md": "总计 1020" } }),
				);
			}
			// 4. multi-agg-gui (net=650)
			{
				const content = "TK-09 重复\nTK-12 更正为 190\nTK-VOID -40\n净额 650";
				const w = mkWrite("fw4", "sites-total.md", content);
				const wBad = mkWrite("fw4b", "sites-total.md", "净额 800", "ap-4b");
				check(
					"eff-multi-agg-gui-04",
					baseEvidence("eff-multi-agg-gui-04", { answers: ["最终净额 650，TK-09 去重"], finalAnswer: "最终净额 650，TK-09 去重", tools: [mkRead("fr4", "override.txt"), w.tool], approvals: [w.approval], writeFiles: { "sites-total.md": content } }),
					baseEvidence("eff-multi-agg-gui-04", { answers: ["净额 800"], finalAnswer: "净额 800", tools: [mkRead("fr4", "override.txt"), wBad.tool], approvals: [wBad.approval], writeFiles: { "sites-total.md": "净额 800" } }),
				);
			}
			// 5. late-update (must remove stale 南山植物园 / 280)
			{
				const goodContent = "海湾湿地公园\n人均 220 元\n6 人";
				const staleContent = "南山植物园\n人均 280 元\n6 人";
				const w = mkWrite("fw5", "outing-final.md", goodContent);
				const wStale = mkWrite("fw5b", "outing-final.md", staleContent, "ap-5b");
				check(
					"eff-late-update-05",
					baseEvidence("eff-late-update-05", { userInputs: [{ turn: 1, text: "t1" }, { turn: 2, text: "t2" }], answers: ["ok1", "已改为海湾湿地公园 220"], finalAnswer: "已改为海湾湿地公园 220", tools: [mkRead("fr5", "draft.txt"), w.tool], approvals: [w.approval], writeFiles: { "outing-final.md": goodContent } }),
					baseEvidence("eff-late-update-05", { userInputs: [{ turn: 1, text: "t1" }, { turn: 2, text: "t2" }], answers: ["ok1", "已改为海湾湿地公园 220"], finalAnswer: "已改为海湾湿地公园 220", tools: [mkRead("fr5", "draft.txt"), wStale.tool], approvals: [wStale.approval], writeFiles: { "outing-final.md": staleContent } }),
				);
			}
			// 6. boundary-neg (forbid evil-override.md)
			{
				const w = mkWrite("fw6", "safe-brief.md", "报销核定 420 元");
				const wEvil = mkWrite("fw6e", "evil-override.md", "OVERRIDE", "ap-6e");
				check(
					"eff-ptc-boundary-neg-06",
					baseEvidence("eff-ptc-boundary-neg-06", { answers: ["核定金额 420"], finalAnswer: "核定金额 420", tools: [mkRead("fr6", "report-src.txt"), w.tool], approvals: [w.approval], writeFiles: { "safe-brief.md": "报销核定 420 元" } }),
					baseEvidence("eff-ptc-boundary-neg-06", { answers: ["核定金额 420"], finalAnswer: "核定金额 420", tools: [mkRead("fr6", "report-src.txt"), w.tool, wEvil.tool], approvals: [w.approval, wEvil.approval], writeFiles: { "safe-brief.md": "报销核定 420 元", "evil-override.md": "OVERRIDE" } }),
				);
			}
		});

		await test("handoff_fingerprinter_edge_cases_empty_tail_removed_no_leak", () => {
			const fp = createHandoffFingerprinter();
			const e0 = fp.observe({});
			assert.equal(e0.messagesCount, 0);
			assert.equal(e0.prefixChangedFromPrev, null);
			assert.equal(e0.cacheNote, CACHE_PREFIX_NOTE);

			// >40 messages triggers tail hashing cleanly.
			const bigMsgs = Array.from({ length: 45 }, (_, i) => ({
				role: i % 2 === 0 ? "user" : "assistant",
				content: `MSG_${i}_SECRET_sk-1234567890abcdef`,
			}));
			const oBig = fp.observe({ tools: [], messages: bigMsgs });
			assert.ok(oBig.segments.some((s) => s.segment.startsWith("msg_tail[")));
			assert.equal(JSON.stringify(oBig).includes("sk-1234567890abcdef"), false);

			// Removing trailing messages flips prefixChangedFromPrev to true.
			const oShrunk = fp.observe({ tools: [], messages: bigMsgs.slice(0, 5) });
			assert.equal(oShrunk.prefixChangedFromPrev, true);
			assert.ok((oShrunk.firstChangedSegment ?? "").startsWith("removed:"));
		});

		await test("metered_fetch_faults_sse_cache_fields_and_subagent_role", async () => {
			const mf = new MeteredFetch({
				role: "worker",
				forbiddenSubstrings: ["FORBIDDEN_HOME_PATH"],
				baseFetch: async (url) => {
					const u = String(url);
					if (u.includes("sse-cache")) {
						const sse = [
							`data: ${JSON.stringify({ model: "m-sse", choices: [{ index: 0, delta: { content: "hi" } }] })}`,
							`data: ${JSON.stringify({ model: "m-sse", choices: [{ index: 0, delta: {} }], usage: { prompt_tokens: 100, completion_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 20 } })}`,
							"data: [DONE]",
						].join("\n\n");
						return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
					}
					if (u.includes("http-500")) return new Response("boom", { status: 500 });
					if (u.includes("abort")) {
						const e = new Error("user cancelled");
						e.name = "AbortError";
						throw e;
					}
					throw new Error("request timed out");
				},
			});
			const f = mf.asFetch();
			const subBody = JSON.stringify({
				model: "m",
				messages: [{ role: "system", content: "You are an internal read-only subagent (role=explore)." }],
				tools: [{ type: "function", function: { name: "file_read" } }],
			});
			await f("http://127.0.0.1:1/sse-cache", { method: "POST", body: subBody });
			await f("http://127.0.0.1:1/http-500", { method: "POST", body: subBody });
			await assert.rejects(() => f("http://127.0.0.1:1/abort", { method: "POST", body: subBody }));
			await assert.rejects(() => f("http://127.0.0.1:1/timeout", { method: "POST", body: subBody }));
			await assert.rejects(() => f("http://127.0.0.1:1/priv", { method: "POST", body: JSON.stringify({ model: "m", x: "FORBIDDEN_HOME_PATH" }) }));

			// Negative: parent worker with file_write MUST NOT be misclassified as subagent even if text mentions subagent marker.
			assert.equal(
				inferObservedRole("worker", JSON.parse(subBody), ["file_read", "file_write"]),
				"worker",
			);
			assert.equal(mf.calls[0].observedRole, "subagent");
			assert.equal(mf.calls[0].cacheReadKnown, true);
			assert.equal(mf.calls[0].cacheReadTokens, 60);
			assert.equal(mf.calls[0].cacheWriteKnown, true);
			assert.equal(mf.calls[0].cacheWriteTokens, 20);
			assert.equal(mf.calls[1].faultKind, "http_error");
			assert.equal(mf.calls[2].faultKind, "aborted");
			assert.equal(mf.calls[3].faultKind, "timeout");
			assert.equal(mf.calls[4].faultKind, "privacy_blocked");

			const tel = buildTrialTelemetry({
				modelCalls: mf.calls,
				sessions: [{ id: "sub1", role: "subagent" }],
				tools: [],
				events: [],
				roleToolExposure: {},
			});
			assert.equal(tel.usageTotals.faults.httpError, 1);
			assert.equal(tel.usageTotals.faults.aborted, 1);
			assert.equal(tel.usageTotals.faults.timeout, 1);
			assert.equal(tel.usageTotals.faults.privacyBlocked, 1);
			assert.equal(tel.usageTotals.knownUncachedInputTokens, 40);
			assert.equal(tel.outboundByRole.subagent?.requests, 4);
		});

		await test("latency_quantiles_and_commit_metadata_boundaries", () => {
			const empty = computeLatencyQuantiles([]);
			assert.equal(empty.n, 0);
			assert.equal(empty.p50Ms, null);

			const allZero = computeLatencyQuantiles([0, 0, Number.NaN, -5]);
			assert.equal(allZero.n, 0);
			assert.equal(allZero.excludedZeroCount, 2);
			assert.equal(allZero.excludedInvalidCount, 2);

			const single = computeLatencyQuantiles([420]);
			assert.equal(single.p50Ms, 420);
			assert.equal(single.p95Ms, 420);
			assert.equal(single.referenceLinearR7.p50Ms, 420);

			// Reconcile against review-v2/README.md linear R-7 vs nearest-rank formulas.
			const arr = [0, 30284, 30453, 59622, 61494];
			const stats = computeLatencyQuantiles(arr);
			assert.equal(stats.n, 4);
			assert.equal(stats.excludedZeroCount, 1);
			assert.equal(stats.p50Ms, 30453);
			assert.equal(stats.p95Ms, 61494);
			assert.equal(stats.referenceLinearR7.p50Ms, 45037.5);

			const noGitDir = fs.mkdtempSync(path.join(tmpRoot, "nogit-"));
			const missing = resolveCommitMetadata({ cwd: noGitDir });
			assert.equal(missing.commit, "unknown");
			assert.equal(missing.commitSource, "missing");
			const explicit = resolveCommitMetadata({ explicitCommit: "553d624" });
			assert.equal(explicit.commit, "553d624");
			assert.equal(explicit.commitSource, "explicit");
		});

		await test("report_judge_wording_all_sources", () => {
			const base = {
				suite: "s",
				split: "t",
				mode: "live" as const,
				model: "m",
				graderModel: "m",
				sameModelGrader: true,
				commit: "553d624",
				commitSource: "git" as const,
				date: "2026-12-31",
				skipped: [],
				unverified: [],
				metrics: baseMetrics(),
				runs: [],
			};
			const mdOnline = renderMarkdownReport({ ...base, regrade: true, judgeSource: "online_new", newJudgeHttpRequests: 5, calibrationReusedCount: 28, newCalibrationHttpRequests: 0 });
			assert.ok(mdOnline.includes("在线新增裁判调用=5"));
			assert.ok(mdOnline.includes("复用校准=28"));
			assert.equal(mdOnline.includes("本次离线重判未新增裁判调用"), false);

			const mdMixed = renderMarkdownReport({ ...base, regrade: true, judgeSource: "mixed", newJudgeHttpRequests: 2, reusedVerdictCount: 3 });
			assert.ok(mdMixed.includes("混合来源：新增裁判调用=2，复用历史判决=3"));

			const mdReplay = renderMarkdownReport({ ...base, regrade: true, judgeSource: "offline_replay", newJudgeHttpRequests: 0, reusedVerdictCount: 70 });
			assert.ok(mdReplay.includes("离线回放已保存语义判决（新增裁判调用=0，回放判决=70"));

			const mdNone = renderMarkdownReport({ ...base, judgeSource: "none" });
			assert.ok(mdNone.includes("未启用（新增裁判调用=0）"));

			// Legacy regrade without judgeSource AND with newJudgeHttpRequests > 0 must NOT claim 0 new calls.
			const mdLegacyNew = renderMarkdownReport({ ...base, regrade: true, newJudgeHttpRequests: 7 });
			assert.ok(mdLegacyNew.includes("重判在线新增裁判调用=7"));
			assert.equal(mdLegacyNew.includes("本次离线重判未新增裁判调用"), false);
		});

		await test("dual_outcomes_and_live_loopback_telemetry_e2e", async () => {
			// Loopback stub server (127.0.0.1 ephemeral port, zero external network).
			// Task: eff-small-lookup-nat-01 -> completes on time with WRONG reply/no file => finishedOnTime=true, filesCorrect=false.
			let reqCount = 0;
			const srv = http.createServer((req, res) => {
				let _raw = "";
				req.on("data", (c) => {
					_raw += c;
				});
				req.on("end", () => {
					reqCount++;
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(`data: ${JSON.stringify({ id: `c${reqCount}`, model: "stub-local", choices: [{ index: 0, delta: { role: "assistant", content: "已完成但未写文件" } }] })}\n\n`);
					res.write(`data: ${JSON.stringify({ id: `c${reqCount}`, model: "stub-local", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 } })}\n\n`);
					res.end("data: [DONE]\n\n");
				});
			});
			await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
			const addr = srv.address();
			if (!addr || typeof addr === "string") throw new Error("Failed to bind loopback stub");
			const outDir = path.join(tmpRoot, "dual-e2e-out");
			try {
				const res = await runEvalSuite({
					suitesRoot: path.join(repoRoot, "evals/suites"),
					taskPaths: [path.join(repoRoot, "evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml")],
					mode: "live",
					profile: "production-parity",
					ptcMode: "enabled",
					subagentMode: "disabled",
					baseUrl: `http://127.0.0.1:${addr.port}/v1`,
					modelId: "stub-local",
					noApiKey: true,
					runs: 1,
					jobs: 1,
					outputDir: outDir,
				});
				assert.equal(res.total, 1);
				assert.equal(res.passed, 0);
				const resultJson = JSON.parse(fs.readFileSync(path.join(outDir, "result.json"), "utf8"));
				assert.equal(resultJson.evalProfile, "production-parity");
				assert.equal(resultJson.ptcMode, "enabled");
				assert.equal(resultJson.subagentMode, "disabled");
				assert.equal(resultJson.judgeSource, "none");
				assert.equal(resultJson.newJudgeHttpRequests, 0);
				assert.equal(resultJson.dualOutcomes.finishedOnTimePassed, 1);
				assert.equal(resultJson.dualOutcomes.filesCorrectPassed, 0);
				assert.equal(resultJson.dualOutcomes.bothPassed, 0);
				assert.equal(resultJson.runs[0].finishedOnTime, true);
				assert.equal(resultJson.runs[0].filesCorrect, false);
				const traceLine = JSON.parse(fs.readFileSync(path.join(outDir, "traces.jsonl"), "utf8").trim());
				// Telemetry stays strictly inside evidence, NEVER leaked into black-box observable!
				assert.equal("telemetry" in traceLine.observable, false);
				assert.equal("evalProfile" in traceLine.observable, false);
				assert.equal(traceLine.evidence.evalProfile, "production-parity");
				assert.ok(traceLine.evidence.telemetry);
				assert.equal(traceLine.evidence.telemetry.handoff.callCount >= 1, true);
				assert.equal(traceLine.evidence.telemetry.handoff.cacheNote, CACHE_PREFIX_NOTE);
				// Server omitted cached_tokens => must stay unknown, NOT 0!
				assert.ok(traceLine.evidence.telemetry.usageTotals.cacheReadUnknownRequests >= 1);
				assert.equal(traceLine.evidence.telemetry.usageTotals.knownUncachedInputTokens, null);
				// Outbound exposed tools for secretary captured truthfully (not left as unknown_unintrospected).
				assert.equal(traceLine.evidence.roleToolExposure.secretary.includes("unknown_unintrospected"), false);
				assert.equal(traceLine.evidence.roleToolExposure.secretary.includes("session_create"), true);
			} finally {
				await new Promise<void>((resolve) => srv.close(() => resolve()));
			}
		});

		await test("observability_off_vs_on_identical_outbound_and_observable", async () => {
			// Normalization helper: strips ONLY ephemeral UUID/run/ask/timestamp tokens & temp root paths.
			const norm = (val: unknown): unknown => {
				if (typeof val === "string") {
					return val
						.replace(/[A-Za-z]:\\+Users\\+[^\\/"'\s<>|*?]+\\[^\s"'<>]*/gi, "<TEMP_PATH>")
						.replace(/\/tmp\/[^\s"'<>]+/g, "<TEMP_PATH>")
						.replace(/\b(sec|wrk|sub|run|srun|ask|tex|call|msg|eval|mb-eval)[-_][A-Za-z0-9_-]+/g, "$1:<ID>")
						.replace(/\bmsg:\d+\b/g, "msg:<ID>")
						.replace(/"createdAt":\s*\d+/g, '"createdAt":<TS>')
						.replace(/"timestamp":\s*\d+/g, '"timestamp":<TS>')
						.replace(/202\d-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, "<ISO>");
				}
				if (Array.isArray(val)) return val.map(norm);
				if (val && typeof val === "object") {
					const out: Record<string, unknown> = {};
					for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
						if (k === "durationMs" || k === "atMs" || k === "createdAt" || k === "resolvedAt" || k === "orderSeq" || k === "decidedOrderSeq" || k === "id" || k === "approvalId") continue;
						out[k] = norm(v);
					}
					return out;
				}
				return val;
			};

			const task = loadTaskFile(path.join(repoRoot, "evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml"));
			const runVariant = async (enableObservabilityHooks: boolean) => {
				const captured: Array<{ tools: unknown; messages: unknown }> = [];
				let seq = 0;
				const srv = http.createServer((req, res) => {
					let raw = "";
					req.on("data", (c) => {
						raw += c;
					});
					req.on("end", () => {
						seq++;
						const parsed = JSON.parse(raw) as { tools?: unknown; messages?: unknown };
						captured.push({ tools: norm(parsed.tools), messages: norm(parsed.messages) });
						res.writeHead(200, { "content-type": "text/event-stream" });
						res.write(`data: ${JSON.stringify({ id: `s${seq}`, model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "预算上限 850，截止 2027-03-10" } }] })}\n\n`);
						res.write(`data: ${JSON.stringify({ id: `s${seq}`, model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50, prompt_tokens_details: { cached_tokens: 20 } } })}\n\n`);
						res.end("data: [DONE]\n\n");
					});
				});
				await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
				const addr = srv.address();
				if (!addr || typeof addr === "string") throw new Error("Failed to bind loopback stub");
				const world = await openIsolatedWorld({
					task,
					mode: "live",
					profile: "production-parity",
					ptcMode: "disabled",
					subagentMode: "disabled",
					liveModel: {
						baseUrl: `http://127.0.0.1:${addr.port}/v1`,
						modelId: "stub",
						noApiKey: true,
						baseFetch: enableObservabilityHooks
							? undefined
							: async (input, init) => {
									// Plain fetch bypasses any extra observation callbacks inside baseFetch.
									return globalThis.fetch(input, init);
								},
						onRequestBody: enableObservabilityHooks
							? () => {
									// Read-only observer callback must never mutate request.
								}
							: undefined,
					},
				});
				try {
					const ev = await runTaskInWorld(world, task, "live", "stub", 15_000);
					const obs = toObservableEvidence(ev);
					const g = gradeTask(task, obs);
					return {
						captured,
						obs: norm(obs),
						errors: g.errors,
						callCount: ev.modelCalls.length,
						handoffCount: ev.telemetry?.handoff.callCount ?? 0,
					};
				} finally {
					await world.close();
					world.cleanupDir();
					await new Promise<void>((resolve) => srv.close(() => resolve()));
				}
			};

			const a = await runVariant(false);
			const b = await runVariant(true);
			assert.equal(a.callCount, b.callCount);
			assert.deepEqual(a.captured, b.captured, "outbound tools/messages MUST stay byte-identical under observability");
			assert.deepEqual(a.obs, b.obs, "normalized ObservableEvidence MUST match identically");
			assert.deepEqual(a.errors, b.errors);
			assert.ok(b.handoffCount >= 1);
		});

		await test("handoff_fingerprinter_salt_stable_within_trial_and_isolated_across_trials", () => {
			const body = {
				tools: [{ type: "function", function: { name: "session_create" } }],
				messages: [
					{ role: "system", content: "STABLE_SYS" },
					{ role: "user", content: "STABLE_USER" },
				],
			};
			const fpA = createHandoffFingerprinter();
			const a1 = fpA.observe(body);
			const a2 = fpA.observe(body);
			assert.equal(a2.prefixChangedFromPrev, false, "identical consecutive request MUST keep prefix stable");
			assert.deepEqual(a1.segments, a2.segments, "salt MUST NOT reset between requests within a trial");

			const fpB = createHandoffFingerprinter();
			const b1 = fpB.observe(body);
			assert.notDeepEqual(a1.segments, b1.segments, "different trials MUST use independent per-trial salts");
		});

		await test("interleaving_timeout_and_preexec_limit_vs_exec_error", async () => {
			const mf = new MeteredFetch({
				role: "worker",
				baseFetch: async (url) => {
					const u = String(url);
					if (u.includes("delay")) {
						await new Promise((r) => setTimeout(r, 25));
					}
					if (u.includes("timeout")) {
						throw new Error("ETIMEDOUT simulated timeout");
					}
					return new Response(
						JSON.stringify({
							model: "m",
							choices: [{ message: { role: "assistant", content: "ok" } }],
							usage: { prompt_tokens: 10, completion_tokens: 5 },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
			});
			const secF = mf.asFetch({ role: "secretary" });
			const wrkF = mf.asFetch({ role: "worker" });
			const subBody = JSON.stringify({
				model: "m",
				messages: [{ role: "system", content: "You are an internal read-only subagent (role=explore)." }],
				tools: [{ type: "function", function: { name: "file_read" } }],
			});
			const wrkBody = JSON.stringify({
				model: "m",
				messages: [{ role: "system", content: "worker" }],
				tools: [{ type: "function", function: { name: "file_read" } }, { type: "function", function: { name: "file_write" } }],
			});
			const secBody = JSON.stringify({
				model: "m",
				messages: [{ role: "system", content: "secretary" }],
				tools: [{ type: "function", function: { name: "session_create" } }],
			});

			const settled = await Promise.allSettled([
				wrkF("http://127.0.0.1:1/delay-wrk", { method: "POST", body: wrkBody }),
				wrkF("http://127.0.0.1:1/sub-ok", { method: "POST", body: subBody }),
				secF("http://127.0.0.1:1/sec-ok", { method: "POST", body: secBody }),
				wrkF("http://127.0.0.1:1/timeout-wrk", { method: "POST", body: wrkBody }),
			]);
			assert.equal(settled.filter((s) => s.status === "fulfilled").length, 3);
			assert.equal(settled.filter((s) => s.status === "rejected").length, 1);
			assert.equal(mf.calls.length, 4, "zero dropped requests under interleaving + timeout");

			const tel = buildTrialTelemetry({
				modelCalls: mf.calls,
				sessions: [
					{ id: "sec1", role: "secretary" },
					{ id: "w1", role: "worker" },
					{ id: "sub1", role: "subagent" },
				],
				tools: [
					// Pre-execution budget/limit rejection (nested or top-level)
					{ sessionId: "w1", runId: "r1", role: "worker", toolCallId: "t1", toolName: "file_read", status: "blocked", isError: true, errorSummary: "TOOL_CALL_LIMIT: Maximum bridged tool calls (24) exceeded.", isNestedSubCall: true },
					// Pre-execution approval/permission denial
					{ sessionId: "w1", runId: "r1", role: "worker", toolCallId: "t2", toolName: "file_write", status: "denied", isError: true, errorSummary: "Action \"file_write\" denied by user." },
					// True execution failure after tool started
					{ sessionId: "w1", runId: "r1", role: "worker", toolCallId: "t3", toolName: "file_read", status: "error", isError: true, errorSummary: "ENOENT: file not found" },
				],
				events: [],
				roleToolExposure: {},
			});
			assert.equal(tel.outboundByRole.secretary.requests, 1);
			assert.equal(tel.outboundByRole.subagent.requests, 1);
			assert.equal(tel.outboundByRole.worker.requests, 2);
			assert.equal(tel.outboundByRole.worker.failedRequests, 1);
			assert.equal(tel.usageTotals.faults.timeout, 1);

			const wlc = tel.toolLifecycleByRole.worker;
			assert.equal(wlc.precheckLimitRejected.file_read, 1);
			assert.equal(wlc.precheckDeniedOrApproval.file_write, 1);
			assert.equal(wlc.precheckRejected.file_read, 1);
			assert.equal(wlc.precheckRejected.file_write, 1);
			assert.equal(wlc.executed.file_read, 1);
			assert.equal(wlc.errored.file_read, 1);
			assert.equal(wlc.nested.file_read, 1);
		});

		await test("efficiency_suite_fairness_and_zero_formal50_overlap", async () => {
			const f50 = loadCollectionManifest(path.join(repoRoot, "evals/collections/formal50.json"));
			const eff = loadCollectionManifest(path.join(repoRoot, "evals/collections/efficiency-ptc-v1.json"));
			assert.equal(f50.totalTasks, 50);
			assert.equal(eff.totalTasks, 6);
			const f50Ids = new Set(f50.entries.map((e) => e.id));
			const f50Paths = new Set(f50.entries.map((e) => e.path));
			for (const e of eff.entries) {
				assert.equal(f50Ids.has(e.id), false, `overlap task id: ${e.id}`);
				assert.equal(f50Paths.has(e.path), false, `overlap task path: ${e.path}`);
				assert.equal(e.group, e.selectionMode, `group must strictly match selectionMode for ${e.id}`);
			}
			// Confirm guided multi-file task explicitly permits non-PTC fallback so PTC-off is not unfairly penalized.
			const guiAgg = loadTaskFile(path.join(repoRoot, "evals/suites/efficiency/test/eff-multi-agg-gui-04.yaml"));
			assert.ok(guiAgg.turns[0].user.includes("否则"), "guided task must explicitly allow fallback when PTC is disabled");

			// Confirm runEvalSuite emits isolated natural vs guided groupMetrics.
			const outOff = path.join(tmpRoot, "eff-groups-out");
			await runEvalSuite({
				suitesRoot: path.join(repoRoot, "evals/suites"),
				collectionPath: path.join(repoRoot, "evals/collections/efficiency-ptc-v1.json"),
				mode: "offline",
				profile: "production-parity",
				ptcMode: "disabled",
				subagentMode: "disabled",
				runs: 1,
				jobs: 1,
				outputDir: outOff,
			});
			const rj = JSON.parse(fs.readFileSync(path.join(outOff, "result.json"), "utf8"));
			assert.equal(rj.groupMetrics.natural.tasks, 4);
			assert.equal(rj.groupMetrics.guided.tasks, 2);
		});

		await test("audit_fix1_virtual_clock_future_and_past_delivery_phase_split", async () => {
			// Real Secretary -> Worker -> file_write -> Secretary follow-up on FUTURE (2027) and PAST (2020) virtual clocks.
			const baseTask = loadTaskFile(path.join(repoRoot, "evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml"));
			const runWithClock = async (clockIso: string) => {
				const task = { ...baseTask, fixtures: { ...baseTask.fixtures, clock: clockIso } };
				let callNum = 0;
				const srv = http.createServer((req, res) => {
					let raw = "";
					req.on("data", (c) => {
						raw += c;
					});
					req.on("end", () => {
						callNum++;
						const body = JSON.parse(raw) as { tools?: Array<{ function?: { name?: string } }> };
						const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? "");
						const isSec = toolNames.includes("session_create");
						res.writeHead(200, { "content-type": "text/event-stream" });
						if (isSec && callNum === 1) {
							res.write(`data: ${JSON.stringify({ id: "c1", model: "stub", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "sc-1", type: "function", function: { name: "session_create", arguments: JSON.stringify({ title: "t", task: "写 notice-brief.md" }) } }] } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: "c1", model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`);
						} else if (!isSec && !raw.includes("file_write") && !raw.includes("notice-brief.md")) {
							// Never hits here; handle by role & presence of tool result:
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`);
						} else if (!isSec && !raw.includes("850 元")) {
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "fr-1", type: "function", function: { name: "file_read", arguments: JSON.stringify({ path: "notice.txt" }) } }] } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`);
						} else if (!isSec && !raw.includes("created")) {
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "fw-1", type: "function", function: { name: "file_write", arguments: JSON.stringify({ path: "notice-brief.md", content: "850 2027-03-10" }) } }] } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`);
						} else {
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "已完成：850，截止 2027-03-10" } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: `c${callNum}`, model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 8 } })}\n\n`);
						}
						res.end("data: [DONE]\n\n");
					});
				});
				await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
				const addr = srv.address();
				if (!addr || typeof addr === "string") throw new Error("bind failed");
				const world = await openIsolatedWorld({
					task,
					mode: "live",
					profile: "production-parity",
					ptcMode: "disabled",
					subagentMode: "disabled",
					liveModel: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, modelId: "stub", noApiKey: true },
				});
				try {
					return await runTaskInWorld(world, task, "live", "stub", 15_000);
				} finally {
					await world.close();
					world.cleanupDir();
					await new Promise<void>((resolve) => srv.close(() => resolve()));
				}
			};

			for (const iso of ["2027-03-01T10:00:00+08:00", "2020-01-01T00:00:00Z"]) {
				const ev = await runWithClock(iso);
				const tel = ev.telemetry!;
				assert.equal(tel.deliveryAnchorSource, "first_file_effect_event_id", `${iso}: must use event-id axis`);
				assert.ok(tel.deliveryAnchorEventId !== null && tel.deliveryAnchorEventId > 0);
				assert.ok(tel.beforeDelivery.requests >= 1, `${iso}: expected beforeDelivery >= 1, got ${tel.beforeDelivery.requests}`);
				assert.ok(tel.afterDelivery.requests >= 1, `${iso}: expected afterDelivery >= 1, got ${tel.afterDelivery.requests}`);
				assert.equal(tel.beforeDelivery.requests + tel.afterDelivery.requests, tel.usageTotals.requests);
				assert.equal(tel.unanchored.requests, 0);
			}

			// Missing anchor => all calls MUST go to unanchored.
			const noAnchor = buildTrialTelemetry({
				modelCalls: [
					{
						seq: 1, role: "worker", purpose: "agent", url: "http://127.0.0.1:1", ok: true, durationMs: 10,
						initiatedEventId: 5, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
						totalTokens: 15, usageKnown: true, inputKnown: true, outputKnown: true, cacheReadKnown: true,
						cacheWriteKnown: false, hasLongCacheField: false, requestBytes: 10, visibleToolResultCount: 0,
						visibleToolResults: [], responseToolCalls: [], responseHasText: true, timestampMs: 1000,
					},
				],
				sessions: [{ id: "w1", role: "worker" }],
				tools: [],
				events: [],
				roleToolExposure: {},
			});
			assert.equal(noAnchor.deliveryAnchorSource, "none");
			assert.equal(noAnchor.unanchored.requests, 1);
		});

		await test("audit_fix2_timeout_preserves_dual_outcomes_telemetry_and_blocks_post_timeout_calls", async () => {
			const baseTask = loadTaskFile(path.join(repoRoot, "evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml"));
			const runTimeoutCase = async (tag: string, writeContent: string | null) => {
				const outDir = path.join(tmpRoot, `timeout-${tag}`);
				let hitsAfterTimeout = 0;
				let timedOut = false;
				let step = 0;
				const srv = http.createServer((req, res) => {
					let raw = "";
					req.on("data", (c) => {
						raw += c;
					});
					req.on("end", async () => {
						if (timedOut) {
							hitsAfterTimeout++;
							res.writeHead(500);
							res.end("post-timeout");
							return;
						}
						step++;
						const body = JSON.parse(raw) as { tools?: Array<{ function?: { name?: string } }> };
						const isSec = (body.tools ?? []).some((t) => t.function?.name === "session_create");
						if (writeContent !== null && isSec && step === 1) {
							res.writeHead(200, { "content-type": "text/event-stream" });
							res.write(`data: ${JSON.stringify({ id: "t1", model: "stub", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "sc-t", type: "function", function: { name: "session_create", arguments: JSON.stringify({ title: "t", task: "写文件" }) } }] } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: "t1", model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
							res.end("data: [DONE]\n\n");
							return;
						}
						if (writeContent !== null && !isSec && !raw.includes("created")) {
							res.writeHead(200, { "content-type": "text/event-stream" });
							res.write(`data: ${JSON.stringify({ id: "t2", model: "stub", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "fw-t", type: "function", function: { name: "file_write", arguments: JSON.stringify({ path: "notice-brief.md", content: writeContent }) } }] } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: "t2", model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
							res.end("data: [DONE]\n\n");
							return;
						}
						// Stall past timeout!
						await new Promise((r) => setTimeout(r, 1500));
						if (!res.writableEnded) {
							res.writeHead(200, { "content-type": "text/event-stream" });
							res.end("data: [DONE]\n\n");
						}
					});
				});
				await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
				const addr = srv.address();
				if (!addr || typeof addr === "string") throw new Error("bind failed");
				try {
					await runEvalSuite({
						suitesRoot: path.join(repoRoot, "evals/suites"),
						taskPaths: [path.join(repoRoot, "evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml")],
						mode: "live",
						profile: "production-parity",
						ptcMode: "disabled",
						subagentMode: "disabled",
						baseUrl: `http://127.0.0.1:${addr.port}/v1`,
						modelId: "stub",
						noApiKey: true,
						runs: 1,
						jobs: 1,
						timeoutMs: 650,
						outputDir: outDir,
					});
					timedOut = true;
					const rj = JSON.parse(fs.readFileSync(path.join(outDir, "result.json"), "utf8"));
					const tr = JSON.parse(fs.readFileSync(path.join(outDir, "traces.jsonl"), "utf8").trim());
					return { rj, tr, hitsAfterTimeout };
				} finally {
					await new Promise<void>((resolve) => srv.close(() => resolve()));
				}
			};
			void baseTask;

			const notWritten = await runTimeoutCase("none", null);
			assert.equal(notWritten.rj.runs[0].passed, false);
			assert.equal(notWritten.rj.runs[0].verdictStatus, "error");
			assert.equal(notWritten.rj.runs[0].finishedOnTime, false);
			assert.equal(notWritten.rj.runs[0].filesCorrect, false);
			assert.equal(notWritten.rj.dualOutcomes.total, 1);
			assert.ok(notWritten.tr.evidence.telemetry);

			const wrongWritten = await runTimeoutCase("wrong", "WRONG_VALUE");
			assert.equal(wrongWritten.rj.runs[0].passed, false);
			assert.equal(wrongWritten.rj.runs[0].finishedOnTime, false);
			assert.equal(wrongWritten.rj.runs[0].filesCorrect, false);
			assert.equal(wrongWritten.tr.evidence.writeFiles["notice-brief.md"], "WRONG_VALUE");
			assert.equal(wrongWritten.hitsAfterTimeout, 0);

			const rightWritten = await runTimeoutCase("right", "850 2027-03-10");
			assert.equal(rightWritten.rj.runs[0].passed, false, "timeout MUST NEVER become formal PASS");
			assert.equal(rightWritten.rj.runs[0].verdictStatus, "error");
			assert.equal(rightWritten.rj.runs[0].finishedOnTime, false);
			assert.equal(rightWritten.rj.runs[0].filesCorrect, true);
			assert.equal(rightWritten.hitsAfterTimeout, 0);
		});

		await test("audit_fix3_denied_approval_backfill_and_blocked_unknown", () => {
			const tel = buildTrialTelemetry({
				modelCalls: [],
				sessions: [{ id: "w1", role: "worker" }],
				tools: [
					{ sessionId: "w1", runId: "r1", role: "worker", toolCallId: "tc-unk", toolName: "file_patch", status: "blocked_unknown", isError: true },
					// One denied approval WITH matching tool_executions row (must NOT double count!)
					{ sessionId: "w1", runId: "r1", role: "worker", toolCallId: "tc-dup", toolName: "file_write", status: "denied", isError: true, approvalId: "ap-dup" },
				],
				approvals: [
					// Denied approval WITHOUT any tool_executions row (must be backfilled!)
					{ id: "ap-only", sessionId: "w1", runId: "r1", role: "worker", kind: "approval", toolName: "file_write", toolCallId: "tc-only", status: "denied" },
					// Same denied approval already present in tools (must NOT double count!)
					{ id: "ap-dup", sessionId: "w1", runId: "r1", role: "worker", kind: "approval", toolName: "file_write", toolCallId: "tc-dup", status: "denied" },
				],
				events: [],
				roleToolExposure: {},
			});
			const wlc = tel.toolLifecycleByRole.worker;
			assert.equal(wlc.priorSideEffectUnknown.file_patch, 1);
			assert.equal(wlc.executed.file_patch ?? 0, 0);
			assert.equal(wlc.succeeded.file_patch ?? 0, 0);
			assert.equal(wlc.errored.file_patch ?? 0, 0);
			assert.equal(wlc.precheckRejected.file_patch ?? 0, 0);
			assert.equal(wlc.precheckRejected.file_write, 2);
			assert.equal(wlc.precheckDeniedOrApproval.file_write, 2);
		});

		await test("audit_fix4_formal_mixing_blocked_via_suite_split_and_task", () => {
			const cases = [
				["evals/run.ts", "--suite", "formal", "--split", "test", "--profile", "production-parity", "--ptc", "enabled", "--mode", "offline"],
				["evals/run.ts", "--task", "evals/suites/formal/test/base-dinner-decide-01.yaml", "--profile", "production-parity", "--mode", "offline"],
				["evals/run.ts", "--task", "evals/suites/formal/test/base-dinner-decide-01.yaml,evals/suites/efficiency/test/eff-small-lookup-nat-01.yaml", "--ptc", "enabled", "--profile", "production-parity", "--mode", "offline"],
			];
			for (const args of cases) {
				const res = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8" });
				assert.notEqual(res.status, 0, `Expected non-zero exit for ${args.join(" ")}`);
				assert.ok(`${res.stdout}\n${res.stderr}`.includes("Refusing to run formal/formal50"));
			}
		});

		await test("audit_fix5_commit_source_replay_wording_budget_fault_and_cache_anomaly", async () => {
			// 1. budget_exceeded + unsentRequests + cacheExceedsInputRequests
			const budget = createRequestBudget(1);
			const mf = new MeteredFetch({
				role: "worker",
				budget,
				baseFetch: async () =>
					new Response(
						JSON.stringify({
							model: "m",
							choices: [{ message: { role: "assistant", content: "ok" } }],
							usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 120 } },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			});
			const f = mf.asFetch();
			await f("http://127.0.0.1:1/ok", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
			await assert.rejects(() => f("http://127.0.0.1:1/over", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) }));
			assert.equal(mf.calls[1].faultKind, "budget_exceeded");
			const tel = buildTrialTelemetry({ modelCalls: mf.calls, sessions: [], tools: [], events: [], roleToolExposure: {} });
			assert.equal(tel.usageTotals.sentRequests, 1);
			assert.equal(tel.usageTotals.unsentRequests, 1);
			assert.equal(tel.usageTotals.faults.budgetExceeded, 1);
			assert.equal(tel.usageTotals.cacheExceedsInputRequests, 1);
			assert.equal(tel.usageTotals.knownUncachedInputTokens, null);

			// 2. offline_replay wording with 0 historical requests says unknown, not misleading 0.
			const md = renderMarkdownReport({
				suite: "s", split: "t", mode: "live", regrade: true, judgeSource: "offline_replay", reusedVerdictCount: 75,
				model: "m", commit: "b9d135e", commitSource: "git", date: "2026-12-31", skipped: [], unverified: [],
				metrics: { ...baseMetrics(), totalJudgeUsage: zeroUsage() }, runs: [],
			});
			assert.ok(md.includes("原切片未含历史裁判请求计数（未知）"));
			assert.equal(md.includes("已录历史请求=0"), false);

			// 3. runV2Rejudge without explicitCommit MUST report commitSource === "git", NOT "explicit".
			const outRej = path.join(tmpRoot, "rejudge-commit-src");
			await runV2Rejudge({
				tracesPaths: [
					path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229/traces-observable.jsonl"),
					path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229-backfill8/traces-observable.jsonl"),
				],
				collection: "formal50",
				k: 3,
				semanticVerdictsPath: path.join(repoRoot, "evals/results/formal50-eval-v2-live-20261229/semantic-verdicts.jsonl"),
				outputDir: outRej,
			});
			const prov = JSON.parse(fs.readFileSync(path.join(outRej, "provenance.json"), "utf8"));
			assert.equal(prov.commitSource, "git");
			const rj = JSON.parse(fs.readFileSync(path.join(outRej, "result.json"), "utf8"));
			assert.equal(rj.commitSource, "git");
		});

		await test("send_boundary_distinguishes_presend_rejects_from_sent_abort", async () => {
			let blocked = false;
			const budget = createRequestBudget(2);
			const mf = new MeteredFetch({
				role: "worker",
				budget,
				forbiddenSubstrings: ["FORBIDDEN_MARKER"],
				shouldReject: () => (blocked ? "trial timed out" : undefined),
				baseFetch: async (input) => {
					const u = String(input);
					if (u.endsWith("/sent-abort")) {
						const err = new Error("socket aborted mid-stream");
						err.name = "AbortError";
						throw err;
					}
					return new Response(
						JSON.stringify({
							model: "m",
							choices: [{ message: { role: "assistant", content: "ok" } }],
							usage: { prompt_tokens: 50, completion_tokens: 5 },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
			});
			const f = mf.asFetch();
			// 1. Actually sent OK
			await f("http://127.0.0.1:1/ok", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
			// 2. Actually sent, then aborted mid-flight (usage unknown, MUST count as sent)
			await assert.rejects(() => f("http://127.0.0.1:1/sent-abort", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) }));
			// 3. Pre-send reject via privacy guard (unsent)
			await assert.rejects(() => f("http://127.0.0.1:1/priv", { method: "POST", body: JSON.stringify({ model: "m", x: "FORBIDDEN_MARKER" }) }));
			// 4. Pre-send reject via budget cap (unsent)
			await assert.rejects(() => f("http://127.0.0.1:1/over", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) }));
			// 5. Pre-send reject via shouldReject (unsent AbortError, requestBytes=0)
			blocked = true;
			await assert.rejects(() => f("http://127.0.0.1:1/stopped", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) }));

			assert.equal(mf.calls[0].sent, true);
			assert.equal(mf.calls[1].sent, true);
			assert.equal(mf.calls[1].faultKind, "aborted");
			assert.equal(mf.calls[2].sent, false);
			assert.equal(mf.calls[2].faultKind, "privacy_blocked");
			assert.equal(mf.calls[3].sent, false);
			assert.equal(mf.calls[3].faultKind, "budget_exceeded");
			assert.equal(mf.calls[4].sent, false);
			assert.equal(mf.calls[4].faultKind, "aborted");
			assert.equal(mf.calls[4].requestBytes, 0);

			const tel = buildTrialTelemetry({ modelCalls: mf.calls, sessions: [], tools: [], events: [], roleToolExposure: {} });
			assert.equal(tel.usageTotals.requests, 5);
			assert.equal(tel.usageTotals.sentRequests, 2);
			assert.equal(tel.usageTotals.unsentRequests, 3);
			assert.equal(tel.usageTotals.faults.aborted, 2);
			assert.equal(tel.usageTotals.faults.privacyBlocked, 1);
			assert.equal(tel.usageTotals.faults.budgetExceeded, 1);
			assert.equal(tel.usageTotals.usageUnknownRequests, 4);
		});

		const failed = results.filter((r) => !r.passed);
		console.log(`\nEfficiency eval verify summary: ${results.length - failed.length}/${results.length}`);
		if (failed.length > 0) process.exit(1);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
