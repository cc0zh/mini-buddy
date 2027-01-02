import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkerBindingFactory } from "../src/host/secretary-host.ts";
import { openRuntime, type RuntimeToolSpec } from "../src/runtime/index.ts";
import { createRedactor } from "../src/runtime/redact.ts";
import { buildWorkerSystemPrompt } from "../src/secretary/prompts.ts";
import {
	createCalculateTool,
	createFileListTool,
	createFileReadTool,
	createFileWriteTool,
	createGlobTool,
	createGrepTool,
	createRunCodeTool,
	createRunCodeToolSpec,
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
				bodyStartOffset: "[file_read] path=a.txt lines=1-2 bytes=11 truncated=true nextStartLine=3\n".length,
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

	it("reads legal filenames starting with [glob]/[grep]/[file_list] normally and never leaks existence of out-of-scope targets", async () => {
		const work = makeTmp("mb-ptc-bracket-");
		const outside = makeTmp("mb-ptc-outside-");
		fs.writeFileSync(path.join(outside, "[glob] secret.env"), "SECRET=1", "utf8");
		const names = ["[glob] 项目计划.md", "[grep] 报价.txt", "[file_list] 测试.md"];
		for (const n of names) {
			fs.writeFileSync(path.join(work, n), `content-of:${n}\nline2`, "utf8");
		}
		const globTool = createGlobTool({ readRoots: [work] });
		const readTool = createFileReadTool({ allowedRoots: [work] });

		// 1. Direct file_read works on all three legal bracket filenames.
		for (const n of names) {
			const r = await readTool.execute(`d-${n}`, { path: n });
			expect(r.isError).not.toBe(true);
			const txt = (r.content[0] as { type: "text"; text: string }).text;
			expect(txt).toContain(`content-of:${n}`);
		}

		// 2. Out-of-scope target gets OUTSIDE_ALLOWED_ROOT with zero display-line hint or existence leak.
		const escRes = await readTool.execute("esc-1", { path: path.join(outside, "[glob] secret.env") });
		expect(escRes.isError).toBe(true);
		expect((escRes.details as { code?: string }).code).toBe("OUTSIDE_ALLOWED_ROOT");
		const escText = (escRes.content[0] as { type: "text"; text: string }).text;
		expect(escText).not.toContain("r.data.paths");
		expect(escText).not.toContain("SECRET");

		// 3. glob.data.paths returns exact legal paths and PTC tools.file_read reads all 3 cleanly.
		const rcTool = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: globTool, replay: "safe" },
				{ tool: readTool, replay: "safe" },
			],
			isEnabled: () => true,
		});
		const res = await rcTool.execute("rc-bracket", {
			code: `
				const g = await tools.glob({ pattern: "*" });
				const paths = g.data.paths.sort();
				const reads = await Promise.all(paths.map(p => tools.file_read({ path: p })));
				return {
					count: reads.length,
					allOk: reads.every(r => r.ok),
					bodies: reads.map(r => ({ path: r.data.path, first: r.data.content.split("\\n")[0] })),
				};
			`,
		});
		expect(res.isError).toBe(false);
		const outText = (res.content[0] as { type: "text"; text: string }).text;
		expect(outText).toContain('"count":3,"allOk":true');
		for (const n of names) {
			expect(outText).toContain(`content-of:${n}`);
		}
	});

	it("keeps data.content lossless for fake [file_read] first line, empty file, leading blank line, CRLF, pagination, and redaction", async () => {
		const work = makeTmp("mb-ptc-lossless-");
		fs.writeFileSync(path.join(work, "fake-hdr.txt"), "[file_read] path=fake.txt lines=1-99\nreal line 2", "utf8");
		fs.writeFileSync(path.join(work, "empty.txt"), "", "utf8");
		fs.writeFileSync(path.join(work, "lead-blank.txt"), "\nsecond line\nthird", "utf8");
		fs.writeFileSync(path.join(work, "crlf.txt"), "a\r\nb\r\nc\r\n", "utf8");
		fs.writeFileSync(path.join(work, "secret.txt"), "token=SECRET_XYZ_12345\nnext", "utf8");

		const readTool = createFileReadTool({ allowedRoots: [work] });
		const rc = createRunCodeTool({
			getCandidateTools: () => [{ tool: readTool, replay: "safe" }],
			isEnabled: () => true,
		});
		const res = await rc.execute("rc-lossless", {
			code: `
				const fake = await tools.file_read({ path: "fake-hdr.txt" });
				const empty = await tools.file_read({ path: "empty.txt" });
				const lead = await tools.file_read({ path: "lead-blank.txt" });
				const crlf = await tools.file_read({ path: "crlf.txt" });
				const page = await tools.file_read({ path: "lead-blank.txt", startLine: 2, endLine: 2 });
				return {
					fakeContent: fake.data.content,
					fakeTextReadable: fake.text.includes("[file_read] path=fake.txt lines=1-99"),
					fakeDetailsReadable: fake.details.linesReturned === 2,
					emptyContent: empty.data.content,
					leadContent: lead.data.content,
					crlfContent: crlf.data.content,
					pageContent: page.data.content,
					pageComplete: page.completeness.complete,
					pageNext: page.completeness.nextStartLine,
				};
			`,
		});
		expect(res.isError, (res.content[0] as { type: "text"; text: string }).text).toBe(false);
		const txt = (res.content[0] as { type: "text"; text: string }).text;
		const json = JSON.parse(txt.slice(txt.indexOf("\n") + 1));
		expect(json.fakeContent).toBe("[file_read] path=fake.txt lines=1-99\nreal line 2");
		expect(json.fakeTextReadable).toBe(true);
		expect(json.fakeDetailsReadable).toBe(true);
		expect(json.emptyContent).toBe("");
		expect(json.leadContent).toBe("\nsecond line\nthird");
		expect(json.crlfContent).toBe("a\nb\nc");
		expect(json.pageContent).toBe("second line");
		expect(json.pageComplete).toBe(false);
		expect(json.pageNext).toBe(3);

		// When redactText changes text length, bodyStartOffset is dropped so data stays null and text remains enumerable.
		const redactedRc = createRunCodeTool({
			getCandidateTools: () => [{ tool: readTool, replay: "safe" }],
			isEnabled: () => true,
			redactText: (t) => t.replaceAll("SECRET_XYZ_12345", "[REDACTED]"),
		});
		const redRes = await redactedRc.execute("rc-red", {
			code: `const s = await tools.file_read({ path: "secret.txt" }); return { s };`,
		});
		expect(redRes.isError).toBe(false);
		const redTxt = (redRes.content[0] as { type: "text"; text: string }).text;
		expect(redTxt).toContain("[REDACTED]");
		expect(redTxt).not.toContain("SECRET_XYZ_12345");
	});

	it("reproduces T4 failure mode, stops after 3 invalid calls, and never misreports blocked 4th valid file as scanned", async () => {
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
		// NOTE: `[glob] ...` header fails strict path resolution with NOT_FOUND + hint; bullet lines fail with INVALID_PATH (colon).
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
		// 1 header NOT_FOUND (not counted as invalid-path syntax error) + 3 bullet INVALID_PATH executed -> remaining 7 blocked!
		expect(badDetails.childCalls.filter((c) => c.toolName === "file_read" && c.executed)).toHaveLength(4);
		expect(
			badDetails.childCalls.filter(
				(c) => c.toolName === "file_read" && !c.executed && c.errorCode === "REPEATED_INVALID_CALL",
			),
		).toHaveLength(7);
		expect(badRes.content[0].type).toBe("text");
		const badText = (badRes.content[0] as { type: "text"; text: string }).text;
		expect(badText).toContain("INVALID_PATH");
		expect(badText).toContain("REPEATED_INVALID_CALL");

		// Mixed batch: 3 INVALID_PATH followed by 1 valid path -> 4th is explicitly blocked (never falsely scanned/ok).
		const mixedRes = await rcTool.execute("rc-mixed", {
			code: `
				const items = ["a:b", "c:d", "e:f", "venues/site-03.md"];
				const out = [];
				for (const p of items) {
					try {
						const r = await tools.file_read({ path: p });
						out.push({ p, ok: r.ok, code: r.error?.code ?? null });
					} catch (e) {
						out.push({ p, ok: false, bridgeError: String(e.message || e) });
					}
				}
				return out;
			`,
		});
		expect(mixedRes.isError).toBe(false);
		const mixedDetails = mixedRes.details as RunCodeDetails;
		const fourth = mixedDetails.childCalls[3];
		expect(fourth.executed).toBe(false);
		expect(fourth.status).toBe("blocked");
		expect(fourth.errorCode).toBe("REPEATED_INVALID_CALL");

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

	it("deduplicates T1 raw-envelope returns structurally, allows 8-32KiB Chinese conflicts, and rejects >32KiB loudly without losing tail conflict", async () => {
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

		// Returning raw envelopes directly now drops duplicated text/details automatically via non-enumerable projection!
		const dumpRes = await rcTool.execute("rc-t1-dump", {
			code: `
				const l = await tools.file_list({});
				const all = await Promise.all(l.data.paths.map(p => tools.file_read({ path: p })));
				return { all };
			`,
		});
		expect(dumpRes.isError).toBe(false);
		const dumpText = (dumpRes.content[0] as { type: "text"; text: string }).text;
		const dumpBytes = Buffer.byteLength(dumpText, "utf8");
		expect(dumpBytes).toBeLessThan(8 * 1024);
		expect(dumpText).not.toContain("[file_read] path=");
		expect(dumpText).toContain('"clause-12.md"');
		expect(dumpText).toContain("limit=120");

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

		// Legitimate ~14KiB Chinese conflict summary passes cleanly under 32KiB default cap (no destructive retry!).
		const cnRes = await rcTool.execute("rc-cn-14k", {
			code: `
				const conflicts = Array.from({ length: 40 }, (_, i) => ({
					id: i + 1,
					source: "clause-" + String((i % 12) + 1).padStart(2, "0") + ".md",
					quote: "报销标准与旧版条款存在明显冲突，须保留原文摘录与审批依据核对：" + "核验明细".repeat(20),
				}));
				return { count: conflicts.length, conflicts };
			`,
		});
		expect(cnRes.isError).toBe(false);
		const cnBytes = Buffer.byteLength((cnRes.content[0] as { type: "text"; text: string }).text, "utf8");
		expect(cnBytes).toBeGreaterThan(8 * 1024);
		expect(cnBytes).toBeLessThan(32 * 1024);

		// Truly oversized >32KiB output with conflict at the very end fails loudly (never silently truncates tail conflict!).
		const hugeRes = await rcTool.execute("rc-huge-32k", {
			code: `
				const rows = Array.from({ length: 200 }, (_, i) => ({
					id: i,
					text: i === 199 ? "FINAL_CONFLICT_TAIL" : "填充内容".repeat(30),
				}));
				return { rows };
			`,
		});
		expect(hugeRes.isError).toBe(true);
		expect((hugeRes.details as RunCodeDetails).code).toBe("RESULT_TOO_LARGE");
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

	it("blocks queued calls immediately when revoked or aborted while waiting in the concurrency queue", async () => {
		let enabled = true;
		let executed = 0;
		const calcTool = createCalculateTool();
		const revokingCalc: RuntimeToolSpec = {
			tool: {
				...calcTool,
				async execute(id, args, sig, upd) {
					const mySeq = ++executed;
					await new Promise((r) => setTimeout(r, 30));
					if (mySeq === 1) enabled = false;
					return calcTool.execute(id, args, sig, upd);
				},
			},
			replay: "safe",
		};
		const rc = createRunCodeTool({
			getCandidateTools: () => [revokingCalc],
			isEnabled: () => enabled,
			limits: { maxConcurrentToolCalls: 2, maxToolCalls: 8 },
		});
		const res = await rc.execute("rc-q-rev", {
			code: `
				const settled = await Promise.allSettled([1,2,3,4,5,6].map(i => tools.calculate({ expression: i + "+1" })));
				return {
					ok: settled.filter(s => s.status === "fulfilled").length,
					disabled: settled.filter(s => s.status === "rejected" && String(s.reason).includes("RUN_CODE_DISABLED")).length,
				};
			`,
		});
		expect(res.isError).toBe(false);
		const text = (res.content[0] as { type: "text"; text: string }).text;
		expect(text).toContain('"disabled":4');
		expect(executed).toBe(2);

		// Queued-then-aborted: 2 active hanging calls + 4 queued calls -> abort stops cleanly without running queued items.
		let hangExecuted = 0;
		const hangSpec: RuntimeToolSpec = {
			tool: {
				...calcTool,
				async execute() {
					hangExecuted++;
					return await new Promise(() => {});
				},
			},
			replay: "safe",
		};
		const ac = new AbortController();
		const rcAbort = createRunCodeTool({
			getCandidateTools: () => [hangSpec],
			isEnabled: () => true,
			limits: { maxConcurrentToolCalls: 2, maxToolCalls: 8, maxWallClockMs: 5_000 },
		});
		const p = rcAbort.execute(
			"rc-q-abort",
			{ code: `return await Promise.all([1,2,3,4,5,6].map(i => tools.calculate({ expression: i + "+1" })));` },
			ac.signal,
		);
		setTimeout(() => ac.abort(), 80);
		const abortRes = await p;
		expect(abortRes.isError).toBe(true);
		expect((abortRes.details as RunCodeDetails).code).toBe("CANCELLED");
		expect(hangExecuted).toBeLessThanOrEqual(2);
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

	it("measures isolated A/B/C comparison: A=off, B=on(shared 24), C=on(separate 24/24) on identical corpus & budget (scripted model only)", async () => {
		const work = makeTmp("mb-ptc-measure-");
		for (let i = 1; i <= 12; i++) {
			fs.writeFileSync(
				path.join(work, `item-${String(i).padStart(2, "0")}.md`),
				`id=I${String(i).padStart(2, "0")}\nprice=${i * 100}\nnoise=${"padding_".repeat(30)}\n`,
				"utf8",
			);
		}

		const measureMode = async (mode: "A_off" | "B_on_shared" | "C_on_separate") => {
			const enableRunCode = mode !== "A_off";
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
				...(mode === "C_on_separate" ? { maxNestedToolCalls: 24 } : {}),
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
				runtime.createSession({ id: `w-${mode}`, role: "worker", ...binding });
				const sub = runtime.submit(`w-${mode}`, "sum prices");
				await waitFor(
					() => runtime.getRun(`w-${mode}`, sub.runId)?.status === "completed",
					"measurement run completed",
				);
				const run = runtime.getRun(`w-${mode}`, sub.runId)!;
				return {
					mode,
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

		const A = await measureMode("A_off");
		const B = await measureMode("B_on_shared");
		const C = await measureMode("C_on_separate");
		expect(B.hasExactSum).toBe(true);
		expect(C.hasExactSum).toBe(true);
		expect(A.outerCalls).toBe(13);
		// B (shared budget) charges 1 outer + 13 nested = 14 on runs.tool_calls_used!
		expect(B.outerCalls).toBe(14);
		expect(B.nestedCalls).toBe(13);
		// C (separate budget) keeps outer=1 and nested=13!
		expect(C.outerCalls).toBe(1);
		expect(C.nestedCalls).toBe(13);
		// B and C have identical declaration/prompt/cumulative bytes -> isolates PTC effect from budget accounting!
		expect(B.declBytes).toBe(C.declBytes);
		expect(B.sysBytes).toBe(C.sysBytes);
		expect(Math.abs(B.cumulativeReqBytes - C.cumulativeReqBytes)).toBeLessThanOrEqual(20);
		console.info("[PTC A/B/C ISOLATED - SCRIPTED MODEL ONLY]", JSON.stringify({ A, B, C }));
	});
});

describe("R1/R2/R3 independent audit regressions", () => {
	it("R1: redacts synthetic marker across text, details, data, nested errors, and strips redacted readPath without breaking normal files", async () => {
		const rand = crypto.randomBytes(10).toString("hex");
		const syn = `sk-syn-${rand}`;
		const redactor = createRedactor([syn]);
		const work = makeTmp("mb-r1-");
		fs.writeFileSync(path.join(work, `fn-${syn}.txt`), `TOKEN=${syn}\n`, "utf8");
		// Decoy file whose literal name matches the redacted string — must NOT be followed via readPath!
		fs.writeFileSync(path.join(work, "fn-[REDACTED].txt"), "DECOY_CONTENT\n", "utf8");
		fs.writeFileSync(path.join(work, "clean.txt"), "NORMAL_LINE=42\n", "utf8");

		const globTool = createGlobTool({ readRoots: [work] });
		const grepTool = createGrepTool({ readRoots: [work] });
		const readTool = createFileReadTool({ allowedRoots: [work] });
		const rc = createRunCodeTool({
			getCandidateTools: () => [
				{ tool: globTool, replay: "safe" },
				{ tool: grepTool, replay: "safe" },
				{ tool: readTool, replay: "safe" },
			],
			isEnabled: () => true,
			redactText: (t, max) => redactor.text(t, max),
		});

		const res = await rc.execute("r1-check", {
			code: `
				const probe = "sk-" + "syn-" + "${rand}";
				const g = await tools.glob({ pattern: "*.txt" });
				const gr = await tools.grep({ pattern: "TOKEN=" });
				const clean = await tools.file_read({ path: "clean.txt" });
				const secretRead = await tools.file_read({ path: "fn-" + probe + ".txt" });
				const redactedEntry = g.data.entries.find(e => e.redactedPath === true);
				return {
					globTextLeak: g.text.includes(probe),
					globDetailsLeak: JSON.stringify(g.details).includes(probe),
					globDataLeak: JSON.stringify(g.data).includes(probe),
					grepTextLeak: gr.text.includes(probe),
					grepDetailsLeak: JSON.stringify(gr.details).includes(probe),
					grepDataLeak: JSON.stringify(gr.data).includes(probe),
					secretReadTextLeak: secretRead.text.includes(probe),
					secretReadDetailsLeak: JSON.stringify(secretRead.details).includes(probe),
					secretReadDataLeak: JSON.stringify(secretRead.data).includes(probe),
					secretReadDataContent: secretRead.data?.content,
					redactedEntryHasReadPath: Boolean(redactedEntry && "readPath" in redactedEntry),
					pathsIncludeRedactedPlaceholder: g.data.paths.some(p => p.includes("[REDACTED]") && p === "fn-[REDACTED].txt" && redactedEntry && redactedEntry.path === p) ? false : g.data.entries.filter(e => e.redactedPath).every(e => !("readPath" in e)),
					cleanContent: clean.data.content.trim(),
				};
			`,
		});
		expect(res.isError).toBe(false);
		const txt = (res.content[0] as { type: "text"; text: string }).text;
		const out = JSON.parse(txt.slice(txt.indexOf("\n") + 1));
		expect(out.globTextLeak).toBe(false);
		expect(out.globDetailsLeak).toBe(false);
		expect(out.globDataLeak).toBe(false);
		expect(out.grepTextLeak).toBe(false);
		expect(out.grepDetailsLeak).toBe(false);
		expect(out.grepDataLeak).toBe(false);
		expect(out.secretReadTextLeak).toBe(false);
		expect(out.secretReadDetailsLeak).toBe(false);
		expect(out.secretReadDataLeak).toBe(false);
		expect(out.secretReadDataContent).toContain("[REDACTED]");
		expect(out.redactedEntryHasReadPath).toBe(false);
		expect(out.cleanContent).toBe("NORMAL_LINE=42");

		// Fail-closed when redactor throws + deep/circular safety.
		const throwRc = createRunCodeTool({
			getCandidateTools: () => [{ tool: readTool, replay: "safe" }],
			isEnabled: () => true,
			redactText: () => {
				throw new Error("boom");
			},
		});
		const throwRes = await throwRc.execute("r1-throw", {
			code: `try { await tools.file_read({ path: "clean.txt" }); return "BAD"; } catch (e) { return String(e.message || e); }`,
		});
		expect(throwRes.isError).toBe(false);
		expect((throwRes.content[0] as { type: "text"; text: string }).text).toContain("REDACTION_ERROR");
		expect((throwRes.content[0] as { type: "text"; text: string }).text).not.toContain("NORMAL_LINE");

		// Nested/circular/error details are sanitized before entering QuickJS.
		let nestedObj: Record<string, unknown> = { leaf: `TOKEN=${syn}` };
		for (let i = 0; i < 20; i++) nestedObj = { child: nestedObj };
		const circ: Record<string, unknown> = { err: `value=${syn}` };
		circ.self = circ;
		const customTool: RuntimeToolSpec = {
			tool: {
				name: "calculate",
				label: "Calc",
				description: "test",
				parameters: createCalculateTool().parameters,
				replay: "safe",
				execute: async () => ({
					content: [{ type: "text", text: `err ${syn}` }],
					details: { ok: false, code: "FAIL", deep: nestedObj, circ },
					isError: true,
				}),
			},
			replay: "safe",
		};
		const customRc = createRunCodeTool({
			getCandidateTools: () => [customTool],
			isEnabled: () => true,
			redactText: (t, max) => redactor.text(t, max),
		});
		const customRes = await customRc.execute("r1-deep", {
			code: `
				const p = "sk-" + "syn-" + "${rand}";
				const r = await tools.calculate({ expression: "1+1" });
				return { leak: JSON.stringify(r.details).includes(p) || r.text.includes(p), hasCirc: JSON.stringify(r.details).includes("[Circular]"), hasMaxDepth: JSON.stringify(r.details).includes("[MaxDepth]") };
			`,
		});
		expect(customRes.isError).toBe(false);
		expect((customRes.content[0] as { type: "text"; text: string }).text).toContain(
			'"leak":false,"hasCirc":true,"hasMaxDepth":true',
		);
	});

	it("R2: persists submit-level maxNestedToolCalls across DB close/reopen, ignores relaxed config, and preserves legacy shared v7 DBs", async () => {
		const work = makeTmp("mb-r2-");
		const dbPath = path.join(work, "rt.sqlite");
		const makeTools = () => {
			const calc: RuntimeToolSpec = { tool: createCalculateTool(), replay: "safe" };
			const write: RuntimeToolSpec = {
				tool: createFileWriteTool({ allowedWriteRoots: [work] }),
				replay: "never",
				requiresApproval: true,
			};
			const rc = createRunCodeToolSpec({ getCandidateTools: () => [calc], isEnabled: () => true });
			return [calc, write, rc];
		};

		// 1. Create run with submit-level maxNestedToolCalls=3, run 2 nested calls, pause on waiting_approval, then close DB.
		const { runtime: rt1 } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			streamFn: async (_m, ctx) => {
				const tr = ctx.messages.filter((m) => m.role === "toolResult").length;
				if (tr === 0) {
					return textStream(
						makeAssistantMessage(
							[
								{
									type: "toolCall",
									id: "r2-rc-1",
									name: "run_code",
									arguments: {
										code: "await tools.calculate({expression:'1+1'}); await tools.calculate({expression:'2+2'}); return {ok:1};",
									},
								},
							],
							"toolUse",
						),
					);
				}
				return textStream(
					makeAssistantMessage(
						[
							{
								type: "toolCall",
								id: "r2-w-1",
								name: "file_write",
								arguments: { path: "approved.txt", content: "ok" },
							},
						],
						"toolUse",
					),
				);
			},
		});
		rt1.createSession({ id: "w-r2", role: "worker", tools: makeTools() });
		const sub = rt1.submit("w-r2", "r2 restart test", {
			limits: { maxTurns: 10, maxToolCalls: 10, maxNestedToolCalls: 3 },
		});
		await waitFor(() => rt1.getRun("w-r2", sub.runId)?.status === "waiting_approval", "waiting_approval");
		const ask = rt1.getPendingRequests("w-r2")[0];
		await rt1.close();

		// 2. Reopen SAME SQLite with relaxed defaultLimits (maxNestedToolCalls=99) — persisted run limit (3) MUST still win!
		const { runtime: rt2 } = openRuntime({
			dbPath,
			defaultModel: fakeModel(),
			defaultLimits: { maxTurns: 10, maxToolCalls: 10, maxNestedToolCalls: 99 },
			streamFn: async (_m, ctx) => {
				const tr = ctx.messages.filter((m) => m.role === "toolResult").length;
				if (tr === 2) {
					return textStream(
						makeAssistantMessage(
							[
								{
									type: "toolCall",
									id: "r2-rc-2",
									name: "run_code",
									arguments: {
										code: "const out = []; for (let i = 0; i < 2; i++) { try { out.push((await tools.calculate({expression:'3+3'})).ok); } catch (e) { out.push(String(e)); } } return out;",
									},
								},
							],
							"toolUse",
						),
					);
				}
				return textStream(makeAssistantMessage([{ type: "text", text: "done" }], "stop"));
			},
		});
		try {
			rt2.configureSession("w-r2", { tools: makeTools() });
			rt2.decideApproval("w-r2", ask.id, { approved: true });
			await waitFor(() => {
				const st = rt2.getRun("w-r2", sub.runId)?.status;
				return st === "completed" || st === "failed" || st === "cancelled";
			}, "resumed run finished");
			const finalRun = rt2.getRun("w-r2", sub.runId)!;
			const subs = rt2.getToolExecutions("w-r2", sub.runId).filter((e) => e.toolCallId.includes(":sub:"));
			expect(finalRun.maxNestedToolCalls).toBe(3);
			expect(finalRun.executionFacts?.maxNestedToolCalls).toBe(3);
			expect(finalRun.executionFacts?.nestedToolCallsUsed).toBe(3);
			expect(finalRun.toolCallsUsed).toBe(3);
			expect(subs.filter((s) => s.status === "completed")).toHaveLength(3);
			expect(
				subs.filter((s) => s.status === "blocked" && s.errorSummary?.includes("NESTED_LIMIT_REACHED")),
			).toHaveLength(1);
			expect(fs.readFileSync(path.join(work, "approved.txt"), "utf8")).toBe("ok");
		} finally {
			await rt2.close();
		}

		// 3. Read-only inspect and legacy shared v7 DB (no max_nested_tool_calls column -> NULL -> stays shared pool!).
		const { DatabaseSync } = await import("node:sqlite");
		const legacyDbPath = path.join(work, "legacy-v7.sqlite");
		const legacy = new DatabaseSync(legacyDbPath);
		legacy.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO schema_meta VALUES ('schema_version', '7');
			CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, system_prompt TEXT, role TEXT, parent_session_id TEXT, origin_message_id INTEGER, origin_run_id TEXT, model_provider TEXT NOT NULL, model_id TEXT NOT NULL, model_api TEXT NOT NULL, model_base_url TEXT, active_run_id TEXT, next_seq INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL, prompt_text TEXT NOT NULL, result_text TEXT, error_summary TEXT, outcome TEXT, facts_json TEXT, turns_used INTEGER NOT NULL DEFAULT 0, tool_calls_used INTEGER NOT NULL DEFAULT 0, provider_requests_used INTEGER NOT NULL DEFAULT 0, max_turns INTEGER NOT NULL, max_tool_calls INTEGER NOT NULL, limit_kind TEXT, limit_used INTEGER, limit_max INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0, source_event_id INTEGER, origin_message_id INTEGER, origin_run_id TEXT, trigger_chain_id TEXT, expected_output TEXT, sources_json TEXT, input_kind TEXT NOT NULL DEFAULT 'user', created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, finished_at INTEGER);
			INSERT INTO sessions VALUES ('s_leg', NULL, NULL, 'worker', NULL, NULL, NULL, 'mock', 'mock', 'openai-responses', NULL, NULL, 2, 1, 1);
			INSERT INTO runs (id, session_id, epoch, status, prompt_text, turns_used, tool_calls_used, max_turns, max_tool_calls, cancel_requested, input_kind, created_at, updated_at) VALUES ('r_leg', 's_leg', 1, 'completed', 'old', 1, 5, 10, 24, 0, 'user', 1, 1);
		`);
		legacy.close();

		const { runtime: roRt } = openRuntime({ dbPath: legacyDbPath, readOnly: true, defaultModel: fakeModel() });
		expect(roRt.getRun("s_leg", "r_leg")?.maxNestedToolCalls).toBeUndefined();
		await roRt.close();

		const { runtime: migRt } = openRuntime({
			dbPath: legacyDbPath,
			defaultModel: fakeModel(),
			defaultLimits: { maxTurns: 10, maxToolCalls: 24, maxNestedToolCalls: 50 },
		});
		try {
			const oldRun = migRt.getRun("s_leg", "r_leg")!;
			expect(oldRun.maxNestedToolCalls).toBeUndefined();
			expect(oldRun.toolCallsUsed).toBe(5);
		} finally {
			await migRt.close();
		}
	});

	it("R3: detects oversized projected built-in envelopes on both 32KiB default and explicit 8KiB cap without false positives", async () => {
		const work = makeTmp("mb-r3-");
		fs.writeFileSync(path.join(work, "big1.txt"), "A".repeat(18_000), "utf8");
		fs.writeFileSync(path.join(work, "big2.txt"), "B".repeat(18_000), "utf8");
		fs.writeFileSync(path.join(work, "sm1.txt"), "C".repeat(5_000), "utf8");
		fs.writeFileSync(path.join(work, "sm2.txt"), "D".repeat(5_000), "utf8");
		const readTool = createFileReadTool({ allowedRoots: [work] });

		const rcDefault = createRunCodeTool({
			getCandidateTools: () => [{ tool: readTool, replay: "safe" }],
			isEnabled: () => true,
		});
		const d32 = await rcDefault.execute("r3-32k", {
			code: `const a = await tools.file_read({ path: "big1.txt" }); const b = await tools.file_read({ path: "big2.txt" }); return { a, b };`,
		});
		expect(d32.isError).toBe(true);
		const txt32 = (d32.content[0] as { type: "text"; text: string }).text;
		expect(txt32).toContain("Detected 2 raw tool-result envelope(s)");
		expect(txt32).not.toContain("AAAA");

		const rcSmall = createRunCodeTool({
			getCandidateTools: () => [{ tool: readTool, replay: "safe" }],
			isEnabled: () => true,
			limits: { maxResultBytes: 8192 },
		});
		const d8 = await rcSmall.execute("r3-8k", {
			code: `const a = await tools.file_read({ path: "sm1.txt" }); const b = await tools.file_read({ path: "sm2.txt" }); return { a, b };`,
		});
		expect(d8.isError).toBe(true);
		expect((d8.content[0] as { type: "text"; text: string }).text).toContain(
			"Detected 2 raw tool-result envelope(s)",
		);

		// Ordinary business object must NOT falsely trigger the tool-envelope hint.
		const biz = await rcSmall.execute("r3-biz", {
			code: `return { ok: true, isError: false, data: { items: Array.from({ length: 400 }, (_, i) => ({ id: i, note: "business_row_padding" })) } };`,
		});
		expect(biz.isError).toBe(true);
		expect((biz.content[0] as { type: "text"; text: string }).text).not.toContain("raw tool-result envelope");
	});
});
