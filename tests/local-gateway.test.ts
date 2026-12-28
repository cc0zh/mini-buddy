import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startJsonGateway, startLoopback } from "./helpers/loopback.ts";
import { makeTempDir, runNodeAsync } from "./helpers/resources.ts";
import { responses } from "./helpers/responses.ts";

it("skips a Fetch-blocked allocation and releases it before serving an empty request", async () => {
	const skipped: http.Server[] = [];
	const address = vi.spyOn(http.Server.prototype, "address");
	for (const port of [10080, 6679]) {
		address.mockImplementationOnce(function (this: http.Server) {
			skipped.push(this);
			return { address: "127.0.0.1", family: "IPv4", port };
		});
	}
	try {
		const gw = await startJsonGateway((_, res) => responses(0, 0).sendText(res, ["", "甲", "🧭"], "r0"));
		expect(skipped.map((server) => server.listening)).toEqual([false, false]);
		expect(new URL(gw.baseUrl).port).not.toBe("6679");
		expect(new URL(gw.baseUrl).port).not.toBe("10080");
		const res = await fetch(gw.baseUrl, { method: "POST" });
		expect(gw.requests).toEqual([{}]);
		const events = (await res.text())
			.split("\n")
			.filter((l) => l.startsWith("data: "))
			.map((l) => JSON.parse(l.slice(6)));
		expect(events.map((e) => e.type)).toEqual([
			"response.output_item.added",
			"response.output_text.delta",
			"response.output_text.delta",
			"response.output_text.delta",
			"response.output_item.done",
			"response.completed",
		]);
		expect(events.slice(1, 4).map((e) => e.delta)).toEqual(["", "甲", "🧭"]);
		expect(events[4].item.content[0].text).toBe("甲🧭");
		expect(events[5].response.usage).toEqual({ input_tokens: 0, output_tokens: 0, total_tokens: 0 });
		await Promise.all([gw.close(), gw.close()]);
	} finally {
		address.mockRestore();
	}
});

it("releases only the resources acquired by a failed setup", async () => {
	const sibling = makeTempDir("mini-buddy-owner-");
	let owned = "";
	const listen = vi.spyOn(http.Server.prototype, "listen");
	onTestFinished(() => {
		const servers = [...listen.mock.contexts];
		listen.mockRestore();
		expect(servers.length).toBeGreaterThan(0);
		for (const server of servers) expect(server).toMatchObject({ listening: false });
		expect(fs.existsSync(owned)).toBe(false);
		expect(fs.existsSync(sibling)).toBe(true);
	});
	async function setup() {
		owned = makeTempDir("mini-buddy-owner-");
		fs.writeFileSync(path.join(owned, "only-here"), "synthetic");
		const gateway = await startLoopback((req, res, raw) => {
			res.end(`${req.method} ${raw}`);
		});
		const reply = await fetch(gateway.baseUrl, { method: "POST", body: "  non-JSON\n" });
		expect(await reply.text()).toBe("POST   non-JSON\n");
		throw new Error("synthetic setup failure");
	}
	await expect(setup()).rejects.toThrow("synthetic setup failure");
});

it("reaps an unfinished CLI child before removing its SQLite directory", async () => {
	onTestFinished(() => expect(fs.existsSync(dir)).toBe(false));
	const dir = makeTempDir("mini-buddy-child-");
	const db = path.join(dir, "held.sqlite");
	const waiting = Promise.withResolvers<http.ServerResponse>();
	const gw = await startLoopback((_req, res) => waiting.resolve(res));
	let exited = false;
	onTestFinished(async () => {
		const closedBeforeCleanup = exited;
		// Release the child even if its owner failed to stop it. This fallback must not satisfy the assertion.
		reply?.end();
		await child;
		expect(closedBeforeCleanup).toBe(true);
		expect(fs.existsSync(db)).toBe(true);
	});
	const script = `
		const {DatabaseSync} = require('node:sqlite');
		const db = new DatabaseSync(process.argv[1]);
		db.exec('CREATE TABLE synthetic(value INTEGER)');
		fetch(process.argv[2]).finally(() => db.close());
	`;
	const child = runNodeAsync(["-e", script, db, gw.baseUrl]).then(() => {
		exited = true;
	});
	let reply: http.ServerResponse | undefined;
	reply = await Promise.race([
		waiting.promise,
		child.then(() => {
			throw new Error("Child exited before opening SQLite");
		}),
	]);
	expect(exited).toBe(false);
	// Return with the request still open, as when a test stops awaiting the CLI.
});

it("reports an abnormal CLI exit and fails a blocked process at its own deadline", async () => {
	const failed = await runNodeAsync(["-e", "console.error('synthetic failure'); process.exitCode = 17"]);
	expect(failed.status).toBe(17);
	expect(failed.stderr).toContain("synthetic failure");
	const blocked = runNodeAsync(["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)"], 500);
	await expect(blocked).rejects.toThrow("timed out after 500ms");
});
