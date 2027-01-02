/**
 * Shared Playwright Electron clean-quit helper.
 * Registers the child process `exit` listener BEFORE invoking `__mbE2E.quitApp()`
 * so the CDP `Runtime.evaluate` call returns cleanly and we deterministically wait
 * for the Electron process to finish `before-quit` teardown (releasing SQLite/lock files)
 * without brittle fixed sleeps.
 */
export async function quitAppCleanly(app, timeoutMs = 15_000) {
	if (!app) return;
	const proc = typeof app.process === "function" ? app.process() : undefined;
	if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
		return;
	}
	const exitPromise = proc
		? new Promise((resolve) => {
				proc.once("exit", () => resolve("exited"));
			})
		: null;

	try {
		await app.evaluate(() => globalThis.__mbE2E?.quitApp?.());
	} catch {
		// Process may already be shutting down.
	}

	if (exitPromise) {
		const outcome = await Promise.race([
			exitPromise,
			new Promise((resolve) => {
				const t = setTimeout(() => resolve("timeout"), timeoutMs);
				t.unref?.();
			}),
		]);
		if (outcome === "exited") return;
	}

	await app.close().catch(() => {});
}
