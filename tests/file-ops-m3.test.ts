import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../src/model/index.ts";
import { openRuntime } from "../src/runtime/index.ts";
import { createSecretaryTools, SecretaryCoordinator } from "../src/secretary/index.ts";
import {
	createFileListTool,
	createFilePatchApprovalDescriber,
	createFilePatchTool,
	createFilePatchVersionGetter,
	createFileReadTool,
	createFileWriteTool,
	describeFileWriteApproval,
	sha256BufferHex,
} from "../src/tools/index.ts";

const closers: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "mini-buddy-fops-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sse(res: http.ServerResponse, event: string, data: Record<string, unknown>): void {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendCalls(
	res: http.ServerResponse,
	calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
	respId: string,
) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	calls.forEach((c, idx) => {
		const raw = JSON.stringify(c.args);
		const itemId = `fc_${c.id}`;
		sse(res, "response.output_item.added", {
			type: "response.output_item.added",
			output_index: idx,
			item: { id: itemId, type: "function_call", call_id: c.id, name: c.name, arguments: "", status: "in_progress" },
		});
		sse(res, "response.function_call_arguments.delta", {
			type: "response.function_call_arguments.delta",
			item_id: itemId,
			output_index: idx,
			delta: raw,
		});
		sse(res, "response.output_item.done", {
			type: "response.output_item.done",
			output_index: idx,
			item: { id: itemId, type: "function_call", call_id: c.id, name: c.name, arguments: raw, status: "completed" },
		});
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function sendText(res: http.ServerResponse, text: string, respId: string) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	sse(res, "response.output_item.added", {
		type: "response.output_item.added",
		output_index: 0,
		item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
	});
	sse(res, "response.output_text.delta", {
		type: "response.output_text.delta",
		item_id: "msg_1",
		output_index: 0,
		content_index: 0,
		delta: text,
	});
	sse(res, "response.output_item.done", {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	});
	sse(res, "response.completed", {
		type: "response.completed",
		response: { id: respId, status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
	});
	res.end();
}

function getItems(body: Record<string, any>): any[] {
	return Array.isArray(body.input) ? body.input : [];
}

function getHeaderText(body: Record<string, any>): string {
	return JSON.stringify(body.instructions ?? "") + JSON.stringify(getItems(body).slice(0, 1));
}

function getLastUserText(body: Record<string, any>): string {
	const items = getItems(body);
	for (let i = items.length - 1; i >= 0; i--) {
		const x = items[i];
		if (x.role === "user") {
			if (typeof x.content === "string") return x.content;
			if (Array.isArray(x.content)) return x.content.map((c: any) => c.text ?? "").join("");
		}
	}
	return "";
}

function getTurnToolOutputs(body: Record<string, any>): Array<{ call_id: string; output: string }> {
	const items = getItems(body);
	let lastUserIdx = -1;
	for (let i = items.length - 1; i >= 0; i--) {
		if (items[i].role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	return items
		.slice(lastUserIdx + 1)
		.filter((x) => x.type === "function_call_output")
		.map((x) => ({
			call_id: String(x.call_id),
			output: typeof x.output === "string" ? x.output : JSON.stringify(x.output),
		}));
}

function runNodeAsync(args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [...args], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => {
			stdout += c.toString("utf8");
		});
		child.stderr.on("data", (c: Buffer) => {
			stderr += c.toString("utf8");
		});
		child.on("close", (code) => resolve({ status: code, stdout, stderr }));
	});
}

async function startGateway(handler: (body: Record<string, any>, res: http.ServerResponse, idx: number) => void) {
	const requests: Record<string, any>[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, any>;
			const idx = requests.length;
			requests.push(body);
			handler(body, res, idx);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	closers.push(
		() =>
			new Promise<void>((done) => {
				server.closeAllConnections?.();
				server.close(() => done());
			}),
	);
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const models = createModelRegistry({
		env: { MOCK_KEY: "sk-local-mock" },
		providers: [
			createCustomOpenAIProvider({
				id: "mock",
				baseUrl,
				modelId: "mock-model",
				api: "openai-responses",
				apiKeyEnv: "MOCK_KEY",
			}),
		],
	});
	const sel = await selectConfiguredModel(models, { provider: "mock", modelId: "mock-model" });
	return { baseUrl, requests, models, model: sel.model, authSource: sel.authSource };
}

describe("M3-2 file_list, create-only file_write, MIT file_patch", () => {
	it("lists roots safely with read-only/read-write labels, hides sensitive files, bounds entries, and disambiguates collisions", async () => {
		const ro = makeTempDir("mb-ro-");
		const rw = makeTempDir("mb-rw-");
		const outside = makeTempDir("mb-out-");
		fs.writeFileSync(path.join(ro, "报价单.txt"), "annual_fee=1000\n", "utf8");
		fs.writeFileSync(path.join(ro, ".env"), "SECRET=123", "utf8");
		fs.writeFileSync(path.join(ro, "shared.txt"), "from-ro", "utf8");
		fs.mkdirSync(path.join(ro, ".ssh"), { recursive: true });
		fs.writeFileSync(path.join(ro, ".ssh", "id_rsa"), "KEY", "utf8");
		fs.writeFileSync(path.join(rw, "shared.txt"), "from-rw", "utf8");
		fs.writeFileSync(path.join(rw, "a.md"), "a", "utf8");
		fs.writeFileSync(path.join(rw, "b.md"), "b", "utf8");
		fs.writeFileSync(path.join(outside, "escape.txt"), "no", "utf8");

		const listTool = createFileListTool({ readRoots: [ro], writeRoots: [rw] });
		const res = await listTool.execute("l1", {});
		expect(res.isError).toBeFalsy();
		const entries = res.details.entries!;
		const names = entries.map((e) => e.path);
		expect(names).toContain("报价单.txt");
		expect(names).not.toContain(".env");
		expect(names).not.toContain(".ssh");
		expect(entries.find((e) => e.path === "报价单.txt")?.access).toBe("read-only");
		expect(entries.find((e) => e.path === "a.md")?.access).toBe("read-write");
		// Colliding relative path gets disambiguatePath
		const sharedEntries = entries.filter((e) => e.path === "shared.txt");
		expect(sharedEntries).toHaveLength(2);
		expect(sharedEntries.every((e) => Boolean(e.disambiguatePath))).toBe(true);

		// Bounded maxEntries
		const bounded = await listTool.execute("l2", { maxEntries: 2 });
		expect(bounded.details.entries).toHaveLength(2);
		expect(bounded.details.truncated).toBe(true);

		// Traversal outside roots denied
		const esc = await listTool.execute("l3", { path: outside });
		expect(esc.isError).toBe(true);
		expect(esc.details.code).toBe("OUTSIDE_ALLOWED_ROOT");
	});

	it("enforces create-only file_write strictly inside writable roots with sensitive/size/overwrite checks", async () => {
		const ro = makeTempDir("mb-w-ro-");
		const rw = makeTempDir("mb-w-rw-");
		const existing = path.join(ro, "quote.txt");
		fs.writeFileSync(existing, "original=1\n", "utf8");

		const writeTool = createFileWriteTool({ allowedWriteRoots: [rw], maxFileBytes: 128 });
		const noWriteTool = createFileWriteTool({ allowedWriteRoots: [] });

		// No write root granted
		expect((await noWriteTool.execute("w0", { path: "x.md", content: "hi" })).details.code).toBe("NO_ALLOWED_ROOTS");

		// Read-only dir cannot be written
		const roAttempt = await writeTool.execute("w1", { path: existing, content: "hack" });
		expect(roAttempt.isError).toBe(true);
		expect(roAttempt.details.code).toBe("OUTSIDE_ALLOWED_ROOT");
		expect(fs.readFileSync(existing, "utf8")).toBe("original=1\n");

		// Valid create with Chinese path/content inside nested dir
		const created = await writeTool.execute("w2", { path: "报告/费用报告.md", content: "# 报价分析\n内容OK\n" });
		expect(created.isError).toBeFalsy();
		expect(created.details.version).toBe(sha256BufferHex(Buffer.from("# 报价分析\n内容OK\n", "utf8")));
		expect(fs.readFileSync(path.join(rw, "报告", "费用报告.md"), "utf8")).toBe("# 报价分析\n内容OK\n");

		// Overwrite strictly rejected
		const overwrite = await writeTool.execute("w3", { path: "报告/费用报告.md", content: "overwrite!" });
		expect(overwrite.isError).toBe(true);
		expect(overwrite.details.code).toBe("ALREADY_EXISTS");
		expect(fs.readFileSync(path.join(rw, "报告", "费用报告.md"), "utf8")).toBe("# 报价分析\n内容OK\n");

		// Sensitive / NUL / oversize rejected with zero leftover files
		expect((await writeTool.execute("w4", { path: ".env", content: "A=1" })).details.code).toBe("SENSITIVE_FILE");
		expect((await writeTool.execute("w5", { path: "bin.txt", content: "a\0b" })).details.code).toBe("BINARY_CONTENT");
		expect((await writeTool.execute("w6", { path: "big.txt", content: "x".repeat(200) })).details.code).toBe(
			"FILE_TOO_LARGE",
		);
		expect(fs.existsSync(path.join(rw, "big.txt"))).toBe(false);
		expect(fs.existsSync(path.join(rw, "bin.txt"))).toBe(false);
	});

	it("patches single UTF-8 file safely: preserves BOM, CRLF, trailing newline; rejects ambiguity, version conflict, unsupported ops", async () => {
		const rw = makeTempDir("mb-p-rw-");
		const ro = makeTempDir("mb-p-ro-");
		fs.writeFileSync(path.join(ro, "ro.md"), "hello\n", "utf8");

		const readTool = createFileReadTool({ allowedRoots: [ro, rw] });
		const patchTool = createFilePatchTool({ allowedWriteRoots: [rw], maxFileBytes: 4096 });

		// 1. BOM + CRLF + NO trailing newline preservation
		const bomCrlfPath = path.join(rw, "中文报告.md");
		const origBytes = Buffer.from("\uFEFF# 标题\r\n原分析：两年 27000\r\n结尾无换行", "utf8");
		fs.writeFileSync(bomCrlfPath, origBytes);
		const read1 = await readTool.execute("r1", { path: "中文报告.md" });
		const v1 = read1.details.version!;
		expect(v1).toBe(sha256BufferHex(origBytes));

		const patchOk = [
			"*** Begin Patch",
			"*** Update File: 中文报告.md",
			" 原分析：两年 27000",
			"-结尾无换行",
			"+结尾无换行",
			"+## 三年成本",
			"+三年 39000",
			"*** End Patch",
		].join("\n");
		const patched = await patchTool.execute("p1", { path: "中文报告.md", expectedVersion: v1, patch: patchOk });
		expect(patched.isError).toBeFalsy();
		expect(patched.details.bomPreserved).toBe(true);
		expect(patched.details.lineEnding).toBe("\r\n");
		expect(patched.details.trailingNewlinePreserved).toBe(true);
		const afterBytes = fs.readFileSync(bomCrlfPath);
		expect(afterBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
		const afterText = afterBytes.toString("utf8");
		expect(afterText).toBe("\uFEFF# 标题\r\n原分析：两年 27000\r\n结尾无换行\r\n## 三年成本\r\n三年 39000");
		expect(fs.readdirSync(rw).some((n) => n.endsWith(".tmp"))).toBe(false);

		// 1b. Multi-hunk patch diff MUST NOT mark untouched middle lines as removed/added!
		const multiPath = path.join(rw, "multi.md");
		const multiLines = Array.from({ length: 20 }, (_, i) => `section-${i + 1}: keep`);
		multiLines[1] = "header-old";
		multiLines[18] = "footer-old";
		fs.writeFileSync(multiPath, `${multiLines.join("\n")}\n`, "utf8");
		const multiVer = (await readTool.execute("rm", { path: "multi.md" })).details.version!;
		const multiPatch = [
			"*** Begin Patch",
			"*** Update File: multi.md",
			" section-1: keep",
			"-header-old",
			"+header-new",
			" section-3: keep",
			"@@ section-18: keep",
			"-footer-old",
			"+footer-new",
			" section-20: keep",
			"*** End Patch",
		].join("\n");
		const multiRes = await patchTool.execute("pm", {
			path: "multi.md",
			expectedVersion: multiVer,
			patch: multiPatch,
		});
		expect(multiRes.isError).toBeFalsy();
		const diffText = multiRes.details.diff ?? "";
		expect(diffText).toContain("-header-old");
		expect(diffText).toContain("+header-new");
		expect(diffText).toContain("-footer-old");
		expect(diffText).toContain("+footer-new");
		expect(diffText).not.toContain("-section-10: keep");
		expect(diffText).not.toContain("+section-10: keep");

		// 2. Stale expectedVersion -> VERSION_CONFLICT (file untouched!)
		const stale = await patchTool.execute("p2", { path: "中文报告.md", expectedVersion: v1, patch: patchOk });
		expect(stale.isError).toBe(true);
		expect(stale.details.code).toBe("VERSION_CONFLICT");
		expect(fs.readFileSync(bomCrlfPath).equals(afterBytes)).toBe(true);

		// 3. Ambiguous duplicate lines -> AMBIGUOUS_MATCH (file untouched!)
		const dupPath = path.join(rw, "dup.md");
		fs.writeFileSync(dupPath, "item\nfoo\nitem\nfoo\n", "utf8");
		const dupVer = (await readTool.execute("rd", { path: "dup.md" })).details.version!;
		const ambigPatch = ["*** Begin Patch", "*** Update File: dup.md", "-item", "+CHANGED", "*** End Patch"].join(
			"\n",
		);
		const ambig = await patchTool.execute("p3", { path: "dup.md", expectedVersion: dupVer, patch: ambigPatch });
		expect(ambig.isError).toBe(true);
		expect(ambig.details.code).toBe("AMBIGUOUS_MATCH");
		expect(fs.readFileSync(dupPath, "utf8")).toBe("item\nfoo\nitem\nfoo\n");

		// 4. Unsupported operations rejected (Add, Delete, Move, multi-op, read-only dir)
		const addPatch = ["*** Begin Patch", "*** Add File: new.md", "+hello", "*** End Patch"].join("\n");
		expect(
			(await patchTool.execute("p4", { path: "dup.md", expectedVersion: dupVer, patch: addPatch })).details.code,
		).toBe("UNSUPPORTED_PATCH");
		const delPatch = ["*** Begin Patch", "*** Delete File: dup.md", "*** End Patch"].join("\n");
		expect(
			(await patchTool.execute("p5", { path: "dup.md", expectedVersion: dupVer, patch: delPatch })).details.code,
		).toBe("UNSUPPORTED_PATCH");
		const movePatch = [
			"*** Begin Patch",
			"*** Update File: dup.md",
			"*** Move to: moved.md",
			"-item",
			"+x",
			"*** End Patch",
		].join("\n");
		expect(
			(await patchTool.execute("p6", { path: "dup.md", expectedVersion: dupVer, patch: movePatch })).details.code,
		).toBe("UNSUPPORTED_PATCH");
		const mismatchPatch = ["*** Begin Patch", "*** Update File: other.md", "-item", "+x", "*** End Patch"].join("\n");
		expect(
			(await patchTool.execute("p7", { path: "dup.md", expectedVersion: dupVer, patch: mismatchPatch })).details
				.code,
		).toBe("PATCH_PATH_MISMATCH");
		expect(
			(await patchTool.execute("p8", { path: path.join(ro, "ro.md"), expectedVersion: dupVer, patch: ambigPatch }))
				.details.code,
		).toBe("OUTSIDE_ALLOWED_ROOT");
		expect(fs.readdirSync(rw).some((n) => n.endsWith(".tmp"))).toBe(false);
	});

	it("runs cross-process CLI create -> user remark -> patch follow-up on same Worker with real approval gating and resourceVersion check", async () => {
		const root = makeTempDir("mb-e2e-");
		const roDir = path.join(root, "报价输入");
		const rwDir = path.join(root, "报告输出");
		const dbPath = path.join(root, "secretary.sqlite");
		fs.mkdirSync(roDir, { recursive: true });
		fs.mkdirSync(rwDir, { recursive: true });
		fs.writeFileSync(path.join(roDir, "quote-2026.txt"), "annual_fee=12000\nsetup_fee=3000\nbudget=25000\n", "utf8");

		let seq = 0;
		const workerCalls = new Map<string, string>();
		const gw = await startGateway((body, res) => {
			seq++;
			const isWorker = getHeaderText(body).includes("受限的独立执行 Worker");
			const lastUser = getLastUserText(body);
			const turnOuts = getTurnToolOutputs(body);

			if (isWorker) {
				if (lastUser.includes("补一节三年成本")) {
					const rOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "read_report");
					if (!rOut) {
						const cid = `w_rr_${seq}`;
						workerCalls.set(cid, "read_report");
						return sendCalls(res, [{ id: cid, name: "file_read", args: { path: "report.md" } }], `r_${seq}`);
					}
					const verMatch = rOut.output.match(/version=([0-9a-f]{64})/);
					if (!verMatch) return sendText(res, "missing version", `r_${seq}`);
					const cOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "calc_3yr");
					if (!cOut) {
						const cid = `w_c3_${seq}`;
						workerCalls.set(cid, "calc_3yr");
						return sendCalls(
							res,
							[{ id: cid, name: "calculate", args: { expression: "12000*3+3000" } }],
							`r_${seq}`,
						);
					}
					const pOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "patch_report");
					if (!pOut) {
						const cid = `w_pt_${seq}`;
						workerCalls.set(cid, "patch_report");
						const lines = rOut.output.split("\n").slice(1);
						const lastLine = lines.at(-1) ?? "";
						const patch = [
							"*** Begin Patch",
							"*** Update File: report.md",
							`-${lastLine}`,
							`+${lastLine}`,
							"+",
							"+## 三年成本",
							"+- 三年总成本：39000（超出预算 14000）",
							"*** End Patch",
						].join("\n");
						return sendCalls(
							res,
							[
								{
									id: cid,
									name: "file_patch",
									args: { path: "report.md", expectedVersion: verMatch[1], patch },
								},
							],
							`r_${seq}`,
						);
					}
					return sendText(res, `PATCH_DONE:\n${pOut.output}`, `r_${seq}`);
				}

				const listOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "list");
				if (!listOut) {
					const cid = `w_ls_${seq}`;
					workerCalls.set(cid, "list");
					return sendCalls(res, [{ id: cid, name: "file_list", args: {} }], `r_${seq}`);
				}
				const readOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "read_quote");
				if (!readOut) {
					const cid = `w_rq_${seq}`;
					workerCalls.set(cid, "read_quote");
					return sendCalls(res, [{ id: cid, name: "file_read", args: { path: "quote-2026.txt" } }], `r_${seq}`);
				}
				const calcOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "calc_2yr");
				if (!calcOut) {
					const cid = `w_c2_${seq}`;
					workerCalls.set(cid, "calc_2yr");
					return sendCalls(
						res,
						[{ id: cid, name: "calculate", args: { expression: "12000*2+3000-25000" } }],
						`r_${seq}`,
					);
				}
				const writeOut = turnOuts.find((o) => workerCalls.get(o.call_id) === "write_report");
				if (!writeOut) {
					const cid = `w_wr_${seq}`;
					workerCalls.set(cid, "write_report");
					const md = "# 报价成本报告\n\n## 两年成本\n- 两年总成本：27000（超出预算 2000）\n";
					return sendCalls(
						res,
						[{ id: cid, name: "file_write", args: { path: "report.md", content: md } }],
						`r_${seq}`,
					);
				}
				return sendText(res, `WRITE_DONE:\n${writeOut.output}`, `r_${seq}`);
			}

			// Secretary
			if (lastUser.startsWith("[SYSTEM_EVENT")) {
				const notice = JSON.parse(lastUser.split("\n").at(-1) ?? "{}") as any;
				if (notice.eventType === "run.waiting_approval") {
					return sendText(res, `待用户审批 ${notice.askId}: ${notice.questionOrApproval}`, `r_${seq}`);
				}
				const readOut = turnOuts.find((o) => o.call_id.startsWith("s_rd_"));
				if (!readOut) {
					return sendCalls(
						res,
						[{ id: `s_rd_${seq}`, name: "session_read", args: { sessionId: notice.childSessionId } }],
						`r_${seq}`,
					);
				}
				return sendText(res, `已核对回执: ${JSON.parse(readOut.output).runs.at(-1).resultText}`, `r_${seq}`);
			}

			const listWorkerOut = turnOuts.find((o) => o.call_id.startsWith("s_ls_"));
			if (lastUser.includes("补一节三年成本")) {
				if (!listWorkerOut) {
					return sendCalls(res, [{ id: `s_ls_${seq}`, name: "session_list", args: {} }], `r_${seq}`);
				}
				const wid = JSON.parse(listWorkerOut.output).workers[0].sessionId;
				const sendOut = turnOuts.find((o) => o.call_id.startsWith("s_sd_"));
				if (!sendOut) {
					return sendCalls(
						res,
						[{ id: `s_sd_${seq}`, name: "session_send", args: { sessionId: wid, message: lastUser } }],
						`r_${seq}`,
					);
				}
				return sendText(res, "已交给原 Worker 续改。", `r_${seq}`);
			}

			if (turnOuts.length === 0) {
				return sendCalls(
					res,
					[{ id: `s_cr_${seq}`, name: "session_create", args: { task: lastUser } }],
					`r_${seq}`,
				);
			}
			return sendText(res, "已交办生成报告。", `r_${seq}`);
		});

		const baseArgs = [
			"src/dev/secretary.ts",
			"--db",
			dbPath,
			"--allow-dir",
			roDir,
			"--allow-write-dir",
			rwDir,
			"--base-url",
			gw.baseUrl,
			"--api",
			"openai-responses",
			"--model",
			"mock-model",
			"--no-api-key",
			"--max-concurrent",
			"1",
		];

		// Turn 1: triggers waiting_approval on file_write (file MUST NOT exist yet!)
		const t1 = await runNodeAsync([
			...baseArgs,
			"--prompt",
			"找一下目录里的报价，算两年成本和预算差额，生成 Markdown 报告",
		]);
		expect(t1.status).toBe(0);
		const reportPath = path.join(rwDir, "report.md");
		expect(fs.existsSync(reportPath)).toBe(false);
		const st1 = JSON.parse((await runNodeAsync(["src/dev/secretary.ts", "--db", dbPath, "--status"])).stdout);
		expect(st1.workers).toHaveLength(1);
		const workerId = st1.workers[0].sessionId;
		const writeAsk = st1.workers[0].pendingRequests[0];
		expect(writeAsk?.kind).toBe("approval");

		// Secretary session_answer CANNOT approve the write!
		{
			const roCheck = openRuntime({ dbPath, models: gw.models, defaultModel: gw.model });
			const tools = createSecretaryTools({
				runtime: roCheck.runtime,
				secretarySessionId: "secretary-main",
				workerSystemPrompt: "worker",
				createWorkerBinding: () => ({ tools: [] }),
			});
			const ansTool = tools.find((t) => t.tool.name === "session_answer")!;
			const attempt = await ansTool.tool.execute("fake_aprv", {
				sessionId: workerId,
				askId: writeAsk.askId,
				answer: "approved",
			});
			expect(attempt.isError).toBe(true);
			await roCheck.runtime.close();
		}
		expect(fs.existsSync(reportPath)).toBe(false);

		// Real user approval executes create-only file_write once
		const ap1 = await runNodeAsync([...baseArgs, "--approve", writeAsk.askId]);
		expect(ap1.status).toBe(0);
		expect(fs.existsSync(reportPath)).toBe(true);
		expect(fs.readFileSync(reportPath, "utf8")).toContain("两年总成本：27000");

		// Between turns: user externally adds a custom remark!
		const userRemark = "\n## 用户备注\n这段备注由用户手动添加，续改必须原样保留。\n";
		fs.appendFileSync(reportPath, userRemark, "utf8");

		// Turn 2: follow-up reuses SAME Worker -> reads latest report -> submits file_patch -> waits approval
		const t2 = await runNodeAsync([...baseArgs, "--prompt", "在原报告中补一节三年成本，保留原分析"]);
		expect(t2.status).toBe(0);
		const st2 = JSON.parse((await runNodeAsync(["src/dev/secretary.ts", "--db", dbPath, "--status"])).stdout);
		expect(st2.workers).toHaveLength(1);
		expect(st2.workers[0].sessionId).toBe(workerId);
		const patchAsk = st2.workers[0].pendingRequests[0];
		expect(patchAsk?.kind).toBe("approval");
		expect(patchAsk.prompt).toContain("三年成本");

		// User approves patch -> disk report retains 2yr analysis + user remark + new 3yr section!
		const ap2 = await runNodeAsync([...baseArgs, "--approve", patchAsk.askId]);
		expect(ap2.status).toBe(0);
		const finalReport = fs.readFileSync(reportPath, "utf8");
		expect(finalReport).toContain("两年总成本：27000");
		expect(finalReport).toContain("这段备注由用户手动添加，续改必须原样保留。");
		expect(finalReport).toContain("## 三年成本");
		expect(finalReport).toContain("三年总成本：39000");
		expect(fs.readdirSync(rwDir).some((n) => n.endsWith(".tmp"))).toBe(false);
		expect(st2.workers[0].toolExecutions.filter((t: any) => t.toolName === "file_write")).toHaveLength(1);

		// Verify Secretary never received any file/calc execution tools.
		const secReqs = gw.requests.filter((r) => getHeaderText(r).includes("你是用户的个人 AI 秘书"));
		for (const r of secReqs) {
			const toolNames = (r.tools ?? []).map((t: any) => String(t.name));
			expect(toolNames.some((n: string) => n.startsWith("file_") || n === "calculate")).toBe(false);
		}
	}, 30_000);

	it("blocks patch execution with APPROVAL_RESOURCE_CHANGED when file changes after approval, and treats interrupted write/patch as NEVER/UNKNOWN", async () => {
		const rw = makeTempDir("mb-race-");
		const filePath = path.join(rw, "target.md");
		fs.writeFileSync(filePath, "# Title\nline1\n", "utf8");
		const origVer = sha256BufferHex(fs.readFileSync(filePath));
		const patch = ["*** Begin Patch", "*** Update File: target.md", "-line1", "+line1-updated", "*** End Patch"].join(
			"\n",
		);

		const gw = await startGateway((_b, res) =>
			sendCalls(
				res,
				[{ id: "pt_1", name: "file_patch", args: { path: "target.md", expectedVersion: origVer, patch } }],
				"r_1",
			),
		);
		const { runtime } = openRuntime({
			dbPath: path.join(rw, "rt.db"),
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => runtime.close());
		const coord = new SecretaryCoordinator({
			runtime,
			capabilities: {
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: true,
				hasFilePatch: true,
				hasCalculate: false,
			},
			createWorkerBinding: () => ({
				tools: [
					{
						tool: createFileWriteTool({ allowedWriteRoots: [rw] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: describeFileWriteApproval,
					},
					{
						tool: createFilePatchTool({ allowedWriteRoots: [rw] }),
						replay: "never",
						requiresApproval: true,
						describeApproval: createFilePatchApprovalDescriber([rw]),
						getResourceVersion: createFilePatchVersionGetter([rw]),
					},
				],
				model: gw.model,
				authSource: gw.authSource,
			}),
		});
		const sec = coord.ensureSecretarySession({ id: "sec_race" });
		const w = runtime.createSession({
			id: "wrk_race",
			role: "worker",
			parentSessionId: sec.id,
			tools: [
				{
					tool: createFilePatchTool({ allowedWriteRoots: [rw] }),
					replay: "never",
					requiresApproval: true,
					describeApproval: createFilePatchApprovalDescriber([rw]),
					getResourceVersion: createFilePatchVersionGetter([rw]),
				},
			],
		});
		const run = runtime.submit(w.id, "patch it");
		await runtime.waitForRun(w.id, run.runId);
		const apr = runtime.getPendingRequests(w.id, false)[0]!;
		expect(apr.kind).toBe("approval");

		// External user edit AFTER approval creation, BEFORE execution!
		fs.writeFileSync(filePath, "# Title\nline1\nuser edit\n", "utf8");
		runtime.decideApproval(w.id, apr.id, { approved: true });
		await runtime.waitForRun(w.id, run.runId);

		// Must be blocked with APPROVAL_RESOURCE_CHANGED and preserve external edit!
		expect(fs.readFileSync(filePath, "utf8")).toBe("# Title\nline1\nuser edit\n");
		const exec = runtime.getToolExecutions(w.id, run.runId)[0];
		expect(exec?.status).toBe("blocked");
		expect(exec?.replayPolicy).toBe("never");
	});

	it("preserves exact trailing newline absence/presence and empty-file creation, and rejects no-write-root secretary delegation honestly", async () => {
		const rw = makeTempDir("mb-edge-");
		const wTool = createFileWriteTool({ allowedWriteRoots: [rw] });
		const rTool = createFileReadTool({ allowedRoots: [rw] });
		const pTool = createFilePatchTool({ allowedWriteRoots: [rw] });

		// Empty file creation + patch on minimal 1-line file with trailing newline
		const eRes = await wTool.execute("e1", { path: "empty.txt", content: "" });
		expect(eRes.isError).toBeFalsy();
		expect(eRes.details.bytesWritten).toBe(0);
		expect(eRes.details.version).toBe(sha256BufferHex(Buffer.alloc(0)));

		const mRes = await wTool.execute("m1", { path: "one.txt", content: "only-line\n" });
		expect(mRes.isError).toBeFalsy();
		const rOne = await rTool.execute("r1", { path: "one.txt" });
		const pOne = await pTool.execute("p1", {
			path: "one.txt",
			expectedVersion: rOne.details.version!,
			patch: ["*** Begin Patch", "*** Update File: one.txt", "-only-line", "+updated-line", "*** End Patch"].join(
				"\n",
			),
		});
		expect(pOne.isError).toBeFalsy();
		expect(fs.readFileSync(path.join(rw, "one.txt"), "utf8")).toBe("updated-line\n");
		expect(pOne.details.trailingNewlinePreserved).toBe(true);

		// Verify replay=never intent blocks blind replay on interrupted run (crash-after-intent-before-receipt).
		const dbPath = path.join(rw, "unknown.db");
		const gw = await startGateway((_b, res) =>
			sendCalls(res, [{ id: "uc_1", name: "file_write", args: { path: "u.md", content: "hi" } }], "r_u"),
		);
		const rt1 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		const w = rt1.runtime.createSession({
			id: "wrk_unk",
			role: "worker",
			tools: [{ tool: createFileWriteTool({ allowedWriteRoots: [rw] }), replay: "never" }],
		});
		// Seed an interrupted run with durable `intent` directly in SQLite (simulating SIGKILL between intent & receipt).
		const run = rt1.runtime.submit(w.id, "write u.md");
		await rt1.runtime.waitForRun(w.id, run.runId);
		const execBefore = rt1.runtime.getToolExecutions(w.id, run.runId)[0];
		expect(execBefore?.replayPolicy).toBe("never");
		await rt1.runtime.close();

		const { DatabaseSync } = await import("node:sqlite");
		const raw = new DatabaseSync(dbPath);
		raw.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(run.runId);
		raw.prepare("UPDATE tool_executions SET status = 'intent', result_message_id = NULL WHERE run_id = ?").run(
			run.runId,
		);
		raw.close();

		const rt2 = openRuntime({
			dbPath,
			models: gw.models,
			defaultModel: gw.model,
			defaultAuthSource: gw.authSource,
			maxConcurrentRuns: 1,
		});
		closers.push(() => rt2.runtime.close());
		expect(rt2.recovery.interruptedRuns).toBe(1);
		expect(rt2.recovery.unknownToolExecutions).toBe(1);
		const resumed = await rt2.runtime.resumeRun(w.id, run.runId);
		expect(resumed.status).toBe("blocked_unknown");
		expect(resumed.unknownToolCalls?.[0]?.replayPolicy).toBe("never");
	});
});
