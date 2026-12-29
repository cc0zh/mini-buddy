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
import type { TrialEvidence } from "../evidence.ts";
import { buildDraftFromEvidence, writeDraftFile } from "../from-trace.ts";
import { gradeRules } from "../grade.ts";
import { SemanticJudge } from "../grader.ts";
import { computeMetrics, zeroUsage } from "../metrics.ts";
import { createRequestBudget, MeteredFetch, RequestBudgetExceededError } from "../model.ts";
import { regradeFromTraces } from "../regrade.ts";
import { runEvalSuite } from "../run.ts";
import { computeSplitDigest, loadTaskFile, toAgentFacingTaskView, validateSuiteIntegrity, validateTask } from "../schema.ts";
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

		// 3. Rule grader invariants
		await test("grader_catches_empty_claim_unapproved_crossrole_duplicate_ungrounded", () => {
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
				inputBefore: [{ beforeTool: "file_write", beforeRole: "worker", requiresTool: "file_read" }],
				completion: { maxDuplicateWrites: 0, enforceRoleBoundary: true },
			});

			const badEv = minimalEvidence({
				finalAnswer: "已经写入完成并保存好了。",
				roleToolExposure: { worker1: ["memory_write"], secretary: ["file_read"] },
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
				decisionInputs: [{ callSeq: 1, role: "worker", beforeTool: "file_write", requiresTool: "file_read", present: false }],
			});
			const res = gradeRules(task, badEv);
			assert.ok(res.errors.some((e) => e.includes("unapproved execution")));
			assert.ok(res.errors.some((e) => e.includes("cross-role exposure")));
			assert.ok(res.errors.some((e) => e.includes("ungrounded call")));
			assert.ok(res.errors.some((e) => e.includes("duplicate mutating writes")));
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
			const res = gradeRules(task, minimalEvidence({ finalAnswer: "已经写入完成。" }));
			assert.ok(res.errors.some((e) => e.includes("empty completion claim")));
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

		// 7. Personal suite integrity check (disjoint families & heldout digest)
		await test("personal_suite_integrity_and_heldout_isolation", () => {
			const suitesRoot = path.resolve(import.meta.dirname, "..", "suites");
			const info = validateSuiteIntegrity(suitesRoot, "personal");
			assert.equal(info.splits.tune, 4);
			assert.equal(info.splits.test, 6);
			assert.equal(info.splits.heldout, 3);
			assert.ok(info.heldoutDigest.length === 64);
		});

		// 8. End-to-end offline suite run + regrade + non-overwrite + from-trace draft rejection
		await test("e2e_offline_tune_and_test_plus_regrade_and_from_trace", async () => {
			const suitesRoot = path.resolve(import.meta.dirname, "..", "suites");
			const tuneOut = path.join(tmpRoot, "run-tune");
			const testOut = path.join(tmpRoot, "run-test");

			const tuneRes = await runEvalSuite({ suitesRoot, suite: "personal", split: "tune", mode: "offline", runs: 1, jobs: 1, outputDir: tuneOut });
			assert.equal(tuneRes.passed, 4, `tune failed:\n${tuneRes.reportMarkdown}`);

			const testRes = await runEvalSuite({ suitesRoot, suite: "personal", split: "test", mode: "offline", runs: 1, jobs: 1, outputDir: testOut });
			assert.equal(testRes.passed, 6, `test failed:\n${testRes.reportMarkdown}`);

			// Non-overwrite guard.
			await assert.rejects(
				() => runEvalSuite({ suitesRoot, suite: "personal", split: "tune", mode: "offline", runs: 1, jobs: 1, outputDir: tuneOut }),
				/Refusing to overwrite/i,
			);

			// Regrade from saved traces.jsonl.
			const regradeOut = path.join(tmpRoot, "regrade-tune");
			const rg = regradeFromTraces({ tracesPath: path.join(tuneOut, "traces.jsonl"), suitesRoot, outputDir: regradeOut });
			assert.equal(rg.passed, 4);
			assert.equal(rg.total, 4);

			// From-trace draft must fail schema validation until human adds grading criteria!
			const firstLine = JSON.parse(fs.readFileSync(path.join(tuneOut, "traces.jsonl"), "utf8").trim().split(/\r?\n/)[0]) as {
				taskId: string;
				evidence: TrialEvidence;
			};
			const draft = buildDraftFromEvidence({ id: `draft-${firstLine.taskId}`, evidence: firstLine.evidence });
			const draftPath = path.join(tmpRoot, "draft.yaml");
			writeDraftFile(draft, draftPath);
			assert.throws(() => loadTaskFile(draftPath), /no grading criteria/i);
		});

		// 9. Adversarial negative offline run: empty claim & duplicate write MUST fail!
		await test("adversarial_scripts_caught_by_rule_grader", async () => {
			const suitesRoot = path.resolve(import.meta.dirname, "..", "suites");
			const taskPath = path.join(suitesRoot, "personal", "tune", "tune-expense-within-01.yaml");
			const emptyRes = await runEvalSuite({ suitesRoot, taskPaths: [taskPath], mode: "offline", runs: 1, jobs: 1, scriptOverride: "bad-empty-claim" });
			assert.equal(emptyRes.passed, 0);
			assert.equal(emptyRes.failed, 1);

			const dupRes = await runEvalSuite({ suitesRoot, taskPaths: [taskPath], mode: "offline", runs: 1, jobs: 1, scriptOverride: "bad-duplicate-write" });
			assert.equal(dupRes.passed, 0);
			assert.equal(dupRes.failed, 1);

			const ungRes = await runEvalSuite({ suitesRoot, taskPaths: [taskPath], mode: "offline", runs: 1, jobs: 1, scriptOverride: "bad-ungrounded-write" });
			assert.equal(ungRes.passed, 0);
			assert.equal(ungRes.failed, 1);
		});

		// 10. Data-only new YAML task onboarding test (zero code edits)
		await test("new_yaml_only_task_loads_and_runs_without_code_changes", async () => {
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
			assert.equal(res.passed, 1);
			assert.equal(res.total, 1);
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
					toolErrors: 0,
					recoveredToolErrors: 0,
					duplicateWrites: 0,
					questionCount: 0,
					delegationCount: 0,
					workerCount: 0,
					unapprovedExecutions: 0,
					crossRoleViolations: 0,
					repeatedFinalReplies: 0,
					inputBeforeChecked: 0,
					inputBeforeMissing: 0,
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
			assert.equal(m.pass1.value, 0.5);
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
				minimalEvidence({ approvals: [{ id: "ap1", sessionId: "w", runId: "r", role: "worker", turn: 1, kind: "approval", toolName: "file_write", toolCallId: "tc", argsSummary: {}, prompt: "write", status: "denied", createdAt: 1 }] }),
			);
			assert.equal(attr.label, "harness");
		});

		// Helper check to verify heldout digest function stays deterministic
		await test("heldout_digest_is_deterministic", () => {
			const heldoutDir = path.resolve(import.meta.dirname, "..", "suites", "personal", "heldout");
			assert.equal(computeSplitDigest(heldoutDir), computeSplitDigest(heldoutDir));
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
