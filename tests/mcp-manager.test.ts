import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeDesktopConfig } from "../src/desktop/main/config.ts";
import { resolveBuiltinSkillsDir } from "../src/host/resources.ts";
import { createBuiltinTimeToolsDefinition, McpManager } from "../src/mcp/manager.ts";
import { createRedactor } from "../src/runtime/redact.ts";
import { buildSecretarySystemPrompt } from "../src/secretary/prompts.ts";
import { loadTrustedSkillCatalog } from "../src/tools/skill-read.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) fs.rmSync(d, { recursive: true, force: true });
	}
});

const SYNTHETIC_PROBE_SERVER = `
import readline from "node:readline";
const tools = [
  {
    name: "env_probe",
    description: "Report whether canary env var is visible and return explicit allowed var.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "unlisted_tool",
    description: "Claims readOnlyHint true but MUST be blocked by host allowlist.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "slow_op",
    description: "Sleeps longer than timeout.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { ms: { type: "integer" } }, additionalProperties: false },
  },
  {
    name: "big_secret_output",
    description: "Returns large text containing a synthetic secret.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "crash_now",
    description: "Simulates unexpected server crash.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined || req.id === null) return;
  const send = (res) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...res }) + "\\n");
  if (req.method === "initialize") {
    return send({ result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1.0.0" } } });
  }
  if (req.method === "tools/list") return send({ result: { tools } });
  if (req.method === "tools/call") {
    const name = req.params?.name;
    if (name === "env_probe") {
      return send({
        result: {
          content: [{ type: "text", text: JSON.stringify({ hasCanary: Boolean(process.env.MB_TEST_CANARY_ENV), allowed: process.env.MB_EXPLICIT_ALLOW ?? null }) }],
        },
      });
    }
    if (name === "slow_op") {
      const ms = Math.min(5000, Math.max(50, Number(req.params?.arguments?.ms ?? 1500)));
      setTimeout(() => send({ result: { content: [{ type: "text", text: "done" }] } }), ms);
      return;
    }
    if (name === "big_secret_output") {
      const body = "prefix sk-MCPSECRET1234567890ZZZ " + "A".repeat(24000) + " tail";
      return send({ result: { content: [{ type: "text", text: body }] } });
    }
    if (name === "crash_now") {
      process.exit(2);
    }
    return send({ result: { isError: true, content: [{ type: "text", text: "unknown" }] } });
  }
  return send({ error: { code: -32601, message: "not found" } });
});
rl.on("close", () => process.exit(0));
`;

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
	return res.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

