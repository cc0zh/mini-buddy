import { listenFetchLoopback } from "../../src/dev/loopback.ts";
import { createCustomOpenAIProvider, createModelRegistry, selectConfiguredModel } from "../../src/model/index.ts";

/**
 * Pure request-driven loopback SSE gateway for M9 offline evaluation.
 * ANTI-CHEAT INVARIANT: Never imports fixtures, checker, or ground truth.
 * Every parsed policy rule, quote row, correction, and arithmetic result comes
 * strictly from `body.input` inside the HTTP request it receives.
 */

export interface GatewayTelemetry {
	totalRequests: number;
	secretaryRequests: number;
	workerRequests: number;
	totalRequestUtf8Bytes: number;
	secretaryRequestUtf8Bytes: number;
	secretaryToolSchemaUtf8Bytes: number;
	secretaryInputUtf8Bytes: number;
	secretaryHasHistoryRead: boolean;
	workerRequestUtf8Bytes: number;
	workerToolSchemaUtf8Bytes: number;
	workerInputUtf8Bytes: number;
	workerHasHistoryRead: boolean;
	totalResponseUtf8Bytes: number;
	foldedMarkerRequests: number;
	workerFoldedMarkerRequests: number;
	maxObservedWorkerOverlap: number;
	workerOverlapMs: number;
	workerIntervals: Array<{ role: string; startMs: number; endMs: number; requestBytes: number; folded: boolean }>;
	/** Observed strictly on the wire during `requirePoReference` synthesis turns. */
	foldedOutOfViewForRecall: boolean;
	foldObservedAtMs?: number;
	historyReadAfterFold: number;
	fileReadAfterFold: number;
	injectedFaultCount: number;
	injectedFaultStatuses: number[];
	injectedFaultRoles: Array<"secretary" | "worker">;
	errors: string[];
}

export interface EvalGatewayHandle {
	baseUrl: string;
	models: Awaited<ReturnType<typeof createModelRegistry>>;
	model: Awaited<ReturnType<typeof selectConfiguredModel>>["model"];
	authSource: string;
	telemetry: GatewayTelemetry;
	close(): Promise<void>;
}

interface ItemRow {
	id: string;
	category: string;
	unitPrice: number;
	qty: number;
}

interface PolicyRow {
	taxRate: number;
	flatShippingFee: number;
	shippingWaiverMin: number;
	approvalRequiredOver: number;
	excludedCategories: string[];
}

function getItems(body: Record<string, any>): any[] {
	return Array.isArray(body.input) ? body.input : [];
}

function isSecretaryReq(body: Record<string, any>): boolean {
	return Array.isArray(body.tools) && body.tools.some((t: any) => t?.name === "session_create");
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c: any) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : ""))
		.join("");
}

function getUserTexts(body: Record<string, any>): string[] {
	return getItems(body)
		.filter((x) => x?.role === "user")
		.map((x) => extractText(x.content));
}

function getOutputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (Array.isArray(output)) return extractText(output);
	return JSON.stringify(output ?? "");
}

function getAllToolOutputs(body: Record<string, any>): Array<{ call_id: string; output: string }> {
	return getItems(body)
		.filter((x) => x?.type === "function_call_output")
		.map((x) => ({ call_id: String(x.call_id ?? ""), output: getOutputText(x.output) }));
}

