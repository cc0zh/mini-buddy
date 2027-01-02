import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadDesktopConfig,
	normalizeDesktopConfig,
	saveDesktopConfig,
	validateWebConfig,
} from "../src/desktop/main/config.ts";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { listenFetchLoopback } from "../src/dev/loopback.ts";
import { parseSecretaryArgs } from "../src/dev/secretary.ts";
import {
	createWebFetchTool,
	createWebSearchTool,
	WEB_SEARCH_EXA_MCP_URL,
	type WebFetchFn,
} from "../src/tools/index.ts";
import { sendCall, sendCalls, sendText } from "./helpers/responses.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeExaReply(entries: Array<{ title: string; url: string; highlights?: string }>): Response {
	const text = entries
		.map((e) => `Title: ${e.title}\nURL: ${e.url}${e.highlights ? `\nHighlights: ${e.highlights}` : ""}`)
		.join("\n\n");
	return new Response(
		`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } })}\n\n`,
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 8_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out after ${timeoutMs}ms`);
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("desktop web config & legacy removal", () => {
	it("defaults web & browser access ON (visible browser), allows localhost/LAN domains, validates CDP URL, and removes legacy CLI flags", () => {
		const cfg = normalizeDesktopConfig({});
		expect(cfg.webEnabled).toBe(true);
		expect(cfg.browserEnabled).toBe(true);
		expect(cfg.browserHeadless).toBe(false);
		expect(cfg.browserCdpUrl).toBe("");
		expect(cfg.webAllowedDomains).toEqual([]);
		expect("webSearchProvider" in cfg).toBe(false);
		expect("webSearchApiKeyEnv" in cfg).toBe(false);

		expect(validateWebConfig({ webAllowedDomains: ["https://example.com"] })).toContain("纯域名");
		expect(validateWebConfig({ webAllowedDomains: ["*.example.com"] })).toContain("通配符");
		// Personal local tool: localhost, LAN IPs, and .local domains are allowed in optional allowlist.
		expect(validateWebConfig({ webAllowedDomains: ["localhost"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["127.0.0.1"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["10.0.0.1"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["192.168.1.5"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["router.home.arpa"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["docs.example.com"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["93.184.216.34"] })).toBeUndefined();

		// Config persistence drops unknown keys cleanly without legacy migration shims.
		const dir = makeTempDir("mb-web-legacy-");
		fs.writeFileSync(
			path.join(dir, "desktop-config.json"),
			JSON.stringify({
				baseUrl: "http://127.0.0.1:9/v1",
				modelId: "m",
				webEnabled: true,
				webAllowedDomains: ["  Docs.Example.COM. "],
				browserHeadless: true,
				browserCdpUrl: "http://127.0.0.1:9222",
			}),
			"utf8",
		);
		const loaded = loadDesktopConfig(dir);
		expect(loaded.webEnabled).toBe(true);
		expect(loaded.browserEnabled).toBe(true);
		expect(loaded.browserHeadless).toBe(true);
		expect(loaded.browserCdpUrl).toBe("http://127.0.0.1:9222");
		expect(loaded.webAllowedDomains).toEqual(["docs.example.com"]);
		expect("webSearchProvider" in loaded).toBe(false);
		expect("webSearchApiKeyEnv" in loaded).toBe(false);

		saveDesktopConfig(dir, loaded);
		const savedRaw = fs.readFileSync(path.join(dir, "desktop-config.json"), "utf8");
		expect(savedRaw).not.toContain("webSearchProvider");
		expect(savedRaw).not.toContain("webSearchApiKeyEnv");
		expect(savedRaw).toContain("http://127.0.0.1:9222");

		// Legacy CLI flags are strictly removed (no silent aliases).
		expect(() => parseSecretaryArgs(["--search-provider", "bing-rss"])).toThrow(/Unknown option/);
		expect(() => parseSecretaryArgs(["--search-api-key-env", "BRAVE_API_KEY"])).toThrow(/Unknown option/);
		expect(() => parseSecretaryArgs(["--allow-domain", "example.com"])).toThrow(/Unknown option/);
	});

	it("revokes live web_fetch and web_search calls synchronously via isEnabled kill-switch without falling back to Exa", async () => {
		let live = true;
		let exaCalled = false;
		let hops = 0;
		const fetchFn: WebFetchFn = async (url) => {
			if (url.startsWith(WEB_SEARCH_EXA_MCP_URL)) {
				exaCalled = true;
				return makeExaReply([{ title: "Bad", url: "https://evil.example" }]);
			}
			hops++;
			if (url.includes("start.example")) {
				live = false;
				return new Response(null, { status: 302, headers: { location: "https://next.example/page" } });
			}
			// Native search revokes mid-flight before returning 500
			live = false;
			return new Response("boom", { status: 500 });
		};
		const resolveHost = async () => ["93.184.216.34"];

		const webFetch = createWebFetchTool({ enabled: true, isEnabled: () => live, fetch: fetchFn, resolveHost });
		const r1 = await webFetch.execute("f1", { url: "https://start.example/" });
		expect(r1.isError).toBe(true);
		expect(r1.details.code).toBe("WEB_DISABLED");
		expect(hops).toBe(1);

		live = true;
		const webSearch = createWebSearchTool({
			enabled: true,
			isEnabled: () => live,
			fetch: fetchFn,
			resolveHost,
			getModel: () => ({
				provider: "openai",
				api: "openai-responses",
				baseUrl: "https://api.openai.com/v1",
				id: "gpt-test",
			}),
		});
		const r2 = await webSearch.execute("s1", { query: "hello" });
		expect(r2.isError).toBe(true);
		expect(r2.details.code).toBe("WEB_DISABLED");
		expect(exaCalled).toBe(false);
	});

	it("wires EnsoCode-aligned web_search & web_fetch through DesktopController, persists across restart, and keeps Secretary tool-free", async () => {
		const userDataDir = makeTempDir("mb-web-desk-");
		const requestedUrls: string[] = [];
		const seenHeaders: Array<{ url: string; auth: string | null }> = [];
		const syntheticFetch: WebFetchFn = async (url, init) => {
			requestedUrls.push(url);
			const h = new Headers(init.headers);
			seenHeaders.push({ url, auth: h.get("authorization") });
			if (url.endsWith("/responses")) {
				// Simulate local gateway without native web_search -> 404 marks unsupported and falls back to Exa MCP
				return new Response("not supported", { status: 404 });
			}
			if (url === WEB_SEARCH_EXA_MCP_URL) {
				return makeExaReply([
					{ title: "Allowed Doc", url: "https://docs.example.com/guide", highlights: "Official guide" },
					{ title: "Blocked Site", url: "https://evil.example.org/phish", highlights: "Should be filtered" },
				]);
			}
			if (url === "https://docs.example.com/guide") {
				return new Response(
					"<html><head><title>Guide</title></head><body><main><h1>Guide</h1><p>Verified <a href='/ref'>reference</a> body.</p></main></body></html>",
					{ status: 200, headers: { "content-type": "text/html" } },
				);
			}
			if (url === "https://docs.example.com/redir-local") {
				return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/secret" } });
			}
			return new Response("not found", { status: 404 });
		};
		const syntheticResolve = async () => ["93.184.216.34"];

		const seenSecretaryTools: string[] = [];
		const seenWorkerTools: string[] = [];
		const observedToolOutputs: string[] = [];
		let delegated = false;
		let workerStep = 0;
		let revCheckRequested = false;
		let revWorkerTools: string[] = [];

		const llm = await listenFetchLoopback();
		let respSeq = 0;
		llm.server.on("request", (req, res) => {
			let raw = "";
			req.on("data", (c) => {
				raw += c;
			});
			req.on("end", () => {
				const body = JSON.parse(raw || "{}");
				const tools: string[] = Array.isArray(body.tools) ? body.tools.map((t: any) => t.name) : [];
				const inputStr = JSON.stringify(body.input ?? []);
				const isWorker = !tools.includes("session_create");
				const rid = `resp_${++respSeq}`;

				if (!isWorker) {
					if (seenSecretaryTools.length === 0) seenSecretaryTools.push(...tools);
					if (inputStr.includes("REVOKE_TASK_MARKER") && !revCheckRequested) {
						revCheckRequested = true;
						sendCall(
							res,
							"tc_del_rev",
							"session_create",
							{ title: "Revoke check", task: "REVOKE_TASK_MARKER check web tools" },
							rid,
						);
					} else if (!delegated && inputStr.includes("请查 docs.example.com")) {
						delegated = true;
						sendCall(
							res,
							"tc_del_1",
							"session_create",
							{ title: "Web lookup", task: "WEB_TASK_MARKER search and fetch guide" },
							rid,
						);
					} else {
						sendText(res, "done", rid);
					}
				} else if (inputStr.includes("REVOKE_TASK_MARKER")) {
					revWorkerTools = [...tools];
					sendText(res, "revoke check finished", rid);
				} else {
					if (seenWorkerTools.length === 0) seenWorkerTools.push(...tools);
					for (const item of body.input ?? []) {
						if (item.type === "function_call_output") {
							observedToolOutputs.push(String(item.output ?? ""));
						}
					}
					if (workerStep === 0) {
						workerStep++;
						sendCalls(
							res,
							[
								{ id: "ws1", name: "web_search", args: { query: "guide" } },
								{ id: "wf1", name: "web_fetch", args: { url: "https://docs.example.com/guide" } },
								{ id: "wf2", name: "web_fetch", args: { url: "https://docs.example.com/redir-local" } },
								{ id: "wf3", name: "web_fetch", args: { url: "https://evil.example.org/x" } },
							],
							rid,
						);
					} else {
						sendText(res, "worker verified web results", rid);
					}
				}
			});
		});

		let ctrl = new DesktopController({
			userDataDir,
			onPush: () => {},
			webFetchFn: syntheticFetch,
			webResolveHost: syntheticResolve,
		});

		try {
			await ctrl.init();
			let caps = await ctrl.getCapabilities();
			expect(caps.web.enabled).toBe(true);
			expect(caps.web.fallbackEndpoint).toBe(WEB_SEARCH_EXA_MCP_URL);

			const saveRes = await ctrl.saveConfig({
				baseUrl: llm.baseUrl,
				modelId: "mock",
				api: "openai-responses",
				authMode: "keyless",
				webEnabled: true,
				webAllowedDomains: ["docs.example.com"],
			});
			expect(saveRes.ok).toBe(true);

			caps = await ctrl.getCapabilities();
			expect(caps.web.enabled).toBe(true);
			expect(caps.web.nativeSearchKind).toBe("responses");
			expect(caps.web.allowedDomains).toEqual(["docs.example.com"]);

			expect(ctrl.sendMessage("请查 docs.example.com").ok).toBe(true);
			await waitFor(() => {
				const snap = ctrl.getSnapshot();
				return (
					observedToolOutputs.length >= 4 &&
					snap.workers.some((w) => w.status === "completed") &&
					snap.secretary.status === "idle" &&
					(snap.restartImpact?.totalAffected ?? 0) === 0
				);
			});

			expect(seenSecretaryTools).not.toContain("web_search");
			expect(seenSecretaryTools).not.toContain("web_fetch");
			expect(seenWorkerTools).toContain("web_search");
			expect(seenWorkerTools).toContain("web_fetch");

			// Exa fallback MUST never receive any Authorization header or keyless placeholder!
			const exaReqs = seenHeaders.filter((h) => h.url === WEB_SEARCH_EXA_MCP_URL);
			expect(exaReqs.length).toBeGreaterThanOrEqual(1);
			expect(exaReqs.every((r) => r.auth === null)).toBe(true);

			const joined = observedToolOutputs.join("\n---\n");
			expect(joined).toContain("(via exa)");
			expect(joined).toContain("excluded by host allowed-domain policy");
			expect(joined).toContain("https://docs.example.com/guide");
			expect(joined).not.toContain("evil.example.org/phish");
			expect(joined).toContain("[reference](https://docs.example.com/ref)");
			expect(joined).toContain('Host "127.0.0.1" is outside the host allowed domain list.');
			expect(joined).toContain('Host "evil.example.org" is outside the host allowed domain list.');

			// Restart persistence
			await ctrl.dispose();
			ctrl = new DesktopController({
				userDataDir,
				onPush: () => {},
				webFetchFn: syntheticFetch,
				webResolveHost: syntheticResolve,
			});
			await ctrl.init();
			caps = await ctrl.getCapabilities();
			expect(caps.web.enabled).toBe(true);
			expect(caps.web.allowedDomains).toEqual(["docs.example.com"]);

			// Revoke web access -> new Worker gets NO web tools
			await ctrl.saveConfig({ webEnabled: false });
			caps = await ctrl.getCapabilities();
			expect(caps.web.enabled).toBe(false);
			ctrl.sendMessage("REVOKE_TASK_MARKER");
			await waitFor(() => revCheckRequested && revWorkerTools.length > 0);
			expect(revWorkerTools).not.toContain("web_search");
			expect(revWorkerTools).not.toContain("web_fetch");
		} finally {
			await ctrl.dispose();
			await llm.close();
		}
	});
});
