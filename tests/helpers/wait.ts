import type { Runtime } from "../../src/runtime/index.ts";
import type { SecretaryCoordinator } from "../../src/secretary/index.ts";

export async function waitFor<T>(fn: () => T | undefined | false, label: string, timeoutMs = 8_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

export async function waitForSettled(
	runtime: Runtime,
	coordinator: SecretaryCoordinator,
	secId: string,
	timeoutMs = 15_000,
) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		coordinator.deliverPending(secId);
		const secRuns = runtime.listRuns(secId);
		const workers = runtime.listSessions({ parentSessionId: secId, role: "worker" });
		const allRuns = [...secRuns, ...workers.flatMap((w) => runtime.listRuns(w.id))];
		const active = allRuns.some((r) => r.status === "queued" || r.status === "ready" || r.status === "running");
		const undeliv = runtime.listUndeliveredChildEvents({
			parentSessionId: secId,
			types: ["run.completed", "run.failed", "run.cancelled", "run.waiting_input", "run.waiting_approval"],
		});
		if (!active && undeliv.length === 0) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("Timed out waiting for runtime to settle");
}
