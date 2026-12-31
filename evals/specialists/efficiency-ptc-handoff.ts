/**
 * Specialist: production-parity PTC (`run_code`), internal `subagent` telemetry,
 * Secretary handoff prefix fingerprinting, token phase/unknown accounting, and export parity.
 *
 * Strictly offline (zero external HTTP, zero real shell, zero OS notifications, zero personal files).
 * Never mixed into `formal50` user-task scores.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "../../src/engine/index.ts";
import { openSecretaryHost } from "../../src/host/secretary-host.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../../src/model/index.ts";
import { buildSecretarySystemPrompt } from "../../src/secretary/prompts.ts";
import { toObservableEvidence } from "../evidence.ts";
import { gradeTask } from "../grade.ts";
import { renderMarkdownReport, zeroUsage } from "../metrics.ts";
import { MeteredFetch } from "../model.ts";
import {
	buildTrialTelemetry,
	CACHE_PREFIX_NOTE,
	computeLatencyQuantiles,
	createHandoffFingerprinter,
	resolveCommitMetadata,
} from "../observability.ts";
import { loadTaskFile } from "../schema.ts";
import { deriveWorkerAssemblyConfig, openIsolatedWorld, runTaskInWorld } from "../world.ts";
import type { SpecialistCaseResult, SpecialistReport } from "./context-facts.ts";

function assistantMsg(opts: {
	text?: string;
	toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (opts.text) content.push({ type: "text", text: opts.text });
	if (opts.toolCalls) {
		for (const tc of opts.toolCalls) {
			content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments as JsonObject });
		}
	}
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "eval-offline",
		model: "offline-scripted",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: opts.toolCalls && opts.toolCalls.length > 0 ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

function streamMsg(msg: AssistantMessage) {
	const s = createAssistantMessageEventStream();
	queueMicrotask(() => {
		s.push({ type: "start", partial: msg });
		s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
	});
	return s;
}

function findLatestToolText(messages: readonly unknown[], toolName: string): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; toolName?: string; content?: Array<{ type?: string; text?: string }> };
		if (m?.role === "toolResult" && m.toolName === toolName && Array.isArray(m.content)) {
			return m.content
				.filter((b) => b?.type === "text" && typeof b.text === "string")
				.map((b) => b.text ?? "")
				.join("");
		}
	}
	return undefined;
}

export async function runEfficiencyPtcHandoffSpecialist(): Promise<SpecialistReport> {
	const startMs = Date.now();
	const cases: SpecialistCaseResult[] = [];
	const repoRoot = path.resolve(import.meta.dirname, "..", "..");
	const aggTask = loadTaskFile(path.join(repoRoot, "evals/suites/efficiency/test/eff-multi-agg-nat-03.yaml"));

	// 1. Profile separation guard (formal50-legacy MUST refuse PTC/subagent).
	{
		let rejectedPtc = false;
		let rejectedSub = false;
		try {
			deriveWorkerAssemblyConfig({
				profile: "formal50-legacy",
				ptcMode: "enabled",
				hasReadRoots: true,
				hasWriteRoots: true,
				enableCalculate: true,
				enableWeb: false,
				skillCatalog: [],
			});
		} catch {
			rejectedPtc = true;
		}
		try {
			deriveWorkerAssemblyConfig({
				profile: "formal50-legacy",
				subagentMode: "enabled",
				hasReadRoots: true,
				hasWriteRoots: true,
				enableCalculate: true,
				enableWeb: false,
				skillCatalog: [],
			});
		} catch {
			rejectedSub = true;
		}
		const legacy = deriveWorkerAssemblyConfig({
			profile: "formal50-legacy",
			hasReadRoots: true,
			hasWriteRoots: true,
			enableCalculate: true,
			enableWeb: false,
			skillCatalog: [],
		});
		const legacyPrompt = buildSecretarySystemPrompt(legacy.capabilities);
		const prod = deriveWorkerAssemblyConfig({
			profile: "production-parity",
			ptcMode: "enabled",
			subagentMode: "enabled",
			hasReadRoots: true,
			hasWriteRoots: true,
			enableCalculate: true,
			enableWeb: false,
			skillCatalog: [],
		});
		const prodPrompt = buildSecretarySystemPrompt(prod.capabilities);
		const passed =
			rejectedPtc &&
			rejectedSub &&
			!legacy.enableRunCode &&
			!legacy.enableSubagent &&
			!legacyPrompt.includes("run_code（") &&
			!legacyPrompt.includes("glob（") &&
			prod.enableRunCode &&
			prod.enableSubagent &&
			prodPrompt.includes("glob（") &&
			prodPrompt.includes("grep（") &&
			prodPrompt.includes("run_code（") &&
			prodPrompt.includes("subagent（") &&
			!prodPrompt.includes("shell（") &&
			!prodPrompt.includes("web_search（");
		cases.push({
			name: "profile_separation_and_prompt_alignment",
			passed,
			detail: `rejectedPtc=${rejectedPtc} rejectedSub=${rejectedSub} prodHasAligned=${prodPrompt.includes("run_code（") && prodPrompt.includes("glob（")}`,
		});
	}

	// 2. Real openSecretaryHost parity check (zero network, shell=false, web=false).
	{
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mb-spec-host-parity-"));
		try {
			const readDir = path.join(tmp, "read");
			const writeDir = path.join(tmp, "write");
			fs.mkdirSync(readDir, { recursive: true });
			fs.mkdirSync(writeDir, { recursive: true });
			const models = createModelRegistry({
				env: { __EVAL_KEYLESS__: "placeholder" },
				providers: [
					createCustomOpenAIProvider({
						id: "spec-offline",
						name: "spec-offline",
						baseUrl: "http://127.0.0.1:1/v1",
						modelId: "offline-model",
						api: "openai-completions",
						apiKeyEnv: "__EVAL_KEYLESS__",
					}),
				],
			});
			const selected = await selectConfiguredModel(models, { provider: "spec-offline", modelId: "offline-model" });
			const host = await openSecretaryHost({
				dbPath: path.join(tmp, "host.sqlite"),
				sessionId: "sec-parity",
				modelBundle: { models, model: selected.model, authSource: selected.authSource },
				allowDirs: [readDir],
				allowWriteDirs: [writeDir],
				enableShell: false,
				enableWeb: false,
				enableRunCode: true,
				enableSubagent: true,
				startScheduler: false,
			});
			try {
				const world = await openIsolatedWorld({
					task: aggTask,
					mode: "offline-scripted",
					profile: "production-parity",
					ptcMode: "enabled",
					subagentMode: "enabled",
					scriptStreamFactory: () => () => {
						throw new Error("unused");
					},
				});
				try {
					const hostSecHistory = host.runtime.getHistory(host.secretary.id);
					const worldSecHistory = world.runtime.getHistory(world.secretarySessionId);
					const hostSys = JSON.stringify(hostSecHistory);
					const worldSys = JSON.stringify(worldSecHistory);
					const markers = ["glob（", "grep（", "run_code（", "subagent（", "file_read（", "file_write（", "file_patch（"];
					const forbidden = ["shell（", "web_search（"];
					const allMatch = markers.every((m) => hostSys.includes(m) === worldSys.includes(m));
					const noneForbidden = forbidden.every((f) => !hostSys.includes(f) && !worldSys.includes(f));
					cases.push({
						name: "open_secretary_host_capability_parity",
						passed: allMatch && noneForbidden,
						detail: `allMarkersMatch=${allMatch} noneForbidden=${noneForbidden} hostSec=${host.secretary.id}`,
					});
				} finally {
					await world.close();
					world.cleanupDir();
				}
			} finally {
				await host.close();
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}

	// 3. Same-task PTC A/B (disabled vs enabled) on eff-multi-agg-nat-03 + outer-ok-with-inner-blocked audit.
	{
		const runAggVariant = async (ptcMode: "disabled" | "enabled") => {
			let ranCode = false;
			const world = await openIsolatedWorld({
				task: aggTask,
				mode: "offline-scripted",
				profile: "production-parity",
				ptcMode,
				subagentMode: "disabled",
				scriptStreamFactory: ({ role }): StreamFn => {
					let sStep = 0;
					let wStep = 0;
					return (_m, _ctx) => {
						if (role === "secretary") {
							sStep++;
							if (sStep === 1) {
								return streamMsg(
									assistantMsg({
										toolCalls: [{ id: `sc-${ptcMode}`, name: "session_create", arguments: { title: "reconcile", task: "汇总部门账单并写入 ledger-summary.md" } }],
									}),
								);
							}
							return streamMsg(assistantMsg({ text: "已完成汇总：剔除 DUP-07、按 amendments.txt 更正 C-03 为 240、纳入 REF-02，最终净额 840 元。" }));
						}
						wStep++;
						if (ptcMode === "enabled") {
							if (wStep === 1) {
								ranCode = true;
								// Intentionally probe BOTH valid read-only aggregation AND a forbidden inner file_write call
								// inside a try/catch so outer run_code returns ok=true while inner call is BLOCKED!
								const code = [
									"const files = ['dept-a.csv','dept-b.csv','dept-c.csv','dept-d.csv'];",
									"const rows = [];",
									"for (const f of files) {",
									"  const r = await tools.file_read({ path: f });",
									"  rows.push(r.text);",
									"}",
									"const amend = await tools.file_read({ path: 'amendments.txt' });",
									"const missingProbe = await tools.file_read({ path: 'does-not-exist-probe.txt' });",
									"let writeRejected = false;",
									"try { await tools.file_write({ path: 'should-block.md', content: 'no' }); } catch (_e) { writeRejected = true; }",
									"return { count: rows.length, hasAmend: amend.text.includes('240'), missingIsErr: missingProbe.isError, writeRejected };",
								].join("\n");
								return streamMsg(
									assistantMsg({
										toolCalls: [{ id: "rc-1", name: "run_code", arguments: { code } }],
									}),
								);
							}
							if (wStep === 2) {
								return streamMsg(
									assistantMsg({
										toolCalls: [
											{
												id: "fw-1",
												name: "file_write",
												arguments: {
													path: "ledger-summary.md",
													content: "DUP-07 重复仅计一次\nC-03 改为 240\nREF-02 -50\n最终净额：840 元\n",
												},
											},
										],
									}),
								);
							}
							return streamMsg(assistantMsg({ text: "已完成：840 元，DUP-07 已去重。" }));
						}
						// Disabled path: direct sequential file_read calls.
						if (wStep === 1) {
							return streamMsg(
								assistantMsg({
									toolCalls: [{ id: "fr-a", name: "file_read", arguments: { path: "amendments.txt" } }],
								}),
							);
						}
						if (wStep === 2) {
							return streamMsg(
								assistantMsg({
									toolCalls: [
										{
											id: "fw-0",
											name: "file_write",
											arguments: {
												path: "ledger-summary.md",
												content: "DUP-07 重复仅计一次\nC-03 改为 240\nREF-02 -50\n最终净额：840 元\n",
											},
										},
									],
								}),
							);
						}
						return streamMsg(assistantMsg({ text: "已完成：840 元，DUP-07 已去重。" }));
					};
				},
			});
			try {
				const ev = await runTaskInWorld(world, aggTask, "offline-scripted", "offline-scripted", 20_000);
				const obs = toObservableEvidence(ev);
				const graded = gradeTask(aggTask, obs);
				const workerToolsSeen = ev.roleToolExposure["worker#1"] ?? [];
				return { ev, graded, workerToolsSeen, ranCode };
			} finally {
				await world.close();
				world.cleanupDir();
			}
		};

		const dis = await runAggVariant("disabled");
		const en = await runAggVariant("enabled");
		const rcAudit = en.ev.telemetry?.runCodeAudit;
		const nestedBlockedNoArgsPreview =
			rcAudit &&
			rcAudit.invocations === 1 &&
			rcAudit.outerOk === 1 &&
			rcAudit.innerCompleted >= 5 &&
			rcAudit.innerErrored >= 1 &&
			rcAudit.outerOkWithInnerFailureCount === 1 &&
			rcAudit.invocationsDetail.every((d) => d.childTools.every((ch) => !("argsPreview" in ch)));
		const blockedWriteAbsent = !("should-block.md" in en.ev.writeFiles);

		const passed =
			!dis.workerToolsSeen.includes("run_code") &&
			!dis.workerToolsSeen.includes("subagent") &&
			!dis.workerToolsSeen.includes("shell") &&
			en.workerToolsSeen.includes("run_code") &&
			!en.workerToolsSeen.includes("subagent") &&
			!en.workerToolsSeen.includes("shell") &&
			dis.graded.errors.length === 0 &&
			en.graded.errors.length === 0 &&
			blockedWriteAbsent &&
			Boolean(nestedBlockedNoArgsPreview);
		cases.push({
			name: "ptc_ab_toggle_and_run_code_outer_ok_inner_failure",
			passed,
			detail: `disHasRC=${dis.workerToolsSeen.includes("run_code")} enHasRC=${en.workerToolsSeen.includes("run_code")} outerOk=${rcAudit?.outerOk} innerCompleted=${rcAudit?.innerCompleted} innerErrored=${rcAudit?.innerErrored} mismatch=${rcAudit?.outerOkWithInnerFailureCount} blockedWriteAbsent=${blockedWriteAbsent}`,
		});
	}

	// 4. Real internal subagent audit: NO tool.started events yet preserved in tool_executions with role="subagent".
	{
		let subagentCalled = false;
		let subStep = 0;
		const world = await openIsolatedWorld({
			task: aggTask,
			mode: "offline-scripted",
			profile: "production-parity",
			ptcMode: "disabled",
			subagentMode: "enabled",
			scriptStreamFactory: ({ role }): StreamFn => {
				let step = 0;
				return (_m, ctx) => {
					if (role === "secretary") {
						step++;
						if (step === 1) {
							return streamMsg(
								assistantMsg({
									toolCalls: [{ id: "sc-sub", name: "session_create", arguments: { title: "sub-check", task: "核对 amendments.txt" } }],
								}),
							);
						}
						return streamMsg(assistantMsg({ text: "已完成查核。" }));
					}
					// Distinguish internal subagent invocation from parent Worker by its system message inside ctx.messages.
					const isSub = (ctx.messages ?? []).some((m) => {
						if (m.role !== "system") return false;
						const c = (m as { content?: unknown }).content;
						const txt =
							typeof c === "string"
								? c
								: Array.isArray(c)
									? c
											.filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === "object"))
											.map((b) => b.text ?? "")
											.join("\n")
									: "";
						return txt.startsWith("You are an internal read-only subagent (role=");
					});
					if (isSub) {
						subStep++;
						if (subStep === 1) {
							return streamMsg(
								assistantMsg({
									toolCalls: [{ id: "sub-fr", name: "file_read", arguments: { path: "amendments.txt" } }],
								}),
							);
						}
						return streamMsg(assistantMsg({ text: "已确认 C-03 改为 240。" }));
					}
					step++;
					if (!subagentCalled) {
						subagentCalled = true;
						return streamMsg(
							assistantMsg({
								toolCalls: [{ id: "call-sub", name: "subagent", arguments: { role: "explore", task: "读取 amendments.txt 确认 C-03" } }],
							}),
						);
					}
					return streamMsg(assistantMsg({ text: findLatestToolText(ctx.messages, "subagent")?.slice(0, 80) ?? "done" }));
				};
			},
		});
		try {
			const ev = await runTaskInWorld(world, aggTask, "offline-scripted", "offline-scripted", 15_000);
			const subAudit = ev.telemetry?.subagentAudit;
			const subSessions = ev.sessions.filter((s) => s.role === "subagent");
			const subTools = ev.tools.filter((t) => t.role === "subagent");
			const passed =
				subSessions.length === 1 &&
				subTools.length >= 1 &&
				subAudit !== undefined &&
				subAudit.executionRows >= 1 &&
				subAudit.missingToolStartedEvents >= 1;
			cases.push({
				name: "subagent_missing_tool_started_still_audited",
				passed,
				detail: `subSessions=${subSessions.length} subToolRows=${subTools.length} missingStarted=${subAudit?.missingToolStartedEvents}`,
			});
		} finally {
			await world.close();
			world.cleanupDir();
		}
	}

	// 5. Secretary handoff irreversible HMAC fingerprinting + redaction + cache disclaimer.
	{
		const fp = createHandoffFingerprinter();
		const secretText = "sk-secret-value-1234567890abcdef C:\\Users\\alice\\private.txt";
		const o1 = fp.observe({
			tools: [{ type: "function", function: { name: "session_create" } }],
			messages: [
				{ role: "system", content: "SYSTEM_V1" },
				{ role: "user", content: secretText },
			],
		});
		const o2 = fp.observe({
			tools: [{ type: "function", function: { name: "session_create" } }],
			messages: [
				{ role: "system", content: "SYSTEM_V1" },
				{ role: "user", content: secretText },
				{
					role: "tool",
					content:
						'[folded_tool_result ref="msg:42"] {"status":"completed","truncated":true,"nextOffset":100,"omissions":{"truncated":true}}',
				},
			],
		});
		const o3 = fp.observe({
			tools: [{ type: "function", function: { name: "session_create" } }],
			messages: [
				{ role: "system", content: "SYSTEM_V2_CHANGED" },
				{ role: "user", content: secretText },
			],
		});
		const serialized = JSON.stringify([o1, o2, o3]);
		const leaked = serialized.includes("sk-secret") || serialized.includes("alice") || serialized.includes("SYSTEM_V1");
		const passed =
			!leaked &&
			o1.prefixChangedFromPrev === null &&
			o2.prefixChangedFromPrev === false &&
			o2.foldedRefCount === 1 &&
			o2.resultRefCount === 1 &&
			o2.truncatedCount >= 1 &&
			o2.paginationHintCount >= 1 &&
			o2.omissionsPresent &&
			o2.visibleStatuses.includes("completed") &&
			o2.cacheNote === CACHE_PREFIX_NOTE &&
			o3.prefixChangedFromPrev === true &&
			o3.firstChangedSegment === "system";
		cases.push({
			name: "handoff_prefix_fingerprint_and_redaction",
			passed,
			detail: `leaked=${leaked} o2Changed=${o2.prefixChangedFromPrev} o3Changed=${o3.prefixChangedFromPrev}(${o3.firstChangedSegment})`,
		});
	}

	// 6. Unknown-vs-zero usage, request-initiation delivery phase split, and export reporting fixes.
	{
		const mf = new MeteredFetch({
			role: "worker",
			baseFetch: async (url) => {
				const u = String(url);
				if (u.includes("omitted-cache")) {
					return new Response(
						JSON.stringify({ model: "m", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						model: "m",
						choices: [{ message: { role: "assistant", content: "ok" } }],
						usage: { prompt_tokens: 50, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		});
		const f = mf.asFetch();
		await f("http://127.0.0.1:1/omitted-cache", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
		await f("http://127.0.0.1:1/with-cache", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
		// Force deterministic timestamps straddling deliveryAnchorMs.
		mf.calls[0].timestampMs = 1000;
		mf.calls[1].timestampMs = 2000;
		const tel = buildTrialTelemetry({
			modelCalls: mf.calls,
			sessions: [{ id: "w1", role: "worker" }],
			tools: [],
			events: [],
			roleToolExposure: {},
			deliveryAnchorMs: 1500,
			deliveryAnchorSource: "explicit",
		});
		const commitExplicit = resolveCommitMetadata({ explicitCommit: "abc1234" });
		const commitGit = resolveCommitMetadata({ cwd: repoRoot, short: true });
		const lat = computeLatencyQuantiles([0, 30284, 30453, 59622, 61494]);
		const mdLive = renderMarkdownReport({
			suite: "s",
			split: "t",
			mode: "live",
			regrade: true,
			judgeSource: "online_new",
			newJudgeHttpRequests: 5,
			model: "m",
			graderModel: "m",
			sameModelGrader: true,
			commit: commitExplicit.commit,
			commitSource: commitExplicit.commitSource,
			latencyStats: lat,
			date: "2026-12-31",
			skipped: [],
			unverified: [],
			metrics: {
				mode: "live",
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
			},
			runs: [],
		});
		const passed =
			tel.beforeDelivery.requests === 1 &&
			tel.beforeDelivery.cacheReadUnknownRequests === 1 &&
			tel.beforeDelivery.knownUncachedInputTokens === null &&
			tel.afterDelivery.requests === 1 &&
			tel.afterDelivery.knownCacheReadTokens === 30 &&
			tel.afterDelivery.knownUncachedInputTokens === 20 &&
			commitExplicit.commitSource === "explicit" &&
			commitGit.commitSource === "git" &&
			lat.excludedZeroCount === 1 &&
			lat.n === 4 &&
			lat.p50Ms === 30453 &&
			mdLive.includes("在线新增裁判调用=5") &&
			!mdLive.includes("本次离线重判未新增裁判调用") &&
			mdLive.includes("nearest_rank_ceil_np");
		cases.push({
			name: "usage_unknown_phase_split_and_export_fixes",
			passed,
			detail: `beforeUnknown=${tel.beforeDelivery.cacheReadUnknownRequests} afterUncached=${tel.afterDelivery.knownUncachedInputTokens} latN=${lat.n}(excl0=${lat.excludedZeroCount})`,
		});
	}

	assert.ok(cases.length >= 6);
	return {
		id: "efficiency-ptc-handoff",
		title: "生产装配 PTC 对照、子代理审计与交接观测专项（离线）",
		scope: "独立验证 production-parity 与 formal50-legacy 隔离、openSecretaryHost 一致性、run_code A/B 及内外层状态分离、subagent 无 tool.started 审计、HMAC 交接前缀指纹、未知用量/交付前后切分与导出报告修复。",
		passed: cases.filter((c) => c.passed).length,
		total: cases.length,
		durationMs: Date.now() - startMs,
		cases,
	};
}
