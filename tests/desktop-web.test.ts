import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadDesktopConfig,
	normalizeDesktopConfig,
	saveDesktopConfig,
	validateDesktopConfigForConnection,
	validateWebConfig,
} from "../src/desktop/main/config.ts";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { listenFetchLoopback } from "../src/dev/loopback.ts";
import { createWebFetchTool, createWebSearchTool, type WebFetchFn } from "../src/tools/index.ts";
import { sendCall, sendCalls, sendText } from "./helpers/responses.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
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

describe("desktop web config validation", () => {
	it("defaults web access OFF and rejects invalid domains or plaintext-like key values", () => {
		const cfg = normalizeDesktopConfig({});
		expect(cfg.webEnabled).toBe(false);
		expect(cfg.webAllowedDomains).toEqual([]);
		expect(cfg.webSearchProvider).toBe("auto");
		expect(cfg.webSearchApiKeyEnv).toBe("");

		expect(validateWebConfig({ webAllowedDomains: ["https://example.com"] })).toContain("纯域名");
		expect(validateWebConfig({ webAllowedDomains: ["*.example.com"] })).toContain("通配符");
		expect(validateWebConfig({ webAllowedDomains: ["localhost"] })).toContain("本机");
		expect(validateWebConfig({ webAllowedDomains: ["127.0.0.1"] })).toContain("内网");
		expect(validateWebConfig({ webAllowedDomains: ["10.0.0.1"] })).toContain("内网");
		expect(validateWebConfig({ webAllowedDomains: ["192.168.1.5"] })).toContain("内网");
		expect(validateWebConfig({ webAllowedDomains: ["169.254.169.254"] })).toContain("内网");
		expect(validateWebConfig({ webAllowedDomains: ["router.home.arpa"] })).toContain("保留");
		expect(validateWebConfig({ webAllowedDomains: ["docs.example.com"] })).toBeUndefined();
		expect(validateWebConfig({ webAllowedDomains: ["93.184.216.34"] })).toBeUndefined();

		expect(validateWebConfig({ webSearchApiKeyEnv: "tvly-abc123-secret-key" })).toContain("环境变量名");
		expect(validateWebConfig({ webSearchApiKeyEnv: "MY_SEARCH_KEY" })).toBeUndefined();

		const dir = makeTempDir("mb-web-cfg-");
		saveDesktopConfig(dir, {
			...cfg,
			baseUrl: "http://127.0.0.1:9/v1",
			modelId: "m",
			webEnabled: true,
			webAllowedDomains: ["  Docs.Example.COM. "],
			webSearchProvider: "brave",
			webSearchApiKeyEnv: "tvly-should-not-persist",
		});
		const rawJson = fs.readFileSync(path.join(dir, "desktop-config.json"), "utf8");
		expect(rawJson).not.toContain("tvly-should-not-persist");
		const reloaded = loadDesktopConfig(dir);
		expect(reloaded.webEnabled).toBe(true);
		expect(reloaded.webAllowedDomains).toEqual(["docs.example.com"]);
		expect(reloaded.webSearchApiKeyEnv).toBe("");

		expect(
			validateDesktopConfigForConnection({
				...cfg,
				baseUrl: "http://127.0.0.1:9/v1",
				modelId: "m",
				webSearchApiKeyEnv: "bad key!",
			}),
		).toContain("环境变量名");
	});
});

