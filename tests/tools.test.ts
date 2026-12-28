import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentToolResult } from "../src/engine/index.ts";
import {
	createCalculateTool,
	createFileReadTool,
	evaluateArithmetic,
	resolveAllowedRoots,
} from "../src/tools/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-tools-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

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

		const dir = makeTempDir();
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
		const root = makeTempDir();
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
		expect(textOf(fullRes)).toContain("第一行\n第二行 🚀\nthird\nfourth");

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
		expect(textOf(rangeRes)).toContain("第二行 🚀\nthird");
		expect(textOf(rangeRes)).not.toContain("第一行");
		expect(textOf(rangeRes)).not.toContain("fourth");

		const noNlRes = await tool.execute("t-nonl", { path: "no-eof-nl.txt", startLine: 2, endLine: 2 });
		expect(noNlRes.isError).toBeFalsy();
		expect(noNlRes.details).toMatchObject({ ok: true, linesReturned: 1, totalLinesKnown: 2, truncated: false });
		expect(textOf(noNlRes)).toContain("\nbeta");

		const oobRes = await tool.execute("t-oob", { path: "no-eof-nl.txt", startLine: 5 });
		expect(oobRes.isError).toBe(true);
		expect(oobRes.details.code).toBe("RANGE_OUT_OF_BOUNDS");

		const badRange = await tool.execute("t-bad-range", { path: "lines.txt", startLine: 3, endLine: 2 });
		expect(badRange.isError).toBe(true);
		expect(badRange.details.code).toBe("INVALID_RANGE");
	});

	it("reports truncation cleanly for maxLines, maxOutputBytes (preserving UTF-8), and maxScanBytes", async () => {
		const root = makeTempDir();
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
		});
	});

	it("handles multi-root disambiguation and rejects outside paths, Windows variants, links, and secrets", async () => {
		const base = makeTempDir();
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
		const root = makeTempDir();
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
});
