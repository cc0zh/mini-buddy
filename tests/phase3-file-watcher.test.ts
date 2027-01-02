import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import type { DesktopPushEvent } from "../src/desktop/shared/contracts.ts";
import { type FileWatchBatch, shouldIgnoreWatchPath, WorkspaceFileWatcher } from "../src/watcher/index.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`Timed out after ${timeoutMs}ms`);
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("Phase 3: Local file/directory live watchers", () => {
	it("ignores VCS, dependency, build, temp/swap, and private key files while allowing .env edits", () => {
		expect(shouldIgnoreWatchPath(".git/HEAD")).toBe(true);
		expect(shouldIgnoreWatchPath("node_modules/pkg/index.js")).toBe(true);
		expect(shouldIgnoreWatchPath("dist/main.js")).toBe(true);
		expect(shouldIgnoreWatchPath("notes/draft.tmp")).toBe(true);
		expect(shouldIgnoreWatchPath("notes/.file.swp")).toBe(true);
		expect(shouldIgnoreWatchPath("keys/id_rsa")).toBe(true);
		expect(shouldIgnoreWatchPath("certs/server.pem")).toBe(true);

		expect(shouldIgnoreWatchPath(".env")).toBe(false);
		expect(shouldIgnoreWatchPath(".env.local")).toBe(false);
		expect(shouldIgnoreWatchPath("docs/report.md")).toBe(false);
		expect(shouldIgnoreWatchPath("data/metrics.csv")).toBe(false);
		expect(shouldIgnoreWatchPath("diagrams/arch.mmd")).toBe(false);
		expect(shouldIgnoreWatchPath("papers/spec.pdf")).toBe(false);
	});

	it("debounces rapid bursts, filters ignored paths, and tears down cleanly", async () => {
		const root = makeTempDir("mb-watcher-unit-");
		const batches: FileWatchBatch[] = [];
		const watcher = new WorkspaceFileWatcher({
			debounceMs: 80,
			maxRecentEvents: 5,
			onBatch: (b) => batches.push(b),
		});

		try {
			watcher.configure(true, [{ path: root }]);
			expect(watcher.getStatus().watchedDirs).toEqual([path.resolve(root)]);

			// Ignored files must not emit change events.
			fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
			fs.writeFileSync(path.join(root, "node_modules", "ignored.js"), "console.log(1);");
			fs.writeFileSync(path.join(root, "server.pem"), "PRIVATE");
			fs.writeFileSync(path.join(root, "temp.tmp"), "scratch");

			// Rapid burst on a single watched file should coalesce into one event.
			const targetFile = path.join(root, "notes.md");
			fs.writeFileSync(targetFile, "v1");
			fs.writeFileSync(targetFile, "v2");
			fs.writeFileSync(targetFile, "v3");

			await waitFor(
				() => batches.length > 0 && watcher.getRecentEvents().some((c) => c.relativePath === "notes.md"),
			);

			const recent = watcher.getRecentEvents();
			expect(recent.filter((c) => c.relativePath === "notes.md").length).toBe(1);
			expect(recent.some((c) => c.relativePath.includes("node_modules"))).toBe(false);
			expect(recent.some((c) => c.relativePath === "server.pem")).toBe(false);
			expect(recent.some((c) => c.relativePath === "temp.tmp")).toBe(false);

			// Reconfigure to empty list releases watchers immediately.
			watcher.configure(true, []);
			expect(watcher.getStatus().watchedDirs).toEqual([]);
		} finally {
			watcher.close();
			expect(watcher.getStatus().watchedDirs).toEqual([]);
		}
	});

	it("feeds live workspace changes into DesktopController snapshot and push events and respects toggle", async () => {
		const userDataDir = makeTempDir("mb-watcher-ctrl-data-");
		const workDir = makeTempDir("mb-watcher-ctrl-work-");
		const events: DesktopPushEvent[] = [];

		const controller = new DesktopController({
			userDataDir,
			onPush: (ev) => events.push(ev),
		});

		try {
			const saveRes = await controller.saveConfig({
				baseUrl: "http://127.0.0.1:9/v1",
				modelId: "test-model",
				readDirs: [workDir],
			});
			expect(saveRes.ok).toBe(true);
			const initialSnap = controller.getSnapshot();
			expect(initialSnap.watcherStatus?.enabled).toBe(true);
			expect(initialSnap.watcherStatus?.watchedDirs).toContain(path.resolve(workDir));

			const docPath = path.join(workDir, "summary.csv");
			fs.writeFileSync(docPath, "name,score\nalpha,95\n");

			await waitFor(() =>
				events.some(
					(ev) =>
						ev.type === "file_watch" && ev.recentChanges.some((change) => change.relativePath === "summary.csv"),
				),
			);

			const updatedSnap = controller.getSnapshot();
			expect(updatedSnap.recentFileChanges?.some((c) => c.relativePath === "summary.csv")).toBe(true);

			// Clear changes
			controller.clearWorkspaceChanges();
			expect(controller.getSnapshot().recentFileChanges).toEqual([]);

			// Disable watcher
			controller.setFileWatcherEnabled(false);
			const disabledSnap = controller.getSnapshot();
			expect(disabledSnap.watcherStatus?.enabled).toBe(false);
			expect(disabledSnap.watcherStatus?.watchedDirs).toEqual([]);
		} finally {
			await controller.dispose();
		}
	});
});
