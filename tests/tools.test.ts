import fs from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { Agent, type AgentToolResult, type StreamFn } from "../src/engine/index.ts";
import {
	createCalculateTool,
	createFileReadTool,
	evaluateArithmetic,
	resolveAllowedRoots,
} from "../src/tools/index.ts";
import { makeTempDir } from "./helpers/resources.ts";

function textOf(result: AgentToolResult<any>): string {
	return result.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("");
}

describe("file_read tool", () => {
	it("denies every read when allowedRoots is empty and rejects invalid roots at construction", async () => {
		const tool = createFileReadTool({ allowedRoots: [] });
		const res = await tool.execute("tc-1", { path: "data.txt" });
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("NO_ALLOWED_ROOTS");

		const dir = makeTempDir("mini-buddy-tools-");
		const filePath = path.join(dir, "file.txt");
		fs.writeFileSync(filePath, "hello");
		expect(() => resolveAllowedRoots([""])).toThrow();
		expect(() => resolveAllowedRoots(["   "])).toThrow();
		expect(() => resolveAllowedRoots([`${dir}\0`])).toThrow();
		expect(() => resolveAllowedRoots([path.join(dir, "missing-dir")])).toThrow();
		expect(() => resolveAllowedRoots([filePath])).toThrow();
		expect(() => resolveAllowedRoots(["\\\\server\\share\\dir"])).toThrow();
	});

	it("reads plain UTF-8 files, empty files, CRLF, Unicode, and line ranges accurately", async () => {
		const root = makeTempDir("mini-buddy-tools-");
		fs.writeFileSync(path.join(root, "empty.txt"), "", "utf8");
		fs.writeFileSync(path.join(root, "lines.txt"), "第一行\r\n第二行 🚀\r\nthird\nfourth\n", "utf8");
		fs.writeFileSync(path.join(root, "no-eof-nl.txt"), "alpha\nbeta", "utf8");

		const tool = createFileReadTool({ allowedRoots: [root] });

		const emptyRes = await tool.execute("t-empty", { path: "empty.txt" });
		expect(emptyRes.isError).toBeFalsy();
		expect(emptyRes.details).toMatchObject({ ok: true, linesReturned: 0, totalLinesKnown: 0, truncated: false });
		expect(textOf(emptyRes)).toContain("(empty file)");

		const fullRes = await tool.execute("t-full", { path: "lines.txt" });
		expect(fullRes.isError).toBeFalsy();
		expect(fullRes.details).toMatchObject({
			ok: true,
			path: "lines.txt",
			startLine: 1,
			endLine: 4,
			linesReturned: 4,
			totalLinesKnown: 4,
			truncated: false,
		});
		expect(textOf(fullRes)).toContain("1| 第一行\n2| 第二行 🚀\n3| third\n4| fourth");

		const rangeRes = await tool.execute("t-range", { path: "lines.txt", startLine: 2, endLine: 3 });
		expect(rangeRes.isError).toBeFalsy();
		expect(rangeRes.details).toMatchObject({
			ok: true,
			startLine: 2,
			endLine: 3,
			linesReturned: 2,
			truncated: false,
			nextStartLine: 4,
		});
		expect(textOf(rangeRes)).toContain("hasMore=true nextStartLine=4");
		expect(textOf(rangeRes)).toContain("2| 第二行 🚀\n3| third");
		expect(textOf(rangeRes)).not.toContain("第一行");
		expect(textOf(rangeRes)).not.toContain("fourth");

		const noNlRes = await tool.execute("t-nonl", { path: "no-eof-nl.txt", startLine: 2, endLine: 2 });
		expect(noNlRes.isError).toBeFalsy();
		expect(noNlRes.details).toMatchObject({ ok: true, linesReturned: 1, totalLinesKnown: 2, truncated: false });
		expect(textOf(noNlRes)).toContain("\n2| beta");

		const oobRes = await tool.execute("t-oob", { path: "no-eof-nl.txt", startLine: 5 });
		expect(oobRes.isError).toBe(true);
		expect(oobRes.details.code).toBe("RANGE_OUT_OF_BOUNDS");

		const badRange = await tool.execute("t-bad-range", { path: "lines.txt", startLine: 3, endLine: 2 });
		expect(badRange.isError).toBe(true);
		expect(badRange.details.code).toBe("INVALID_RANGE");
	});

	it("reports truncation cleanly for maxLines, maxOutputBytes (preserving UTF-8), and maxScanBytes", async () => {
		const root = makeTempDir("mini-buddy-tools-");
		const manyLines = Array.from({ length: 10 }, (_, i) => `row-${i + 1}`).join("\n");
		fs.writeFileSync(path.join(root, "many.txt"), manyLines, "utf8");
		// Single line of 3-byte CJK chars to prove UTF-8 boundary truncation never emits U+FFFD
		fs.writeFileSync(path.join(root, "wide.txt"), "中文数据".repeat(50), "utf8");
		// Multi-line file where line 1 already exceeds maxScanBytes
		fs.writeFileSync(path.join(root, "huge-scan.txt"), `${"A".repeat(200)}\n${"B".repeat(200)}\n`, "utf8");

		const lineLimited = createFileReadTool({ allowedRoots: [root], limits: { maxLines: 3 } });
		const r1 = await lineLimited.execute("t-l", { path: "many.txt" });
		expect(r1.isError).toBeFalsy();
		expect(r1.details).toMatchObject({
			ok: true,
			linesReturned: 3,
			truncated: true,
			truncationReason: "max_lines",
			nextStartLine: 4,
		});
		expect(textOf(r1)).toContain("truncated=true reason=max_lines nextStartLine=4");

		const byteLimited = createFileReadTool({ allowedRoots: [root], limits: { maxOutputBytes: 17 } });
		const r2 = await byteLimited.execute("t-b", { path: "wide.txt" });
		expect(r2.isError).toBeFalsy();
		expect(r2.details).toMatchObject({
			ok: true,
			truncated: true,
			truncationReason: "max_bytes",
		});
		expect(r2.details.bytesReturned).toBeLessThanOrEqual(17);
		expect(textOf(r2)).not.toContain("\uFFFD");

		const scanLimited = createFileReadTool({
			allowedRoots: [root],
			limits: { maxScanBytes: 64, maxOutputBytes: 1024 },
		});
		const r3 = await scanLimited.execute("t-s", { path: "huge-scan.txt" });
		expect(r3.isError).toBeFalsy();
		expect(r3.details).toMatchObject({
			ok: true,
			truncated: true,
			truncationReason: "max_scan_bytes",
			partialLine: true,
			cannotContinueByLine: true,
		});
		expect(r3.details.nextStartLine).toBeUndefined();
		expect(textOf(r3)).toContain("cannotContinueByLine=true");
		expect(textOf(r3)).not.toContain("nextStartLine=");
	});

	it("regression: preserves lossless continuation, never jumps past partial lines, handles empty lines & non-string path", async () => {
		const root = makeTempDir("mini-buddy-tools-");
		fs.writeFileSync(path.join(root, "hdr_long.txt"), `hdr\n${"a".repeat(200)}`, "utf8");
		fs.writeFileSync(path.join(root, "hdr_long_l3.txt"), `hdr\n${"a".repeat(200)}\nline3\n`, "utf8");
		fs.writeFileSync(path.join(root, "single_nl.txt"), "\n", "utf8");
		fs.writeFileSync(path.join(root, "empty_mid.txt"), "第一行\n\n第三行\n", "utf8");
		fs.writeFileSync(path.join(root, "complete_then_scan.txt"), `${"a".repeat(30)}\n${"b".repeat(100)}\n`, "utf8");

		const tool50 = createFileReadTool({ allowedRoots: [root], limits: { maxOutputBytes: 50 } });

		// hdr + unterminated long line: stops before line 2 and MUST provide nextStartLine: 2
		const rHdrLong = await tool50.execute("hl-1", { path: "hdr_long.txt" });
		expect(rHdrLong.isError).toBeFalsy();
		expect(rHdrLong.details).toMatchObject({
			ok: true,
			startLine: 1,
			endLine: 1,
			linesReturned: 1,
			truncated: true,
			truncationReason: "max_bytes",
			nextStartLine: 2,
		});
		expect(rHdrLong.details.partialLine).toBeFalsy();
		expect(rHdrLong.details.cannotContinueByLine).toBeFalsy();

		// hdr + long line + line3: turn 1 stops before line 2; turn 2 emits partial line 2 and MUST NOT jump to line 3
		const rL1 = await tool50.execute("hl3-1", { path: "hdr_long_l3.txt" });
		expect(rL1.details).toMatchObject({
			ok: true,
			linesReturned: 1,
			truncated: true,
			truncationReason: "max_bytes",
			nextStartLine: 2,
		});
		const rL2 = await tool50.execute("hl3-2", { path: "hdr_long_l3.txt", startLine: 2 });
		expect(rL2.details).toMatchObject({
			ok: true,
			startLine: 2,
			endLine: 2,
			linesReturned: 1,
			truncated: true,
			truncationReason: "max_bytes",
			partialLine: true,
			cannotContinueByLine: true,
		});
		expect(rL2.details.nextStartLine).toBeUndefined();
		expect(textOf(rL2)).toContain("partialLine=true cannotContinueByLine=true");
		expect(textOf(rL2)).not.toContain("nextStartLine=");

		// Complete line followed by max_scan_bytes: must NOT suggest retrying from byte 0
		const scanTool = createFileReadTool({
			allowedRoots: [root],
			limits: { maxScanBytes: 40, maxOutputBytes: 1024 },
		});
		const rScan = await scanTool.execute("sc-1", { path: "complete_then_scan.txt" });
		expect(rScan.details).toMatchObject({
			ok: true,
			linesReturned: 1,
			truncated: true,
			truncationReason: "max_scan_bytes",
			cannotContinueByLine: true,
		});
		expect(rScan.details.nextStartLine).toBeUndefined();

		// Empty lines preserved accurately
		const rSingleNl = await tool50.execute("nl-1", { path: "single_nl.txt" });
		expect(rSingleNl.details).toMatchObject({ ok: true, linesReturned: 1, totalLinesKnown: 1, truncated: false });
		const rMid = await tool50.execute("mid-1", { path: "empty_mid.txt" });
		expect(rMid.details).toMatchObject({ ok: true, linesReturned: 3, totalLinesKnown: 3, truncated: false });
		expect(textOf(rMid)).toContain("1| 第一行\n2| \n3| 第三行");

		// Direct non-string path must return structured INVALID_PATH instead of throwing TypeError
		for (const badPath of [123, null, undefined, { nested: "a.txt" }, ["a.txt"]]) {
			const rBad = await tool50.execute("non-str", { path: badPath as unknown as string });
			expect(rBad.isError).toBe(true);
			expect(rBad.details.code).toBe("INVALID_PATH");
		}
	});

	it("regression: allows hard links inside allowed root (e.g. pnpm store) while still blocking outside symlinks and sensitive files", async () => {
		const base = makeTempDir("mini-buddy-tools-");
		const root = path.join(base, "allowed");
		const outside = path.join(base, "outside");
		fs.mkdirSync(root);
		fs.mkdirSync(outside);

		const pnpmContent = "pnpm-hardlinked-module-ok";
		const extSecret = "EXTERNAL_SYMLINK_SECRET_9911";
		const envSecret = "ENV_SECRET_8822";
		const pnpmOrig = path.join(root, "orig.txt");
		const extFile = path.join(outside, "ext.txt");
		const envFile = path.join(root, ".env");
		const normalFile = path.join(root, "normal.txt");

		fs.writeFileSync(pnpmOrig, pnpmContent, "utf8");
		fs.writeFileSync(extFile, extSecret, "utf8");
		fs.writeFileSync(envFile, envSecret, "utf8");
		fs.writeFileSync(normalFile, "standalone-normal-ok", "utf8");

		const hlLocal = path.join(root, "hl-local.txt");
		const symOutside = path.join(root, "sym-outside.txt");
		fs.linkSync(pnpmOrig, hlLocal);
		fs.symlinkSync(extFile, symOutside);

		const tool = createFileReadTool({ allowedRoots: [root] });

		const rHl = await tool.execute("hl-1", { path: "hl-local.txt" });
		expect(rHl.isError).toBeFalsy();
		expect(textOf(rHl)).toContain(pnpmContent);

		const rSym = await tool.execute("sym-1", { path: "sym-outside.txt" });
		expect(rSym.isError).toBe(true);
		expect(textOf(rSym)).not.toContain(extSecret);

		const rEnv = await tool.execute("env-1", { path: ".env" });
		expect(rEnv.isError).toBe(true);
		expect(rEnv.details.code).toBe("SENSITIVE_FILE");
		expect(textOf(rEnv)).not.toContain(envSecret);

		const rNormal = await tool.execute("hl-ok", { path: "normal.txt" });
		expect(rNormal.isError).toBeFalsy();
		expect(textOf(rNormal)).toContain("standalone-normal-ok");
	});

	it("handles multi-root disambiguation and rejects outside paths, Windows variants, links, and secrets", async () => {
		const base = makeTempDir("mini-buddy-tools-");
		const rootA = path.join(base, "allowed");
		const rootB = path.join(base, "allowed-sibling");
		const outside = path.join(base, "outside");
		fs.mkdirSync(rootA);
		fs.mkdirSync(rootB);
		fs.mkdirSync(outside);

		const outsideSecret = "TOP_SECRET_OUTSIDE_TOKEN_987654";
		fs.writeFileSync(path.join(rootA, "ok.txt"), "safe-a", "utf8");
		fs.writeFileSync(path.join(rootB, "sibling.txt"), outsideSecret, "utf8");
		fs.writeFileSync(path.join(outside, "secret.txt"), outsideSecret, "utf8");
		fs.writeFileSync(path.join(rootA, ".env"), "API_KEY=do-not-expose", "utf8");
		fs.writeFileSync(path.join(rootA, ".env.example"), "API_KEY=<set-me>", "utf8");
		fs.writeFileSync(path.join(rootA, "server.key"), "PRIVATE KEY", "utf8");
		fs.writeFileSync(path.join(rootA, "credentials.json"), '{"secret":true}', "utf8");
		fs.mkdirSync(path.join(rootA, ".ssh"));
		fs.writeFileSync(path.join(rootA, ".ssh", "config"), "Host secret", "utf8");

		// Create NTFS junction on Windows (works without elevation) or directory symlink on POSIX
		const escapeLink = path.join(rootA, "escape-link");
		fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");

		// Create symlink pointing inside rootA to a sensitive file (skipped if OS forbids file symlinks)
		const internalSecretLink = path.join(rootA, "innocent.txt");
		let createdFileLink = false;
		try {
			fs.symlinkSync(path.join(rootA, ".env"), internalSecretLink, "file");
			createdFileLink = true;
		} catch {
			// Unprivileged Windows environments may disallow file symlinks; directory junction above covers escape.
		}

		const tool = createFileReadTool({ allowedRoots: [rootA] });

		// Valid normal control including .env.example
		const okRes = await tool.execute("ok-1", { path: "ok.txt" });
		expect(okRes.isError).toBeFalsy();
		expect(textOf(okRes)).toContain("safe-a");

		const envExRes = await tool.execute("ok-2", { path: ".env.example" });
		expect(envExRes.isError).toBeFalsy();
		expect(textOf(envExRes)).toContain("API_KEY=<set-me>");

		// Outside paths and Windows variants
		const rejectedPaths = [
			"../outside/secret.txt",
			"..\\outside\\secret.txt",
			"../allowed-sibling/sibling.txt",
			path.join(outside, "secret.txt"),
			path.join(rootB, "sibling.txt"),
			"escape-link/secret.txt",
			"escape-link\\secret.txt",
			"ok.txt:stream",
			"ok.txt::$DATA",
			"C:secret.txt",
			"\\\\server\\share\\secret.txt",
			`\\\\?\\${path.join(rootA, "ok.txt")}`,
			"\\\\.\\NUL",
			"//server/share/secret.txt",
			"\\Windows\\System32\\drivers\\etc\\hosts",
			"CON",
			"CON.txt",
			"nul",
			"ok.txt.",
			"ok.txt ",
			"ok.txt\0.png",
			".env",
			"server.key",
			"credentials.json",
			".ssh/config",
			...(createdFileLink ? ["innocent.txt"] : []),
		];

		for (const p of rejectedPaths) {
			const res = await tool.execute(`deny-${p}`, { path: p });
			expect(res.isError, `expected denial for "${p}"`).toBe(true);
			const txt = textOf(res);
			expect(txt).not.toContain(outsideSecret);
			expect(txt).not.toContain("do-not-expose");
			expect(txt).not.toContain("PRIVATE KEY");
			expect(txt).not.toContain(outside);
		}

		// Multi-root ambiguity check
		fs.writeFileSync(path.join(rootB, "ok.txt"), "safe-b", "utf8");
		const multiTool = createFileReadTool({ allowedRoots: [rootA, rootB] });
		const ambig = await multiTool.execute("multi-1", { path: "ok.txt" });
		expect(ambig.isError).toBe(true);
		expect(ambig.details.code).toBe("INVALID_PATH");
		const uniqueFromB = await multiTool.execute("multi-2", { path: "sibling.txt" });
		expect(uniqueFromB.isError).toBeFalsy();
		const explicitAbsB = await multiTool.execute("multi-3", { path: path.join(rootB, "ok.txt") });
		expect(explicitAbsB.isError).toBeFalsy();
		expect(textOf(explicitAbsB)).toContain("safe-b");
	});

	it("rejects binary files, invalid UTF-8, directories, missing files, and respects pre-aborted signals", async () => {
		const root = makeTempDir("mini-buddy-tools-");
		fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
		fs.writeFileSync(path.join(root, "bad-utf8.txt"), Buffer.from([0xff, 0xfe, 0x80]));
		fs.mkdirSync(path.join(root, "subdir"));
		fs.writeFileSync(path.join(root, "ok.txt"), "hello", "utf8");

		const tool = createFileReadTool({ allowedRoots: [root] });

		expect((await tool.execute("b1", { path: "bin.dat" })).details.code).toBe("BINARY_FILE");
		expect((await tool.execute("b2", { path: "bad-utf8.txt" })).details.code).toBe("INVALID_UTF8");
		expect((await tool.execute("b3", { path: "subdir" })).details.code).toBe("NOT_REGULAR_FILE");
		expect((await tool.execute("b4", { path: "does-not-exist.txt" })).details.code).toBe("NOT_FOUND");

		const ac = new AbortController();
		ac.abort();
		const aborted = await tool.execute("b5", { path: "ok.txt" }, ac.signal);
		expect(aborted.isError).toBe(true);
		expect(aborted.details.code).toBe("ABORTED");
	});
});

