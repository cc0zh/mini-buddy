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
import { MeteredFetch } from "../model.ts";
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
				{ args: ["evals/run.ts", "--collection", "formal50", "--profile", "production-parity", "--mode", "offline"], expectSub: "Refusing to run collection \"formal50\"" },
				{ args: ["evals/run.ts", "--collection", "formal50", "--ptc", "enabled", "--mode", "offline"], expectSub: "Refusing to run collection \"formal50\"" },
				{ args: ["evals/run.ts", "--collection", "formal50", "--subagent", "enabled", "--mode", "offline"], expectSub: "Refusing to run collection \"formal50\"" },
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
				let raw = "";
				req.on("data", (c) => (raw += c));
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
