import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

/** Vitest unwinds callbacks in reverse order, including on setup or assertion failures. */
export function makeTempDir(prefix = "mini-buddy-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

export function runNodeAsync(
	args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [...args], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
		// A timed-out test can stop awaiting this promise while Node still owns a SQLite file.
		// Register after the directory so Vitest closes the child first, including its stdio.
		const closed = new Promise<void>((done) => child.once("close", () => done()));
		onTestFinished(async () => {
			if (child.exitCode === null && child.signalCode === null) child.kill();
			await closed;
		});
		child.once("error", reject);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (c: string) => {
			stdout += c;
		});
		child.stderr.setEncoding("utf8").on("data", (c: string) => {
			stderr += c;
		});
		child.on("close", (code) => resolve({ status: code, stdout, stderr }));
	});
}
