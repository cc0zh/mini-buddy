import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSafeGlobMatcher, createGlobTool, createGrepTool, validateSafeRegex } from "../src/tools/index.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("glob & grep safe matchers", () => {
	it("matches common glob patterns without regex backtracking", () => {
		const md = buildSafeGlobMatcher("*.md");
		expect(md.ok).toBe(true);
		if (md.ok) {
			expect(md.matcher.match("README.md")).toBe(true);
			expect(md.matcher.match("nested/dir/notes.md")).toBe(true);
			expect(md.matcher.match("nested/dir/notes.txt")).toBe(false);
		}

		const brace = buildSafeGlobMatcher("docs/**/*.{pdf,docx}");
		expect(brace.ok).toBe(true);
		if (brace.ok) {
			expect(brace.matcher.match("docs/a.pdf")).toBe(true);
			expect(brace.matcher.match("docs/2026/报告 终稿.docx")).toBe(true);
			expect(brace.matcher.match("docs/a.txt")).toBe(false);
			expect(brace.matcher.match("other/a.pdf")).toBe(false);
		}

		const cls = buildSafeGlobMatcher("part-[1-3].txt");
		expect(cls.ok).toBe(true);
		if (cls.ok) {
			expect(cls.matcher.match("part-2.txt")).toBe(true);
			expect(cls.matcher.match("part-9.txt")).toBe(false);
		}

		expect(buildSafeGlobMatcher("../secret.txt").ok).toBe(false);
		expect(buildSafeGlobMatcher("a{1,2}{3,4}{5,6}{7,8}{9,0}").ok).toBe(false);
	});

	it("rejects ReDoS-prone regex patterns and accepts safe ones", () => {
		expect(validateSafeRegex("(a+)+$", false).ok).toBe(false);
		expect(validateSafeRegex("(a|aa)+", false).ok).toBe(false);
		expect(validateSafeRegex("a++", false).ok).toBe(false);
		expect(validateSafeRegex("(foo)\\1", false).ok).toBe(false);
		expect(validateSafeRegex("(?=abc)def", false).ok).toBe(false);
		expect(validateSafeRegex("a".repeat(250), false).ok).toBe(false);

		const safe = validateSafeRegex("TODO:\\s+[A-Z]+-\\d+", true);
		expect(safe.ok).toBe(true);
		if (safe.ok) {
			expect(safe.regex.test("todo: TASK-42")).toBe(true);
		}
	});
});

describe("glob tool", () => {
	it("finds nested Chinese/space paths, hides sensitive files, disambiguates multi-roots, and handles empty/limit", async () => {
		const rootA = makeTempDir("mb-glob-a-");
		const rootB = makeTempDir("mb-glob-b-");
		const outside = makeTempDir("mb-glob-out-");
		fs.writeFileSync(path.join(outside, "outside.md"), "secret outside");

		fs.mkdirSync(path.join(rootA, "子目录 带空格"), { recursive: true });
		fs.mkdirSync(path.join(rootA, ".git"), { recursive: true });
		fs.writeFileSync(path.join(rootA, "shared.md"), "a");
		fs.writeFileSync(path.join(rootA, "子目录 带空格", "会议纪要 2026.md"), "hello");
		fs.writeFileSync(path.join(rootA, ".env"), "API_KEY=should_hide");
		fs.writeFileSync(path.join(rootA, ".git", "config"), "hidden");
		fs.writeFileSync(path.join(rootA, "private.pem"), "hidden");

		fs.writeFileSync(path.join(rootB, "shared.md"), "b");
		fs.writeFileSync(path.join(rootB, "notes.txt"), "text");

		// Symlink escaping allowed root must never be returned.
		try {
			fs.symlinkSync(outside, path.join(rootA, "escape-link"), process.platform === "win32" ? "junction" : "dir");
		} catch {
			// Skip symlink assertion only if OS denies symlink creation.
		}

		const glob = createGlobTool({ readRoots: [rootA], writeRoots: [rootB] });

		const mdRes = await glob.execute("c1", { pattern: "*.md" });
		expect(mdRes.isError).toBeFalsy();
		expect(mdRes.details.ok).toBe(true);
		const paths = (mdRes.details.entries ?? []).map((e) => e.path);
		expect(paths).toContain("shared.md");
		expect(paths).toContain("子目录 带空格/会议纪要 2026.md");
		expect(paths.some((p) => p.includes("outside"))).toBe(false);
		expect(paths.some((p) => p.includes(".env") || p.includes(".pem"))).toBe(false);

		const sharedEntries = (mdRes.details.entries ?? []).filter((e) => e.path === "shared.md");
		expect(sharedEntries).toHaveLength(2);
		expect(sharedEntries.every((e) => typeof e.disambiguatePath === "string")).toBe(true);
		expect(sharedEntries.map((e) => e.access).sort()).toEqual(["read-only", "read-write"]);

		// Empty result
		const emptyRes = await glob.execute("c2", { pattern: "*.xyz" });
		expect(emptyRes.details.ok).toBe(true);
		expect(emptyRes.details.totalMatchedReturned).toBe(0);
		expect(emptyRes.content[0]).toMatchObject({ type: "text" });
		expect((emptyRes.content[0] as { text: string }).text).toContain("(no matches)");

		// Truncation limit
		const limRes = await glob.execute("c3", { pattern: "**/*", maxResults: 1 });
		expect(limRes.details.truncated).toBe(true);
		expect(limRes.details.truncationReason).toBe("max_results");
		expect(limRes.details.totalMatchedReturned).toBe(1);

		// Outside path denied
		const denyRes = await glob.execute("c4", { pattern: "*.md", path: outside });
		expect(denyRes.isError).toBe(true);
		expect(denyRes.details.code).toBe("OUTSIDE_ALLOWED_ROOT");

		// Abort honored
		const ac = new AbortController();
		ac.abort();
		const abortRes = await glob.execute("c5", { pattern: "*.md" }, ac.signal);
		expect(abortRes.isError).toBe(true);
		expect(abortRes.details.code).toBe("ABORTED");
	});
});