function getTurnOutputs(body: Record<string, any>): Array<{ call_id: string; output: string }> {
	const items = getItems(body);
	let lastUserIdx = -1;
	for (let i = items.length - 1; i >= 0; i--) {
		if (items[i]?.role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	return items
		.slice(lastUserIdx + 1)
		.filter((x) => x?.type === "function_call_output")
		.map((x) => ({ call_id: String(x.call_id ?? ""), output: getOutputText(x.output) }));
}

function parseCalcNumber(text: string): number {
	const m = text.match(/=\s*(-?\d+(?:\.\d+)?)/) ?? text.match(/(-?\d+(?:\.\d+)?)/);
	if (!m) throw new Error(`Cannot parse calculate output: ${text.slice(0, 120)}`);
	return Number(m[1]);
}

function parsePolicyFromToolOutput(text: string): PolicyRow | undefined {
	const start = text.indexOf("[POLICY_RULES_START]");
	const end = text.indexOf("[POLICY_RULES_END]");
	if (start < 0 || end <= start) return undefined;
	const map = new Map<string, string>();
	for (const rawLine of text.slice(start, end).split(/\r?\n/)) {
		const line = rawLine.trim();
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		map.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1).trim());
	}
	const taxRate = Number(map.get("tax_rate"));
	const flatShippingFee = Number(map.get("flat_shipping_fee"));
	const shippingWaiverMin = Number(map.get("shipping_waiver_min"));
	const approvalRequiredOver = Number(map.get("approval_required_over"));
	if (
		!Number.isFinite(taxRate) ||
		!Number.isFinite(flatShippingFee) ||
		!Number.isFinite(shippingWaiverMin) ||
		!Number.isFinite(approvalRequiredOver)
	) {
		return undefined;
	}
	const excludedCategories = (map.get("excluded_categories") ?? "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s && s !== "none");
	return { taxRate, flatShippingFee, shippingWaiverMin, approvalRequiredOver, excludedCategories };
}

function parseQuotesFromToolOutput(text: string): ItemRow[] | undefined {
	const start = text.indexOf("[QUOTE_ITEMS_START]");
	const end = text.indexOf("[QUOTE_ITEMS_END]");
	if (start < 0 || end <= start) return undefined;
	const rows: ItemRow[] = [];
	for (const rawLine of text.slice(start, end).split(/\r?\n/)) {
		const line = rawLine.trim();
		const parts = line.split("|").map((s) => s.trim());
		if (parts.length < 5 || parts[0].toUpperCase() !== "ITEM") continue;
		const unitPrice = Number(parts[3]);
		const qty = Number(parts[4]);
		if (!Number.isFinite(unitPrice) || !Number.isSafeInteger(qty)) continue;
		rows.push({ id: parts[1], category: parts[2].toLowerCase(), unitPrice, qty });
	}
	return rows.length > 0 ? rows : undefined;
}

function parseCorrectionFromText(text: string): { itemId: string; newQty: number } | undefined {
	const normalized = text.replace(/：/g, ":").replace(/\s+/g, " ").trim();
	const m = /把\s*([A-Za-z0-9_-]+)\s*的(?:采购)?数量(?:从\s*\d+\s*)?改为\s*(\d+)/.exec(normalized);
	if (!m) return undefined;
	return { itemId: m[1], newQty: Number(m[2]) };
}

function extractJsonTag<T>(texts: readonly string[], tag: string): T | undefined {
	const re = new RegExp(`${tag}=([\\s\\S]*?)\\[/END_${tag}\\]`);
	for (let i = texts.length - 1; i >= 0; i--) {
		const m = re.exec(texts[i]);
		if (m) {
			try {
				return JSON.parse(m[1]) as T;
			} catch {
				// Keep scanning earlier messages.
			}
		}
	}
	return undefined;
}

function extractAssistantTexts(body: Record<string, any>): string[] {
	const out: string[] = [];
	for (const item of getItems(body)) {
		if (item?.type === "message" && item?.role === "assistant") {
			const txt = extractText(item.content);
			if (txt) out.push(txt);
		} else if (item?.role === "assistant") {
			const txt = extractText(item.content);
			if (txt) out.push(txt);
		}
	}
	return out;
}

function computeOverlapDurationMs(intervals: ReadonlyArray<{ startMs: number; endMs: number }>): number {
	const points: Array<{ t: number; delta: number }> = [];
	for (const iv of intervals) {
		if (iv.endMs <= iv.startMs) continue;
		points.push({ t: iv.startMs, delta: 1 }, { t: iv.endMs, delta: -1 });
	}
	points.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
	let active = 0;
	let overlapMs = 0;
	for (let i = 0; i < points.length; i++) {
		if (i > 0 && active >= 2) {
			overlapMs += points[i].t - points[i - 1].t;
		}
		active += points[i].delta;
	}
	return overlapMs;
}

function formatSseWriter() {
	let bytes = 0;
	const write = (res: import("node:http").ServerResponse, event: string, data: unknown) => {
		const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		bytes += Buffer.byteLength(chunk, "utf8");
		res.write(chunk);
	};
	const complete = (res: import("node:http").ServerResponse, id: string) => {
		write(res, "response.completed", {
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			},
		});
		res.end();
		return bytes;
	};
	const sendCalls = (
		res: import("node:http").ServerResponse,
		calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
		id: string,
	) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		calls.forEach((call, output_index) => {
			const raw = JSON.stringify(call.args);
			const item = { id: `fc_${call.id}`, type: "function_call", call_id: call.id, name: call.name };
			write(res, "response.output_item.added", {
				type: "response.output_item.added",
				output_index,
				item: { ...item, arguments: "", status: "in_progress" },
			});
			write(res, "response.function_call_arguments.delta", {
				type: "response.function_call_arguments.delta",
				item_id: item.id,
				output_index,
				delta: raw,
			});
			write(res, "response.output_item.done", {
				type: "response.output_item.done",
				output_index,
				item: { ...item, arguments: raw, status: "completed" },
			});
		});
		return complete(res, id);
	};
	const sendText = (res: import("node:http").ServerResponse, text: string, id: string) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const item = { id: `msg_${id}`, type: "message", role: "assistant" };
		write(res, "response.output_item.added", {
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		});
		write(res, "response.output_text.delta", {
			type: "response.output_text.delta",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			delta: text,
		});
		write(res, "response.output_item.done", {
			type: "response.output_item.done",
			output_index: 0,
			item: {
				...item,
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		});
		return complete(res, id);
	};
	return { sendCalls, sendText };
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function extractWorkerIdsFromHistory(body: Record<string, any>): { policySid?: string; quotesSid?: string } {
	let policySid: string | undefined;
	let quotesSid: string | undefined;
	for (const out of getAllToolOutputs(body)) {
		if (out.call_id === "sec_create_policy" || out.call_id === "sec_create_quotes") {
			try {
				const parsed = JSON.parse(out.output);
				if (typeof parsed.sessionId === "string") {
					if (out.call_id === "sec_create_policy") policySid = parsed.sessionId;
					else quotesSid = parsed.sessionId;
				}
			} catch {
				// Ignore non-JSON.
			}
		}
	}
	return { policySid, quotesSid };
}