describe("desktop web runtime wiring & immediate revocation", () => {
	it("revokes live web_fetch and web_search calls synchronously via isEnabled kill-switch including mid-redirect", async () => {
		let live = true;
		let hops = 0;
		const fetchFn: WebFetchFn = async (url) => {
			hops++;
			if (url.includes("start.example")) {
				live = false;
				return new Response(null, { status: 302, headers: { location: "https://next.example/page" } });
			}
			return new Response("<html><body>should not reach</body></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
		};
		const resolveHost = async () => ["93.184.216.34"];

		const webFetch = createWebFetchTool({
			enabled: true,
			isEnabled: () => live,
			fetch: fetchFn,
			resolveHost,
		});
		const webSearch = createWebSearchTool({
			enabled: true,
			isEnabled: () => live,
			fetch: fetchFn,
			resolveHost,
			provider: {
				id: "synthetic",
				async search() {
					return {
						ok: true,
						items: [{ title: "T", url: "https://ok.example", snippet: "S", sourceKind: "search_snippet_only" }],
					};
				},
			},
		});

		const r1 = await webFetch.execute("f1", { url: "https://start.example/" });
		expect(r1.isError).toBe(true);
		expect(r1.details.code).toBe("WEB_DISABLED");
		expect(hops).toBe(1);

		const r2 = await webSearch.execute("s1", { query: "hello" });
		expect(r2.isError).toBe(true);
		expect(r2.details.code).toBe("WEB_DISABLED");
	});

	it("wires desktop web settings through DesktopController, runs real Secretary->Worker web chain, persists across restart, and revokes cleanly", async () => {
		const userDataDir = makeTempDir("mb-web-desk-");
		const requestedUrls: string[] = [];
		const syntheticFetch: WebFetchFn = async (url) => {
			requestedUrls.push(url);
			if (url.includes("bing.com/search")) {
				const xml = `<rss><channel>
					<item><title>Allowed Doc</title><link>https://docs.example.com/guide</link><description>Official guide snippet</description></item>
					<item><title>Blocked Site</title><link>https://evil.example.org/phish</link><description>Should be filtered</description></item>
				</channel></rss>`;
				return new Response(xml, { status: 200, headers: { "content-type": "application/rss+xml" } });
			}
			if (url === "https://docs.example.com/guide") {
				return new Response(
					"<html><head><title>Guide</title></head><body><main>Verified synthetic body</main></body></html>",
					{
						status: 200,
						headers: { "content-type": "text/html" },
					},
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
			expect(caps.web.enabled).toBe(false);
			expect(caps.web.fetchAvailable).toBe(false);
			expect(caps.web.searchAvailable).toBe(false);

			const saveRes = await ctrl.saveConfig({
				baseUrl: llm.baseUrl,
				modelId: "mock",
				api: "openai-responses",
				authMode: "keyless",
				webEnabled: true,
				webAllowedDomains: ["docs.example.com"],
				webSearchProvider: "auto",
			});
			expect(saveRes.ok).toBe(true);

			caps = await ctrl.getCapabilities();
			expect(caps.web.enabled).toBe(true);
			expect(caps.web.fetchAvailable).toBe(true);
			expect(caps.web.searchAvailable).toBe(true);
			expect(caps.web.allowedDomains).toEqual(["docs.example.com"]);

			const sendRes = ctrl.sendMessage("请查 docs.example.com");
			expect(sendRes.ok).toBe(true);

			await waitFor(
				() => observedToolOutputs.length >= 4 && ctrl.getSnapshot().workers.some((w) => w.status === "completed"),
			);

			expect(seenSecretaryTools).not.toContain("web_search");
			expect(seenSecretaryTools).not.toContain("web_fetch");
			expect(seenWorkerTools).toContain("web_search");
			expect(seenWorkerTools).toContain("web_fetch");

			const joined = observedToolOutputs.join("\n---\n");
			expect(joined).toContain("provider=bing-rss results=1 filtered=1");
			expect(joined).toContain("trust=untrusted_external_web");
			expect(joined).toContain("Verified synthetic body");
			expect(joined).toContain("UNSAFE_REDIRECT");
			expect(joined).toContain("DOMAIN_NOT_ALLOWED");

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

			// Missing Brave API key env warning
			delete process.env.BRAVE_API_KEY_TEST_MISSING;
			await ctrl.saveConfig({ webSearchProvider: "brave", webSearchApiKeyEnv: "BRAVE_API_KEY_TEST_MISSING" });
			caps = await ctrl.getCapabilities();
			expect(caps.web.searchEnvVarPresent).toBe(false);
			expect(caps.web.warning).toContain("BRAVE_API_KEY_TEST_MISSING");

			// Revoke web access -> new Worker gets NO web tools
			await ctrl.saveConfig({ webEnabled: false });
			caps = await ctrl.getCapabilities();
			expect(caps.web.enabled).toBe(false);
			ctrl.sendMessage("REVOKE_TASK_MARKER");
			await waitFor(() => revCheckRequested && revWorkerTools.length > 0);
			expect(revWorkerTools).not.toContain("web_search");
			expect(revWorkerTools).not.toContain("web_fetch");

			// auto never consumed Brave/Tavily endpoints
			expect(requestedUrls.some((u) => u.includes("brave.com") || u.includes("tavily.com"))).toBe(false);
		} finally {
			await ctrl.dispose();
			await llm.close();
		}
	});
});