describe("grep tool", () => {
	it("searches literal and safe regex with context lines, skips binary/sensitive/hardlinks/oversized", async () => {
		const root = makeTempDir("mb-grep-");
		const outside = makeTempDir("mb-grep-out-");
		fs.mkdirSync(path.join(root, "资料 目录"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "资料 目录", "计划 书.md"),
			[
				"# 项目计划",
				"第一行背景说明",
				"关键指标 TARGET-100 已确认",
				"中间行一",
				"中间行二",
				"中间行三",
				"中间行四",
				"后续跟踪 target-200 待确认",
				"结尾行",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(root, "binary.bin"),
			Buffer.from([0x61, 0x00, 0x62, 0x54, 0x41, 0x52, 0x47, 0x45, 0x54]),
		);
		fs.writeFileSync(path.join(root, "invalid-utf8.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
		fs.writeFileSync(path.join(root, ".env"), "TARGET-SECRET=123456");
		const largePath = path.join(root, "big.txt");
		fs.writeFileSync(largePath, `TARGET-BIG\n${"x".repeat(4096)}`);

		// Outside symlink escape test (must be skipped)
		const outsideTarget = path.join(outside, "secret-sym.txt");
		fs.writeFileSync(outsideTarget, "TARGET-OUTSIDE-SYMLINK");
		try {
			fs.symlinkSync(outsideTarget, path.join(root, "symlink-outside.txt"));
		} catch {
			// ignore
		}

		const grep = createGrepTool({
			readRoots: [root],
			maxFileBytes: 1024,
			useRipgrep: false,
		});

		const litRes = await grep.execute("g1", {
			pattern: "TARGET-",
			contextLines: 1,
			ignoreCase: true,
		});
		expect(litRes.isError).toBeFalsy();
		expect(litRes.details.ok).toBe(true);
		expect(litRes.details.matchesReturned).toBe(2);
		expect(litRes.details.skippedBinary).toBe(1);
		expect(litRes.details.skippedInvalidUtf8).toBe(1);
		expect(litRes.details.skippedTooLarge).toBe(1);
		const text = (litRes.content[0] as { text: string }).text;
		expect(text).toContain("3: 关键指标 TARGET-100 已确认");
		expect(text).toContain("8: 后续跟踪 target-200 待确认");
		expect(text).toContain("\n--\n");
		expect(text).not.toContain("TARGET-SECRET");
		expect(text).not.toContain("TARGET-OUTSIDE-SYMLINK");

		const reRes = await grep.execute("g2", {
			pattern: "TARGET-\\d+",
			regex: true,
			glob: "*.md",
		});
		expect(reRes.details.matchesReturned).toBe(1);

		const badRe = await grep.execute("g3", { pattern: "(a+)+", regex: true });
		expect(badRe.isError).toBe(true);
		expect(badRe.details.code).toBe("INVALID_PATTERN");

		const emptyRes = await grep.execute("g4", { pattern: "NON_EXISTENT_XYZ" });
		expect(emptyRes.details.matchesReturned).toBe(0);
		expect(emptyRes.details.scanComplete).toBe(false);
		expect((emptyRes.content[0] as { text: string }).text).toContain("scan incomplete");
	});

	it("handles multi-root disambiguation, maxMatches, maxMatchesPerFile, and cancellation", async () => {
		const rootA = makeTempDir("mb-grep-a-");
		const rootB = makeTempDir("mb-grep-b-");
		fs.writeFileSync(path.join(rootA, "doc.txt"), "hit 1\nhit 2\nhit 3\n");
		fs.writeFileSync(path.join(rootB, "doc.txt"), "hit A\nhit B\n");

		const grep = createGrepTool({ readRoots: [rootA, rootB] });
		const res = await grep.execute("g1", { pattern: "hit", maxMatchesPerFile: 1 });
		expect(res.details.matchesReturned).toBe(2);
		expect(res.details.results?.every((r) => typeof r.disambiguatePath === "string")).toBe(true);
		expect(res.details.results?.every((r) => r.fileMatchesTruncated === true)).toBe(true);

		const capRes = await grep.execute("g2", { pattern: "hit", maxMatches: 2 });
		expect(capRes.details.matchesReturned).toBe(2);
		expect(capRes.details.truncated).toBe(true);
		expect(capRes.details.truncationReason).toBe("max_matches");

		const ac = new AbortController();
		ac.abort();
		const ab = await grep.execute("g3", { pattern: "hit" }, ac.signal);
		expect(ab.isError).toBe(true);
		expect(ab.details.code).toBe("ABORTED");
	});

	it("reports depth limits, long lines, maxMatchesPerFile, and first-block maxOutputBytes truthfully", async () => {
		const root = makeTempDir("mb-search-truth-");
		// Build nested directory > 20 levels (22 levels deep)
		let cur = root;
		for (let i = 1; i <= 22; i++) {
			cur = path.join(cur, `d${i}`);
		}
		fs.mkdirSync(cur, { recursive: true });
		fs.writeFileSync(path.join(cur, "deep.txt"), "DEEP-NEEDLE-XYZ\n");

		const glob = createGlobTool({ readRoots: [root] });
		const gDeep = await glob.execute("gd", { pattern: "deep.txt" });
		expect(gDeep.details.entries).toEqual([]);
		expect(gDeep.details.skippedDepthLimit).toBeGreaterThan(0);
		expect(gDeep.details.truncated).toBe(true);
		expect(gDeep.details.truncationReason).toBe("max_depth");
		expect(gDeep.details.scanComplete).toBe(false);
		expect((gDeep.content[0] as { text: string }).text).toContain("scan incomplete");

		const grep = createGrepTool({ readRoots: [root] });
		const rDeep = await grep.execute("rd", { pattern: "DEEP-NEEDLE-XYZ" });
		expect(rDeep.details.matchesReturned).toBe(0);
		expect(rDeep.details.skippedDepthLimit).toBeGreaterThan(0);
		expect(rDeep.details.truncated).toBe(true);
		expect(rDeep.details.truncationReason).toBe("max_depth");
		expect(rDeep.details.scanComplete).toBe(false);
		expect((rDeep.content[0] as { text: string }).text).toContain("scan incomplete");

		// Long line > 8192 chars with match at column 9000
		const longRoot = makeTempDir("mb-search-long-");
		fs.writeFileSync(path.join(longRoot, "wide.txt"), `${"a".repeat(9_000)}COL9000_NEEDLE\n`);
		const grepLong = createGrepTool({ readRoots: [longRoot], maxRegexLineChars: 4_096 });
		const litLong = await grepLong.execute("ll", { pattern: "COL9000_NEEDLE" });
		expect(litLong.details.matchesReturned).toBe(1);
		expect(litLong.details.scanComplete).toBe(true);
		expect(litLong.details.truncated).toBe(false);

		const reLong = await grepLong.execute("rl", { pattern: "COL9000_NEEDLE", regex: true });
		expect(reLong.details.matchesReturned).toBe(0);
		expect(reLong.details.skippedLongLines).toBe(1);
		expect(reLong.details.truncated).toBe(true);
		expect(reLong.details.truncationReason).toBe("max_line_length");
		expect(reLong.details.scanComplete).toBe(false);

		// Reliable empty result when everything was scanned
		const cleanEmpty = await grepLong.execute("ce", { pattern: "ABSENT_LITERAL" });
		expect(cleanEmpty.details.matchesReturned).toBe(0);
		expect(cleanEmpty.details.truncated).toBe(false);
		expect(cleanEmpty.details.scanComplete).toBe(true);
		expect((cleanEmpty.content[0] as { text: string }).text).toContain("(no matches)");

		// maxMatchesPerFile=1 must set global truncated=true and truncationReason="max_matches_per_file"
		fs.writeFileSync(path.join(longRoot, "multi.txt"), "M\nM\nM\n");
		const perFile = await grepLong.execute("pf", { pattern: "M", maxMatchesPerFile: 1, glob: "multi.txt" });
		expect(perFile.details.matchesReturned).toBe(1);
		expect(perFile.details.truncated).toBe(true);
		expect(perFile.details.truncationReason).toBe("max_matches_per_file");
		expect(perFile.details.scanComplete).toBe(false);

		// First block exceeding maxOutputBytes=40 keeps text, filesMatched, matchesReturned consistent
		const tinyGrep = createGrepTool({ readRoots: [longRoot], maxOutputBytes: 40 });
		const tinyOut = await tinyGrep.execute("to", { pattern: "M", glob: "multi.txt" });
		expect(tinyOut.details.filesMatched).toBe(0);
		expect(tinyOut.details.matchesReturned).toBe(0);
		expect(tinyOut.details.results).toEqual([]);
		expect(tinyOut.details.omittedMatches).toBe(3);
		expect(tinyOut.details.truncated).toBe(true);
		expect(tinyOut.details.truncationReason).toBe("max_output_bytes");
		expect((tinyOut.content[0] as { text: string }).text).toContain("output omitted");
	});
});