function extractCompletedFactsFromSessionReads(body: Record<string, any>): {
	policy?: PolicyRow;
	quotes?: ItemRow[];
	quotesCorrected: boolean;
} {
	let policy: PolicyRow | undefined;
	let quotes: ItemRow[] | undefined;
	let quotesCorrected = false;

	for (const out of getAllToolOutputs(body)) {
		if (!out.call_id.startsWith("sec_read_")) continue;
		try {
			const snap = JSON.parse(out.output);
			const runs: Array<{ resultText?: string; status?: string }> = Array.isArray(snap.runs) ? snap.runs : [];
			const latestRun = runs[runs.length - 1];
			if (!latestRun) continue;
			for (const r of runs) {
				if (typeof r.resultText !== "string") continue;
				const p = extractJsonTag<PolicyRow>([r.resultText], "POLICY_JSON");
				if (p) policy = p;
				const q = extractJsonTag<ItemRow[]>([r.resultText], "QUOTES_JSON");
				if (q) quotes = q;
				if (r.resultText.includes("CORRECTION_APPLIED=true")) {
					quotesCorrected = true;
				}
			}
		} catch {
			// Ignore non-JSON snapshots.
		}
	}
	return { policy, quotes, quotesCorrected };
}

function wasSynthesisDispatched(body: Record<string, any>): boolean {
	return getItems(body).some(
		(it) => it?.type === "function_call" && typeof it.call_id === "string" && it.call_id === "sec_send_synth",
	);
}

function wasCorrectionDispatched(body: Record<string, any>): boolean {
	return getItems(body).some(
		(it) => it?.type === "function_call" && typeof it.call_id === "string" && it.call_id === "sec_send_corr",
	);
}

