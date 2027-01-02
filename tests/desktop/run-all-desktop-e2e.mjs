/**
 * Standard desktop E2E regression runner.
 * Runs every Electron E2E suite sequentially with a hard per-suite timeout so nothing hangs,
 * prints an explicit pass/fail summary, and exits non-zero if any suite fails.
 */
import { spawn } from "node:child_process";
import path from "node:path";

const SUITES = [
	{ name: "buddy-ui", file: "tests/desktop/run-buddy-ui-e2e.mjs", timeoutMs: 120_000 },
	{ name: "exec-capabilities", file: "tests/desktop/run-exec-capabilities-e2e.mjs", timeoutMs: 60_000 },
	{ name: "recovery", file: "tests/desktop/run-recovery-e2e.mjs", timeoutMs: 120_000 },
	{ name: "desktop-core-e2e", file: "tests/desktop/run-desktop-e2e.mjs", timeoutMs: 120_000 },
	{ name: "capabilities", file: "tests/desktop/run-capabilities-e2e.mjs", timeoutMs: 120_000 },
	{ name: "draft-regression", file: "tests/desktop/run-draft-regression-e2e.mjs", timeoutMs: 120_000 },
	{ name: "nav-regression", file: "tests/desktop/run-nav-regression-e2e.mjs", timeoutMs: 120_000 },
	{ name: "history-anchor", file: "tests/desktop/run-history-anchor-e2e.mjs", timeoutMs: 60_000 },
	{ name: "antislop-redesign", file: "tests/desktop/run-antislop-e2e.mjs", timeoutMs: 90_000 },
	{ name: "telegram-ui", file: "tests/desktop/run-telegram-e2e.mjs", timeoutMs: 60_000 },
	{ name: "phase3-features", file: "tests/desktop/run-phase3-e2e.mjs", timeoutMs: 90_000 },
	{ name: "ux-elevation", file: "tests/desktop/run-ux-elevation-e2e.mjs", timeoutMs: 90_000 },
	{ name: "ghost-autocomplete", file: "tests/desktop/run-ghost-autocomplete-e2e.mjs", timeoutMs: 90_000 },
];

function runSuite(suite) {
	return new Promise((resolve) => {
		const started = Date.now();
		const child = spawn(process.execPath, [path.resolve(suite.file)], {
			stdio: "inherit",
			detached: process.platform !== "win32",
			env: { ...process.env },
		});
		let finished = false;
		const timer = setTimeout(() => {
			if (finished) return;
			finished = true;
			console.error(`[test:desktop] TIMEOUT after ${suite.timeoutMs}ms: ${suite.name}`);
			try {
				if (process.platform !== "win32" && child.pid) {
					process.kill(-child.pid, "SIGKILL");
				} else {
					child.kill("SIGKILL");
				}
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					// already exited
				}
			}
			resolve({ name: suite.name, ok: false, code: -1, timedOut: true, ms: Date.now() - started });
		}, suite.timeoutMs);
		child.on("exit", (code) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			resolve({ name: suite.name, ok: code === 0, code: code ?? -1, timedOut: false, ms: Date.now() - started });
		});
		child.on("error", (err) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			console.error(`[test:desktop] ERROR starting ${suite.name}:`, err);
			resolve({ name: suite.name, ok: false, code: -1, timedOut: false, ms: Date.now() - started });
		});
	});
}

const results = [];
for (const suite of SUITES) {
	console.log(`\n=== [test:desktop] ${suite.name} (${suite.file}) ===`);
	const r = await runSuite(suite);
	results.push(r);
	console.log(`=== [test:desktop] ${suite.name}: ${r.ok ? "PASS" : "FAIL"} (${(r.ms / 1000).toFixed(1)}s) ===`);
}

const failed = results.filter((r) => !r.ok);
console.log("\n--- Desktop E2E Summary ---");
for (const r of results) {
	console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name} (${(r.ms / 1000).toFixed(1)}s${r.timedOut ? ", TIMEOUT" : ""})`);
}
if (failed.length > 0) {
	process.exitCode = 1;
}
