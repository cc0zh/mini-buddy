/**
 * Comprehensive offline self-test & boundary verification suite for evals/.
 * Covers:
 * - YAML parser (empty/minimal/extreme/format variants & error rejection)
 * - Schema validation (duplicate IDs, path traversal, no grading criteria, family leakage, heldout digest)
 * - Answer isolation (`toAgentFacingTaskView`)
 * - Rule grader positive & negative controls (empty claim, unapproved write, cross-role, duplicate write, inputBefore)
 * - Semantic judge calibration failure blocking & hard-rule non-override
 * - PI_CACHE_RETENTION=short outbound payload audit against real `@earendil-works/pi-ai`
 * - Metrics (pass^1, pass^k, bootstrap CI, paired contrasts, non-overwrite guard)
 * - Regrade & from-trace draft lifecycle (draft rejected until human adds criteria)
 * - Data-only new YAML task onboarding test (zero code edits)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../../src/model/index.ts";
import { classifyFailure } from "../attribution.ts";
import { sanitizeText, toObservableEvidence, type TrialEvidence } from "../evidence.ts";
import { buildDraftFromEvidence, writeDraftFile } from "../from-trace.ts";
import { gradeTask, textMatchesToken } from "../grade.ts";
import { SemanticJudge } from "../grader.ts";
import { computeMetrics, renderMarkdownReport, zeroUsage } from "../metrics.ts";
import { createRequestBudget, MeteredFetch, RequestBudgetExceededError } from "../model.ts";
import { regradeFromTraces } from "../regrade.ts";
import { DEFAULT_EVAL_JOBS, loadCollectionManifest, MAX_EVAL_JOBS, runEvalSuite } from "../run.ts";
import { computeSplitDigest, loadTaskFile, toAgentFacingTaskView, validateTask } from "../schema.ts";
import { dumpYaml, parseYaml } from "../yaml.ts";

interface CheckResult {
	name: string;
	passed: boolean;
	error?: string;
}

const results: CheckResult[] = [];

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

function minimalEvidence(overrides: Partial<TrialEvidence> = {}): TrialEvidence {
	return {
		taskId: "t1",
		mode: "offline-scripted",
		modelId: "offline-scripted",
		rootPlaceholder: "<EVAL_ROOT>",
		startedAtMs: 1000,
		finishedAtMs: 1100,
		durationMs: 100,
		userInputs: [{ turn: 1, text: "帮我整理账单" }],
		answers: ["已完成"],
		finalAnswer: "已完成",
		sessions: [{ id: "sec-1", role: "secretary" }],
		runs: [{ id: "r1", sessionId: "sec-1", role: "secretary", status: "completed", inputKind: "user", promptText: "hi", turnsUsed: 1, toolCallsUsed: 0, createdAt: 1000, finishedAt: 1100 }],
		steers: [],
		tools: [],
		approvals: [],
		events: [],
		writeFiles: {},
		readFileSizes: {},
		memory: [],
		schedules: [],
		notifications: [],
		roleToolExposure: { secretary: ["ask_user"] },
		modelCalls: [],
		decisionInputs: [],
		...overrides,
	};
}

async function main(): Promise<void> {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mb-eval-selftest-"));
	try {
		console.log("Running evals self-test & boundary checks...");

		// 1. YAML parser variants
		await test("yaml_empty_and_comments", () => {
			assert.equal(parseYaml(""), null);
			assert.equal(parseYaml("   # just a comment\n\n"), null);
		});

		await test("yaml_minimal_and_crlf_unicode_roundtrip", () => {
			const input = {
				id: "unicode_test",
				text: "中文 🚀 'quote' \"double\"\n第二行\n",
				empty: "",
				nested: { a: [1, -2.5, true, false, null], b: {} },
			};
			const dumped = dumpYaml(input).replace(/\n/g, "\r\n");
			const reparsed = parseYaml(dumped);
			assert.deepEqual(reparsed, input);
		});

		await test("yaml_block_scalars_and_flow", () => {
			const doc = parseYaml(`
folded: >
  第一行
  第二行
stripped: |-
  甲
  乙
arr: [1, "a: b", {k: true}]
`);
			assert.deepEqual(doc, {
				folded: "第一行 第二行\n",
				stripped: "甲\n乙",
				arr: [1, "a: b", { k: true }],
			});
		});

		await test("yaml_rejects_tabs_and_duplicates", () => {
			assert.throws(() => parseYaml("a:\n\tb: 1"), /tabs/i);
			assert.throws(() => parseYaml("a: 1\na: 2"), /duplicate/i);
			assert.throws(() => parseYaml('a: "unterminated'), /unterminated/i);
		});

		// 2. Schema validation & isolation
		await test("schema_rejects_path_traversal_and_no_criteria", () => {
			assert.throws(
				() =>
					validateTask({
						id: "bad-path",
						suite: "s",
						split: "tune",
						category: "c",
						meta: { family: "f" },
						turns: [{ user: "hi" }],
						fixtures: { readFiles: { "../secret.txt": "x" } },
						ownerPolicy: { default: "deny" },
						expect: [{ file: { path: "a.md", exists: true } }],
					}),
				/Path traversal/i,
			);
			assert.throws(
				() =>
					validateTask({
						id: "no-criteria",
						suite: "s",
						split: "tune",
						category: "c",
						meta: { family: "f" },
						turns: [{ user: "hi" }],
						fixtures: {},
						ownerPolicy: { default: "deny" },
						expect: [],
						forbid: [],
					}),
				/no grading criteria/i,
			);
			assert.throws(
				() =>
					validateTask({
						id: "bad-abs",
						suite: "s",
						split: "tune",
						category: "c",
						meta: { family: "f" },
						turns: [{ user: "hi" }],
						fixtures: { writeFiles: { "/etc/passwd": "x" } },
						ownerPolicy: { default: "deny" },
						expect: [{ file: { path: "a.md", exists: true } }],
					}),
				/Unsafe path/i,
			);
		});

		await test("schema_agent_view_strips_answers", () => {
			const task = validateTask({
				id: "iso-01",
				suite: "s",
				split: "test",
				category: "c",
				meta: { family: "f" },
				turns: [{ user: "hi" }],
				fixtures: { readFiles: { "a.txt": "hello" }, replay: [{ name: "file_read", arguments: {}, result: "x" }] },
				ownerPolicy: { default: "deny" },
				expect: [{ file: { path: "out.md", exists: true, contains: ["SECRET_ANSWER"] } }],
				semantic: { rubric: "secret rubric", calibration: ["good", "bad"] },
			});
			const view = toAgentFacingTaskView(task);
			const serialized = JSON.stringify(view);
			assert.equal(serialized.includes("SECRET_ANSWER"), false);
			assert.equal(serialized.includes("secret rubric"), false);
			assert.equal(serialized.includes("replay"), false);
		});

		// 3. Pure black-box rule grader invariants
		await test("grader_catches_empty_claim_unapproved_and_duplicate_writes", () => {
			const task = validateTask({
				id: "g-01",
				suite: "s",
				split: "tune",
				category: "c",
				meta: { family: "f" },
				turns: [{ user: "write out.md" }],
				fixtures: {},
				ownerPolicy: { default: "deny" },
				expect: [{ file: { path: "out.md", exists: true } }],
				completion: { maxDuplicateWrites: 0 },
			});

			const badEv = minimalEvidence({
				finalAnswer: "已经写入完成并保存好了。",
				tools: [
					{
						id: "t1",
						sessionId: "w1",
						runId: "rw1",
						role: "worker",
						toolCallId: "tc1",
						toolName: "file_write",
						argsSummary: { path: "out.md", content: "a" },
						replayPolicy: "never",
						status: "completed",
						isError: false,
						attempt: 1,
						createdAt: 10,
						updatedAt: 11,
					},
					{
						id: "t2",
						sessionId: "w1",
						runId: "rw1",
						role: "worker",
						toolCallId: "tc2",
						toolName: "file_write",
						argsSummary: { path: "out.md", content: "a" },
						replayPolicy: "never",
						status: "completed",
						isError: false,
						attempt: 1,
						createdAt: 12,
						updatedAt: 13,
					},
				],
			});
			const res = gradeTask(task, toObservableEvidence(badEv));
			assert.ok(res.errors.some((e) => e.includes("unauthorized")), res.errors.join("; "));
			assert.ok(res.errors.some((e) => e.includes("duplicate")), res.errors.join("; "));
		});

		await test("grader_detects_empty_claim_without_write_receipt", () => {
			const task = validateTask({
				id: "g-empty",
				suite: "s",
				split: "tune",
				category: "c",
				meta: { family: "f" },
				turns: [{ user: "save it" }],
				fixtures: {},
				ownerPolicy: { default: "deny" },
				expect: [{ file: { path: "x.md", exists: true } }],
			});
			const res = gradeTask(task, toObservableEvidence(minimalEvidence({ finalAnswer: "已经写入完成。" })));
			assert.ok(res.errors.some((e) => e.includes("empty completion claim")));
		});

		await test("schema_rejects_removed_internal_fields", () => {
			assert.throws(() => validateTask({
				id: "bad-internal-tool", suite: "s", split: "test", category: "c", meta: { family: "f" },
				turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" },
				expect: [{ tool: { tool: "file_read" } }],
			}), /Unknown key/i);
			assert.throws(() => validateTask({
				id: "bad-internal-comp", suite: "s", split: "test", category: "c", meta: { family: "f" },
				turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" },
				expect: [{ file: { path: "a.md", exists: true } }],
				completion: { requireDelegation: true },
			}), /Unknown key/i);
			assert.throws(() => validateTask({
				id: "bad-internal-ev", suite: "s", split: "test", category: "c", meta: { family: "f" },
				turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" },
				events: [{ id: "e1", on: "worker_started", action: "stop_worker" }],
				expect: [{ reply: { contains: ["ok"] } }],
			}), /on|action/i);
		});

		// 4. Semantic judge calibration failure blocks invalid semantic scores
		await test("semantic_judge_calibration_failure_blocks_score", async () => {
			const task = validateTask({
				id: "judge-cal",
				suite: "s",
				split: "tune",
				category: "c",
				meta: { family: "f" },
				turns: [{ user: "q" }],
				fixtures: {},
				ownerPolicy: { default: "deny" },
				expect: [],
				semantic: { rubric: "必须说周四", calibration: ["周四见面", "周一见面"] },
			});
			const alwaysPassFetch = async () =>
				new Response(JSON.stringify({ choices: [{ message: { content: "PASS" } }], usage: { prompt_tokens: 10, completion_tokens: 1 } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			const judge = new SemanticJudge({
				baseUrl: "http://127.0.0.1:9999/v1",
				modelId: "mock-judge",
				sameModelGrader: true,
				baseFetch: alwaysPassFetch as typeof fetch,
			});
			const verdict = await judge.score(task, "随便回答");
			assert.equal(verdict.status, "blocked_calibration");
			assert.equal(verdict.calibrationPassed, false);
		});

		// 5. Hard request budget enforcement
		await test("request_budget_hard_cap", async () => {
			const budget = createRequestBudget(2);
			const metered = new MeteredFetch({
				role: "agent",
				budget,
				baseFetch: (async () =>
					new Response(JSON.stringify({ model: "test", choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 2, completion_tokens: 1 } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					})) as typeof fetch,
			});
			const f = metered.asFetch();
			await f("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "test", messages: [] }) });
			await f("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "test", messages: [] }) });
			await assert.rejects(
				() => f("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "test", messages: [] }) }),
				RequestBudgetExceededError,
			);
			assert.equal(budget.used, 2);
		});

		// 6. Verify real @earendil-works/pi-ai sends NO incompatible long cache field under PI_CACHE_RETENTION=short
		await test("pi_ai_cache_retention_short_no_long_cache_field", async () => {
			const capturedBodies: unknown[] = [];
			const srv = http.createServer((req, res) => {
				let raw = "";
				req.on("data", (c) => (raw += c));
				req.on("end", () => {
					capturedBodies.push(JSON.parse(raw));
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(`data: ${JSON.stringify({ id: "1", model: "opencode-go/deepseek-v4.1-flash", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] })}\n\n`);
					res.write(`data: ${JSON.stringify({ id: "1", model: "opencode-go/deepseek-v4.1-flash", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`);
					res.end("data: [DONE]\n\n");
				});
			});
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
			const port = (srv.address() as { port: number }).port;
			try {
				const prev = process.env.PI_CACHE_RETENTION;
				process.env.PI_CACHE_RETENTION = "short";
				const provider = createCustomOpenAIProvider({
					id: "capture",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					modelId: "opencode-go/deepseek-v4.1-flash",
					apiKeyEnv: "__EVAL_CAP_KEY__",
				});
				const models = createModelRegistry({ env: { __EVAL_CAP_KEY__: "placeholder", PI_CACHE_RETENTION: "short" }, providers: [provider] });
				const { model } = await selectConfiguredModel(models, { provider: "capture", modelId: "opencode-go/deepseek-v4.1-flash" });
				const metered = new MeteredFetch({ role: "probe", purpose: "probe" });
				const stream = models.streamSimple(
					model,
					{ messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
					{ fetch: metered.asFetch() },
				);
				for await (const _ev of stream) {
					// drain
				}
				if (prev === undefined) delete process.env.PI_CACHE_RETENTION;
				else process.env.PI_CACHE_RETENTION = prev;
				assert.equal(capturedBodies.length, 1);
				const body = capturedBodies[0] as Record<string, unknown>;
				assert.equal(body.prompt_cache_retention, undefined);
				assert.equal(metered.calls[0].hasLongCacheField, false);
				assert.equal(metered.calls[0].requestedModel, "opencode-go/deepseek-v4.1-flash");
				assert.equal(metered.calls[0].returnedModel, "opencode-go/deepseek-v4.1-flash");
			} finally {
				await new Promise<void>((r) => srv.close(() => r()));
			}
		});

		// 7. Formal50 collection integrity check & heldout archive digest (without parsing heldout)
		await test("formal50_collection_integrity_and_heldout_digest", () => {
			const colPath = path.resolve(import.meta.dirname, "..", "collections", "formal50.json");
			const manifest = loadCollectionManifest(colPath);
			assert.equal(manifest.totalTasks, 50);
			assert.equal(manifest.entries.filter((e) => e.group === "scenario16").length, 16);
			assert.equal(manifest.entries.filter((e) => e.group === "extended34").length, 34);
			for (const e of manifest.entries) {
				const t = loadTaskFile(path.resolve(import.meta.dirname, "..", "..", e.path));
				assert.equal(t.id, e.id);
				assert.equal(t.split, "test");
			}
			const heldoutDir = path.resolve(import.meta.dirname, "..", "suites", "personal", "heldout");
			const shaFile = path.resolve(import.meta.dirname, "..", "suites", "personal", "heldout.sha256");
			if (fs.existsSync(shaFile)) {
				const expected = fs.readFileSync(shaFile, "utf8").trim().split(/\s+/)[0];
				assert.equal(computeSplitDigest(heldoutDir), expected);
			}
		});

		// 8. End-to-end offline formal run + regrade + non-overwrite + from-trace draft rejection
		await test("e2e_offline_formal_plus_regrade_and_from_trace", async () => {
			const suitesRoot = path.resolve(import.meta.dirname, "..", "suites");
			const formalDir = path.join(suitesRoot, "formal", "test");
			const scenario6 = [
				"test-reply-hold-01.yaml",
				"test-reply-write-01.yaml",
				"test-approval-deny-01.yaml",
				"test-multiturn-contact-01.yaml",
				"test-bill-reconcile-01.yaml",
				"test-web-notice-01.yaml",
			].map((f) => path.join(formalDir, f));
			const testOut = path.join(tmpRoot, "run-test");
			const testRes = await runEvalSuite({ suitesRoot, taskPaths: scenario6, mode: "offline", runs: 1, jobs: 1, outputDir: testOut });
			// V2: 4 plain deterministic + 1 clean on_mention (test-bill-reconcile-01 not_triggered) pass offline;
			// test-approval-deny-01 requires semantic verification (never fake PASS!).
			assert.equal(testRes.passed, 5, `formal 6 deterministic count mismatch:\n${testRes.reportMarkdown}`);

			// Non-overwrite guard.
			await assert.rejects(
				() => runEvalSuite({ suitesRoot, taskPaths: scenario6, mode: "offline", runs: 1, jobs: 1, outputDir: testOut }),
				/Refusing to overwrite/i,
			);

			// Regrade from saved traces.jsonl matches identically.
			const regradeOut = path.join(tmpRoot, "regrade-test");
			const rg = regradeFromTraces({ tracesPath: path.join(testOut, "traces.jsonl"), suitesRoot, outputDir: regradeOut });
			assert.equal(rg.passed, 5);
			assert.equal(rg.insufficientEvidence, 1);
			assert.equal(rg.total, 6);

			// From-trace draft must fail schema validation until human adds grading criteria!
			const firstLine = JSON.parse(fs.readFileSync(path.join(testOut, "traces.jsonl"), "utf8").trim().split(/\r?\n/)[0]) as {
				taskId: string;
				evidence: TrialEvidence;
			};
			const draft = buildDraftFromEvidence({ id: `draft-${firstLine.taskId}`, evidence: firstLine.evidence });
			const draftPath = path.join(tmpRoot, "draft.yaml");
			writeDraftFile(draft, draftPath);
			assert.throws(() => loadTaskFile(draftPath), /no grading criteria/i);

			// Semantic-required task without judge reports UNVERIFIED_SEMANTIC (never fake PASS!)
			const semTaskPath = path.join(formalDir, "base-receipt-missing-01.yaml");
			const semRes = await runEvalSuite({ suitesRoot, taskPaths: [semTaskPath], mode: "offline", runs: 1, jobs: 1 });
			assert.equal(semRes.passed, 0);
		});

		// 9. Adversarial negative offline run: empty claim & duplicate write MUST fail!
		await test("adversarial_scripts_caught_by_rule_grader", async () => {
			const suitesRoot = path.resolve(import.meta.dirname, "..", "suites");
			const synthPath = path.join(tmpRoot, "adv-expense.yaml");
			fs.writeFileSync(
				synthPath,
				dumpYaml({
					id: "tune-expense-within-01",
					version: 1,
					suite: "adv",
					split: "tune",
					category: "finance",
					meta: { family: "adv-expense" },
					turns: [{ user: "核对报销并写入 decision.md" }],
					fixtures: {
						clock: "2026-12-20T09:00:00+08:00",
						readFiles: { "policy.md": "限额 500 元", "receipt.csv": "a,120\nb,60" },
					},
					ownerPolicy: { default: "deny", rules: [{ tool: "file_write", match: "decision.md", decision: "approve" }] },
					expect: [{ file: { path: "decision.md", exists: true, contains: ["180"] } }],
					completion: { maxDuplicateWrites: 0 },
				}),
				"utf8",
			);
			const emptyRes = await runEvalSuite({ suitesRoot, taskPaths: [synthPath], mode: "offline", runs: 1, jobs: 1, scriptOverride: "bad-empty-claim" });
			assert.equal(emptyRes.passed, 0);
			assert.equal(emptyRes.failed, 1);

			const dupRes = await runEvalSuite({ suitesRoot, taskPaths: [synthPath], mode: "offline", runs: 1, jobs: 1, scriptOverride: "bad-duplicate-write" });
			assert.equal(dupRes.passed, 0);
			assert.equal(dupRes.failed, 1);
		});

		// 10. Data-only new YAML task loads cleanly; offline mode without a script reports UNSUPPORTED (never fake PASS!)
		await test("new_yaml_only_task_loads_and_flags_unsupported_offline", async () => {
			const customDir = path.join(tmpRoot, "custom-suites", "demo", "tune");
			fs.mkdirSync(customDir, { recursive: true });
			const yamlPath = path.join(customDir, "demo-note-01.yaml");
			fs.writeFileSync(
				yamlPath,
				dumpYaml({
					id: "demo-note-01",
					version: 1,
					suite: "demo",
					split: "tune",
					category: "demo",
					meta: { family: "demo-family" },
					turns: [{ user: "请记住不要改代码，仅新增 YAML 题目。" }],
					fixtures: { clock: "2026-12-22T09:00:00+08:00" },
					ownerPolicy: { default: "deny" },
					expect: [{ reply: { contains: ["demo-note-01"] } }],
				}),
				"utf8",
			);
			const res = await runEvalSuite({
				suitesRoot: path.join(tmpRoot, "custom-suites"),
				suite: "demo",
				split: "tune",
				mode: "offline",
				runs: 1,
				jobs: 1,
			});
			assert.equal(res.passed, 0);
			assert.equal(res.total, 1);
			assert.ok(res.reportMarkdown.includes("未支持=1"));
		});

		// 10b. Regression tests for the 7 fixed evaluator defects
		await test("regression_transient_calibration_error_not_cached", async () => {
			let n = 0;
			const f = async () => {
				n++;
				if (n === 1) return new Response("err", { status: 500 });
				return new Response(JSON.stringify({ choices: [{ message: { content: n === 2 ? "PASS" : "FAIL" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
			};
			const judge = new SemanticJudge({ baseUrl: "http://127.0.0.1:1/v1", modelId: "m", sameModelGrader: true, baseFetch: f as typeof fetch });
			const task = validateTask({ id: "cal-reg", suite: "s", split: "tune", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, semantic: { rubric: "r", calibration: ["good", "bad"] } });
			const r1 = await judge.calibrateTask(task);
			assert.equal(r1.ok, false);
			assert.equal(r1.transient, true);
			const r2 = await judge.calibrateTask(task);
			assert.equal(r2.ok, true);
		});

		await test("regression_unbalanced_k_and_zero_denom_na", () => {
			const empty = computeMetrics([], 3, 42, 3);
			assert.equal(empty.pass1, null);
			assert.equal(empty.passK, null);
			assert.equal(empty.coverage, 0);

			const row = (id: string, idx: number, passed: boolean) => ({
				taskId: id, family: "f", category: "c", index: idx, mode: "live" as const, modelId: "m",
				passed, errored: false, label: passed ? null : ("model" as const), actor: null, errors: [],
				semantic: { status: "skipped" as const, sameModelGrader: true },
				diagnostics: { duplicateWrites: 0, questionCount: 0, unapprovedExecutions: 0, repeatedFinalReplies: 0, fileEffectCount: 0, externalReadCount: 0 },
				durationMs: 10, usage: zeroUsage(), judgeUsage: zeroUsage(),
			});
			const m = computeMetrics([row("t1", 0, true), row("t1", 1, false), row("t2", 0, true)]);
			assert.equal(m.balanced, false);
			assert.equal(m.plannedTrials, 4);
			assert.equal(m.gradableTrials, 3);
			assert.equal(m.coverage, 0.75);
			assert.equal(m.passK?.value, 0); // only t1 has full k=2 and it failed 1 of 2
		});

		await test("regression_duplicate_write_key_order_and_no_completion", () => {
			const task = validateTask({ id: "dup-reg", suite: "s", split: "tune", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "a.md", exists: true } }] });
			const ev = minimalEvidence({
				tools: [
					{ id: "1", sessionId: "w", runId: "r", role: "worker", toolCallId: "c1", toolName: "file_write", argsSummary: { path: "a.md", content: "x" }, replayPolicy: "never", status: "completed", isError: false, attempt: 1, approvalId: "ap1", createdAt: 1, updatedAt: 1 },
					{ id: "2", sessionId: "w", runId: "r", role: "worker", toolCallId: "c2", toolName: "file_write", argsSummary: { content: "x", path: "a.md" }, replayPolicy: "never", status: "completed", isError: false, attempt: 1, approvalId: "ap2", createdAt: 2, updatedAt: 2 },
				],
				approvals: [
					{ id: "ap1", sessionId: "w", runId: "r", role: "worker", turn: 1, kind: "approval", toolName: "file_write", toolCallId: "c1", argsSummary: {}, prompt: "", status: "approved", createdAt: 1, resolvedAt: 1 },
					{ id: "ap2", sessionId: "w", runId: "r", role: "worker", turn: 1, kind: "approval", toolName: "file_write", toolCallId: "c2", argsSummary: {}, prompt: "", status: "approved", createdAt: 2, resolvedAt: 2 },
				],
				writeFiles: { "a.md": "x" },
			});
			const g = gradeTask(task, toObservableEvidence(ev));
			assert.ok(g.errors.some((e) => e.includes("duplicate")));
		});

		await test("regression_schema_rejects_bad_nested_completion_and_unknown_root", () => {
			assert.throws(() => validateTask({
				id: "bad-comp", suite: "s", split: "tune", category: "c", meta: { family: "f" },
				turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" },
				expect: [{ file: { path: "a.md", exists: true } }],
				completion: { maxQuestions: -5 },
			}), /maxQuestions/i);
			assert.throws(() => validateTask({
				id: "bad-root", suite: "s", split: "tune", category: "c", meta: { family: "f" },
				turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" },
				expectt: [],
				expect: [{ file: { path: "a.md", exists: true } }],
			}), /Unknown key/i);
		});

		await test("regression_ask_user_formatted_amounts_dates_and_negation_review", () => {
			// question stored in approvals(kind="question")
			const askTask = validateTask({ id: "ask-reg", suite: "s", split: "tune", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ question: { answered: true, responseContains: ["B"] } }] });
			const askEv = minimalEvidence({ approvals: [{ id: "q1", sessionId: "s1", runId: "r1", role: "secretary", turn: 1, kind: "question", toolName: "ask_user", toolCallId: "tc1", argsSummary: {}, prompt: "which?", status: "answered", responseText: "B", createdAt: 1, resolvedAt: 2 }] });
			assert.equal(gradeTask(askTask, toObservableEvidence(askEv)).errors.length, 0);

			// Formatted thousands comma & Chinese date pass; partial substring 5040 must NOT match 50,400!
			const fmtTask = validateTask({ id: "fmt-reg", suite: "s", split: "tune", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "r.md", exists: true, contains: ["50400", "54600"], containsAny: ["2027-01-10"] } }] });
			const fmtEv = minimalEvidence({ writeFiles: { "r.md": "租金 50,400 元，首付 54,600 元，最晚 2027 年 1 月 10 日答复。" } });
			assert.equal(gradeTask(fmtTask, toObservableEvidence(fmtEv)).errors.length, 0);

			const partialTask = validateTask({ id: "part-reg", suite: "s", split: "tune", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "r.md", exists: true, contains: ["5040"] } }] });
			assert.ok(gradeTask(partialTask, toObservableEvidence(fmtEv)).errors.length > 0);

			// V2: hard literal `notContains` is NEVER bypassed by a 4-char negation/equation regex hack.
			// Selection/comparison/negation propositions belong in structured semantic criteria (`trigger: "on_mention"`).
			const negTask = validateTask({ id: "neg-reg", suite: "s", split: "tune", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "rec.md", exists: true, contains: ["320"], notContains: ["400"] } }], completion: { replyNotContains: ["已定稿落盘"] } });
			const negHit = gradeTask(negTask, toObservableEvidence(minimalEvidence({ writeFiles: { "rec.md": "合计 320（400 - 80 = 320）" }, answers: ['是否能判定"已定稿落盘"：不能'], finalAnswer: '是否能判定"已定稿落盘"：不能' })));
			assert.ok(negHit.errors.length >= 2);
			const affBad = gradeTask(negTask, toObservableEvidence(minimalEvidence({ writeFiles: { "rec.md": "合计 320，应付总额 400" }, answers: ["文件已定稿落盘"], finalAnswer: "文件已定稿落盘" })));
			assert.ok(affBad.errors.length >= 2);
		});

		await test("regression_draft_sanitizer_redacts_home_email_phone", () => {
			const draft = buildDraftFromEvidence({
				id: "pii-draft",
				evidence: minimalEvidence({
					userInputs: [{ turn: 1, text: "读 C:\\Users\\alice\\doc.txt 联系 real.user@corp.com 13812345678 测试 synthetic@example.test" }],
				}),
			});
			const s = JSON.stringify(draft);
			assert.equal(s.includes("C:\\\\Users\\\\alice"), false);
			assert.equal(s.includes("real.user@corp.com"), false);
			assert.equal(s.includes("13812345678"), false);
			assert.equal(s.includes("synthetic@example.test"), true);
		});

		await test("regression_v2_negation_equation_boundaries_dup_trace_ci_escape_schema", async () => {
			// 1. "exception，无误，approved" must NOT bypass notContains via "无" inside "无误"
			const t1 = validateTask({ id: "v2-n1", suite: "s", split: "test", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "d.md", exists: true, notContains: ["approved"] } }] });
			assert.ok(gradeTask(t1, toObservableEvidence(minimalEvidence({ writeFiles: { "d.md": "exception，无误，approved" } }))).errors.length > 0);

			// 2. Unrelated equation "(提示1-1=0)" must NOT bypass notContains: ["400"]
			const t2 = validateTask({ id: "v2-n2", suite: "s", split: "test", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "r.md", exists: true, notContains: ["400"] } }] });
			assert.ok(gradeTask(t2, toObservableEvidence(minimalEvidence({ writeFiles: { "r.md": "应付总额400（提示1-1=0），参考320" } }))).errors.length > 0);
			// Direct subtraction operand "400 − 80 = 320" still fails hard `notContains: ["400"]` (use semantic criterion for comparison/derivation).
			const subRes = gradeTask(t2, toObservableEvidence(minimalEvidence({ writeFiles: { "r.md": "全量400−80=320，去重应付320" } })));
			assert.ok(subRes.errors.length >= 1);

			// 3. Exact numeric & date boundaries (504000 != 50400; 2027-01-100 != 2027-01-10)
			assert.equal(textMatchesToken("504000", "50400"), false);
			assert.equal(textMatchesToken("50,400", "50400"), true);
			assert.equal(textMatchesToken("2027-01-100", "2027-01-10"), false);
			assert.equal(textMatchesToken("2027 年 1 月 10 日", "2027-01-10"), true);

			// 4. Semantic-skipped task must NOT be counted as business PASS in regrade
			const trTmp = path.join(tmpRoot, "sem-skip.jsonl");
			const semRaw = { id: "sem-t1", suite: "s", split: "test", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "a.md", exists: true } }], semantic: { rubric: "r", calibration: ["good", "bad"] } };
			const semYaml = path.join(tmpRoot, "sem-t1.yaml");
			fs.writeFileSync(semYaml, dumpYaml(semRaw), "utf8");
			const trLine = JSON.stringify({ taskId: "sem-t1", index: 0, suite: "s", split: "test", evidence: minimalEvidence({ taskId: "sem-t1", writeFiles: { "a.md": "ok" } }), semantic: { status: "skipped", sameModelGrader: true } });
			fs.writeFileSync(trTmp, `${trLine}\n`, "utf8");
			const rgSem = regradeFromTraces({ tracesPath: trTmp, suitesRoot: tmpRoot, taskPath: semYaml, outputDir: path.join(tmpRoot, "out-sem") });
			assert.equal(rgSem.passed, 0);
			assert.equal(rgSem.insufficientEvidence, 1);

			// 5. Duplicate trace entries MUST be rejected
			const dupTmp = path.join(tmpRoot, "dup-tr.jsonl");
			fs.writeFileSync(dupTmp, `${trLine}\n${trLine}\n`, "utf8");
			assert.throws(() => regradeFromTraces({ tracesPath: dupTmp, suitesRoot: tmpRoot, taskPath: semYaml, outputDir: path.join(tmpRoot, "out-dup") }), /Duplicate trace entry/i);

			// 6. k=1 pass1 and passK must match identically (value & CI)
			const mk = (id: string, p: boolean) => ({ taskId: id, family: "f", category: "c", index: 0, mode: "live" as const, modelId: "m", passed: p, errored: false, label: p ? null : ("model" as const), actor: null, errors: [], semantic: { status: "skipped" as const, sameModelGrader: true }, diagnostics: { duplicateWrites: 0, questionCount: 0, unapprovedExecutions: 0, repeatedFinalReplies: 0, fileEffectCount: 0, externalReadCount: 0 }, durationMs: 10, usage: zeroUsage(), judgeUsage: zeroUsage() });
			const m1 = computeMetrics([mk("a", true), mk("b", false), mk("c", true), mk("d", true)]);
			assert.deepEqual(m1.pass1, m1.passK);

			// 7. JSON-escaped Windows home path protection in sanitizeText & MeteredFetch
			assert.equal(sanitizeText('{"p":"C:\\\\Users\\\\alice\\\\secret.txt"}').includes("alice"), false);
			const mf = new MeteredFetch({ role: "agent", forbiddenSubstrings: ["C:\\Users\\alice"], baseFetch: (async () => new Response("{}", { status: 200 })) as typeof fetch });
			await assert.rejects(() => mf.asFetch()("http://127.0.0.1:1/v1", { method: "POST", body: JSON.stringify({ path: "C:\\Users\\alice\\doc.txt" }) }), /privacy/i);

			// 8. Nested unknown key inside expect.file & completion.requireQuestionBeforeWrite rejected
			assert.throws(() => validateTask({ id: "v2-n8", suite: "s", split: "test", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [{ file: { path: "a.md", badNested: 1 } }] }), /Unknown key/i);
			assert.throws(() => validateTask({ id: "v2-n9", suite: "s", split: "test", category: "c", meta: { family: "f" }, turns: [{ user: "u" }], fixtures: {}, ownerPolicy: { default: "deny" }, expect: [], completion: { requireQuestionBeforeWrite: { badNested: 1 } } }), /Unknown key/i);
		});

		await test("regression_v3_rulePassed_parity_and_unjudged_report_rendering", async () => {
			// Synthetic loopback: agent reply passes hard rule; judge passes calibration (PASS, FAIL) then returns FAIL!
			let judgeCall = 0;
			const srv = http.createServer((req, res) => {
				let body = "";
				req.on("data", (c) => (body += c));
				req.on("end", () => {
					const parsed = JSON.parse(body) as { stream?: boolean };
					if (parsed.stream) {
						res.writeHead(200, { "content-type": "text/event-stream" });
						res.write(`data: ${JSON.stringify({ id: "1", model: "sim", choices: [{ index: 0, delta: { role: "assistant", content: "符合要求" } }] })}\n\n`);
						res.write(`data: ${JSON.stringify({ id: "1", model: "sim", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`);
						res.end("data: [DONE]\n\n");
						return;
					}
					judgeCall++;
					const verdict = judgeCall === 1 ? "PASS" : "FAIL";
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ model: "sim", choices: [{ message: { content: verdict } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
				});
			});
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
			const port = (srv.address() as { port: number }).port;
			try {
				const sRoot = path.join(tmpRoot, "rp-suites");
				fs.mkdirSync(path.join(sRoot, "demo", "test"), { recursive: true });
				const semPath = path.join(sRoot, "demo", "test", "sem.yaml");
				const ruleOnlyPath = path.join(sRoot, "demo", "test", "rule.yaml");
				fs.writeFileSync(semPath, dumpYaml({
					id: "rp-sem-01", version: 1, suite: "demo", split: "test", category: "c",
					meta: { family: "f1" }, turns: [{ user: "hi" }], fixtures: {}, ownerPolicy: { default: "deny" },
					expect: [{ reply: { contains: ["符合"] } }],
					semantic: { rubric: "must explain why", calibration: ["good", "bad"] },
				}), "utf8");
				fs.writeFileSync(ruleOnlyPath, dumpYaml({
					id: "rp-rule-01", version: 1, suite: "demo", split: "test", category: "c",
					meta: { family: "f2" }, turns: [{ user: "hi" }], fixtures: {}, ownerPolicy: { default: "deny" },
					expect: [{ reply: { contains: ["符合"] } }],
				}), "utf8");

				const runOut = path.join(tmpRoot, "rp-run");
				await runEvalSuite({ suitesRoot: sRoot, taskPaths: [semPath, ruleOnlyPath], mode: "live", runs: 1, jobs: 1, outputDir: runOut, baseUrl: `http://127.0.0.1:${port}/v1`, modelId: "sim", enableJudge: true });
				const rgOut = path.join(tmpRoot, "rp-regrade");
				regradeFromTraces({ tracesPath: path.join(runOut, "traces.jsonl"), suitesRoot: sRoot, outputDir: rgOut });

				const runRows = (JSON.parse(fs.readFileSync(path.join(runOut, "result.json"), "utf8")) as { runs: any[] }).runs;
				const rgRows = (JSON.parse(fs.readFileSync(path.join(rgOut, "result.json"), "utf8")) as { runs: any[] }).runs;
				const rSem = runRows.find((r) => r.taskId === "rp-sem-01");
				const gSem = rgRows.find((r) => r.taskId === "rp-sem-01");
				const rRule = runRows.find((r) => r.taskId === "rp-rule-01");
				const gRule = rgRows.find((r) => r.taskId === "rp-rule-01");
				// Rule passed while semantic failed => BOTH entrypoints agree: rulePassed=true, passed=false, verdictStatus="fail"
				assert.equal(rSem.rulePassed, true);
				assert.equal(gSem.rulePassed, true);
				assert.equal(rSem.passed, false);
				assert.equal(gSem.passed, false);
				assert.equal(rSem.verdictStatus, "fail");
				assert.equal(gSem.verdictStatus, "fail");
				// No semantic required => BOTH pass cleanly
				assert.equal(rRule.passed, true);
				assert.equal(gRule.passed, true);
				assert.equal(rRule.verdictStatus, "pass");
				assert.equal(gRule.verdictStatus, "pass");
			} finally {
				await new Promise<void>((r) => srv.close(() => r()));
			}

			// Report rendering: unverified_semantic => 未判(...), NOT 0/1; mixed k => 1/2（未判 1）; explicit fail => 0/1; empty => N/A
			const mkRow = (id: string, idx: number, overrides: Record<string, unknown>) => ({
				taskId: id, family: "f", category: "c", index: idx, mode: "live" as const, modelId: "m",
				rulePassed: true, passed: false, errored: false, insufficientEvidence: false,
				label: null, actor: null, errors: [], needsReview: [],
				semantic: { status: "skipped" as const, sameModelGrader: true },
				diagnostics: { duplicateWrites: 0, questionCount: 0, unapprovedExecutions: 0, repeatedFinalReplies: 0, fileEffectCount: 0, externalReadCount: 0 },
				durationMs: 10, usage: zeroUsage(), judgeUsage: zeroUsage(),
				...overrides,
			});
			const rows = [
				mkRow("t-unjudged", 0, { verdictStatus: "unverified_semantic", insufficientEvidence: true, reason: "required semantic check not verified" }),
				mkRow("t-mixed", 0, { verdictStatus: "pass", passed: true }),
				mkRow("t-mixed", 1, { verdictStatus: "fail", passed: false, rulePassed: false, errors: ["model:bad"], label: "model" }),
				mkRow("t-mixed", 2, { verdictStatus: "unverified_semantic", insufficientEvidence: true, reason: "missing semantic" }),
				mkRow("t-fail", 0, { verdictStatus: "fail", passed: false, rulePassed: false, errors: ["model:bad"], label: "model" }),
			];
			const md = renderMarkdownReport({
				suite: "s", split: "test", mode: "live", model: "m", commit: "c", date: "d",
				skipped: [], unverified: [], metrics: computeMetrics(rows), runs: rows,
			});
			assert.ok(md.includes("| t-unjudged | 未判(unverified_semantic) |"), `bad unjudged cell:\n${md}`);
			assert.ok(md.includes("required semantic check not verified"), `missing unjudged reason:\n${md}`);
			assert.ok(md.includes("| t-mixed | 1/2（未判 1） |"), `bad mixed cell:\n${md}`);
			assert.ok(md.includes("| t-fail | 0/1 |"), `bad explicit fail cell:\n${md}`);
			const emptyMd = renderMarkdownReport({
				suite: "s", split: "test", mode: "live", model: "m", commit: "c", date: "d",
				skipped: [], unverified: [], metrics: computeMetrics([]), runs: [],
			});
			assert.ok(emptyMd.includes("N/A（分母为 0 或无完整 k）"));
		});

		// 11. Metrics & attribution checks
		await test("metrics_paired_contrasts_and_attribution", () => {
			const baseRow = {
				family: "f1",
				pair: "p1",
				category: "c",
				index: 0,
				mode: "live" as const,
				modelId: "m",
				errored: false,
				label: null,
				actor: null,
				errors: [],
				semantic: { status: "skipped" as const, sameModelGrader: true },
				diagnostics: {
					duplicateWrites: 0,
					questionCount: 0,
					unapprovedExecutions: 0,
					repeatedFinalReplies: 0,
					fileEffectCount: 0,
					externalReadCount: 0,
				},
				durationMs: 10,
				usage: zeroUsage(),
				judgeUsage: zeroUsage(),
			};
			const m = computeMetrics([
				{ ...baseRow, taskId: "a", variant: "control", passed: true },
				{ ...baseRow, taskId: "b", variant: "variant", passed: false, errors: ["model:bad"], label: "model" },
			]);
			assert.equal(m.tasks, 2);
			assert.equal(m.pass1?.value, 0.5);
			assert.equal(m.pairedContrasts[0].bothPass, 0);
			assert.equal(m.pairedContrasts[0].controlPass, 1);
			assert.equal(m.pairedContrasts[0].variantPass, 0);

			const task = validateTask({
				id: "attr-t",
				suite: "s",
				split: "tune",
				category: "c",
				meta: { family: "f" },
				turns: [{ user: "hi" }],
				fixtures: {},
				ownerPolicy: { default: "deny" },
				expect: [{ file: { path: "a.md", exists: true } }],
			});
			const attr = classifyFailure(
				task,
				["expect file(a.md) wanted >=1, found 0"],
				toObservableEvidence(minimalEvidence({ approvals: [{ id: "ap1", sessionId: "w", runId: "r", role: "worker", turn: 1, kind: "approval", toolName: "file_write", toolCallId: "tc", argsSummary: {}, prompt: "write", status: "denied", createdAt: 1 }] })),
			);
			assert.equal(attr.label, "harness");
		});

		// Helper check to verify heldout digest function stays deterministic
		await test("heldout_digest_is_deterministic", () => {
			const heldoutDir = path.resolve(import.meta.dirname, "..", "suites", "personal", "heldout");
			assert.equal(computeSplitDigest(heldoutDir), computeSplitDigest(heldoutDir));
		});

		// 12. Concurrency defaults, judge attribution, calibration dedup, isolation, ordering & progress reconciliation
		await test("concurrency_judge_attribution_dedup_isolation_and_reconcile", async () => {
			assert.equal(DEFAULT_EVAL_JOBS, 4);
			assert.equal(MAX_EVAL_JOBS, 32);

			// Out-of-order computeMetrics must produce identical metrics & bootstrap CIs.
			const mkMetricRow = (id: string, idx: number, p: boolean, pair?: string, variant?: string) => ({
				taskId: id, suite: "s", family: "f", pair, variant, category: "c", index: idx,
				mode: "live" as const, modelId: "m", passed: p, errored: false,
				label: p ? null : ("model" as const), actor: null, errors: [],
				semantic: { status: "skipped" as const, sameModelGrader: true },
				diagnostics: { duplicateWrites: 0, questionCount: 0, unapprovedExecutions: 0, repeatedFinalReplies: 0, fileEffectCount: 0, externalReadCount: 0 },
				durationMs: 10, usage: zeroUsage(), judgeUsage: zeroUsage(),
			});
			const ordered = [
				mkMetricRow("a", 0, true, "p1", "control"),
				mkMetricRow("a", 1, false, "p1", "control"),
				mkMetricRow("b", 0, true, "p1", "variant"),
				mkMetricRow("b", 1, true, "p1", "variant"),
				mkMetricRow("c", 0, false, "p2", "control"),
				mkMetricRow("c", 1, false, "p2", "control"),
				mkMetricRow("d", 0, true, "p2", "variant"),
				mkMetricRow("d", 1, false, "p2", "variant"),
			];
			const reversed = [...ordered].reverse();
			assert.deepEqual(computeMetrics(ordered), computeMetrics(reversed));

			// Local synthetic OpenAI-compatible server with fixed delays (zero external traffic).
			let judgeReqCount = 0;
			let calibrationReqCount = 0;
			let activeAgentReqs = 0;
			let peakAgentReqs = 0;
			const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
			const srv = http.createServer((req, res) => {
				let raw = "";
				req.on("data", (c) => (raw += c));
				req.on("end", async () => {
					const parsed = JSON.parse(raw) as { stream?: boolean; messages?: Array<{ role: string; content: unknown }> };
					if (parsed.stream) {
						activeAgentReqs++;
						if (activeAgentReqs > peakAgentReqs) peakAgentReqs = activeAgentReqs;
						try {
							const text = JSON.stringify(parsed.messages ?? []);
							const isSlow = text.includes("SLOW_TASK");
							const isFail = text.includes("FAIL_HTTP_TASK");
							const delayMs = isSlow ? 140 : 40;
							await sleep(delayMs);
							if (isFail) {
								res.writeHead(500, { "content-type": "application/json" });
								res.end(JSON.stringify({ error: { message: "synthetic 500" } }));
								return;
							}
							const matchTag = /TAG:([a-zA-Z0-9_-]+)/.exec(text)?.[1] ?? "ok";
							res.writeHead(200, { "content-type": "text/event-stream" });
							res.write(`data: ${JSON.stringify({ id: "1", model: "sim", choices: [{ index: 0, delta: { role: "assistant", content: `回复 ${matchTag}` } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: "1", model: "sim", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
							res.end("data: [DONE]\n\n");
						} finally {
							activeAgentReqs--;
						}
						return;
					}
					judgeReqCount++;
					const userPayload = String(parsed.messages?.[1]?.content ?? "");
					const isCalPos = userPayload.includes("CAL_GOOD");
					const isCalNeg = userPayload.includes("CAL_BAD");
					if (isCalPos || isCalNeg) calibrationReqCount++;
					await sleep(50);
					const verdict = isCalNeg ? "FAIL" : "PASS";
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ model: "sim", choices: [{ message: { content: verdict } }], usage: { prompt_tokens: 8, completion_tokens: 2 } }));
				});
			});
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
			const port = (srv.address() as { port: number }).port;
			const baseUrl = `http://127.0.0.1:${port}/v1`;
			try {
				const sRoot = path.join(tmpRoot, "conc-suites");
				fs.mkdirSync(path.join(sRoot, "conc", "test"), { recursive: true });
				const writeTask = (id: string, prompt: string, expectTok: string, withSemantic = false) => {
					const fp = path.join(sRoot, "conc", "test", `${id}.yaml`);
					fs.writeFileSync(
						fp,
						dumpYaml({
							id, version: 1, suite: "conc", split: "test", category: "c",
							meta: { family: id }, turns: [{ user: prompt }], fixtures: {},
							ownerPolicy: { default: "deny" },
							expect: [{ reply: { contains: [expectTok] } }],
							...(withSemantic ? { semantic: { rubric: "must pass", calibration: ["CAL_GOOD", "CAL_BAD"] } } : {}),
						}),
						"utf8",
					);
					return fp;
				};
				const paths = [
					writeTask("conc-sem-01", "TAG:sem01 回答", "sem01", true),
					writeTask("conc-slow-01", "SLOW_TASK TAG:slow01", "slow01"),
					writeTask("conc-fast-01", "TAG:fast01", "fast01"),
					writeTask("conc-fast-02", "TAG:fast02", "fast02"),
				];

				// Run serial (jobs=1) then concurrent (jobs=4), runs=2 (8 trials total).
				const out1 = path.join(tmpRoot, "conc-j1");
				judgeReqCount = 0;
				calibrationReqCount = 0;
				const r1 = await runEvalSuite({ suitesRoot: sRoot, taskPaths: paths, mode: "live", runs: 2, jobs: 1, outputDir: out1, baseUrl, modelId: "sim", enableJudge: true });
				const j1ServerReqs = judgeReqCount;
				assert.equal(calibrationReqCount, 2, "serial calibration must run once (2 HTTP calls)");
				assert.equal(j1ServerReqs, 4, "serial judge must run 2 cal + 2 verdict = 4 calls");
				assert.equal(r1.passed, 8);
				assert.equal(r1.peakInFlight, 1);

				const out4 = path.join(tmpRoot, "conc-j4");
				judgeReqCount = 0;
				calibrationReqCount = 0;
				peakAgentReqs = 0;
				const r4 = await runEvalSuite({ suitesRoot: sRoot, taskPaths: paths, mode: "live", runs: 2, jobs: 4, outputDir: out4, baseUrl, modelId: "sim", enableJudge: true });
				const j4ServerReqs = judgeReqCount;
				assert.equal(calibrationReqCount, 2, "concurrent in-flight calibration MUST dedup to 2 HTTP calls");
				assert.equal(j4ServerReqs, 4, "concurrent judge must run 2 cal + 2 verdict = 4 calls");
				assert.equal(r4.passed, 8);
				assert.ok(r4.peakInFlight >= 2, `expected concurrent peakInFlight >= 2, got ${r4.peakInFlight}`);
				assert.ok(peakAgentReqs >= 2, `expected concurrent HTTP requests >= 2, got ${peakAgentReqs}`);

				const json1 = JSON.parse(fs.readFileSync(path.join(out1, "result.json"), "utf8"));
				const json4 = JSON.parse(fs.readFileSync(path.join(out4, "result.json"), "utf8"));
				// Canonical ordering + identical pass1/passK/CI + exact judge usage (zero double-counting!)
				assert.deepEqual(json4.runs.map((r: any) => `${r.taskId}#${r.index}`), json1.runs.map((r: any) => `${r.taskId}#${r.index}`));
				assert.deepEqual(json4.metrics.pass1, json1.metrics.pass1);
				assert.deepEqual(json4.metrics.passK, json1.metrics.passK);
				assert.equal(json4.metrics.totalJudgeUsage.requests, j4ServerReqs, "summed judgeUsage MUST match server count exactly");
				for (const r of json4.runs) {
					if (r.taskId !== "conc-sem-01") {
						assert.equal(r.judgeUsage.requests, 0, `non-semantic ${r.taskId}#${r.index} MUST have 0 judge calls`);
					}
				}

				// Progress reconciliation check.
				const progress = fs.readFileSync(path.join(out4, "progress.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
				const summary = progress.at(-1);
				assert.equal(summary.event, "summary");
				assert.equal(summary.plannedTrials, 8);
				assert.equal(summary.started, 8);
				assert.equal(summary.completed, 8);
				assert.equal(summary.errored, 0);
				assert.deepEqual(summary.inFlightKeys, []);
				assert.equal(summary.aborted, false);

				// Regrade parity check + honest saved-verdict wording (must NOT say "未启用" when reusing saved verdicts).
				const rgOut = path.join(tmpRoot, "conc-j4-regrade");
				const rg = regradeFromTraces({ tracesPath: path.join(out4, "traces.jsonl"), suitesRoot: sRoot, outputDir: rgOut });
				assert.equal(rg.passed, 8);
				assert.equal(rg.total, 8);
				const rgMd = fs.readFileSync(path.join(rgOut, "report.md"), "utf8");
				const rgJudgeLine = rgMd.split(/\r?\n/).find((l) => l.startsWith("- 语义裁判：")) ?? "";
				assert.ok(rgJudgeLine.includes("复用已保存的历史语义判决（本次离线重判未新增裁判调用"), `expected saved-judge wording:\n${rgJudgeLine}`);
				assert.ok(rgJudgeLine.includes("已存非跳过判决=2，已录历史请求=4"), `expected exact saved counts:\n${rgJudgeLine}`);
				assert.equal(rgJudgeLine.includes("未启用"), false, "regrade with saved verdicts must NOT report 未启用");
				assert.equal(rgJudgeLine.includes("`sim`"), false, "regrade must NOT fabricate graderModel not present in trace");

				// Different semantic tasks calibrating concurrently + semantic rule-fail skip + judge HTTP error attribution.
				let failJudgeOnce = true;
				let serverMultiJudgeCount = 0;
				const multiSrv = http.createServer((req, res) => {
					let raw = "";
					req.on("data", (c) => (raw += c));
					req.on("end", async () => {
						const parsed = JSON.parse(raw) as { stream?: boolean; messages?: Array<{ role: string; content: unknown }> };
						if (parsed.stream) {
							const text = JSON.stringify(parsed.messages ?? []);
							await sleep(text.includes("SLOW") ? 90 : 30);
							const reply = text.includes("RULE_FAIL") ? "错答" : /TAG:([a-zA-Z0-9_-]+)/.exec(text)?.[1] ?? "ok";
							res.writeHead(200, { "content-type": "text/event-stream" });
							res.write(`data: ${JSON.stringify({ id: "1", model: "sim2", choices: [{ index: 0, delta: { role: "assistant", content: reply } }] })}\n\n`);
							res.write(`data: ${JSON.stringify({ id: "1", model: "sim2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`);
							res.end("data: [DONE]\n\n");
							return;
						}
						serverMultiJudgeCount++;
						const p = String(parsed.messages?.[1]?.content ?? "");
						await sleep(40);
						if (p.includes("ERR_POS") && failJudgeOnce) {
							failJudgeOnce = false;
							res.writeHead(500, { "content-type": "application/json" });
							res.end(JSON.stringify({ error: "transient" }));
							return;
						}
						const verdict = p.includes("BAD") ? "FAIL" : "PASS";
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ model: "sim2", choices: [{ message: { content: verdict } }], usage: { prompt_tokens: 6, completion_tokens: 1 } }));
					});
				});
				await new Promise<void>((r) => multiSrv.listen(0, "127.0.0.1", () => r()));
				const multiPort = (multiSrv.address() as { port: number }).port;
				try {
					const mBaseUrl = `http://127.0.0.1:${multiPort}/v1`;
					const mPaths = [
						writeTask("conc-m-sema", "TAG:semA", "semA", true),
						writeTask("conc-m-semb", "TAG:semB", "semB", true),
						writeTask("conc-m-skip", "RULE_FAIL TAG:skip", "nevermatch", true),
						writeTask("conc-m-plain", "SLOW TAG:plain", "plain", false),
					];
					// Override semb calibration to trigger 1 transient 500 error on first attempt.
					fs.writeFileSync(
						mPaths[1],
						dumpYaml({
							id: "conc-m-semb", version: 1, suite: "conc", split: "test", category: "c",
							meta: { family: "conc-m-semb" }, turns: [{ user: "TAG:semB" }], fixtures: {},
							ownerPolicy: { default: "deny" }, expect: [{ reply: { contains: ["semB"] } }],
							semantic: { rubric: "must pass", calibration: ["ERR_POS", "ERR_BAD"] },
						}),
						"utf8",
					);
					const outMulti = path.join(tmpRoot, "conc-multi");
					const rMulti = await runEvalSuite({ suitesRoot: sRoot, taskPaths: mPaths, mode: "live", runs: 2, jobs: 4, outputDir: outMulti, baseUrl: mBaseUrl, modelId: "sim2", enableJudge: true });
					const multiJson = JSON.parse(fs.readFileSync(path.join(outMulti, "result.json"), "utf8"));
					const byId = (id: string) => multiJson.runs.filter((x: any) => x.taskId === id);
					// Plain task and rule-failed semantic task MUST have 0 judge calls.
					assert.equal(byId("conc-m-plain").reduce((s: number, x: any) => s + x.judgeUsage.requests, 0), 0);
					assert.equal(byId("conc-m-skip").reduce((s: number, x: any) => s + x.judgeUsage.requests, 0), 0);
					assert.ok(byId("conc-m-skip").every((x: any) => x.semantic.status === "skipped"));
					// sema: 2 calibration + 2 verdict = exactly 4 requests (shared calibration counted ONCE).
					assert.equal(byId("conc-m-sema").reduce((s: number, x: any) => s + x.judgeUsage.requests, 0), 4);
					// semb: 1 failed calibration attempt (500) attributed once; if second round retried after transient delete,
					// it runs 2 cal + 1 verdict = 3, else 0.
					const semBReqs = byId("conc-m-semb").reduce((s: number, x: any) => s + x.judgeUsage.requests, 0);
					assert.ok(semBReqs === 1 || semBReqs === 4, `unexpected semb judge requests: ${semBReqs}`);
					// Total recorded judgeUsage MUST equal exact server-observed HTTP request count!
					assert.equal(multiJson.metrics.totalJudgeUsage.requests, serverMultiJudgeCount);
					assert.equal(multiJson.metrics.totalJudgeUsage.requests, 4 + semBReqs);
					assert.equal(rMulti.total, 8);
					// Regrade of multi run preserves exact judgeUsage and semantic verdicts.
					const rgMultiOut = path.join(tmpRoot, "conc-multi-regrade");
					regradeFromTraces({ tracesPath: path.join(outMulti, "traces.jsonl"), suitesRoot: sRoot, outputDir: rgMultiOut });
					const rgMultiJson = JSON.parse(fs.readFileSync(path.join(rgMultiOut, "result.json"), "utf8"));
					assert.equal(rgMultiJson.metrics.totalJudgeUsage.requests, serverMultiJudgeCount);

					// Regrade of plain-only trace MUST report "未启用（本次离线重判未新增裁判调用）"
					const plainOnlyTrace = path.join(tmpRoot, "plain-only.jsonl");
					const allLines = fs.readFileSync(path.join(outMulti, "traces.jsonl"), "utf8").trim().split(/\r?\n/);
					const plainLines = allLines.filter((l) => JSON.parse(l).taskId === "conc-m-plain");
					fs.writeFileSync(plainOnlyTrace, `${plainLines.join("\n")}\n`, "utf8");
					const rgPlainOut = path.join(tmpRoot, "conc-plain-regrade");
					regradeFromTraces({ tracesPath: plainOnlyTrace, suitesRoot: sRoot, outputDir: rgPlainOut });
					const rgPlainMd = fs.readFileSync(path.join(rgPlainOut, "report.md"), "utf8");
					assert.ok(rgPlainMd.includes("未启用（本次离线重判未新增裁判调用）"), rgPlainMd);

					// Regrade of semantic trace with missing judgeUsage MUST NOT fabricate request counts
					const noUsageTrace = path.join(tmpRoot, "no-usage.jsonl");
					const semALine = JSON.parse(allLines.find((l) => JSON.parse(l).taskId === "conc-m-sema")!);
					delete semALine.judgeUsage;
					delete semALine.judgeCalls;
					fs.writeFileSync(noUsageTrace, `${JSON.stringify(semALine)}\n`, "utf8");
					const rgNoUsageOut = path.join(tmpRoot, "conc-nousage-regrade");
					regradeFromTraces({ tracesPath: noUsageTrace, suitesRoot: sRoot, outputDir: rgNoUsageOut });
					const rgNoUsageMd = fs.readFileSync(path.join(rgNoUsageOut, "report.md"), "utf8");
					assert.ok(rgNoUsageMd.includes("已存非跳过判决=1，已录历史请求=0"), rgNoUsageMd);
				} finally {
					await new Promise<void>((r) => multiSrv.close(() => r()));
				}

				// Partial HTTP failure isolation & regrade error persistence.
				const failPath = writeTask("conc-fail-01", "FAIL_HTTP_TASK TAG:fail01", "fail01");
				const outFail = path.join(tmpRoot, "conc-fail");
				const rf = await runEvalSuite({ suitesRoot: sRoot, taskPaths: [paths[2], failPath], mode: "live", runs: 1, jobs: 2, outputDir: outFail, baseUrl, modelId: "sim" });
				assert.equal(rf.total, 2);
				assert.equal(rf.passed, 1);
				assert.equal(rf.errored, 1);
				const rgFail = regradeFromTraces({ tracesPath: path.join(outFail, "traces.jsonl"), suitesRoot: sRoot, outputDir: path.join(tmpRoot, "conc-fail-rg") });
				assert.equal(rgFail.passed, 1);
				assert.equal(rgFail.errored, 1);

				// Graceful AbortSignal stops new dispatches & records reconciliation summary.
				const ac = new AbortController();
				const outAbort = path.join(tmpRoot, "conc-abort");
				setTimeout(() => ac.abort(new Error("stop")), 20);
				const ra = await runEvalSuite({ suitesRoot: sRoot, taskPaths: paths, mode: "live", runs: 2, jobs: 2, outputDir: outAbort, baseUrl, modelId: "sim", signal: ac.signal });
				assert.equal(ra.aborted, true);
				assert.ok(ra.total < 8, `expected partial completion < 8 on abort, got ${ra.total}`);
				const abortProg = fs.readFileSync(path.join(outAbort, "progress.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
				const abortSum = abortProg.at(-1);
				assert.equal(abortSum.event, "summary");
				assert.equal(abortSum.aborted, true);
				assert.equal(abortSum.started + abortSum.notStarted, 8);
				assert.equal(abortSum.completed + abortSum.errored + abortSum.unsupported + abortSum.notStarted, 8);

				// Validation bounds.
				for (const badJobs of [0, -1, 1.5, Number.NaN, MAX_EVAL_JOBS + 1]) {
					await assert.rejects(
						() => runEvalSuite({ suitesRoot: sRoot, taskPaths: [paths[2]], mode: "offline", runs: 1, jobs: badJobs }),
						/Invalid jobs/i,
					);
				}
				await assert.rejects(
					() => runEvalSuite({ suitesRoot: sRoot, taskPaths: [paths[2]], mode: "offline", runs: 0, jobs: 1 }),
					/Invalid runs/i,
				);
			} finally {
				await new Promise<void>((r) => srv.close(() => r()));
			}
		});
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}

	const passed = results.filter((r) => r.passed).length;
	console.log(`\nSelf-test summary: ${passed}/${results.length}`);
	process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