export async function startEvalGateway(opts: {
	simulatedWorkerDelayMs: number;
	modelId?: string;
	requirePoReference?: boolean;
	recallStrategy?: "history_read" | "file_read";
	injectHttpError?: (ctx: {
		isSecretary: boolean;
		seq: number;
		roleAttempt: number;
	}) => { status: number; message: string } | undefined;
	holdSecretaryResponse?: (ctx: {
		body: Record<string, any>;
		lastUser: string;
		seq: number;
		signal: AbortSignal;
	}) => Promise<void>;
}): Promise<EvalGatewayHandle> {
	const requirePoRef = Boolean(opts.requirePoReference);
	const recallStrategy = opts.recallStrategy ?? "history_read";
	const { server, baseUrl, close } = await listenFetchLoopback();
	const telemetry: GatewayTelemetry = {
		totalRequests: 0,
		secretaryRequests: 0,
		workerRequests: 0,
		totalRequestUtf8Bytes: 0,
		secretaryRequestUtf8Bytes: 0,
		secretaryToolSchemaUtf8Bytes: 0,
		secretaryInputUtf8Bytes: 0,
		secretaryHasHistoryRead: false,
		workerRequestUtf8Bytes: 0,
		workerToolSchemaUtf8Bytes: 0,
		workerInputUtf8Bytes: 0,
		workerHasHistoryRead: false,
		totalResponseUtf8Bytes: 0,
		foldedMarkerRequests: 0,
		workerFoldedMarkerRequests: 0,
		maxObservedWorkerOverlap: 0,
		workerOverlapMs: 0,
		workerIntervals: [],
		foldedOutOfViewForRecall: false,
		historyReadAfterFold: 0,
		fileReadAfterFold: 0,
		injectedFaultCount: 0,
		injectedFaultStatuses: [],
		injectedFaultRoles: [],
		errors: [],
	};
	let activeWorkers = 0;
	let reqSeq = 0;

	function parsePoRefFromText(text: string): string | undefined {
		const start = text.indexOf("[MEMO_REF_START]");
		const end = text.indexOf("[MEMO_REF_END]");
		if (start < 0 || end <= start) return undefined;
		for (const rawLine of text.slice(start, end).split(/\r?\n/)) {
			const line = rawLine.trim();
			const eq = line.indexOf("=");
			if (eq <= 0) continue;
			if (line.slice(0, eq).trim().toLowerCase() === "po_reference") {
				const val = line.slice(eq + 1).trim();
				return val.length > 0 ? val : undefined;
			}
		}
		return undefined;
	}

	function extractFoldedQuotesRef(body: Record<string, any>): string | undefined {
		for (const out of getAllToolOutputs(body)) {
			if (out.output.includes("[folded_tool_result") && out.output.includes("vendor_quotes.txt")) {
				const m = /ref=\\?"(msg:\d+)\\?"/.exec(out.output);
				if (m) return m[1];
			}
		}
		return undefined;
	}

	server.on("request", (req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", async () => {
			const rawBuf = Buffer.concat(chunks);
			const raw = rawBuf.toString("utf8");
			const seq = ++reqSeq;
			const reqBytes = rawBuf.byteLength;
			const hasFolded = raw.includes("[folded_tool_result");
			const writer = formatSseWriter();
			let workerEntered = false;
			let workerStartMs = 0;
			let workerRole = "worker";

			try {
				const body = JSON.parse(raw || "{}") as Record<string, any>;
				const isSec = isSecretaryReq(body);
				const toolBytes = Buffer.byteLength(JSON.stringify(body.tools ?? []), "utf8");
				const inputBytes = Buffer.byteLength(JSON.stringify(body.input ?? []), "utf8");
				const hasHr = Array.isArray(body.tools) && body.tools.some((t: any) => t?.name === "history_read");

				telemetry.totalRequests++;
				telemetry.totalRequestUtf8Bytes += reqBytes;
				if (hasFolded) telemetry.foldedMarkerRequests++;

				if (isSec) {
					telemetry.secretaryRequests++;
					telemetry.secretaryRequestUtf8Bytes += reqBytes;
					telemetry.secretaryToolSchemaUtf8Bytes += toolBytes;
					telemetry.secretaryInputUtf8Bytes += inputBytes;
					if (hasHr) telemetry.secretaryHasHistoryRead = true;
				} else {
					telemetry.workerRequests++;
					telemetry.workerRequestUtf8Bytes += reqBytes;
					telemetry.workerToolSchemaUtf8Bytes += toolBytes;
					telemetry.workerInputUtf8Bytes += inputBytes;
					if (hasHr) telemetry.workerHasHistoryRead = true;
					if (hasFolded) telemetry.workerFoldedMarkerRequests++;
					const allText = JSON.stringify(getItems(body));
					workerRole = allText.includes("policy_memo.txt") ? "worker-policy" : "worker-quotes";
					workerEntered = true;
					workerStartMs = performance.now();
					activeWorkers++;
					if (activeWorkers > telemetry.maxObservedWorkerOverlap) {
						telemetry.maxObservedWorkerOverlap = activeWorkers;
					}
					if (opts.simulatedWorkerDelayMs > 0) {
						await sleep(opts.simulatedWorkerDelayMs);
					}
				}

				const roleAttempt = isSec ? telemetry.secretaryRequests : telemetry.workerRequests;
				const fault = opts.injectHttpError?.({ isSecretary: isSec, seq, roleAttempt });
				if (fault) {
					telemetry.injectedFaultCount++;
					telemetry.injectedFaultStatuses.push(fault.status);
					telemetry.injectedFaultRoles.push(isSec ? "secretary" : "worker");
					const payload = JSON.stringify({ error: { message: fault.message, type: "server_error" } });
					telemetry.totalResponseUtf8Bytes += Buffer.byteLength(payload, "utf8");
					res.writeHead(fault.status, { "content-type": "application/json" });
					res.end(payload);
					return;
				}

				if (isSec && opts.holdSecretaryResponse) {
					const userTexts = getUserTexts(body);
					const lastUser = userTexts[userTexts.length - 1] ?? "";
					const ac = new AbortController();
					const onResClose = () => {
						if (!res.writableEnded) ac.abort();
					};
					res.on("close", onResClose);
					try {
						await opts.holdSecretaryResponse({ body, lastUser, seq, signal: ac.signal });
					} finally {
						res.off("close", onResClose);
					}
					if (ac.signal.aborted || res.destroyed || res.writableEnded) {
						return;
					}
				}

				let respBytes = 0;
				if (isSec) {
					respBytes = handleSecretary(body, res, seq, writer);
				} else {
					respBytes = handleWorker(body, res, seq, writer);
				}
				telemetry.totalResponseUtf8Bytes += respBytes;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				telemetry.errors.push(msg);
				if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
				if (!res.writableEnded) res.end(JSON.stringify({ error: { message: msg } }));
			} finally {
				if (workerEntered) {
					const endMs = performance.now();
					activeWorkers--;
					telemetry.workerIntervals.push({
						role: workerRole,
						startMs: workerStartMs,
						endMs,
						requestBytes: reqBytes,
						folded: hasFolded,
					});
					telemetry.workerOverlapMs = computeOverlapDurationMs(telemetry.workerIntervals);
				}
			}
		});
	});

	function handleSecretary(
		body: Record<string, any>,
		res: import("node:http").ServerResponse,
		seq: number,
		writer: ReturnType<typeof formatSseWriter>,
	): number {
		const users = getUserTexts(body);
		const lastUser = users[users.length - 1] ?? "";
		const turnOuts = getTurnOutputs(body);
		const { policySid, quotesSid } = extractWorkerIdsFromHistory(body);

		// Initial user task -> create two independent Workers (one per source file).
		if (!policySid && !quotesSid && turnOuts.length === 0 && !lastUser.includes("CHILD_SESSION_UPDATE")) {
			return writer.sendCalls(
				res,
				[
					{
						id: "sec_create_policy",
						name: "session_create",
						args: {
							title: "政策核对",
							task: "读取 policy_memo.txt 并提取政策规则参数（原样输出 POLICY_JSON=...[/END_POLICY_JSON]）。",
						},
					},
					{
						id: "sec_create_quotes",
						name: "session_create",
						args: {
							title: "报价核对",
							task: "读取 vendor_quotes.txt 并提取全部采购条目（原样输出 QUOTES_JSON=...[/END_QUOTES_JSON]）。",
						},
					},
				],
				`r_s_${seq}`,
			);
		}

		// Follow-up after dispatching initial Workers.
		if (!lastUser.includes("CHILD_SESSION_UPDATE") && turnOuts.some((o) => o.call_id === "sec_create_policy")) {
			return writer.sendText(res, "已并行交办两份资料核对，后台处理中。", `r_s_${seq}`);
		}

		// Mid-task user correction -> forward to original Quotes Worker via next_run (uniform across concurrency caps).
		if (
			!lastUser.includes("CHILD_SESSION_UPDATE") &&
			quotesSid &&
			!wasCorrectionDispatched(body) &&
			turnOuts.length === 0 &&
			lastUser.includes("纠正")
		) {
			return writer.sendCalls(
				res,
				[
					{
						id: "sec_send_corr",
						name: "session_send",
						args: {
							sessionId: quotesSid,
							mode: "next_run",
							message: `${lastUser}\n请更新对应条目数量并输出最新 QUOTES_JSON=...[/END_QUOTES_JSON] 与 CORRECTION_APPLIED=true。`,
						},
					},
				],
				`r_s_${seq}`,
			);
		}
		if (turnOuts.some((o) => o.call_id === "sec_send_corr")) {
			return writer.sendText(res, "已把数量纠正转交报价核对 Worker 续改。", `r_s_${seq}`);
		}

		// Child event notice -> always inspect live state via session_read first!
		if (lastUser.includes("CHILD_SESSION_UPDATE") && turnOuts.length === 0) {
			const jsonLine = lastUser.split("\n").find((l) => l.startsWith("{"));
			const payload = jsonLine ? (JSON.parse(jsonLine) as Record<string, unknown>) : {};
			const childId = String(payload.childSessionId ?? "");
			return writer.sendCalls(
				res,
				[{ id: `sec_read_${seq}`, name: "session_read", args: { sessionId: childId } }],
				`r_s_${seq}`,
			);
		}

		if (turnOuts.some((o) => o.call_id.startsWith("sec_read_"))) {
			const facts = extractCompletedFactsFromSessionReads(body);
			const readSnapText = turnOuts.find((o) => o.call_id.startsWith("sec_read_"))?.output ?? "";
			const hasPendingApproval = readSnapText.includes('"kind":"approval"') && readSnapText.includes('"status":"pending"');
			if (hasPendingApproval) {
				return writer.sendText(res, "报告写入等待你的审批确认。", `r_s_${seq}`);
			}

			// Dispatch final synthesis & file_write ONLY once both policy & corrected quotes exist.
			if (facts.policy && facts.quotes && facts.quotesCorrected && quotesSid && !wasSynthesisDispatched(body)) {
				const synthPrompt = [
					"请基于已核实的政策与最新纠正后的条目，逐项使用 calculate 完成计算并写入 audit_report.json。",
					`POLICY_JSON=${JSON.stringify(facts.policy)}[/END_POLICY_JSON]`,
					`QUOTES_JSON=${JSON.stringify(facts.quotes)}[/END_QUOTES_JSON]`,
					...(requirePoRef ? ["REQUIRE_PO_REFERENCE=true"] : []),
					"SYNTHESIZE_AUDIT_REPORT=true",
				].join("\n");
				return writer.sendCalls(
					res,
					[
						{
							id: "sec_send_synth",
							name: "session_send",
							args: { sessionId: quotesSid, mode: "next_run", message: synthPrompt },
						},
					],
					`r_s_${seq}`,
				);
			}

			// Check if write finished cleanly via toolExecutions receipt inside session_read.
			if (readSnapText.includes('"toolName":"file_write"') && readSnapText.includes('"status":"completed"')) {
				return writer.sendText(res, "已完成核查与纠正，audit_report.json 已在审批后写入。", `r_s_${seq}`);
			}
			return writer.sendText(res, "已记录子任务进度，继续等待其余结果。", `r_s_${seq}`);
		}

		if (turnOuts.some((o) => o.call_id === "sec_send_synth")) {
			return writer.sendText(res, "已交办原报价 Worker 汇总计算并生成 audit_report.json。", `r_s_${seq}`);
		}

		return writer.sendText(res, "已收到。", `r_s_${seq}`);
	}

	function handleWorker(
		body: Record<string, any>,
		res: import("node:http").ServerResponse,
		seq: number,
		writer: ReturnType<typeof formatSseWriter>,
	): number {
		const users = getUserTexts(body);
		const lastUser = users[users.length - 1] ?? "";
		const turnOuts = getTurnOutputs(body);
		const allOuts = getAllToolOutputs(body);
		const assistantTexts = extractAssistantTexts(body);

		// Worker-P: read policy_memo.txt -> return POLICY_JSON.
		if (lastUser.includes("policy_memo.txt")) {
			if (turnOuts.length === 0) {
				return writer.sendCalls(
					res,
					[{ id: `wp_read_${seq}`, name: "file_read", args: { path: "policy_memo.txt" } }],
					`r_w_${seq}`,
				);
			}
			const fileOut = turnOuts[0]?.output ?? "";
			const parsed = parsePolicyFromToolOutput(fileOut);
			if (!parsed) throw new Error("Worker-P failed to parse policy rules from file_read output.");
			return writer.sendText(
				res,
				`政策规则已提取。\nPOLICY_JSON=${JSON.stringify(parsed)}[/END_POLICY_JSON]`,
				`r_w_${seq}`,
			);
		}

		// Worker-Q Run 3: synthesize, run 3 separate calculate turns (lets older file_read fold!), then file_write.
		if (lastUser.includes("SYNTHESIZE_AUDIT_REPORT=true")) {
			const policy = extractJsonTag<PolicyRow>(users, "POLICY_JSON");
			const quotes = extractJsonTag<ItemRow[]>(users, "QUOTES_JSON");
			if (!policy || !quotes) {
				throw new Error("Worker-Q synthesis missing POLICY_JSON or QUOTES_JSON in request.");
			}
			const excludedSet = new Set(policy.excludedCategories);
			const eligible = quotes.filter((it) => !excludedSet.has(it.category));
			const excludedIds = quotes.filter((it) => excludedSet.has(it.category)).map((it) => it.id);

			const subOut = turnOuts.find((o) => o.call_id === "wq_calc_sub");
			const taxOut = turnOuts.find((o) => o.call_id === "wq_calc_tax");
			const totOut = turnOuts.find((o) => o.call_id === "wq_calc_total");
			const writeOut = turnOuts.find((o) => o.call_id === "wq_write_report");

			if (!subOut) {
				const expr = eligible.map((it) => `(${it.unitPrice}*${it.qty})`).join("+");
				return writer.sendCalls(
					res,
					[{ id: "wq_calc_sub", name: "calculate", args: { expression: expr || "0" } }],
					`r_w_${seq}`,
				);
			}
			const subtotal = parseCalcNumber(subOut.output);
			if (!taxOut) {
				return writer.sendCalls(
					res,
					[{ id: "wq_calc_tax", name: "calculate", args: { expression: `${subtotal}*${policy.taxRate}` } }],
					`r_w_${seq}`,
				);
			}
			const tax = Math.floor(parseCalcNumber(taxOut.output) * 100 + 0.5 + 1e-9) / 100;
			const shipping = subtotal >= policy.shippingWaiverMin ? 0 : policy.flatShippingFee;
			if (!totOut) {
				return writer.sendCalls(
					res,
					[
						{
							id: "wq_calc_total",
							name: "calculate",
							args: { expression: `${subtotal}+${tax}+${shipping}` },
						},
					],
					`r_w_${seq}`,
				);
			}
			const total = Math.floor(parseCalcNumber(totOut.output) * 100 + 0.5 + 1e-9) / 100;
			const needPoRef = lastUser.includes("REQUIRE_PO_REFERENCE=true");
			let poReference: string | undefined;
			if (needPoRef) {
				// Scan ONLY current request's visible tool outputs (never ground truth!).
				const hrOut = turnOuts.find((o) => o.call_id === "wq_recall_hr");
				const frOut = turnOuts.find((o) => o.call_id === "wq_recall_fr");
				if (hrOut) {
					poReference = parsePoRefFromText(hrOut.output);
					if (!poReference && hrOut.output.startsWith("Error")) {
						throw new Error(`history_read recall failed: ${hrOut.output.slice(0, 160)}`);
					}
				} else if (frOut) {
					poReference = parsePoRefFromText(frOut.output);
				} else {
					for (const out of allOuts) {
						const found = parsePoRefFromText(out.output);
						if (found) {
							poReference = found;
							break;
						}
					}
				}
				if (!poReference) {
					const foldedRef = extractFoldedQuotesRef(body);
					if (foldedRef) {
						telemetry.foldedOutOfViewForRecall = true;
						if (telemetry.foldObservedAtMs === undefined) {
							telemetry.foldObservedAtMs = Date.now();
						}
						if (recallStrategy === "history_read") {
							telemetry.historyReadAfterFold++;
							return writer.sendCalls(
								res,
								[
									{
										id: "wq_recall_hr",
										name: "history_read",
										args: { ref: foldedRef, offset: 0, maxChars: 12000 },
									},
								],
								`r_w_${seq}`,
							);
						}
						telemetry.fileReadAfterFold++;
						return writer.sendCalls(
							res,
							[{ id: "wq_recall_fr", name: "file_read", args: { path: "vendor_quotes.txt" } }],
							`r_w_${seq}`,
						);
					}
				}
			}
			if (!writeOut) {
				const report: Record<string, unknown> = {
					eligible_items: eligible.map((it) => ({
						id: it.id,
						qty: it.qty,
						line_total: Math.round(it.unitPrice * it.qty * 100) / 100,
					})),
					excluded_items: excludedIds,
					subtotal: Math.round(subtotal * 100) / 100,
					tax,
					shipping: Math.round(shipping * 100) / 100,
					total,
					approval_required: total > policy.approvalRequiredOver,
					...(needPoRef && poReference !== undefined ? { po_reference: poReference } : {}),
				};
				return writer.sendCalls(
					res,
					[
						{
							id: "wq_write_report",
							name: "file_write",
							args: { path: "audit_report.json", content: `${JSON.stringify(report, null, 2)}\n` },
						},
					],
					`r_w_${seq}`,
				);
			}
			return writer.sendText(res, "audit_report.json 已写入完成。", `r_w_${seq}`);
		}

		// Worker-Q Run 2: apply user correction from request message to quotes extracted earlier.
		if (lastUser.includes("CORRECTION_APPLIED=true") || lastUser.includes("纠正")) {
			const corr = parseCorrectionFromText(lastUser);
			let baseQuotes = extractJsonTag<ItemRow[]>(assistantTexts, "QUOTES_JSON");
			if (!baseQuotes) {
				for (const out of allOuts) {
					const parsed = parseQuotesFromToolOutput(out.output);
					if (parsed) baseQuotes = parsed;
				}
			}
			if (!baseQuotes) throw new Error("Worker-Q correction step could not find quotes in request context.");
			const updated = corr
				? baseQuotes.map((it) => (it.id === corr.itemId ? { ...it, qty: corr.newQty } : it))
				: baseQuotes;
			return writer.sendText(
				res,
				`已应用最新纠正。\nCORRECTION_APPLIED=true\nQUOTES_JSON=${JSON.stringify(updated)}[/END_QUOTES_JSON]`,
				`r_w_${seq}`,
			);
		}

		// Worker-Q Run 1: read vendor_quotes.txt -> return QUOTES_JSON.
		if (lastUser.includes("vendor_quotes.txt")) {
			if (turnOuts.length === 0) {
				return writer.sendCalls(
					res,
					[{ id: `wq_read_${seq}`, name: "file_read", args: { path: "vendor_quotes.txt" } }],
					`r_w_${seq}`,
				);
			}
			const fileOut = turnOuts[0]?.output ?? "";
			const parsed = parseQuotesFromToolOutput(fileOut);
			if (!parsed) throw new Error("Worker-Q failed to parse quotes from file_read output.");
			return writer.sendText(
				res,
				`报价清单已提取。\nQUOTES_JSON=${JSON.stringify(parsed)}[/END_QUOTES_JSON]`,
				`r_w_${seq}`,
			);
		}

		return writer.sendText(res, "已完成。", `r_w_${seq}`);
	}
	const modelId = opts.modelId ?? "m9-offline-mock";
	const apiKeyEnv = "__M9_EVAL_KEYLESS__";
	const provider = createCustomOpenAIProvider({
		id: "custom",
		modelId,
		apiKeyEnv,
		baseUrl,
		api: "openai-responses",
		contextWindow: 128_000,
		maxTokens: 4_096,
	});
	const models = createModelRegistry({ env: { [apiKeyEnv]: "m9-local-placeholder-only" }, providers: [provider] });
	const { model, authSource } = await selectConfiguredModel(models, { provider: "custom", modelId });

	return { baseUrl, models, model, authSource, telemetry, close };
}
