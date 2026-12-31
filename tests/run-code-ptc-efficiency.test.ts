import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkerBindingFactory } from "../src/host/secretary-host.ts";
import { openRuntime, type RuntimeToolSpec } from "../src/runtime/index.ts";
import { buildWorkerSystemPrompt } from "../src/secretary/prompts.ts";
import {
	createCalculateTool,
	createFileListTool,
	createFileReadTool,
	createGlobTool,
	createGrepTool,
	createRunCodeTool,
	looksLikeListingDisplayLine,
	projectToolResult,
	type RunCodeDetails,
} from "../src/tools/index.ts";
import { waitFor } from "./helpers/wait.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

function fakeModel(): Model<"openai-responses"> {
	return {
		id: "mock-model",
		name: "mock-model",
		api: "openai-responses",
		provider: "mock",
		baseUrl: "http://127.0.0.1:1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
}

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function textStream(message: AssistantMessage) {
	return {
		[Symbol.asyncIterator]: async function* () {
			yield {
				type: "done" as const,
				reason: message.stopReason,
				message,
			};
		},
	} as any;
}

describe("PTC efficiency: structured projections, display-line guard, and error circuit breaker", () => {
	it("detects formatted listing headers and bullet lines including leading whitespace variants", () => {
		expect(
			looksLikeListingDisplayLine(
				'[glob] pattern="venues/*.md" matches=10 visited=12 scanComplete=true truncated=false',
			),
		).toBe(true);
		expect(looksLikeListingDisplayLine("- [read-only|read] file: venues/site-01.md (180B)")).toBe(true);
		expect(looksLikeListingDisplayLine("   - [read-write|out] dir: notes")).toBe(true);
		expect(looksLikeListingDisplayLine("  [file_list] entries=2 truncated=false")).toBe(true);
		expect(looksLikeListingDisplayLine('  [grep] pattern="foo" filesMatched=1')).toBe(true);
		expect(looksLikeListingDisplayLine("venues/site-01.md")).toBe(false);
		expect(looksLikeListingDisplayLine("notes/readme.txt")).toBe(false);
	});

	it("projects file_list/glob/grep/file_read/calculate cleanly with readPath, header-free content, completeness, and error", () => {
		const globProj = projectToolResult("glob", {
			ok: true,
			isError: false,
			text: '[glob] pattern="*.md"\n- [read-only|a] file: policy.md (100B) path=/abs/a/policy.md',
			details: {
				ok: true,
				pattern: "*.md",
				entries: [
					{
						path: "policy.md",
						rootLabel: "a",
						access: "read-only",
						kind: "file",
						disambiguatePath: "/abs/a/policy.md",
					},
					{ path: "sub", rootLabel: "a", access: "read-only", kind: "dir" },
				],
				scanComplete: false,
				truncated: true,
				truncationReason: "max_results",
			},
		});
		expect(globProj.data?.paths).toEqual(["/abs/a/policy.md"]);
		expect(globProj.data?.dirs).toEqual(["sub"]);
		expect(globProj.completeness).toEqual({ complete: false, truncated: true, reason: "max_results" });

		const readProj = projectToolResult("file_read", {
			ok: true,
			isError: false,
			text: "[file_read] path=a.txt lines=1-2 bytes=11 truncated=true nextStartLine=3\nline1\nline2",
			details: {
				ok: true,
				path: "a.txt",
				startLine: 1,
				endLine: 2,
				linesReturned: 2,
				bytesReturned: 11,
				truncated: true,
				truncationReason: "max_lines",
				nextStartLine: 3,
			},
		});
		expect(readProj.data?.content).toBe("line1\nline2");
		expect(readProj.completeness).toEqual({
			complete: false,
			truncated: true,
			reason: "max_lines",
			hasMore: true,
			nextStartLine: 3,
		});

		const errProj = projectToolResult("file_read", {
			ok: false,
			isError: true,
			text: "Error (NOT_FOUND): File not found.",
			details: { ok: false, code: "NOT_FOUND" },
		});
		expect(errProj.data).toBeNull();
		expect(errProj.error).toEqual({ code: "NOT_FOUND", message: "Error (NOT_FOUND): File not found." });

		const calcProj = projectToolResult("calculate", {
			ok: true,
			isError: false,
			text: "1785",
			details: { ok: true, expression: "1000 + 785", value: 1785 },
		});
		expect(calcProj.data).toEqual({ expression: "1000 + 785", value: 1785 });
	});

	it("reproduces T4 failure mode and stops batch after 3 invalid display-line calls without wasting remaining calls", async () => {
		const work = makeTmp("mb-ptc-t4-");
		fs.mkdirSync(path.join(work, "venues"), { recursive: true });
		for (let i = 1; i <= 10; i++) {
			const id = `site-${String(i).padStart(2, "0")}`;
			const cap = i === 3 ? 60 : i === 8 ? 59 : i % 2 === 0 ? 70 : 40;
			const price = i === 3 ? 1800 : i === 8 ? 1100 : i % 3 === 0 ? 1500 : 2200;
			fs.writeFileSync(path.join(work, "venues", `${id}.md`), `id=${id}\ncapacity=${cap}\nprice=${price}\n`, "utf8");
		}
		const globTool = createGlobTool({ readRoots: [work] });
		const readTool = createFileReadTool({ allowedRoots: [work] });
		const rcTool = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: globTool, replay: "safe" },
				{ tool: readTool, replay: "safe" },
			],
			isEnabled: () => true,
		});

		// Bad script: mimics T4 by splitting glob.text instead of using glob.data.paths.
		const badRes = await rcTool.execute("rc-bad-t4", {
			code: `
				const g = await tools.glob({ pattern: "venues/*.md" });
				const lines = g.text.split("\\n").filter(Boolean);
				const errors = [];
				for (const line of lines) {
					try {
						const r = await tools.file_read({ path: line });
						if (!r.ok) errors.push({ kind: "tool", code: r.error?.code });
					} catch (e) {
						errors.push({ kind: "bridge", msg: String(e.message || e) });
					}
				}
				return { totalLines: lines.length, errors };
			`,
		});
		expect(badRes.isError).toBe(false);
		const badDetails = badRes.details as RunCodeDetails;
		// 1 glob + 3 INVALID_PATH executed -> remaining 8 lines blocked pre-execution by REPEATED_INVALID_CALL!
		expect(badDetails.childCalls.filter((c) => c.toolName === "file_read" && c.executed)).toHaveLength(3);
		expect(
			badDetails.childCalls.filter(
				(c) => c.toolName === "file_read" && !c.executed && c.errorCode === "REPEATED_INVALID_CALL",
			),
		).toHaveLength(8);
		expect(badRes.content[0].type).toBe("text");
		const badText = (badRes.content[0] as { type: "text"; text: string }).text;
		expect(badText).toContain("INVALID_PATH");
		expect(badText).toContain("REPEATED_INVALID_CALL");

		// Good script: consumes structured glob.data.paths and file_read.data.content directly (0 errors!).
		const goodRes = await rcTool.execute("rc-good-t4", {
			code: `
				const g = await tools.glob({ pattern: "venues/*.md" });
				if (!g.ok || !g.completeness.complete) return { error: g.error || g.completeness };
				const paths = g.data.paths.sort();
				const reads = await Promise.all(paths.map(p => tools.file_read({ path: p })));
				const selected = [];
				const errors = [];
				for (const r of reads) {
					if (!r.ok) { errors.push(r.error); continue; }
					const cap = Number(/capacity=(\\d+)/.exec(r.data.content)?.[1] ?? 0);
					const price = Number(/price=(\\d+)/.exec(r.data.content)?.[1] ?? 0);
					const id = /id=(site-\\d+)/.exec(r.data.content)?.[1];
					if (cap >= 60 && price <= 1800) selected.push({ id, cap, price, path: r.data.path });
				}
				return { scanned: paths.length, selected, errors };
			`,
		});
		expect(goodRes.isError).toBe(false);
		const goodDetails = goodRes.details as RunCodeDetails;
		expect(goodDetails.childCalls.every((c) => !c.isError)).toBe(true);
		const goodText = (goodRes.content[0] as { type: "text"; text: string }).text;
		expect(goodText).toContain('"scanned":10');
		expect(goodText).toContain('"id":"site-03"');
		expect(goodText).not.toContain('"id":"site-08"');
		expect(goodText).toContain('"errors":[]');
	});

	it("reproduces T1 raw-envelope bloat (12 files -> >8KiB) and rejects loudly with compaction hint", async () => {
		const work = makeTmp("mb-ptc-t1-");
		let rawCorpusBytes = 0;
		for (let i = 1; i <= 12; i++) {
			const body = `# Policy Clause ${i}\neffective=2026-12-${String(i).padStart(2, "0")}\nlimit=${i * 10}\nnote=standard policy clause text padding for reproduction ${"x".repeat(120)}\n`;
			fs.writeFileSync(path.join(work, `clause-${String(i).padStart(2, "0")}.md`), body, "utf8");
			rawCorpusBytes += Buffer.byteLength(body, "utf8");
		}
		const listTool = createFileListTool({ readRoots: [work] });
		const readTool = createFileReadTool({ allowedRoots: [work] });
		const rcTool = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: listTool, replay: "safe" },
				{ tool: readTool, replay: "safe" },
			],
			isEnabled: () => true,
		});

		// Bad script dumps full tool envelopes -> rejected loudly by 8KiB default cap with actionable hint.
		const dumpRes = await rcTool.execute("rc-t1-dump", {
			code: `
				const l = await tools.file_list({});
				const all = await Promise.all(l.data.paths.map(p => tools.file_read({ path: p })));
				return { all };
			`,
		});
		expect(dumpRes.isError).toBe(true);
		expect((dumpRes.details as RunCodeDetails).code).toBe("RESULT_TOO_LARGE");
		expect((dumpRes.content[0] as { type: "text"; text: string }).text).toContain("raw tool-result envelope");

		// Compact script extracts only structured facts & returns < raw corpus size!
		const compactRes = await rcTool.execute("rc-t1-compact", {
			code: `
				const l = await tools.file_list({});
				const rows = [];
				for (const p of l.data.paths.sort()) {
					const r = await tools.file_read({ path: p });
					if (!r.ok) return { error: r.error, path: p };
					const eff = /effective=([^\\n]+)/.exec(r.data.content)?.[1];
					const limit = Number(/limit=(\\d+)/.exec(r.data.content)?.[1]);
					rows.push({ path: r.data.path, eff, limit });
				}
				return { count: rows.length, rows };
			`,
		});
		expect(compactRes.isError).toBe(false);
		const compactText = (compactRes.content[0] as { type: "text"; text: string }).text;
		const compactBytes = Buffer.byteLength(compactText, "utf8");
		expect(compactBytes).toBeLessThan(rawCorpusBytes);
		expect(compactText).toContain('"count":12');
		expect(compactText).toContain('"limit":120');
	});

	it("handles multi-root colliding relative paths, conflicts, empty dir, truncated scans, CRLF, and missing file errors", async () => {
		const rootA = makeTmp("mb-ptc-rootA-");
		const rootB = makeTmp("mb-ptc-rootB-");
		const emptyDir = makeTmp("mb-ptc-empty-");
		fs.writeFileSync(path.join(rootA, "policy.md"), "source=A\r\nlimit=100\r\n", "utf8");
		fs.writeFileSync(path.join(rootB, "policy.md"), "source=B\r\nlimit=250\r\n", "utf8");
		for (let i = 1; i <= 6; i++) {
			fs.writeFileSync(path.join(rootA, `extra-${i}.md`), `extra=${i}\n`, "utf8");
		}

		const globTool = createGlobTool({ readRoots: [rootA, rootB], maxResults: 4 });
		const fullGlobTool = createGlobTool({ readRoots: [rootA, rootB] });
		const grepTool = createGrepTool({ readRoots: [rootA, rootB], maxMatches: 1 });
		const readTool = createFileReadTool({ allowedRoots: [rootA, rootB], limits: { maxLines: 1 } });
		const fullReadTool = createFileReadTool({ allowedRoots: [rootA, rootB] });
		const emptyGlob = createGlobTool({ readRoots: [emptyDir] });

		// 1. Multi-root conflict extraction via readPath never confuses rootA/policy.md with rootB/policy.md.
		const conflictRc = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: fullGlobTool, replay: "safe" },
				{ tool: fullReadTool, replay: "safe" },
			],
			isEnabled: () => true,
		});
		const conflictRes = await conflictRc.execute("rc-conflict", {
			code: `
				const g = await tools.glob({ pattern: "policy.md" });
				const reads = await Promise.all(g.data.paths.map(p => tools.file_read({ path: p })));
				const entries = reads.map((r, idx) => ({
					readPath: g.data.paths[idx],
					source: /source=([^\\r\\n]+)/.exec(r.data.content)?.[1],
					limit: Number(/limit=(\\d+)/.exec(r.data.content)?.[1]),
				}));
				const uniqueLimits = [...new Set(entries.map(e => e.limit))];
				const missing = await tools.file_read({ path: "does-not-exist.md" });
				return { count: entries.length, hasConflict: uniqueLimits.length > 1, entries, missingError: missing.error?.code };
			`,
		});
		expect(conflictRes.isError).toBe(false);
		const conflictText = (conflictRes.content[0] as { type: "text"; text: string }).text;
		expect(conflictText).toContain('"count":2');
		expect(conflictText).toContain('"hasConflict":true');
		expect(conflictText).toContain('"source":"A"');
		expect(conflictText).toContain('"source":"B"');
		expect(conflictText).toContain('"limit":100');
		expect(conflictText).toContain('"limit":250');
		expect(conflictText).toContain('"missingError":"NOT_FOUND"');

		// 2. Truncated glob/grep/file_read honestly report incomplete completeness metadata.
		const truncRc = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: globTool, replay: "safe" },
				{ tool: grepTool, replay: "safe" },
				{ tool: readTool, replay: "safe" },
			],
			isEnabled: () => true,
		});
		const truncRes = await truncRc.execute("rc-trunc", {
			code: `
				const g = await tools.glob({ pattern: "*.md" });
				const gr = await tools.grep({ pattern: "limit=" });
				const frReal = await tools.file_read({ path: g.data.paths[0] });
				return {
					globComplete: g.completeness.complete,
					globReason: g.completeness.reason,
					grepComplete: gr.completeness.complete,
					grepReason: gr.completeness.reason,
					readComplete: frReal.completeness.complete,
					readHasMore: frReal.completeness.hasMore,
					readNextLine: frReal.completeness.nextStartLine,
				};
			`,
		});
		expect(truncRes.isError).toBe(false);
		const truncText = (truncRes.content[0] as { type: "text"; text: string }).text;
		expect(truncText).toContain('"globComplete":false');
		expect(truncText).toContain('"globReason":"max_results"');
		expect(truncText).toContain('"grepComplete":false');
		expect(truncText).toContain('"grepReason":"max_matches"');
		expect(truncText).toContain('"readComplete":true');

		// Multi-line file read truncated by maxLines reports incomplete + nextStartLine.
		const truncReadRc = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: fullGlobTool, replay: "safe" },
				{ tool: readTool, replay: "safe" },
			],
			isEnabled: () => true,
		});
		const truncReadRes = await truncReadRc.execute("rc-trunc-read", {
			code: `
				const g = await tools.glob({ pattern: "policy.md" });
				const fr = await tools.file_read({ path: g.data.paths[0] });
				return { readComplete: fr.completeness.complete, readHasMore: fr.completeness.hasMore, readNextLine: fr.completeness.nextStartLine };
			`,
		});
		expect(truncReadRes.isError).toBe(false);
		const truncReadText = (truncReadRes.content[0] as { type: "text"; text: string }).text;
		expect(truncReadText).toContain('"readComplete":false');
		expect(truncReadText).toContain('"readHasMore":true');
		expect(truncReadText).toContain('"readNextLine":2');

		// 3. Empty directory returns complete empty structured list.
		const emptyRc = createRunCodeTool({
			getCandidateTools: () => [{ tool: emptyGlob, replay: "safe" }],
			isEnabled: () => true,
		});
		const emptyRes = await emptyRc.execute("rc-empty", {
			code: `const g = await tools.glob({ pattern: "*.md" }); return { paths: g.data.paths, complete: g.completeness.complete };`,
		});
		expect(emptyRes.isError).toBe(false);
		expect((emptyRes.content[0] as { type: "text"; text: string }).text).toContain('"paths":[],"complete":true');
	});

	it("enforces live revocation mid-script for both enablement toggle and candidate removal", async () => {
		const work = makeTmp("mb-ptc-revoke-");
		fs.writeFileSync(path.join(work, "a.txt"), "alpha", "utf8");
		fs.writeFileSync(path.join(work, "b.txt"), "beta", "utf8");

		let enabled = true;
		let allowRead = true;
		let readCount = 0;
		const rawRead = createFileReadTool({ allowedRoots: [work] });
		const revokingRead: RuntimeToolSpec = {
			tool: {
				...rawRead,
				async execute(id, args, sig, upd) {
					readCount++;
					if (readCount === 1) enabled = false;
					return rawRead.execute(id, args, sig, upd);
				},
			},
			replay: "safe",
		};
		const rc1 = createRunCodeTool({
			getCandidateTools: () => (allowRead ? [revokingRead] : []),
			isEnabled: () => enabled,
		});
		const res1 = await rc1.execute("rc-rev-1", {
			code: `
				const first = await tools.file_read({ path: "a.txt" });
				let secondErr = null;
				try { await tools.file_read({ path: "b.txt" }); } catch (e) { secondErr = String(e.message || e); }
				return { firstOk: first.ok, secondErr };
			`,
		});
		expect(res1.isError).toBe(false);
		const text1 = (res1.content[0] as { type: "text"; text: string }).text;
		expect(text1).toContain('"firstOk":true');
		expect(text1).toContain("RUN_CODE_DISABLED");

		enabled = true;
		allowRead = true;
		let rc2ReadCount = 0;
		const revokingCandRead: RuntimeToolSpec = {
			tool: {
				...rawRead,
				async execute(id, args, sig, upd) {
					rc2ReadCount++;
					if (rc2ReadCount === 1) allowRead = false;
					return rawRead.execute(id, args, sig, upd);
				},
			},
			replay: "safe",
		};
		const rc2 = createRunCodeTool({
			getCandidateTools: () => (allowRead ? [revokingCandRead] : []),
			isEnabled: () => enabled,
		});
		const res2 = await rc2.execute("rc-rev-2", {
			code: `
				const first = await tools.file_read({ path: "a.txt" });
				let secondErr = null;
				try { await tools.file_read({ path: "b.txt" }); } catch (e) { secondErr = String(e.message || e); }
				return { firstOk: first.ok, secondErr };
			`,
		});
		expect(res2.isError).toBe(false);
		const text2 = (res2.content[0] as { type: "text"; text: string }).text;
		expect(text2).toContain('"firstOk":true');
		expect(text2).toContain("TOOL_FORBIDDEN");
	});

	it("queues Promise.all bursts beyond maxConcurrentToolCalls without dropping calls or exceeding active concurrency", async () => {
		let inFlight = 0;
		let maxObserved = 0;
		const calcTool = createCalculateTool();
		const slowCalcSpec: RuntimeToolSpec = {
			tool: {
				...calcTool,
				async execute(id, args, sig, upd) {
					inFlight++;
					if (inFlight > maxObserved) maxObserved = inFlight;
					await new Promise((r) => setTimeout(r, 25));
					try {
						return await calcTool.execute(id, args, sig, upd);
					} finally {
						inFlight--;
					}
				},
			},
			replay: "safe",
		};
		const rc = createRunCodeTool({
			getCandidateTools: () => [slowCalcSpec],
			isEnabled: () => true,
			limits: { maxConcurrentToolCalls: 3, maxToolCalls: 12 },
		});
		const res = await rc.execute("rc-q-conc", {
			code: `
				const out = await Promise.all([1,2,3,4,5,6,7,8,9,10].map(i => tools.calculate({ expression: i + " * 10" })));
				return { count: out.length, allOk: out.every(x => x.ok), sum: out.reduce((s, x) => s + x.data.value, 0) };
			`,
		});
		expect(res.isError).toBe(false);
		expect((res.content[0] as { type: "text"; text: string }).text).toContain('"count":10,"allOk":true,"sum":550');
		expect(maxObserved).toBeGreaterThanOrEqual(2);
		expect(maxObserved).toBeLessThanOrEqual(3);
	});
});

