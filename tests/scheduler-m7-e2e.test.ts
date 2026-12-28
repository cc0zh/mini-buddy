import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { responsesGateway } from "./helpers/gateway.ts";
import { makeTempDir, runNodeAsync } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";

const startGateway = responsesGateway({
	id: "mock-m7-cli",
	apiKeyEnv: "OPENAI_API_KEY",
	key: "sk-local-fake",
	contextWindow: 128_000,
	maxTokens: 4_096,
});
const { sendCalls: sendToolCalls, sendText } = responses(100, 20);

function waitForOutput(getBuf: () => string, matcher: RegExp | string, timeoutMs = 10_000): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const check = () => {
			const text = getBuf();
			const ok = typeof matcher === "string" ? text.includes(matcher) : matcher.test(text);
			if (ok) return resolve();
			if (Date.now() > deadline) {
				return reject(new Error(`Timed out waiting for ${String(matcher)} in output:\n${text}`));
			}
			setTimeout(check, 25);
		};
		check();
	});
}

describe("M7 Scheduler CLI real-process end-to-end", () => {
	it("delivers a real short-timer reminder while Secretary waits for user input, then continues main chat; read-only --schedules creates no lock", async () => {
		const dir = makeTempDir("mini-buddy-m7-cli-");
		const dbPath = path.join(dir, "cli.sqlite");
		const gw = await startGateway((_body, res, idx) => {
			if (idx === 0) {
				sendToolCalls(res, [{ id: "c_ask", name: "ask_user", args: { question: "which option?" } }], "r_ask");
			} else {
				sendText(res, "continued-after-reminder", "r_done");
			}
		});

		const runCli = async (...args: string[]) => {
			const r = await runNodeAsync(["src/dev/secretary.ts", "--db", dbPath, "--session-id", "sec-cli", ...args]);
			return r;
		};

		try {
			// Add a short once reminder via host CLI (0 model calls, does not start timers)
			const addRes = await runCli(
				"--schedule-add",
				"--schedule-name",
				"ping",
				"--schedule-message",
				"stretch now",
				"--schedule-after-ms",
				"600",
			);
			expect(addRes.status, addRes.stderr).toBe(0);
			const createdId = JSON.parse(addRes.stdout).value.id as string;

			// Read-only --schedules leaves no lock and works without model key
			const roRes = await runCli("--schedules");
			expect(roRes.status, roRes.stderr).toBe(0);
			expect(fs.existsSync(`${dbPath}.lock`)).toBe(false);
			expect(JSON.parse(roRes.stdout).schedules).toHaveLength(1);

			// Cross-session isolation via CLI
			const otherRes = await runNodeAsync([
				"src/dev/secretary.ts",
				"--db",
				dbPath,
				"--session-id",
				"sec-other",
				"--schedules",
			]);
			expect(otherRes.status, otherRes.stderr).toBe(0);
			expect(JSON.parse(otherRes.stdout).schedules).toHaveLength(0);

			// Start interactive CLI subprocess with real timer
			const child = spawn(
				process.execPath,
				[
					"src/dev/secretary.ts",
					"--db",
					dbPath,
					"--session-id",
					"sec-cli",
					"--no-api-key",
					"--base-url",
					gw.baseUrl,
					"--model",
					"mock-model",
				],
				{ stdio: ["pipe", "pipe", "pipe"] },
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => {
				stdout += String(d);
			});
			child.stderr.on("data", (d) => {
				stderr += String(d);
			});

			try {
				await waitForOutput(() => stdout, "mini-buddy secretary ready");
				// Start a Secretary turn that blocks in waiting_input
				child.stdin.write("start\n");
				await waitForOutput(() => stdout, /\[secretary:ask (ask_[^\]]+)\]/);
				const askId = /\[secretary:ask (ask_[^\]]+)\]/.exec(stdout)?.[1] ?? "";
				expect(askId).toBeTruthy();

				// Real short timer fires while still waiting for user answer!
				await waitForOutput(() => stdout, `[REMINDER ·`);
				expect(stdout).toContain("stretch now");
				expect(stdout).toContain("NOT_USER_INSTRUCTION");
				// Only the single ask_user gateway call happened — reminder used 0 model calls!
				expect(gw.requests).toHaveLength(1);

				// Main session still accepts /answer and finishes cleanly
				child.stdin.write(`/answer ${askId} option-b\n`);
				await waitForOutput(() => stdout, "continued-after-reminder");

				// Inspect via /schedules all inside the same interactive session
				child.stdin.write("/schedules all\n");
				await waitForOutput(() => stdout, `"status": "delivered"`);
				expect(stdout).toContain(createdId);

				child.stdin.write("/exit\n");
				const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
				expect(code, stderr).toBe(0);
			} finally {
				if (child.exitCode === null) {
					const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
					child.kill();
					await closed;
				}
			}
			expect(fs.existsSync(`${dbPath}.lock`)).toBe(false);
		} finally {
			await gw.close();
		}
	}, 30_000);

	it("catches up a missed once reminder exactly once across process restarts with delayed annotation", async () => {
		const dir = makeTempDir("mini-buddy-m7-reopen-");
		const dbPath = path.join(dir, "reopen.sqlite");
		const gw = await startGateway((_body, res) => {
			sendText(res, "unused", "r_unused");
		});
		try {
			const addRes = await runNodeAsync([
				"src/dev/secretary.ts",
				"--db",
				dbPath,
				"--session-id",
				"sec-reopen",
				"--schedule-add",
				"--schedule-name",
				"missed-once",
				"--schedule-message",
				"take break",
				"--schedule-after-ms",
				"150",
			]);
			expect(addRes.status, addRes.stderr).toBe(0);
			const id = JSON.parse(addRes.stdout).value.id as string;

			// Test pause -> resume -> cancel host CLI commands cleanly on a second reminder
			const second = await runNodeAsync([
				"src/dev/secretary.ts",
				"--db",
				dbPath,
				"--session-id",
				"sec-reopen",
				"--schedule-add",
				"--schedule-name",
				"paused-cron",
				"--schedule-message",
				"never",
				"--schedule-cron",
				"*/5 * * * *",
			]);
			expect(second.status, second.stderr).toBe(0);
			const secondId = JSON.parse(second.stdout).value.id as string;
			expect(
				(
					await runNodeAsync([
						"src/dev/secretary.ts",
						"--db",
						dbPath,
						"--session-id",
						"sec-reopen",
						"--schedule-pause",
						secondId,
					])
				).status,
			).toBe(0);
			expect(
				(
					await runNodeAsync([
						"src/dev/secretary.ts",
						"--db",
						dbPath,
						"--session-id",
						"sec-reopen",
						"--schedule-cancel",
						secondId,
					])
				).status,
			).toBe(0);

			// Wait until past due + lateGrace? Note default lateGrace is 60s, so simulate missed by rewriting DB at_ms/next_run_at_ms back 5m.
			const { DatabaseSync } = await import("node:sqlite");
			const db = new DatabaseSync(dbPath);
			const past = Date.now() - 5 * 60_000;
			db.prepare("UPDATE schedules SET at_ms = ?, next_run_at_ms = ? WHERE id = ?").run(past, past, id);
			db.close();

			const startInteractiveOnce = async () => {
				const child = spawn(
					process.execPath,
					[
						"src/dev/secretary.ts",
						"--db",
						dbPath,
						"--session-id",
						"sec-reopen",
						"--no-api-key",
						"--base-url",
						gw.baseUrl,
						"--model",
						"mock-model",
					],
					{ stdio: ["pipe", "pipe", "pipe"] },
				);
				let stdout = "";
				child.stdout.on("data", (d) => {
					stdout += String(d);
				});
				try {
					await waitForOutput(() => stdout, "mini-buddy secretary ready");
					child.stdin.write("/exit\n");
					await new Promise<number | null>((resolve) => child.once("close", resolve));
				} finally {
					if (child.exitCode === null) {
						const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
						child.kill();
						await closed;
					}
				}
				return stdout;
			};

			const firstOut = await startInteractiveOnce();
			expect(firstOut).toContain("延迟补发");
			expect(firstOut).toContain("take break");

			// Reopen a second time: MUST NOT re-emit the delayed reminder
			const secondOut = await startInteractiveOnce();
			expect(secondOut).not.toContain("take break");
			expect(gw.requests).toHaveLength(0);
		} finally {
			await gw.close();
		}
	}, 30_000);
});