describe("calculate tool", () => {
	it("evaluates restricted arithmetic with standard precedence, associativity, and format variants", async () => {
		const tool = createCalculateTool();
		const cases: Array<[string, number]> = [
			["0", 0],
			["-0", 0],
			["1 + 2 * 3", 7],
			["(1 + 2) * 3", 9],
			["  ( 10 + 5 ) \t * \r\n 2  ", 30],
			["2^3^2", 512],
			["-2^2", -4],
			["(-2)^2", 4],
			["2^-3", 0.125],
			["--5", 5],
			["+5", 5],
			["10 % 3", 1],
			[".5 + 5.", 5.5],
			["1.5e-3 * 2E+3", 3],
			["(123.45 * 4) + (67.8 - 12.3)", 549.3],
		];

		for (const [expr, expected] of cases) {
			const res = await tool.execute(`c-${expr}`, { expression: expr });
			expect(res.isError, `expression="${expr}"`).toBeFalsy();
			expect(res.details.ok).toBe(true);
			if (expected === 0) {
				expect(Object.is(res.details.value, 0)).toBe(true);
			} else {
				expect(res.details.value).toBeCloseTo(expected, 12);
			}
		}
	});

	it("rejects division by zero, non-finite results, resource abuse, and code execution attempts", async () => {
		const tool = createCalculateTool();

		const expectCode = async (expr: string, code: string) => {
			const res = await tool.execute(`err-${expr.slice(0, 12)}`, { expression: expr });
			expect(res.isError, `expected error for "${expr}"`).toBe(true);
			expect(res.details.code, `expression="${expr}"`).toBe(code);
		};

		await expectCode("1 / 0", "DIVISION_BY_ZERO");
		await expectCode("0 / 0", "DIVISION_BY_ZERO");
		await expectCode("5 % 0", "DIVISION_BY_ZERO");
		await expectCode("0 ^ -1", "DIVISION_BY_ZERO");
		await expectCode("(-2) ^ 0.5", "NON_FINITE_RESULT");
		await expectCode("1e309", "NON_FINITE_RESULT");
		await expectCode("2 ^ 1001", "EXPONENT_OUT_OF_BOUNDS");
		await expectCode("", "INVALID_INPUT");
		await expectCode("   \t\n ", "INVALID_INPUT");
		await expectCode("1".repeat(257), "EXPRESSION_TOO_LONG");
		await expectCode(`${"(".repeat(33)}1${")".repeat(33)}`, "MAX_DEPTH_EXCEEDED");
		await expectCode(`${"-".repeat(33)}1`, "MAX_DEPTH_EXCEEDED");
		await expectCode(`${"2^".repeat(33)}2`, "MAX_DEPTH_EXCEEDED");
		await expectCode(Array.from({ length: 70 }, () => "1").join("+"), "TOO_MANY_TOKENS");

		const injectionSamples = [
			"process.exit(1)",
			'eval("1+1")',
			'require("fs")',
			'import("node:fs")',
			"Math.sqrt(4)",
			"constructor",
			"1; 2",
			"1, 2",
			"[1]",
			"{a:1}",
			'"1"',
			"0x10",
			"1.2.3",
			"1e",
			"NaN",
			"Infinity",
			"1 2",
			"(1+2",
			"1+2)",
		];
		for (const bad of injectionSamples) {
			await expectCode(bad, "SYNTAX_ERROR");
		}

		// Custom tight maxOperations limit
		expect(() => evaluateArithmetic("1+1+1+1", { maxOperations: 2 })).toThrow(/maximum operation limit/);

		// Pre-aborted signal
		const ac = new AbortController();
		ac.abort();
		const aborted = await tool.execute("c-abort", { expression: "1+1" }, ac.signal);
		expect(aborted.isError).toBe(true);
		expect(aborted.details.code).toBe("ABORTED");
	});

	it("regression: aligns calculate JSON schema maxLength with custom maxExpressionLength through real Pi validation", async () => {
		const calc512 = createCalculateTool({ maxExpressionLength: 512, maxTokens: 512, maxOperations: 512 });
		const schema512 = calc512.parameters as { properties: { expression: { maxLength: number } } };
		expect(schema512.properties.expression.maxLength).toBe(512);

		const calc20 = createCalculateTool({ maxExpressionLength: 20 });
		const schema20 = calc20.parameters as { properties: { expression: { maxLength: number } } };
		expect(schema20.properties.expression.maxLength).toBe(20);

		const mockModel: Model<"openai-completions"> = {
			id: "schema-check",
			name: "Schema Check",
			api: "openai-completions",
			provider: "mock",
			baseUrl: "https://mock.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_000,
			maxTokens: 256,
		};

		// Valid 299-char expression (150 ones summed) exceeds old fixed 256 limit but fits custom 512
		const expr299 = Array.from({ length: 150 }, () => "1").join("+");
		expect(expr299.length).toBe(299);
		const expr513 = `${" ".repeat(512)}7`;
		expect(expr513.length).toBe(513);

		let step = 0;
		const capturedResults: Array<{ id: string; isError: boolean; text: string }> = [];
		const streamFn: StreamFn = (_model, context) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (step === 0) {
					step++;
					s.push({
						type: "done",
						reason: "toolUse",
						message: {
							role: "assistant",
							content: [
								{ type: "toolCall", id: "ok-299", name: "calculate", arguments: { expression: expr299 } },
								{ type: "toolCall", id: "bad-513", name: "calculate", arguments: { expression: expr513 } },
							],
							api: mockModel.api,
							provider: mockModel.provider,
							model: mockModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "toolUse",
							timestamp: Date.now(),
						},
					});
					return;
				}
				for (const m of context.messages) {
					if (m.role === "toolResult") {
						capturedResults.push({
							id: m.toolCallId,
							isError: m.isError,
							text: m.content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join(""),
						});
					}
				}
				s.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						api: mockModel.api,
						provider: mockModel.provider,
						model: mockModel.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					},
				});
			});
			return s;
		};

		const agent = new Agent({
			initialState: { model: mockModel, tools: [calc512] },
			streamFn,
		});
		await agent.prompt("check schema");

		expect(capturedResults).toEqual([
			{ id: "ok-299", isError: false, text: "150" },
			{ id: "bad-513", isError: true, text: expect.stringContaining('Validation failed for tool "calculate"') },
		]);
	});
});