describe("PTC layered budgets through createWorkerBindingFactory & openRuntime", () => {
	it("keeps small direct tasks working and enforces separate maxNestedToolCalls across multiple scripts and Promise.all without starving outer maxToolCalls", async () => {
		const work = makeTmp("mb-ptc-budget-");
		for (let i = 1; i <= 12; i++) {
			fs.writeFileSync(path.join(work, `f${i}.txt`), `v=${i}\n`, "utf8");
		}
		const dbPath = path.join(makeTmp("mb-ptc-budget-db-"), "rt.sqlite");
		let turn = 0;
		const binding = createWorkerBindingFactory({
			allowDirs: [work],
			allowWriteDirs: [],
			enableCalculate: true,
			enableWeb: false,
			enableShell: false,
			enableRunCode: true,
			allowDomains: [],
			skillCatalog: [],
			model: fakeModel(),
			authSource: "test",
			maxTurns: 8,
			maxToolCalls: 4, // Small outer budget: must NOT be exhausted by 12 nested reads!
			maxNestedToolCalls: 6, // Separate run-wide nested budget across ALL scripts!
		})();

		const { runtime } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			streamFn: async (_model, context) => {
				turn++;
				if (turn === 1) {
					// Small direct tool call works without forcing JS!
					return textStream(
						makeAssistantMessage(
							[{ type: "toolCall", id: "direct-1", name: "file_read", arguments: { path: "f1.txt" } }],
							"toolUse",
						),
					);
				}
				if (turn === 2) {
					// Script #1 executes 4 nested reads (4/6 nested, 2/4 outer).
					return textStream(
						makeAssistantMessage(
							[
								{
									type: "toolCall",
									id: "rc-b-1",
									name: "run_code",
									arguments: {
										code: `
											const vals = [];
											for (let i = 1; i <= 4; i++) {
												const r = await tools.file_read({ path: "f" + i + ".txt" });
												vals.push(r.data.content.trim());
											}
											return { script: 1, vals };
										`,
									},
								},
							],
							"toolUse",
						),
					);
				}
				if (turn === 3) {
					// Script #2 fires 5 concurrent Promise.all reads against remaining 2 nested slots -> ONLY 2 execute!
					return textStream(
						makeAssistantMessage(
							[
								{
									type: "toolCall",
									id: "rc-b-2",
									name: "run_code",
									arguments: {
										code: `
											const res = await Promise.allSettled([5,6,7,8,9].map(i => tools.file_read({ path: "f" + i + ".txt" })));
											return {
												script: 2,
												ok: res.filter(x => x.status === "fulfilled").length,
												blocked: res.filter(x => x.status === "rejected" && String(x.reason).includes("NESTED_LIMIT_REACHED")).length,
											};
										`,
									},
								},
							],
							"toolUse",
						),
					);
				}
				if (turn === 4) {
					// Outer budget still has 1 slot left for a safe final direct check!
					return textStream(
						makeAssistantMessage(
							[{ type: "toolCall", id: "direct-final", name: "calculate", arguments: { expression: "1 + 2" } }],
							"toolUse",
						),
					);
				}
				const toolTexts = context.messages
					.filter((m) => m.role === "toolResult")
					.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
				return textStream(makeAssistantMessage([{ type: "text", text: toolTexts.join("\n---\n") }], "stop"));
			},
		});

		const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
		try {
			runtime.subscribe((ev) => {
				if (ev.sessionId === "w-sep") events.push({ type: ev.type, payload: ev.payload });
			});
			runtime.createSession({ id: "w-sep", role: "worker", ...binding });
			const sub = runtime.submit("w-sep", "separate nested budget test");
			await waitFor(() => {
				const st = runtime.getRun("w-sep", sub.runId)?.status;
				return st === "completed" || st === "failed" || st === "cancelled";
			}, "separate budget run finished");

			const run = runtime.getRun("w-sep", sub.runId);
			expect(run?.status).toBe("completed");
			// Outer calls: direct-1 (1) + rc-b-1 (2) + rc-b-2 (3) + direct-final (4) = EXACTLY 4!
			expect(run?.toolCallsUsed).toBe(4);
			expect(run?.executionFacts?.nestedToolCallsUsed).toBe(6);
			expect(run?.executionFacts?.maxNestedToolCalls).toBe(6);
			expect(run?.resultText).toContain('"ok":2,"blocked":3');

			const subExecs = runtime.getToolExecutions("w-sep", sub.runId).filter((e) => e.toolCallId.includes(":sub:"));
			const completedSubs = subExecs.filter((e) => e.status === "completed");
			const blockedSubs = subExecs.filter((e) => e.status === "blocked");
			expect(completedSubs).toHaveLength(6);
			expect(blockedSubs).toHaveLength(3);
			for (const s of subExecs) {
				expect(s.resultMessageId).toBeUndefined();
			}
			const blockedIds = new Set(blockedSubs.map((b) => b.toolCallId));
			const fakeEvents = events.filter(
				(e) =>
					(e.type === "tool.intent" || e.type === "tool.completed") &&
					blockedIds.has(String(e.payload.toolCallId)),
			);
			expect(fakeEvents).toHaveLength(0);

			const toolMsgs = runtime.getHistory("w-sep").filter((m) => m.role === "toolResult");
			const rc1Details = (toolMsgs.find((m) => m.toolCallId === "rc-b-1")?.message as any).details as RunCodeDetails;
			const rc2Details = (toolMsgs.find((m) => m.toolCallId === "rc-b-2")?.message as any).details as RunCodeDetails;
			expect(rc1Details.nestedBudget).toEqual({ mode: "separate", used: 4, limit: 6, remaining: 2 });
			expect(rc2Details.nestedBudget).toEqual({ mode: "separate", used: 6, limit: 6, remaining: 0 });
		} finally {
			await runtime.close();
		}
	});

	it("measures declaration bytes, cumulative request bytes, and call counts (mechanism proof, scripted model only)", async () => {
		const work = makeTmp("mb-ptc-measure-");
		for (let i = 1; i <= 12; i++) {
			fs.writeFileSync(
				path.join(work, `item-${String(i).padStart(2, "0")}.md`),
				`id=I${String(i).padStart(2, "0")}\nprice=${i * 100}\nnoise=${"padding_".repeat(30)}\n`,
				"utf8",
			);
		}

		const measureMode = async (enableRunCode: boolean) => {
			const binding = createWorkerBindingFactory({
				allowDirs: [work],
				allowWriteDirs: [],
				enableCalculate: true,
				enableWeb: false,
				enableShell: false,
				enableRunCode,
				allowDomains: [],
				skillCatalog: [],
				model: fakeModel(),
				authSource: "test",
				maxTurns: 8,
				maxToolCalls: 24,
				...(enableRunCode ? { maxNestedToolCalls: 24 } : {}),
			})();
			const boundTools = binding.tools ?? [];
			const declBytes = boundTools.reduce((sum, entry) => {
				const t = "tool" in entry ? entry.tool : entry;
				return (
					sum +
					Buffer.byteLength(
						JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }),
						"utf8",
					)
				);
			}, 0);
			const sysPrompt = buildWorkerSystemPrompt({
				hasFileList: true,
				hasGlob: true,
				hasGrep: true,
				hasFileRead: true,
				hasCalculate: true,
				hasRunCode: enableRunCode,
			});
			const sysBytes = Buffer.byteLength(sysPrompt, "utf8");

			let turns = 0;
			let cumulativeReqBytes = 0;
			let finalText = "";
			const dbPath = path.join(makeTmp("mb-ptc-m-db-"), "rt.sqlite");
			const { runtime } = openRuntime({
				dbPath,
				defaultModel: fakeModel(),
				streamFn: async (_model, context) => {
					turns++;
					cumulativeReqBytes += Buffer.byteLength(JSON.stringify(context.messages), "utf8") + declBytes;
					if (enableRunCode) {
						if (turns === 1) {
							return textStream(
								makeAssistantMessage(
									[
										{
											type: "toolCall",
											id: "m-rc-1",
											name: "run_code",
											arguments: {
												code: `
													const g = await tools.glob({ pattern: "*.md" });
													const reads = await Promise.all(g.data.paths.sort().map(p => tools.file_read({ path: p })));
													const sum = reads.reduce((s, r) => s + Number(/price=(\\d+)/.exec(r.data.content)[1]), 0);
													return { count: reads.length, sum };
												`,
											},
										},
									],
									"toolUse",
								),
							);
						}
					} else {
						if (turns === 1) {
							return textStream(
								makeAssistantMessage(
									[{ type: "toolCall", id: "m-g-1", name: "glob", arguments: { pattern: "*.md" } }],
									"toolUse",
								),
							);
						}
						if (turns === 2) {
							return textStream(
								makeAssistantMessage(
									Array.from({ length: 12 }, (_, idx) => ({
										type: "toolCall" as const,
										id: `m-r-${idx + 1}`,
										name: "file_read",
										arguments: { path: `item-${String(idx + 1).padStart(2, "0")}.md` },
									})),
									"toolUse",
								),
							);
						}
					}
					finalText = context.messages
						.filter((m) => m.role === "toolResult")
						.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join(""))
						.join("\n");
					return textStream(makeAssistantMessage([{ type: "text", text: "ok" }], "stop"));
				},
			});
			try {
				runtime.createSession({ id: `w-${enableRunCode}`, role: "worker", ...binding });
				const sub = runtime.submit(`w-${enableRunCode}`, "sum prices");
				await waitFor(
					() => runtime.getRun(`w-${enableRunCode}`, sub.runId)?.status === "completed",
					"measurement run completed",
				);
				const run = runtime.getRun(`w-${enableRunCode}`, sub.runId)!;
				return {
					enableRunCode,
					toolCount: boundTools.length,
					declBytes,
					sysBytes,
					turns,
					outerCalls: run.toolCallsUsed,
					nestedCalls: run.executionFacts?.nestedToolCallsUsed ?? 0,
					cumulativeReqBytes,
					hasExactSum: finalText.includes("7800") || (enableRunCode === false && finalText.includes("price=1200")),
				};
			} finally {
				await runtime.close();
			}
		};

		const without = await measureMode(false);
		const withPtc = await measureMode(true);
		expect(withPtc.hasExactSum).toBe(true);
		expect(without.outerCalls).toBe(13);
		expect(withPtc.outerCalls).toBe(1);
		expect(withPtc.nestedCalls).toBe(13);
		expect(withPtc.cumulativeReqBytes).toBeLessThan(without.cumulativeReqBytes);
		console.info("[PTC MECHANISM PROOF - SCRIPTED MODEL ONLY]", JSON.stringify({ without, withPtc }));
	});
});
