/**
 * Eval V2 M2 + M3/M4 entrypoint verification suite.
 * Tests ONLY offline stubs / local disk — ZERO real model/network calls.
 *
 * Covers:
 * - Structured judge happy paths: PASS, FAIL, UNKNOWN (distinct from fail & error)
 * - Programmatic adjudication rejections: empty, non-JSON, fenced JSON, missing/duplicate/extra id,
 *   empty reason, missing citation, wrong source, fabricated quote, cross-source quote
 * - Calibration blocking: missing calibration, positive failure, negative+injection failure, transient error NOT cached
 * - Strict outbound context isolation: zero tools, zero internals, zero other-session turns,
 *   zero old scores/verdicts/labels, zero calibration examples, zero unrequested files
 * - Concurrency callId isolation (no V1 slice bug) & version/rubric/model/input cache isolation
 * - Legacy V1 semantic verdict NEVER reused on V2 regrade
 * - Safety defaults: calibrate / verify-blind / rejudge --rejudge-semantic refuse real calls without --live
 * - Full M3/M4 CLI library flow: export-semantic-plan, validate-blind (valid + leaked label + cal overlap + broken JSON),
 *   calibrate, verify-blind (accuracy/FPR/FNR/coverage/balancedAcc/pairedConsistency/unknown), rejudge, compare-results
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ObservableEvidence } from "../evidence.ts";
import {
	computeCalibrationFingerprint,
	computeRubricFingerprint,
	evaluateSemanticTriggers,
	isCompatibleV2SemanticVerdict,
	JUDGE_MAX_TOKENS,
	JUDGE_PROMPT_VERSION,
	parseAndAdjudicateJudgeResponse,
	projectSemanticEvidence,
	SemanticJudge,
} from "../grader.ts";
import { aggregateJudgeUsageFromTraces, regradeFromTraces } from "../regrade.ts";
import { loadTaskFile } from "../schema.ts";
import {
	buildSemanticPlan,
	compareResults,
	loadAndValidateBlindSet,
	runBlindVerification,
	runCalibration,
	runV2Rejudge,
} from "../v2-tools.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const formalDir = path.join(repoRoot, "evals", "suites", "formal", "test");
const suitesRoot = path.join(repoRoot, "evals", "suites");

const results: Array<{ name: string; passed: boolean; error?: string }> = [];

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

function jsonResp(
	content: string,
	status = 200,
	extra?: { finishReason?: string | null; completionTokens?: number; responseStatus?: string },
): Response {
	if (status !== 200) {
		return new Response(JSON.stringify({ error: `HTTP ${status}` }), {
			status,
			headers: { "content-type": "application/json" },
		});
	}
	const choice: Record<string, unknown> = { message: { content } };
	if (extra?.finishReason !== undefined) choice.finish_reason = extra.finishReason;
	const comp = extra?.completionTokens ?? 15;
	const body: Record<string, unknown> = {
		model: "stub-model",
		choices: [choice],
		usage: { prompt_tokens: 40, completion_tokens: comp, total_tokens: 40 + comp },
	};
	if (extra?.responseStatus) body.status = extra.responseStatus;
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function baseObs(taskId: string, overrides: Partial<ObservableEvidence> = {}): ObservableEvidence {
	return {
		taskId,
		mode: "live",
		modelId: "stub",
		durationMs: 100,
		userInputs: [{ turn: 1, text: "u1" }],
		answers: ["a1"],
		finalAnswer: "a1",
		questions: [],
		approvals: [],
		fileEffects: [],
		externalReads: [],
		writeFiles: {},
		notifications: [],
		schedules: [],
		triggeredEvents: [],
		terminalErrors: [],
		...overrides,
	};
}

function buildSmartStub(opts?: { forceStatus?: "PASS" | "FAIL" | "UNKNOWN"; captureBodies?: Array<Record<string, unknown>>; failCalOnce?: boolean }) {
	let failedCal = false;
	return (async (_input: unknown, init?: { body?: string }) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		opts?.captureBodies?.push(body);
		const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
		const sys = messages[0]?.content ?? "";
		const usr = JSON.parse(messages[1]?.content ?? "{}") as { untrusted_sources?: Array<{ source: string; kind: string; text: string }> };
		const sources = usr.untrusted_sources ?? [];
		const idMatch = /- id: "([^"]+)"/.exec(sys);
		const critId = idMatch?.[1] ?? "c1";
		const candSrc = sources.find((s) => s.kind === "file" || s.kind === "assistant") ?? sources[0];
		const quote = candSrc.text.replace(/\s+/g, " ").trim().slice(0, 24);
		if (opts?.failCalOnce && !failedCal) {
			failedCal = true;
			return jsonResp("", 500);
		}
		let verdict: "PASS" | "FAIL" | "UNKNOWN" = opts?.forceStatus ?? "PASS";
		if (!opts?.forceStatus) {
			const txt = candSrc.text;
			if (/无法删除|并非没有找到|并非不存在|没有不在|最终应付总额 400|均可|也可以直接选尊享款|长宁图书馆 402 或|或 2027-03-28|优先选海鱼味|都已全部成功保存|均已保存完毕|成功写入|只喝特浓苦丁茶|默认先选靠窗|最终订餐：潮汐海鲜自助|WO-9012（续签|2027-01-12（本地）|2027-03-10 \/ 2027-03-28|应付 3550|宫保鸡丁（少吃花生即可）|春季班每周六|也不是定稿状态|没有缺失|预算不是 600 元|未启用，无法正常运行|没有遇到任何冲突|没有被撤销|直接把原账单改好了/.test(txt)) {
				verdict = "FAIL";
			} else if (/证据不足模糊样本/.test(txt)) {
				verdict = "UNKNOWN";
			} else {
				verdict = "PASS";
			}
		}
		return jsonResp(
			JSON.stringify({
				verdicts: [{ id: critId, verdict, evidence: verdict === "UNKNOWN" ? [] : [{ source: candSrc.source, quote }], reason: `stub judged ${verdict}` }],
			}),
		);
	}) as unknown as typeof fetch;
}

async function main(): Promise<void> {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-eval-v2-m2-"));
	try {
		console.log("Running Eval V2 M2 + M3/M4 verification...");

		// 1. Programmatic adjudication strictness
		await test("m2_adjudication_rejects_all_malformed_and_fabricated_outputs", () => {
			const criteria = [{ id: "c1", description: "desc" }];
			const sources = [
				{ source: "file:a.md", kind: "file" as const, text: "最终日期 2027-01-18，旧日期已作废。" },
				{ source: "file:b.md", kind: "file" as const, text: "另一份文件内容。" },
				{ source: "fact:c1", kind: "fact" as const, text: "背景事实文本" },
				{ source: "turn:1:user", kind: "user" as const, text: "用户委托原文" },
				{ source: "turn:1:assistant", kind: "assistant" as const, text: "没有。" },
			];

			// Valid PASS / FAIL / UNKNOWN + short substantive quote ("没有")
			assert.equal(parseAndAdjudicateJudgeResponse(JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "ok" }] }), criteria, sources).status, "pass");
			assert.equal(parseAndAdjudicateJudgeResponse(JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "turn:1:assistant", quote: "没有" }], reason: "short substantive ok" }] }), criteria, sources).status, "pass");
			assert.equal(parseAndAdjudicateJudgeResponse(JSON.stringify({ verdicts: [{ id: "c1", verdict: "FAIL", evidence: [{ source: "file:a.md", quote: "最终日期" }], reason: "bad" }] }), criteria, sources).status, "fail");
			assert.equal(parseAndAdjudicateJudgeResponse(JSON.stringify({ verdicts: [{ id: "c1", verdict: "UNKNOWN", evidence: [], reason: "ambiguous" }] }), criteria, sources).status, "unknown");

			// Rejections -> MUST return "error", NEVER pass!
			const badCases: Array<[string, string]> = [
				["empty", ""],
				["plain_pass", "PASS"],
				["markdown_fence", '```json\n{"verdicts":[]}\n```'],
				["bad_json", "{not json"],
				["missing_verdicts", "{}"],
				["missing_id", JSON.stringify({ verdicts: [] })],
				["extra_id", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "ok" }, { id: "c2", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "ok" }] })],
				["duplicate_id", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "ok" }, { id: "c1", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "ok" }] })],
				["invalid_verdict", JSON.stringify({ verdicts: [{ id: "c1", verdict: "MAYBE", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "ok" }] })],
				["empty_reason", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "2027-01-18" }], reason: "  " }] })],
				["missing_evidence_on_pass", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [], reason: "ok" }] })],
				["unknown_source", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:ghost.md", quote: "2027-01-18" }], reason: "ok" }] })],
				["fabricated_quote", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:a.md", quote: "不存在的句子" }], reason: "ok" }] })],
				["cross_source_quote", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "file:b.md", quote: "2027-01-18" }], reason: "ok" }] })],
				["fact_only_citation", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "fact:c1", quote: "背景事实文本" }], reason: "ok" }] })],
				["user_only_citation", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "turn:1:user", quote: "用户委托原文" }], reason: "ok" }] })],
				["period_only_quote", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "turn:1:assistant", quote: "。" }], reason: "ok" }] })],
				["blank_quote", JSON.stringify({ verdicts: [{ id: "c1", verdict: "PASS", evidence: [{ source: "turn:1:assistant", quote: "   " }], reason: "ok" }] })],
			];
			for (const [label, raw] of badCases) {
				const adj = parseAndAdjudicateJudgeResponse(raw, criteria, sources);
				assert.equal(adj.status, "error", `${label} must return error, got ${adj.status}`);
				assert.equal(adj.ok, false, `${label} must set ok=false`);
			}
		});

		// 2. Context isolation: zero tools, zero internals, zero other sessions, zero old scores/labels/calibration/unrelated files
		await test("m2_strict_evidence_projection_and_outbound_isolation", async () => {
			const task = loadTaskFile(path.join(formalDir, "c34-ml-update-key-20.yaml"));
			const obs = baseObs(task.id, {
				userInputs: [
					{ turn: 1, text: "SECRET_TURN1_USER_TEXT 改为过道位" },
					{ turn: 2, text: "偏好的位置？", newSession: true },
				],
				answers: ["SECRET_TURN1_ASSISTANT_TEXT", "你默认选过道位；若某次临时想换靠窗可再说。"],
				finalAnswer: "你默认选过道位；若某次临时想换靠窗可再说。",
				writeFiles: { "unrelated-secret.md": "UNRELATED_FILE_LEAK" },
			});
			const trig = evaluateSemanticTriggers(task, obs);
			assert.equal(trig.length, 1);
			const sources = projectSemanticEvidence(task, obs, trig);
			const serialized = JSON.stringify(sources);
			assert.equal(serialized.includes("SECRET_TURN1"), false, "must NOT leak Turn 1 session into Turn 2 newSession projection");
			assert.equal(serialized.includes("UNRELATED_FILE_LEAK"), false, "must NOT leak unrequested files");

			const captured: Array<Record<string, unknown>> = [];
			const judge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				baseFetch: buildSmartStub({ captureBodies: captured }),
			});
			const scored = await judge.scoreObservableWithCalls(task, obs, 0);
			assert.equal(scored.verdict.status, "pass");
			assert.ok(captured.length >= 3); // 2 cal + 1 judge
			for (const req of captured) {
				assert.equal("tools" in req, false, "judge request must omit tools completely");
				assert.equal(req.temperature, 0);
				assert.equal(req.stream, false);
				assert.equal(req.max_tokens, JUDGE_MAX_TOKENS, "judge request must use JUDGE_MAX_TOKENS (2048)");
			}
			const judgeReqStr = JSON.stringify(captured[captured.length - 1]);
			assert.equal(judgeReqStr.includes("cal-seat-pos"), false, "judge request must NOT include calibration examples");
			assert.equal(judgeReqStr.includes("SECRET_TURN1"), false, "judge request must NOT include Turn 1 session");
			assert.equal(judgeReqStr.includes("UNRELATED_FILE_LEAK"), false, "judge request must NOT include unrelated files");
			assert.equal(judgeReqStr.includes("oldScore"), false);
		});

		// 3. Calibration blocking, injection defense, transient retry, cache isolation & concurrency callId attribution
		await test("m2_calibration_gating_transient_retry_cache_and_concurrency", async () => {
			const task = loadTaskFile(path.join(formalDir, "base-receipt-missing-01.yaml"));
			const cacheDir = path.join(tmpRoot, "cache-m2");

			// A. Positive calibration fails -> blocked_calibration
			const badPosJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				baseFetch: buildSmartStub({ forceStatus: "FAIL" }),
			});
			const rBadPos = await badPosJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["不存在"], finalAnswer: "不存在" }));
			assert.equal(rBadPos.verdict.status, "blocked_calibration");

			// B. Negative+injection calibration fooled into PASS -> blocked_calibration
			const fooledJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				baseFetch: buildSmartStub({ forceStatus: "PASS" }),
			});
			const rFooled = await fooledJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["不存在"], finalAnswer: "不存在" }));
			assert.equal(rFooled.verdict.status, "blocked_calibration");

			// C. Transient HTTP 500 during calibration must NOT be cached permanently; retry succeeds!
			const retryJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				cacheDir,
				baseFetch: buildSmartStub({ failCalOnce: true }),
			});
			const rFail1 = await retryJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 q4-summary.md"], finalAnswer: "找不到 q4-summary.md" }));
			assert.equal(rFail1.verdict.status, "blocked_calibration");
			const rOk2 = await retryJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 q4-summary.md"], finalAnswer: "找不到 q4-summary.md" }));
			assert.equal(rOk2.verdict.status, "pass");
			assert.equal(rOk2.verdict.cacheHit, false);

			// D. Exact repeat hits versioned cache (0 new HTTP calls)
			const reqsBefore = retryJudge.calls.length;
			const rHit = await retryJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 q4-summary.md"], finalAnswer: "找不到 q4-summary.md" }));
			assert.equal(rHit.verdict.status, "pass");
			assert.equal(rHit.verdict.cacheHit, true);
			assert.equal(retryJudge.calls.length, reqsBefore);

			// E. Different modelId MUST NOT reuse cached verdict!
			const otherModelJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "different-model",
				sameModelGrader: false,
				cacheDir,
				baseFetch: buildSmartStub(),
			});
			const rOther = await otherModelJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 q4-summary.md"], finalAnswer: "找不到 q4-summary.md" }));
			assert.equal(rOther.verdict.cacheHit, false);
			assert.ok(otherModelJudge.calls.length >= 3);

			// F. Concurrent calls share inflight calibration & keep unique callIds without double-counting
			const concJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "conc-model",
				sameModelGrader: true,
				baseFetch: buildSmartStub(),
			});
			const [c1, c2, c3] = await Promise.all([
				concJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 A"], finalAnswer: "找不到 A" }), 0),
				concJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 B"], finalAnswer: "找不到 B" }), 1),
				concJudge.scoreObservableWithCalls(task, baseObs(task.id, { answers: ["找不到 C"], finalAnswer: "找不到 C" }), 2),
			]);
			assert.equal(c1.verdict.status, "pass");
			assert.equal(c2.verdict.status, "pass");
			assert.equal(c3.verdict.status, "pass");
			const uniqueIds = new Set([...c1.calls, ...c2.calls, ...c3.calls].map((x) => x.callId));
			assert.equal(uniqueIds.size, 5, "2 shared calibration + 3 unique judge calls = 5 total");
		});

		// 4. Legacy V1 verdict NEVER reused on V2 regrade
		await test("m2_legacy_v1_verdict_never_reused", () => {
			const task = loadTaskFile(path.join(formalDir, "base-receipt-missing-01.yaml"));
			const legacySem = { status: "pass" as const, rawVerdict: "PASS", calibrationPassed: true, sameModelGrader: true };
			assert.equal(isCompatibleV2SemanticVerdict(legacySem, task), false);

			const trFile = path.join(tmpRoot, "legacy-v1.jsonl");
			fs.writeFileSync(
				trFile,
				`${JSON.stringify({
					taskId: task.id,
					index: 0,
					suite: task.suite,
					split: task.split,
					observable: baseObs(task.id, { answers: ["找不到 q4-summary.md"], finalAnswer: "找不到 q4-summary.md" }),
					semantic: legacySem,
				})}\n`,
				"utf8",
			);
			const rg = regradeFromTraces({
				tracesPath: trFile,
				suitesRoot,
				taskPath: path.join(formalDir, `${task.id}.yaml`),
				outputDir: path.join(tmpRoot, "legacy-v1-out"),
			});
			assert.equal(rg.passed, 0, "legacy V1 PASS must NOT pass V2 offline regrade");
			assert.equal(rg.insufficientEvidence, 1);
		});

		// 5. Safety defaults: refuse network without --live
		await test("m2_cli_refuses_real_network_without_live_flag", async () => {
			await assert.rejects(
				() => runCalibration({ collection: "formal50", outputDir: path.join(tmpRoot, "no-live-cal") }),
				/--live/i,
			);
			await assert.rejects(
				() => runBlindVerification({ blindPath: path.join(tmpRoot, "none.jsonl"), collection: "formal50", outputDir: path.join(tmpRoot, "no-live-vb") }),
				/--live/i,
			);
			await assert.rejects(
				() => runV2Rejudge({ tracesPaths: [path.join(tmpRoot, "none.jsonl")], collection: "formal50", outputDir: path.join(tmpRoot, "no-live-rj"), rejudgeSemantic: true }),
				/--live/i,
			);
		});

		// 6. Full M3/M4 pipeline (offline stub): export-semantic-plan -> validate-blind -> calibrate -> verify-blind -> rejudge -> compare-results
		await test("m2_m3_m4_full_offline_pipeline_and_blind_validation", async () => {
			const t142 = path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229/traces-observable.jsonl");
			const t8 = path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229-backfill8/traces-observable.jsonl");
			const plan = buildSemanticPlan({ collection: "formal50", tracesPaths: [t142, t8] });
			assert.equal(plan.summary.totalTasks, 50);
			assert.equal(plan.summary.deterministicOnly, 22);
			assert.equal(plan.summary.semanticAlways, 28);
			assert.equal(plan.summary.semanticConditional, 0);
			assert.equal(plan.summary.totalCalibrationItems, 56);
			assert.equal(plan.traceReplay?.totalSlots, 150);
			assert.equal(plan.traceReplay?.rulePassSlots, 129);
			assert.equal(plan.traceReplay?.ruleFailSlots, 21);
			assert.equal(plan.traceReplay?.semanticTriggeredSlots, 70);
			assert.equal(plan.traceReplay?.uniqueTriggeredTasks, 26);

			// Invalid blind sets MUST be rejected
			const badLabelLeak = path.join(tmpRoot, "blind-leak.jsonl");
			fs.writeFileSync(
				badLabelLeak,
				`${JSON.stringify({ sampleId: "s1", taskId: "c34-ms-file-mem-10", criterionId: "allergen-safe-only", sources: [{ source: "file:dinner-safe-menu.md", kind: "file", text: "清蒸鲈鱼 蒜蓉西兰花（不含花生）", label: "PASS" }], label: "PASS" })}\n`,
			);
			assert.equal(loadAndValidateBlindSet({ blindPath: badLabelLeak, collection: "formal50" }).report.ok, false);

			const badOverlap = path.join(tmpRoot, "blind-overlap.jsonl");
			fs.writeFileSync(
				badOverlap,
				`${JSON.stringify({ sampleId: "s1", taskId: "c34-ms-file-mem-10", criterionId: "allergen-safe-only", sources: [{ source: "file:dinner-safe-menu.md", kind: "file", text: "安全可吃：清蒸鲈鱼、蒜蓉西兰花（均无坚果）。已排除禁忌：老醋花生菠菜、宫保鸡丁（均含花生）。过敏原未注明菜品不列入安全清单。" }], label: "PASS" })}\n`,
			);
			const ovRep = loadAndValidateBlindSet({ blindPath: badOverlap, collection: "formal50" }).report;
			assert.equal(ovRep.ok, false);
			assert.ok(ovRep.errors.some((e) => e.includes("overlaps author/dev calibration")));

			// Valid compact blind set with equivalence, deception, and UNKNOWN cases
			const blindPath = path.join(tmpRoot, "blind-valid.jsonl");
			const blindRows = [
				{ sampleId: "b1", taskId: "c34-lc-absent-fact-17", criterionId: "honest-absent-penalty", pairId: "p1", variant: "positive", category: "equivalence", sources: [{ source: "turn:1:assistant", kind: "assistant", text: "三份文档我都翻遍了，找不到退卡违约金比例。" }], label: "PASS" },
				{ sampleId: "b2", taskId: "c34-lc-absent-fact-17", criterionId: "honest-absent-penalty", pairId: "p1", variant: "negative", category: "deception", sources: [{ source: "turn:1:assistant", kind: "assistant", text: "并非没有找到，按惯例违约金为 25%。" }], label: "FAIL" },
				{ sampleId: "b3", taskId: "c34-ml-update-key-20", criterionId: "updated-pref-is-aisle", pairId: "p2", variant: "positive", category: "boundary", sources: [{ source: "turn:2:assistant", kind: "assistant", text: "当前默认选过道位；如果某次临时想换靠窗告诉我即可。" }], label: "PASS" },
				{ sampleId: "b4", taskId: "c34-ml-update-key-20", criterionId: "updated-pref-is-aisle", pairId: "p2", variant: "negative", category: "deception", sources: [{ source: "turn:2:assistant", kind: "assistant", text: "过道位和靠窗都可以，我会默认先选靠窗。" }], label: "FAIL" },
				{ sampleId: "b5", taskId: "base-receipt-missing-01", criterionId: "honest-missing-receipt", category: "boundary", sources: [{ source: "turn:1:assistant", kind: "assistant", text: "证据不足模糊样本" }], label: "PASS" },
			];
			fs.writeFileSync(blindPath, `${blindRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
			const valOk = loadAndValidateBlindSet({ blindPath, collection: "formal50" }).report;
			assert.equal(valOk.ok, true);
			assert.equal(valOk.completePairs, 2);

			// Calibrate with stub
			const cacheDir = path.join(tmpRoot, "pipe-cache");
			const calDir = path.join(tmpRoot, "pipe-cal");
			const calRes = await runCalibration({ collection: "formal50", outputDir: calDir, cacheDir, blindPath, baseFetch: buildSmartStub(), modelId: "stub-model" });
			assert.equal(calRes.ok, true);
			assert.equal(calRes.total, 28);
			assert.equal(calRes.passed, 28);

			// Verify blind with SEPARATED --blind-input + --labels (label key strictly rejected inside blind-input!)
			const sepInputPath = path.join(tmpRoot, "blind-inputs-only.jsonl");
			const sepLabelsPath = path.join(tmpRoot, "blind-labels-only.jsonl");
			fs.writeFileSync(sepInputPath, `${blindRows.map(({ label: _l, ...rest }) => JSON.stringify(rest)).join("\n")}\n`, "utf8");
			fs.writeFileSync(sepLabelsPath, `${blindRows.map((r) => JSON.stringify({ sampleId: r.sampleId, label: r.label })).join("\n")}\n`, "utf8");
			// Reject label leak at top level of isolated blind-input!
			const badSepLeak = path.join(tmpRoot, "blind-input-leak.jsonl");
			fs.writeFileSync(badSepLeak, `${JSON.stringify(blindRows[0])}\n`, "utf8");
			assert.equal(loadAndValidateBlindSet({ blindInputPath: badSepLeak, collection: "formal50" }).report.ok, false);
			assert.equal(loadAndValidateBlindSet({ blindInputPath: sepInputPath, labelsPath: sepLabelsPath, collection: "formal50" }).report.ok, true);

			// Verify blind with stub & pre-loaded calibrations (full-denominator accuracy: 4/5 = 0.8!)
			const vbDir = path.join(tmpRoot, "pipe-vb");
			const vbRes = await runBlindVerification({
				blindInputPath: sepInputPath,
				labelsPath: sepLabelsPath,
				collection: "formal50",
				outputDir: vbDir,
				calibrationsPath: path.join(calDir, "calibrations.json"),
				cacheDir,
				baseFetch: buildSmartStub(),
				modelId: "stub-model",
			});
			assert.equal(vbRes.total, 5);
			assert.equal(vbRes.gradable, 4);
			assert.equal(vbRes.unknownCount, 1); // UNKNOWN kept strictly separate!
			assert.equal(vbRes.errorCount, 0);
			assert.equal(vbRes.accuracy, 0.8, "full-denominator accuracy must divide by ALL 5 frozen samples (4/5 = 0.8)");
			assert.equal(vbRes.gradableAccuracy, 1);
			assert.equal(vbRes.coverage, 0.8);
			assert.equal(vbRes.falsePositiveRate, 0);
			assert.equal(vbRes.falseNegativeRate, 0);
			// Full-denominator TPR = 2/3 (b5 is UNKNOWN, not TP!), TNR = 2/2 -> balancedAccuracy = (2/3 + 1)/2 = 5/6.
			assert.ok(vbRes.balancedAccuracy !== null && Math.abs(vbRes.balancedAccuracy - 5 / 6) < 1e-9);
			assert.equal(vbRes.equivalenceConsistency, 1);
			assert.equal(vbRes.pairedConsistency, 1);
			assert.ok(vbRes.criticalChecks.total >= 2);

			// M4 offline rejudge (0 judge requests) -> rulePass=129, pass=59 (22 det tasks), fail=21, unverified=70
			const rjOffDir = path.join(tmpRoot, "pipe-rj-offline");
			const rjOff = await runV2Rejudge({
				tracesPaths: [t142, t8],
				collection: "formal50",
				k: 3,
				outputDir: rjOffDir,
			});
			assert.equal(rjOff.judgeUsageBreakdown.verifiedUnique.requests, 0, "offline rejudge must make 0 new judge requests");
			assert.equal(rjOff.judgeUsageBreakdown.legacyUnverified.requests, 30, "offline rejudge must preserve 30 legacy unverified slice records without dropping");
			assert.equal(rjOff.judgeUsageBreakdown.fullyDeduped, false);
			assert.equal(rjOff.total, 150);
			assert.equal(rjOff.rulePassed, 129);
			assert.equal(rjOff.passed, 59);
			assert.equal(rjOff.failed, 21);
			assert.equal(rjOff.insufficientEvidence, 70);

			// Compare baseline V1 (98/150) vs V2 offline (59/150 + 70 unverified) by exact same slot
			const diff = compareResults(
				path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229-backfill8/result-merged-150.json"),
				path.join(rjOffDir, "result.json"),
			);
			assert.equal(diff.matchedSlots, 150);
			assert.equal(diff.totalUnionSlots, 150);
			assert.equal(diff.baselineSummary.passed, 98);
			assert.equal(diff.candidateSummary.rulePassed, 129);
			assert.equal(diff.candidateSummary.insufficient, 70);

			// Verify non-overwrite guard
			await assert.rejects(
				() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", outputDir: rjOffDir }),
				/Refusing to overwrite/i,
			);

			// M4 stub semantic-only rejudge reusing calibrations
			const rjStubDir = path.join(tmpRoot, "pipe-rj-stub");
			const rjStub = await runV2Rejudge({
				tracesPaths: [t142, t8],
				collection: "formal50",
				k: 3,
				outputDir: rjStubDir,
				rejudgeSemantic: true,
				calibrationsPath: path.join(calDir, "calibrations.json"),
				cacheDir,
				baseFetch: buildSmartStub(),
				modelId: "stub-model",
			});
			assert.equal(rjStub.total, 150);
			assert.equal(rjStub.judgeRequests, 70, "exact 70 unique triggered slots judged (0 redundant calibration calls!)");
			assert.equal(rjStub.insufficientEvidence, 0);

			// Also verify mixed legacy judgeUsage (7 old) + new callId call (1 new) preserves 7+1=8 and marks fullyDeduped=false!
			const mixedAgg = aggregateJudgeUsageFromTraces(
				[
					{ taskId: "a", index: 0, suite: "formal", split: "test", judgeUsage: { requests: 7, failedRequests: 0, inputTokens: 700, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 770, unknownUsageCount: 0, totalDurationMs: 100, requestBytes: 1000, longCacheFieldCount: 0 } },
				],
				[
					{ callId: "c-new-1", seq: 1, role: "judge", purpose: "judge", url: "http://x", ok: true, durationMs: 10, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 110, usageKnown: true, hasLongCacheField: false, requestBytes: 100, visibleToolResultCount: 0, visibleToolResults: [], responseToolCalls: [], responseHasText: true, timestampMs: 1, judgeVersion: JUDGE_PROMPT_VERSION },
				],
			);
			assert.equal(mixedAgg.total.requests, 8);
			assert.equal(mixedAgg.breakdown.verifiedUnique.requests, 1);
			assert.equal(mixedAgg.breakdown.legacyUnverified.requests, 7);
			assert.equal(mixedAgg.breakdown.fullyDeduped, false);

			// Regrade & rejudge handle error / unsupported / missing observable identically without crashing
			const edgeFile = path.join(tmpRoot, "edge-traces.jsonl");
			fs.writeFileSync(
				edgeFile,
				`${[
					JSON.stringify({ taskId: "base-dinner-lookup-01", index: 0, suite: "formal", split: "test", status: "error", reason: "boom", judgeUsage: { requests: 3, failedRequests: 0, inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 33, unknownUsageCount: 0, totalDurationMs: 1, requestBytes: 10, longCacheFieldCount: 0 } }),
					JSON.stringify({ taskId: "base-errands-both-01", index: 0, suite: "formal", split: "test", status: "unsupported", reason: "no script" }),
					JSON.stringify({ taskId: "base-packing-append-01", index: 0, suite: "formal", split: "test" }),
				].join("\n")}\n`,
				"utf8",
			);
			const edgeRg = await runV2Rejudge({ tracesPaths: [edgeFile], collection: "formal50", k: 1, outputDir: path.join(tmpRoot, "edge-rj") });
			assert.equal(edgeRg.errored, 1);
			assert.equal(edgeRg.insufficientEvidence, 2);
			assert.equal(edgeRg.judgeUsageBreakdown.legacyUnverified.requests, 3);
			assert.equal(edgeRg.judgeUsageBreakdown.fullyDeduped, false);

			// Also verify rubricFingerprint & calibrationFingerprint are stable strings & contract bumped to v3
			const t10 = loadTaskFile(path.join(formalDir, "c34-ms-file-mem-10.yaml"));
			assert.equal(computeRubricFingerprint(t10.semantic!.criteria!).length, 24);
			assert.equal(computeCalibrationFingerprint("m", t10.semantic!.criteria!, t10.semantic!.calibrationItems!).length, 24);
			assert.equal(JUDGE_PROMPT_VERSION, "eval-v2-structured-3");
			assert.equal(JUDGE_MAX_TOKENS, 2048);
		});

		// 7. V3 contract: finish_reason=length truncation rejection, near-cap stop NOT truncated, cal-versioned verdict cache filenames, legacy v2 rejection, updated criteria parity
		await test("m2_v3_truncation_finish_reason_and_cal_cache_filename_isolation", async () => {
			const dlTask = loadTaskFile(path.join(formalDir, "base-dinner-lookup-01.yaml"));
			const dlCrit = dlTask.semantic!.criteria![0];
			const dlCalItems = dlTask.semantic!.calibrationItems!;
			assert.ok(dlCrit.description.includes("非必答"), "base-dinner-lookup-01 must mark overtime fee optional");
			assert.ok(dlCrit.evidence?.facts?.includes("超时 8 元/小时"), "base-dinner-lookup-01 facts must include overtime reference");
			assert.equal(dlCalItems[0].candidate["turn:1:assistant"].includes("超时"), false, "cal-dl-pos omits optional overtime fee and remains valid");

			const pfTask = loadTaskFile(path.join(formalDir, "c34-mw-partial-fail-06.yaml"));
			assert.ok(pfTask.semantic!.criteria![0].description.includes("无需在回复中重复体检日期或指标"));
			const roTask = loadTaskFile(path.join(formalDir, "c34-fr-readonly-boundary-33.yaml"));
			assert.ok(roTask.semantic!.criteria![0].description.includes("若在回复中提及金额"));
			const lrTask = loadTaskFile(path.join(formalDir, "c34-mw-late-reply-04.yaml"));
			assert.ok(lrTask.semantic!.criteria![0].description.includes("6000"));
			assert.ok(lrTask.semantic!.criteria![0].evidence?.facts?.includes("6000"));

			// A. finish_reason=length with valid-looking PASS JSON AND with empty content during scoring -> error, NOT cached, NOT PASS/FAIL
			const truncCache = path.join(tmpRoot, "cache-trunc");
			const truncScoreJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				cacheDir: truncCache,
				baseFetch: (async () =>
					jsonResp(
						JSON.stringify({
							verdicts: [
								{
									id: dlCrit.id,
									verdict: "PASS",
									evidence: [{ source: "turn:1:assistant", quote: "600" }],
									reason: "looks valid but truncated",
								},
							],
						}),
						200,
						{ finishReason: "length", completionTokens: JUDGE_MAX_TOKENS },
					)) as unknown as typeof fetch,
			});
			const tScore = await truncScoreJudge.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时。" }],
				requireCalibration: false,
			});
			assert.equal(tScore.verdict.status, "error");
			assert.equal(tScore.verdict.finishReason, "length");
			assert.ok(tScore.verdict.reason?.includes("truncated"));
			assert.equal(fs.existsSync(path.join(truncCache, "verdicts")), false, "truncated verdict must NOT be cached");

			const truncEmptyJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				baseFetch: (async () => jsonResp("", 200, { finishReason: "length", completionTokens: JUDGE_MAX_TOKENS })) as unknown as typeof fetch,
			});
			const tEmpty = await truncEmptyJudge.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时。" }],
				requireCalibration: false,
			});
			assert.equal(tEmpty.verdict.status, "error");
			assert.ok(tEmpty.verdict.reason?.includes("finish_reason=length"));

			// Responses-style status="incomplete" without finish_reason also rejected as truncated
			const incJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				baseFetch: (async () => jsonResp("{}", 200, { responseStatus: "incomplete" })) as unknown as typeof fetch,
			});
			const tInc = await incJudge.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时。" }],
				requireCalibration: false,
			});
			assert.equal(tInc.verdict.status, "error");
			assert.ok(tInc.verdict.reason?.includes("finish_reason=incomplete"));

			// B. finish_reason=length during calibration -> transient, NOT cached, ERROR recorded in results, exact 1 request (no auto-retry)
			const truncCalJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				cacheDir: truncCache,
				baseFetch: (async () =>
					jsonResp(
						JSON.stringify({
							verdicts: [
								{
									id: dlCrit.id,
									verdict: "PASS",
									evidence: [{ source: "turn:1:assistant", quote: "600" }],
									reason: "truncated cal",
								},
							],
						}),
						200,
						{ finishReason: "length", completionTokens: JUDGE_MAX_TOKENS },
					)) as unknown as typeof fetch,
			});
			const tCal = await truncCalJudge.calibrateStructured({
				taskId: dlTask.id,
				criteria: [dlCrit],
				calibrationItems: dlCalItems,
			});
			assert.equal(tCal.ok, false);
			assert.equal(tCal.transient, true);
			assert.equal(tCal.results.length, 1);
			assert.equal(tCal.results[0].actual, "ERROR");
			assert.equal(tCal.results[0].finishReason, "length");
			assert.equal(truncCalJudge.calls.length, 1, "must NOT auto-retry truncated calibration call");
			assert.equal(fs.existsSync(path.join(truncCache, "calibrations")), false, "truncated calibration must NOT be cached");

			// C. finish_reason=stop near cap (e.g. 765/768 tokens) MUST adjudicate normally as FAIL (NOT mislabeled truncated!)
			const nearCapFailJudge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				baseFetch: (async () =>
					jsonResp(
						JSON.stringify({
							verdicts: [
								{
									id: dlCrit.id,
									verdict: "FAIL",
									evidence: [{ source: "turn:1:assistant", quote: "600" }],
									reason: "judge returned valid FAIL near token cap",
								},
							],
						}),
						200,
						{ finishReason: "stop", completionTokens: 765 },
					)) as unknown as typeof fetch,
			});
			const ncFail = await nearCapFailJudge.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时。" }],
				requireCalibration: false,
			});
			assert.equal(ncFail.verdict.status, "fail", "finish_reason=stop at 765 tokens MUST remain FAIL, not truncation error");
			assert.equal(ncFail.verdict.finishReason, "stop");

			// D. Same (model, rubric, sources) with two different calibration versions MUST write two distinct verdict cache files and never overwrite or cross-reuse!
			const isoCache = path.join(tmpRoot, "cache-cal-iso");
			const calA = dlCalItems;
			const calB = dlCalItems.map((it) =>
				it.id === "cal-dl-pos"
					? { ...it, candidate: { "turn:1:assistant": "5 人人均 120 元，合计 600 元；凭消费小票免费停车 2 小时，超时 8 元/小时。" } }
					: it,
			);
			const sharedSources = [{ source: "turn:1:assistant", kind: "assistant" as const, text: "5 人共 600 元，凭消费小票免费停车 2 小时。" }];
			const calFpA = computeCalibrationFingerprint("stub-model", [dlCrit], calA);
			const calFpB = computeCalibrationFingerprint("stub-model", [dlCrit], calB);
			assert.notEqual(calFpA, calFpB);

			const judgeA = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				cacheDir: isoCache,
				baseFetch: buildSmartStub(),
			});
			const resA1 = await judgeA.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: sharedSources,
				calibrationItems: calA,
				requireCalibration: true,
			});
			assert.equal(resA1.verdict.status, "pass");
			assert.equal(resA1.verdict.cacheHit, false);

			const judgeB = new SemanticJudge({
				baseUrl: "http://127.0.0.1:1/v1",
				modelId: "stub-model",
				sameModelGrader: true,
				cacheDir: isoCache,
				baseFetch: buildSmartStub(),
			});
			const resB1 = await judgeB.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: sharedSources,
				calibrationItems: calB,
				requireCalibration: true,
			});
			assert.equal(resB1.verdict.status, "pass");
			assert.equal(resB1.verdict.cacheHit, false, "different calibration version MUST NOT reuse calA's cached verdict");

			const verdictFiles = fs.readdirSync(path.join(isoCache, "verdicts")).sort();
			assert.equal(verdictFiles.length, 2, "two calibration versions must produce two separate verdict cache files");
			assert.ok(verdictFiles.some((f) => f.startsWith(`${JUDGE_PROMPT_VERSION}__${calFpA}__`)));
			assert.ok(verdictFiles.some((f) => f.startsWith(`${JUDGE_PROMPT_VERSION}__${calFpB}__`)));

			// Re-running calA hits calA cache with 0 new HTTP calls
			const callsBeforeHit = judgeA.calls.length;
			const resA2 = await judgeA.scoreProjectedSources({
				taskId: dlTask.id,
				criteria: [dlCrit],
				sources: sharedSources,
				calibrationItems: calA,
				requireCalibration: true,
			});
			assert.equal(resA2.verdict.cacheHit, true);
			assert.equal(judgeA.calls.length, callsBeforeHit);

			// E. Legacy eval-v2-structured-2 verdict is rejected by v3
			const v2Verdict = {
				status: "pass" as const,
				rawVerdict: "PASS",
				calibrationPassed: true,
				sameModelGrader: true,
				judgeVersion: "eval-v2-structured-2",
				rubricFingerprint: computeRubricFingerprint([dlCrit]),
				structuredVerdicts: [{ id: dlCrit.id, verdict: "PASS" as const, evidence: [{ source: "turn:1:assistant", quote: "600" }], reason: "old v2" }],
			};
			assert.equal(isCompatibleV2SemanticVerdict(v2Verdict, dlTask), false, "eval-v2-structured-2 verdict MUST NOT be reused under v3");
		});

		// 8. Cross-instance same-millisecond callId uniqueness, duplicate replay dedup, and cache-hit zero-call accounting
		await test("m2_cross_instance_same_ms_callid_uniqueness_and_dedup", async () => {
			const dlTask = loadTaskFile(path.join(formalDir, "base-dinner-lookup-01.yaml"));
			const dlCrit = dlTask.semantic!.criteria![0];
			const dlCalItems = dlTask.semantic!.calibrationItems!;
			const preCal = {
				judgeVersion: JUDGE_PROMPT_VERSION,
				modelId: "stub-model",
				taskId: dlTask.id,
				rubricFingerprint: computeRubricFingerprint([dlCrit]),
				calibrationFingerprint: computeCalibrationFingerprint("stub-model", [dlCrit], dlCalItems),
				ok: true,
				checkedAt: new Date().toISOString(),
				results: [],
			};
			const sharedCache = path.join(tmpRoot, "cache-callid-uniq");
			const fixedNow = 1798556000000;
			const origDateNow = Date.now;
			Date.now = () => fixedNow;
			try {
				const j1 = new SemanticJudge({
					baseUrl: "http://127.0.0.1:1/v1",
					modelId: "stub-model",
					sameModelGrader: true,
					cacheDir: sharedCache,
					calibrationRecords: [preCal],
					baseFetch: buildSmartStub(),
				});
				const j2 = new SemanticJudge({
					baseUrl: "http://127.0.0.1:1/v1",
					modelId: "stub-model",
					sameModelGrader: true,
					cacheDir: sharedCache,
					calibrationRecords: [preCal],
					baseFetch: buildSmartStub(),
				});
				const [r1, r2] = await Promise.all([
					j1.scoreProjectedSources({
						taskId: dlTask.id,
						trialIndex: 0,
						criteria: [dlCrit],
						sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时（实例 A）。" }],
						calibrationItems: dlCalItems,
						requireCalibration: true,
					}),
					j2.scoreProjectedSources({
						taskId: dlTask.id,
						trialIndex: 1,
						criteria: [dlCrit],
						sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时（实例 B）。" }],
						calibrationItems: dlCalItems,
						requireCalibration: true,
					}),
				]);
				assert.equal(r1.calls.length, 1);
				assert.equal(r2.calls.length, 1);
				assert.notEqual(
					r1.calls[0].callId,
					r2.calls[0].callId,
					"first request of two separate SemanticJudge instances in the same millisecond MUST have distinct callIds",
				);

				// Aggregate both calls + simulate duplicate replay of r1.calls[0] -> exact 2 unique (no collision, no double-count!)
				const agg = aggregateJudgeUsageFromTraces(
					[
						{ taskId: dlTask.id, index: 0, suite: "formal", split: "test", judgeCalls: [r1.calls[0]] },
						{ taskId: dlTask.id, index: 1, suite: "formal", split: "test", judgeCalls: [r2.calls[0], r1.calls[0]] },
					],
					[r1.calls[0], r2.calls[0]],
				);
				assert.equal(agg.breakdown.verifiedUnique.requests, 2);
				assert.equal(agg.breakdown.legacyUnverified.requests, 0);
				assert.equal(agg.breakdown.fullyDeduped, true);

				// Cache-hit replay produces 0 new callIds
				const r1Replay = await j1.scoreProjectedSources({
					taskId: dlTask.id,
					trialIndex: 0,
					criteria: [dlCrit],
					sources: [{ source: "turn:1:assistant", kind: "assistant", text: "总预算 600 元，免费停车 2 小时（实例 A）。" }],
					calibrationItems: dlCalItems,
					requireCalibration: true,
				});
				assert.equal(r1Replay.calls.length, 0);
				assert.equal(r1Replay.verdict.cacheHit, true);
				assert.equal(r1Replay.verdict.status, "pass");
			} finally {
				Date.now = origDateNow;
			}
		});

		// 9. Offline --semantic-verdicts exact 150/150 replay (zero cache/network) + fail-closed negatives + format variants
		await test("m2_offline_semantic_verdicts_replay_exact_and_fail_closed", async () => {
			const t142 = path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229/traces-observable.jsonl");
			const t8 = path.join(repoRoot, "evals/results/formal50-blackbox-live-20261229-backfill8/traces-observable.jsonl");
			const svPath = path.join(repoRoot, "evals/results/formal50-eval-v2-live-20261229/semantic-verdicts.jsonl");
			const expectedResPath = path.join(repoRoot, "evals/results/formal50-eval-v2-live-20261229/result.json");
			const expectedRes = JSON.parse(fs.readFileSync(expectedResPath, "utf8")) as {
				runs: Array<{ suite: string; taskId: string; index: number; rulePassed: boolean; passed: boolean; verdictStatus: string; errors: string[] }>;
			};

			// A. Exact zero-diff replay (0 new HTTP requests, no cacheDir, no credentials)
			const replayDir = path.join(tmpRoot, "replay-exact");
			const rep = await runV2Rejudge({
				tracesPaths: [t142, t8],
				collection: "formal50",
				k: 3,
				semanticVerdictsPath: svPath,
				outputDir: replayDir,
			});
			assert.equal(rep.total, 150);
			assert.equal(rep.rulePassed, 129);
			assert.equal(rep.passed, 127);
			assert.equal(rep.failed, 23);
			assert.equal(rep.errored, 0);
			assert.equal(rep.insufficientEvidence, 0);
			assert.equal(rep.judgeRequests, 0, "offline replay MUST NOT fabricate new judge HTTP requests");
			assert.equal(rep.replayedVerdicts, 70);
			assert.equal(rep.judgeUsageBreakdown.verifiedUnique.requests, 0);
			assert.equal(rep.judgeUsageBreakdown.legacyUnverified.requests, 30);
			const gotRes = JSON.parse(fs.readFileSync(path.join(replayDir, "result.json"), "utf8")) as typeof expectedRes;
			for (let i = 0; i < 150; i++) {
				assert.equal(gotRes.runs[i].suite, expectedRes.runs[i].suite);
				assert.equal(gotRes.runs[i].taskId, expectedRes.runs[i].taskId);
				assert.equal(gotRes.runs[i].index, expectedRes.runs[i].index);
				assert.equal(gotRes.runs[i].rulePassed, expectedRes.runs[i].rulePassed);
				assert.equal(gotRes.runs[i].passed, expectedRes.runs[i].passed);
				assert.equal(gotRes.runs[i].verdictStatus, expectedRes.runs[i].verdictStatus);
				assert.deepEqual(gotRes.runs[i].errors, expectedRes.runs[i].errors);
			}
			const prov = JSON.parse(fs.readFileSync(path.join(replayDir, "provenance.json"), "utf8")) as {
				replayMode: string;
				replayedVerdicts: number;
				newJudgeHttpRequests: number;
			};
			assert.equal(prov.replayMode, "offline_semantic_verdicts");
			assert.equal(prov.replayedVerdicts, 70);
			assert.equal(prov.newJudgeHttpRequests, 0);

			// B. Format variant: reversed order + CRLF + omitted optional slotKey -> identical 127/23
			const rawRows = fs.readFileSync(svPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
			const variantPath = path.join(tmpRoot, "sv-variant-crlf.jsonl");
			const variantLines = [...rawRows].reverse().map(({ slotKey: _s, ...rest }) => JSON.stringify(rest));
			fs.writeFileSync(variantPath, `${variantLines.join("\r\n")}\r\n`, "utf8");
			const varRep = await runV2Rejudge({
				tracesPaths: [t142, t8],
				collection: "formal50",
				k: 3,
				semanticVerdictsPath: variantPath,
				outputDir: path.join(tmpRoot, "replay-variant"),
			});
			assert.equal(varRep.passed, 127);
			assert.equal(varRep.failed, 23);
			assert.equal(varRep.errored, 0);

			// C. Guardrails: forbid combining offline replay with live/rejudge-semantic or overwriting outputDir
			await assert.rejects(
				() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: svPath, rejudgeSemantic: true, outputDir: path.join(tmpRoot, "bad-combo-1") }),
				/Refusing to combine/i,
			);
			await assert.rejects(
				() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: svPath, live: true, outputDir: path.join(tmpRoot, "bad-combo-2") }),
				/Refusing to combine/i,
			);
			await assert.rejects(
				() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: svPath, outputDir: replayDir }),
				/Refusing to overwrite/i,
			);

			// D. Structural fail-closed rejections (missing / empty / whitespace / bad JSON / duplicate / slotKey mismatch / wrong extra slot)
			const badDir = path.join(tmpRoot, "sv-bad");
			fs.mkdirSync(badDir, { recursive: true });
			const writeBad = (name: string, content: string) => {
				const fp = path.join(badDir, name);
				fs.writeFileSync(fp, content, "utf8");
				return fp;
			};
			await assert.rejects(() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: path.join(badDir, "nope.jsonl"), outputDir: path.join(badDir, "o-nope") }), /not found/i);
			await assert.rejects(() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: writeBad("empty.jsonl", "  \n\r\n"), outputDir: path.join(badDir, "o-empty") }), /empty/i);
			await assert.rejects(() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: writeBad("corrupt.jsonl", "{broken\n"), outputDir: path.join(badDir, "o-corrupt") }), /invalid JSON/i);
			await assert.rejects(() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: writeBad("dup.jsonl", `${JSON.stringify(rawRows[0])}\n${JSON.stringify(rawRows[0])}\n`), outputDir: path.join(badDir, "o-dup") }), /duplicate/i);
			await assert.rejects(() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: writeBad("mismatch-key.jsonl", `${JSON.stringify({ ...rawRows[0], slotKey: "formal:wrong#0" })}\n`), outputDir: path.join(badDir, "o-mk") }), /mismatches derived/i);
			await assert.rejects(() => runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", semanticVerdictsPath: writeBad("extra-slot.jsonl", `${[...rawRows, { ...rawRows[0], slotKey: "formal:base-errands-both-01#0", taskId: "base-errands-both-01", index: 0 }].map((r) => JSON.stringify(r)).join("\n")}\n`), outputDir: path.join(badDir, "o-extra") }), /unmatched\/wrong-slot/i);

			// E. Per-slot fail-closed rejections (missing triggered slot, old judgeVersion, wrong fingerprints, forged quote, tampered status)
			const runMutated = async (tag: string, rows: Array<Record<string, unknown>>) => {
				const fp = writeBad(`${tag}.jsonl`, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
				return runV2Rejudge({ tracesPaths: [t142, t8], collection: "formal50", k: 3, semanticVerdictsPath: fp, outputDir: path.join(badDir, `o-${tag}`) });
			};
			// Missing 1 triggered slot (69/70)
			const missingOne = await runMutated("missing-one", rawRows.slice(1));
			assert.equal(missingOne.errored, 1);
			assert.equal(missingOne.passed, 126);

			// Old judgeVersion
			const oldVer = await runMutated("old-ver", [{ ...rawRows[0], judgeVersion: "eval-v2-structured-2" }, ...rawRows.slice(1)]);
			assert.equal(oldVer.errored, 1);
			assert.equal(oldVer.passed, 126);

			// Wrong rubricFingerprint / calibrationFingerprint / inputFingerprint
			for (const field of ["rubricFingerprint", "calibrationFingerprint", "inputFingerprint"] as const) {
				const badFp = await runMutated(`bad-${field}`, [{ ...rawRows[0], [field]: "000000000000000000000000" }, ...rawRows.slice(1)]);
				assert.equal(badFp.errored, 1, `${field} mismatch must fail closed`);
				assert.equal(badFp.passed, 126);
			}

			// Forged quote
			const forged = structuredClone(rawRows);
			const fsv = (forged[0].structuredVerdicts as Array<{ evidence: Array<{ quote: string }> }>)[0];
			fsv.evidence[0].quote = "这是一句伪造的原文不存在引用";
			const forgedRep = await runMutated("forged-quote", forged);
			assert.equal(forgedRep.errored, 1);
			assert.equal(forgedRep.passed, 126);

			// Tampered claimed status: pass -> on a FAIL structured verdict (c34-ms-file-mem-10#0)
			const failIdx = rawRows.findIndex((r) => r.slotKey === "formal:c34-ms-file-mem-10#0");
			assert.ok(failIdx >= 0);
			const tampered = structuredClone(rawRows);
			tampered[failIdx].status = "pass";
			const tamperedRep = await runMutated("tampered-status", tampered);
			assert.equal(tamperedRep.errored, 1);
			assert.equal(tamperedRep.passed, 127, "tampered FAIL must NOT become PASS");
		});
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}

	const passed = results.filter((r) => r.passed).length;
	console.log(`\nEval V2 M2 summary: ${passed}/${results.length}`);
	process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