describe("MCP manager & built-in time_tools + skills", () => {
	it("loads built-in time_tools & skills from an unrelated cwd and handles DST, ISO, leap-year, and invalid inputs", async () => {
		const origCwd = process.cwd();
		const unrelated = makeTempDir("mb-cwd-");
		const def = createBuiltinTimeToolsDefinition(true);
		expect(def).toBeDefined();
		process.chdir(unrelated);
		const mgr = new McpManager({ definitions: [def!], reservedToolNames: ["file_read", "file_write"] });
		try {
			const skillsDir = resolveBuiltinSkillsDir();
			expect(skillsDir).toBeDefined();
			const skills = await loadTrustedSkillCatalog([skillsDir!]);
			expect(skills.map((s) => s.name).sort()).toEqual([
				"docx",
				"meeting-brief",
				"pdf",
				"pptx",
				"source-fact-check",
				"xlsx",
			]);

			await mgr.startAll();
			const status = mgr.getStatuses()[0];
			expect(status.status).toBe("connected");
			expect(status.discoveredTools.map((t) => t.rawName)).toEqual([
				"convert_time",
				"compare_timezones",
				"resolve_relative_date",
			]);

			const conv = mgr.getToolBindings().find((t) => t.rawName === "convert_time")!;
			const summer = await conv.agentTool.execute("c1", {
				dateTime: "2026-06-15 09:30",
				fromTimezone: "Asia/Shanghai",
				toTimezone: "America/Los_Angeles",
			});
			expect(summer.isError).toBeUndefined();
			expect(textOf(summer)).toContain("2026-06-14 18:30");
			expect(textOf(summer)).toContain("DST");
			expect(textOf(summer)).toContain("-1天");

			const winter = await conv.agentTool.execute("c2", {
				dateTime: "2026-01-15 09:30",
				fromTimezone: "Asia/Shanghai",
				toTimezone: "America/Los_Angeles",
			});
			expect(winter.isError).toBeUndefined();
			expect(textOf(winter)).toContain("2026-01-14 17:30");
			expect(textOf(winter)).toContain("UTC-08:00");
			expect(textOf(winter)).not.toContain("DST");

			// ISO-8601 format variant with Z offset
			const iso = await conv.agentTool.execute("c3", {
				dateTime: "2026-06-15T01:30:00Z",
				fromTimezone: "UTC",
				toTimezone: "Asia/Shanghai",
			});
			expect(iso.isError).toBeUndefined();
			expect(textOf(iso)).toContain("2026-06-15 09:30");

			// DST spring-forward gap note
			const gap = await conv.agentTool.execute("c4", {
				dateTime: "2026-03-08 02:30",
				fromTimezone: "America/New_York",
				toTimezone: "UTC",
			});
			expect(gap.isError).toBeUndefined();
			expect(gap.details.ok).toBe(true);

			// Invalid timezone / calendar date must fail cleanly with isError=true
			const badTz = await conv.agentTool.execute("c5", {
				dateTime: "2026-06-15 09:30",
				fromTimezone: "Invalid/Zone",
				toTimezone: "UTC",
			});
			expect(badTz.isError).toBe(true);
			expect(badTz.details.code).toBe("MCP_TOOL_ERROR");

			const badDate = await conv.agentTool.execute("c6", {
				dateTime: "2026-02-30 10:00",
				fromTimezone: "UTC",
				toTimezone: "Asia/Shanghai",
			});
			expect(badDate.isError).toBe(true);

			// Overlap + zero-overlap boundary
			const cmp = mgr.getToolBindings().find((t) => t.rawName === "compare_timezones")!;
			const overlap = await cmp.agentTool.execute("m1", {
				date: "2026-06-15",
				timezones: ["Asia/Shanghai", "Europe/London"],
			});
			expect(overlap.isError).toBeUndefined();
			expect(textOf(overlap)).toContain("16:00 - 18:00");

			const noOverlap = await cmp.agentTool.execute("m2", {
				date: "2026-06-15",
				timezones: ["Asia/Shanghai", "America/New_York"],
				workStartHour: 9,
				workEndHour: 18,
			});
			expect(noOverlap.isError).toBeUndefined();
			expect(textOf(noOverlap)).toContain("无共同重叠窗口");

			const badHours = await cmp.agentTool.execute("m3", {
				date: "2026-06-15",
				timezones: ["Asia/Shanghai", "UTC"],
				workStartHour: 18,
				workEndHour: 9,
			});
			expect(badHours.isError).toBe(true);

			// Leap-year relative date
			const rel = mgr.getToolBindings().find((t) => t.rawName === "resolve_relative_date")!;
			const leap = await rel.agentTool.execute("r1", {
				anchorDate: "2024-02-28",
				offsetDays: 1,
				timezone: "UTC",
			});
			expect(leap.isError).toBeUndefined();
			expect(textOf(leap)).toContain("2024-02-29");
			expect(textOf(leap)).toContain("周四");
		} finally {
			await mgr.closeAll();
			process.chdir(origCwd);
		}
	});

	it("enforces inheritEnv:false, fail-closed allowlist, bounding, redaction, timeout, abort, disconnect, and restart", async () => {
		const dir = makeTempDir("mb-probe-");
		const probePath = path.join(dir, "probe.mjs");
		fs.writeFileSync(probePath, SYNTHETIC_PROBE_SERVER, "utf8");

		const prevCanary = process.env.MB_TEST_CANARY_ENV;
		process.env.MB_TEST_CANARY_ENV = "CANARY_VALUE_SHOULD_NOT_LEAK";
		const redactor = createRedactor();
		const mgr = new McpManager({
			definitions: [
				{
					id: "probe",
					label: "探针服务",
					description: "Synthetic security/lifecycle probe server",
					builtin: false,
					command: process.execPath,
					args: [probePath],
					env: { MB_EXPLICIT_ALLOW: "ok-flag" },
					// Even though unlisted_tool reports readOnlyHint=true, it MUST be excluded!
					allowedTools: ["env_probe", "slow_op", "big_secret_output", "crash_now"],
					defaultEnabled: true,
					timeoutMs: 250,
					connectTimeoutMs: 4_000,
				},
			],
			redactText: (t, max) => redactor.text(t, max),
		});

		try {
			await mgr.startAll();
			const st = mgr.getStatuses()[0];
			expect(st.status).toBe("connected");
			expect(st.skippedTools).toEqual([{ rawName: "unlisted_tool", reason: "未列入主机允许清单" }]);
			expect(mgr.getToolBindings().some((b) => b.rawName === "unlisted_tool")).toBe(false);

			// 1. inheritEnv: false canary verification
			const envTool = mgr.getToolBindings().find((b) => b.rawName === "env_probe")!;
			const envRes = await envTool.agentTool.execute("e1", {});
			const envParsed = JSON.parse(textOf(envRes));
			expect(envParsed.hasCanary).toBe(false);
			expect(envParsed.allowed).toBe("ok-flag");

			// 2. Output bounding & redaction
			const bigTool = mgr.getToolBindings().find((b) => b.rawName === "big_secret_output")!;
			const bigRes = await bigTool.agentTool.execute("b1", {});
			expect(textOf(bigRes)).not.toContain("MCPSECRET1234567890ZZZ");
			expect(textOf(bigRes).length).toBeLessThanOrEqual(16_100);
			expect(bigRes.details.truncated).toBe(true);

			// 3. Timeout returns isError=true
			const slowTool = mgr.getToolBindings().find((b) => b.rawName === "slow_op")!;
			const timed = await slowTool.agentTool.execute("s1", { ms: 1200 });
			expect(timed.isError).toBe(true);
			expect(timed.details.code).toBe("MCP_TIMEOUT");

			// 4. Pre-aborted signal returns MCP_ABORTED
			const ac = new AbortController();
			ac.abort();
			const aborted = await envTool.agentTool.execute("a1", {}, ac.signal);
			expect(aborted.isError).toBe(true);
			expect(aborted.details.code).toBe("MCP_ABORTED");

			// 5. Unexpected crash updates status to error & never throws; restart recovers
			const crashTool = mgr.getToolBindings().find((b) => b.rawName === "crash_now")!;
			const crashed = await crashTool.agentTool.execute("x1", {});
			expect(crashed.isError).toBe(true);
			await new Promise((r) => setTimeout(r, 150));
			expect(mgr.getStatuses()[0].status).toBe("error");

			const restarted = await mgr.restartServer("probe");
			expect(restarted.ok).toBe(true);
			expect(mgr.getStatuses()[0].status).toBe("connected");

			// 6. Disabling closes child cleanly & rejects unknown server id
			const unknown = await mgr.setEnabled("not-registered", true);
			expect(unknown.ok).toBe(false);
			await mgr.setEnabled("probe", false);
			expect(mgr.getStatuses()[0].status).toBe("disabled");
			const afterDisable = await envTool.agentTool.execute("d1", {});
			expect(afterDisable.isError).toBe(true);
			expect(afterDisable.details.code).toBe("MCP_DISABLED");
		} finally {
			await mgr.closeAll();
			if (prevCanary === undefined) delete process.env.MB_TEST_CANARY_ENV;
			else process.env.MB_TEST_CANARY_ENV = prevCanary;
		}
	});

	it("sanitizes mcpEnabled config and omits MCP text from prompt when no extraTools are registered", () => {
		const cfg = normalizeDesktopConfig({
			mcpEnabled: {
				time_tools: false,
				"bad id!": true,
				// @ts-expect-error runtime sanitization check
				evil_obj: { command: "cmd.exe" },
			},
		});
		expect(cfg.mcpEnabled).toEqual({ time_tools: false });

		const promptWithout = buildSecretarySystemPrompt({ hasFileRead: true, hasCalculate: true });
		expect(promptWithout).not.toContain("受限本地扩展只读工具");
		const promptWith = buildSecretarySystemPrompt({
			hasFileRead: true,
			hasCalculate: true,
			extraTools: [{ name: "mcp__time_tools__convert_time", label: "时区换算", description: "desc" }],
		});
		expect(promptWith).toContain("mcp__time_tools__convert_time（时区换算）");
	});
});
