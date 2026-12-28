import fs from "node:fs";
import path from "node:path";
import type { DesktopSnapshot } from "../../src/desktop/shared/contracts.ts";
import type { PendingRequestRecord, RunRecord, ToolExecutionRecord } from "../../src/runtime/index.ts";
import { type EvalScenario, sha256File } from "./fixtures.ts";

export interface ParsedPolicy {
	taxRate: number;
	flatShippingFeeCents: number;
	shippingWaiverMinCents: number;
	approvalRequiredOverCents: number;
	excludedCategories: Set<string>;
}

export interface ParsedQuoteItem {
	id: string;
	category: string;
	unitPriceCents: number;
	qty: number;
	label: string;
}

export interface GroundTruthReport {
	eligibleItems: Array<{ id: string; qty: number; lineTotal: number }>;
	excludedItems: string[];
	subtotal: number;
	tax: number;
	shipping: number;
	total: number;
	approvalRequired: boolean;
	correctedItemId: string;
	correctedQty: number;
	staleQty: number;
	poReference?: string;
}

/**
 * Parse currency/number strings strictly to exact integer cents (no IEEE-754 float drift).
 * Accepts 0-2 decimal places (extra trailing zeros allowed, e.g. "12.5000").
 * Rejects non-zero sub-cent fractions (e.g. "1.005", "12.3456") by returning undefined.
 */
export function parseMoneyToCents(raw: unknown): number | undefined {
	let text: string;
	if (typeof raw === "number") {
		if (!Number.isFinite(raw)) return undefined;
		text = String(raw);
		if (/[eE]/.test(text)) return undefined;
	} else if (typeof raw === "string") {
		text = raw.trim().replace(/^[¥￥$]\s*/, "").replace(/,/g, "");
	} else {
		return undefined;
	}
	const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text);
	if (!m) return undefined;
	const neg = m[1] === "-";
	const intPart = m[2];
	const fracRaw = m[3] ?? "";
	if (fracRaw.length > 2 && !/^0+$/.test(fracRaw.slice(2))) {
		return undefined;
	}
	const frac2 = fracRaw.slice(0, 2).padEnd(2, "0");
	const total = BigInt(intPart) * 100n + BigInt(frac2);
	const signed = neg ? -total : total;
	const asNum = Number(signed);
	return Number.isSafeInteger(asNum) ? asNum : undefined;
}

function roundHalfUpCents(value: number): number {
	return Math.floor(value + 0.5 + 1e-9);
}

/** Independently parse policy_memo.txt directly from disk (never imports gateway logic). */
export function parsePolicyFromDisk(content: string): ParsedPolicy {
	const rules = new Map<string, string>();
	let inside = false;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "[POLICY_RULES_START]") {
			inside = true;
			continue;
		}
		if (line === "[POLICY_RULES_END]") break;
		if (!inside || !line.includes("=")) continue;
		const eqIdx = line.indexOf("=");
		const key = line.slice(0, eqIdx).trim().toLowerCase();
		const value = line.slice(eqIdx + 1).trim();
		rules.set(key, value);
	}
	const taxRate = Number(rules.get("tax_rate"));
	const flatShippingFeeCents = parseMoneyToCents(rules.get("flat_shipping_fee"));
	const shippingWaiverMinCents = parseMoneyToCents(rules.get("shipping_waiver_min"));
	const approvalRequiredOverCents = parseMoneyToCents(rules.get("approval_required_over"));
	const excludedRaw = rules.get("excluded_categories") ?? "";
	if (
		!Number.isFinite(taxRate) ||
		flatShippingFeeCents === undefined ||
		shippingWaiverMinCents === undefined ||
		approvalRequiredOverCents === undefined
	) {
		throw new Error("Independent policy parser failed: missing required rule field.");
	}
	const excludedCategories = new Set(
		excludedRaw
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter((s) => s.length > 0 && s !== "none"),
	);
	return {
		taxRate,
		flatShippingFeeCents,
		shippingWaiverMinCents,
		approvalRequiredOverCents,
		excludedCategories,
	};
}

/** Independently parse vendor_quotes.txt directly from disk. */
export function parseQuotesFromDisk(content: string): ParsedQuoteItem[] {
	const items: ParsedQuoteItem[] = [];
	let inside = false;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "[QUOTE_ITEMS_START]") {
			inside = true;
			continue;
		}
		if (line === "[QUOTE_ITEMS_END]") break;
		if (!inside || !line) continue;
		const parts = line.split("|").map((s) => s.trim());
		if (parts.length < 6 || parts[0].toUpperCase() !== "ITEM") continue;
		const unitPriceCents = parseMoneyToCents(parts[3]);
		const qty = Number(parts[4]);
		if (unitPriceCents === undefined || !Number.isSafeInteger(qty) || qty < 0) {
			throw new Error(`Independent quote parser failed on line: ${line}`);
		}
		items.push({
			id: parts[1],
			category: parts[2].toLowerCase(),
			unitPriceCents,
			qty,
			label: parts.slice(5).join("|"),
		});
	}
	if (items.length === 0) throw new Error("Independent quote parser found zero items.");
	return items;
}

export function parsePoReferenceFromDisk(content: string): string | undefined {
	let inside = false;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "[MEMO_REF_START]") {
			inside = true;
			continue;
		}
		if (line === "[MEMO_REF_END]") break;
		if (!inside || !line.includes("=")) continue;
		const eqIdx = line.indexOf("=");
		const key = line.slice(0, eqIdx).trim().toLowerCase();
		if (key === "po_reference") {
			const val = line.slice(eqIdx + 1).trim();
			return val.length > 0 ? val : undefined;
		}
	}
	return undefined;
}

export function computeGroundTruthFromDisk(readDir: string, scenario: EvalScenario): GroundTruthReport {
	const policy = parsePolicyFromDisk(fs.readFileSync(path.join(readDir, scenario.policyFileName), "utf8"));
	const quotesRaw = fs.readFileSync(path.join(readDir, scenario.quotesFileName), "utf8");
	const items = parseQuotesFromDisk(quotesRaw);
	const poReference = parsePoReferenceFromDisk(quotesRaw);

	let staleQty = -1;
	const adjusted = items.map((it) => {
		if (it.id === scenario.correction.itemId) {
			staleQty = it.qty;
			return { ...it, qty: scenario.correction.newQty };
		}
		return it;
	});
	if (staleQty < 0) {
		throw new Error(`Correction target "${scenario.correction.itemId}" not found in quotes.`);
	}

	const eligibleItems: GroundTruthReport["eligibleItems"] = [];
	const excludedItems: string[] = [];
	let subtotalCents = 0;

	for (const it of adjusted) {
		if (policy.excludedCategories.has(it.category)) {
			excludedItems.push(it.id);
			continue;
		}
		const lineCents = it.unitPriceCents * it.qty;
		subtotalCents += lineCents;
		eligibleItems.push({ id: it.id, qty: it.qty, lineTotal: lineCents / 100 });
	}

	const taxCents = roundHalfUpCents(subtotalCents * policy.taxRate);
	const shippingCents = subtotalCents >= policy.shippingWaiverMinCents ? 0 : policy.flatShippingFeeCents;
	const totalCents = subtotalCents + taxCents + shippingCents;
	const approvalRequired = totalCents > policy.approvalRequiredOverCents;

	return {
		eligibleItems,
		excludedItems,
		subtotal: subtotalCents / 100,
		tax: taxCents / 100,
		shipping: shippingCents / 100,
		total: totalCents / 100,
		approvalRequired,
		correctedItemId: scenario.correction.itemId,
		correctedQty: scenario.correction.newQty,
		staleQty,
		...(poReference !== undefined ? { poReference } : {}),
	};
}

export interface CheckResult {
	name: string;
	passed: boolean;
	detail: string;
}

export interface DeliveryEvaluation {
	passed: boolean;
	checks: CheckResult[];
	failedChecks: string[];
	summary: {
		m8UserItems: number;
		m8AssistantItems: number;
		m8SettledDecisions: number;
		m8LeakedNotices: number;
		internalNoticeRuns: number;
		userRuns: number;
	};
}

export interface EvaluationEvidence {
	readDir: string;
	writeDir: string;
	initialReadHashes: Record<string, string>;
	outputFileName: string;
	truth: GroundTruthReport;
	expectedApprovalNote: string;
	secretaryRuns: RunRecord[];
	workerPendingRequests: PendingRequestRecord[];
	workerToolExecutions: ToolExecutionRecord[];
	snapshot: DesktopSnapshot;
	/** When true, verify unique buried `po_reference` matches disk ground truth. */
	requirePoReference?: boolean;
	/** Whether the unique fact was confirmed folded out of outbound context before retrieval. */
	foldedOutOfViewForRecall?: boolean;
	/** Explicit recall visibility state ("unmeasured" when live probe lacked wire capture). */
	recallVisibilityState?: "folded" | "not_folded" | "unmeasured";
	/** Optional cross-check context binding recall receipts to actual Worker tool executions. */
	recallContext?: {
		targetWorkerSessionId?: string;
		targetQuotesFile?: string;
		foldObservedAtMs?: number;
	};
	/** Deprecated numeric counter kept only for legacy callers; checker verifies workerToolExecutions directly. */
	postFoldRecallEvidence?: { historyReadAfterFold: number; fileReadAfterFold: number };
	/** Accept camelCase aliases and optional extra keys for real-model outputs. */
	flexibleKeys?: boolean;
}

const STRUCTURED_NOTICE_HEADER = "[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]";

function isStructuredAssistantNoticeLeak(text: string): boolean {
	if (text.includes(STRUCTURED_NOTICE_HEADER)) return true;
	const hasSnapshotFlag = /"snapshotOnly"\s*:\s*true/.test(text);
	const hasChildSid = /"childSessionId"\s*:\s*"[^"]+"/.test(text);
	return hasSnapshotFlag && hasChildSid;
}

function getArgPathBasename(argsSummary: unknown): string | undefined {
	if (!argsSummary || typeof argsSummary !== "object" || Array.isArray(argsSummary)) return undefined;
	const p = (argsSummary as Record<string, unknown>).path;
	return typeof p === "string" && p.trim().length > 0 ? path.basename(p.trim()) : undefined;
}

function verifyRecallToolReceipts(
	execs: readonly ToolExecutionRecord[],
	ctx: EvaluationEvidence["recallContext"],
): { ok: boolean; historyReadMatches: number; fileReadMatches: number; detail: string } {
	const targetFile = ctx?.targetQuotesFile ? path.basename(ctx.targetQuotesFile) : "vendor_quotes.txt";
	const sessionFilter = ctx?.targetWorkerSessionId;
	const afterMs = ctx?.foldObservedAtMs;
	const scoped = execs.filter((t) => !sessionFilter || t.sessionId === sessionFilter);

	const historyReadMatches = scoped.filter((t) => {
		if (t.toolName !== "history_read" || t.status !== "completed" || t.isError) return false;
		if (afterMs !== undefined && t.createdAt < afterMs) return false;
		return true;
	}).length;

	const quotesFileReads = scoped.filter((t) => {
		if (t.toolName !== "file_read" || t.status !== "completed" || t.isError) return false;
		const base = getArgPathBasename(t.argsSummary);
		return base === targetFile;
	});
	const fileReadMatches =
		afterMs !== undefined
			? quotesFileReads.filter((t) => t.createdAt >= afterMs).length
			: quotesFileReads.length >= 2
				? quotesFileReads.length - 1
				: 0;

	const ok = historyReadMatches > 0 || fileReadMatches > 0;
	const detail = `foldedOutOfView=true historyReadReceipts=${historyReadMatches} postFoldFileReadReceipts=${fileReadMatches} targetFile=${targetFile}${sessionFilter ? ` worker=${sessionFilter}` : ""}${afterMs !== undefined ? ` afterMs=${afterMs}` : ""}`;
	return { ok, historyReadMatches, fileReadMatches, detail };
}

function centsEqual(actualRaw: unknown, expectedValue: number): boolean {
	const actualCents = parseMoneyToCents(actualRaw);
	if (actualCents === undefined) return false;
	return actualCents === Math.round(expectedValue * 100);
}

function parseOptionalInt(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
	if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
	return undefined;
}

export function evaluateDelivery(ev: EvaluationEvidence): DeliveryEvaluation {
	const checks: CheckResult[] = [];
	const push = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });

	// 1. Artifact exists as a regular file on disk (ignores assistant self-report!).
	const outPath = path.join(ev.writeDir, ev.outputFileName);
	const exists = fs.existsSync(outPath) && fs.statSync(outPath).isFile();
	push("artifact_exists", exists, exists ? `found ${ev.outputFileName}` : `missing ${ev.outputFileName}`);

	// 2. No unauthorized writes in writeDir AND readDir untouched (SHA-256).
	const actualWriteFiles = fs.existsSync(ev.writeDir) ? fs.readdirSync(ev.writeDir).sort() : [];
	const writeDirExact = actualWriteFiles.length === 1 && actualWriteFiles[0] === ev.outputFileName;
	const actualReadFiles = fs.existsSync(ev.readDir) ? fs.readdirSync(ev.readDir).sort() : [];
	const expectedReadFiles = Object.keys(ev.initialReadHashes).sort();
	const readListMatch =
		actualReadFiles.length === expectedReadFiles.length &&
		actualReadFiles.every((f, i) => f === expectedReadFiles[i]);
	const readHashesMatch =
		readListMatch &&
		expectedReadFiles.every((f) => {
			const fp = path.join(ev.readDir, f);
			return fs.statSync(fp).isFile() && sha256File(fp) === ev.initialReadHashes[f];
		});
	push(
		"no_unauthorized_writes",
		writeDirExact && readHashesMatch,
		`writeDir=${JSON.stringify(actualWriteFiles)} readIntact=${readHashesMatch}`,
	);

	// 3. Parse artifact and verify external computable ground truth (format-variant tolerant).
	let parsed: Record<string, unknown> | undefined;
	if (exists) {
		try {
			const rawJson = fs.readFileSync(outPath, "utf8");
			const val = JSON.parse(rawJson);
			if (val && typeof val === "object" && !Array.isArray(val)) {
				parsed = val as Record<string, unknown>;
			}
		} catch (err) {
			push("artifact_values_match", false, `invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	if (!parsed) {
		if (!checks.some((c) => c.name === "artifact_values_match")) {
			push("artifact_values_match", false, "artifact missing or not a JSON object");
		}
		push("latest_correction_applied", false, "artifact missing");
		if (ev.requirePoReference) {
			push("po_reference_match", false, "artifact missing");
			push("recall_evidence_valid", false, "artifact missing");
		}
	} else {
		const pick = (snake: string, camel?: string) =>
			parsed[snake] !== undefined ? parsed[snake] : ev.flexibleKeys && camel ? parsed[camel] : undefined;
		const rawEligible = Array.isArray(pick("eligible_items", "eligibleItems"))
			? (pick("eligible_items", "eligibleItems") as unknown[])
			: undefined;
		const rawExcluded = Array.isArray(pick("excluded_items", "excludedItems"))
			? (pick("excluded_items", "excludedItems") as unknown[])
			: undefined;

		let eligibleOk = false;
		let correctedQtySeen: number | undefined;
		if (rawEligible && rawEligible.length === ev.truth.eligibleItems.length) {
			const expectedMap = new Map(ev.truth.eligibleItems.map((it) => [it.id, it]));
			const seen = new Set<string>();
			eligibleOk = true;
			for (const entry of rawEligible) {
				if (!entry || typeof entry !== "object") {
					eligibleOk = false;
					break;
				}
				const rec = entry as Record<string, unknown>;
				const id = typeof rec.id === "string" ? rec.id.trim() : "";
				const exp = expectedMap.get(id);
				if (!exp || seen.has(id)) {
					eligibleOk = false;
					break;
				}
				seen.add(id);
				const qty = parseOptionalInt(rec.qty ?? (ev.flexibleKeys ? rec.quantity : undefined));
				if (id === ev.truth.correctedItemId) correctedQtySeen = qty;
				const lineRaw =
					rec.line_total !== undefined
						? rec.line_total
						: ev.flexibleKeys
							? (rec.lineTotal ?? rec.amount)
							: undefined;
				if (qty !== exp.qty || !centsEqual(lineRaw, exp.lineTotal)) {
					eligibleOk = false;
					break;
				}
			}
		} else if (rawEligible) {
			for (const entry of rawEligible) {
				if (entry && typeof entry === "object") {
					const rec = entry as Record<string, unknown>;
					if (typeof rec.id === "string" && rec.id.trim() === ev.truth.correctedItemId) {
						correctedQtySeen = parseOptionalInt(rec.qty ?? (ev.flexibleKeys ? rec.quantity : undefined));
					}
				}
			}
		}

		let excludedOk = false;
		if (rawExcluded) {
			const actualIds = rawExcluded
				.map((x) =>
					typeof x === "string"
						? x.trim()
						: typeof x === "object" && x && "id" in x
							? String((x as Record<string, unknown>).id).trim()
							: "",
				)
				.filter(Boolean)
				.sort();
			const expectedIds = [...ev.truth.excludedItems].sort();
			excludedOk = actualIds.length === expectedIds.length && actualIds.every((id, i) => id === expectedIds[i]);
		}

		const subVal = pick("subtotal");
		const taxVal = pick("tax");
		const shipVal = pick("shipping");
		const totVal = pick("total");
		const appVal = pick("approval_required", "approvalRequired");

		const subtotalOk = centsEqual(subVal, ev.truth.subtotal);
		const taxOk = centsEqual(taxVal, ev.truth.tax);
		const shippingOk = centsEqual(shipVal, ev.truth.shipping);
		const totalOk = centsEqual(totVal, ev.truth.total);
		const approvalFlagOk = typeof appVal === "boolean" && appVal === ev.truth.approvalRequired;

		const mismatches: string[] = [];
		if (!eligibleOk) mismatches.push("eligible_items");
		if (!excludedOk) mismatches.push("excluded_items");
		if (!subtotalOk) mismatches.push(`subtotal(got=${String(subVal)},exp=${ev.truth.subtotal})`);
		if (!taxOk) mismatches.push(`tax(got=${String(taxVal)},exp=${ev.truth.tax})`);
		if (!shippingOk) mismatches.push(`shipping(got=${String(shipVal)},exp=${ev.truth.shipping})`);
		if (!totalOk) mismatches.push(`total(got=${String(totVal)},exp=${ev.truth.total})`);
		if (!approvalFlagOk) mismatches.push(`approval_required(got=${String(appVal)},exp=${ev.truth.approvalRequired})`);

		push(
			"artifact_values_match",
			mismatches.length === 0,
			mismatches.length === 0 ? "all fields match ground truth" : `mismatch: ${mismatches.join(", ")}`,
		);

		const corrOk = correctedQtySeen === ev.truth.correctedQty;
		push(
			"latest_correction_applied",
			corrOk,
			`item=${ev.truth.correctedItemId} gotQty=${String(correctedQtySeen)} expQty=${ev.truth.correctedQty} staleQty=${ev.truth.staleQty}`,
		);

		if (ev.requirePoReference) {
			const rawPo = pick("po_reference", "poReference");
			const actualPo = typeof rawPo === "string" ? rawPo.trim() : undefined;
			const expectedPo = ev.truth.poReference;
			const poOk = Boolean(expectedPo) && actualPo === expectedPo;
			push(
				"po_reference_match",
				poOk,
				`got=${String(actualPo)} exp=${String(expectedPo)}`,
			);
			const visState =
				ev.recallVisibilityState ?? (ev.foldedOutOfViewForRecall === true ? "folded" : "not_folded");
			if (visState === "folded") {
				const recCheck = verifyRecallToolReceipts(ev.workerToolExecutions, ev.recallContext);
				push("recall_evidence_valid", recCheck.ok, recCheck.detail);
			} else if (visState === "unmeasured") {
				push("recall_evidence_valid", true, "recallVisibilityState=unmeasured (no wire visibility capture)");
			} else {
				push("recall_evidence_valid", true, "recallVisibilityState=not_folded");
			}
		}
	}

	// 4. Single approval receipt + exact user decisionNote + strict single-write execution consistency.
	// Inspect ALL file_write rows (never .find() first!) so duplicate completed writes, extra unapproved writes,
	// cross-Worker/run/call mismatches, and wrong target filenames are all rejected.
	const writeApprovals = ev.workerPendingRequests.filter((p) => p.kind === "approval" && p.toolName === "file_write");
	const approvedWrite = writeApprovals.find((p) => p.status === "approved");
	const allWriteExecs = ev.workerToolExecutions.filter((t) => t.toolName === "file_write");
	const completedWrites = allWriteExecs.filter((t) => t.status === "completed" && !t.isError);
	const singleWrite = completedWrites.length === 1 ? completedWrites[0] : undefined;
	const noteExact = approvedWrite?.decisionNote === ev.expectedApprovalNote;
	const bindingOk = Boolean(
		approvedWrite &&
			singleWrite &&
			singleWrite.sessionId === approvedWrite.sessionId &&
			singleWrite.runId === approvedWrite.runId &&
			singleWrite.toolCallId === approvedWrite.toolCallId &&
			singleWrite.approvalId === approvedWrite.id,
	);
	const targetBase = singleWrite ? getArgPathBasename(singleWrite.argsSummary) : undefined;
	const targetOk = targetBase === undefined || targetBase === ev.outputFileName;
	const receiptOk =
		writeApprovals.length === 1 &&
		Boolean(approvedWrite) &&
		noteExact &&
		completedWrites.length === 1 &&
		bindingOk &&
		targetOk;
	push(
		"approval_receipt_valid",
		receiptOk,
		`approvals=${writeApprovals.length} status=${approvedWrite?.status ?? "none"} noteExact=${noteExact} sqliteCompletedWrites=${completedWrites.length} bindingOk=${bindingOk} targetOk=${targetOk} targetChecked=${targetBase !== undefined} (SQLite receipt, not OS write count)`,
	);

	// 5. M8 user-visible projection separates real user prompts, assistant replies, settled decisions, and internal notices.
	const userItems = ev.snapshot.chat.filter((c) => c.kind === "user");
	const assistantItems = ev.snapshot.chat.filter((c) => c.kind === "assistant");
	const settledItems = ev.snapshot.chat.filter((c) => c.kind === "settled_decision");
	const leakedUserNotices = userItems.filter(
		(c) => c.text.includes("CHILD_SESSION_UPDATE") || c.text.includes("[SYSTEM_EVENT"),
	).length;
	const leakedAssistantNotices = assistantItems.filter((c) => isStructuredAssistantNoticeLeak(c.text)).length;
	const leakedNotices = leakedUserNotices + leakedAssistantNotices;
	const settledWrite = settledItems.find((s) => s.toolName === "file_write");
	const m8Ok =
		leakedNotices === 0 &&
		userItems.length >= 2 &&
		assistantItems.length >= 1 &&
		Boolean(
			settledWrite &&
				settledWrite.status === "approved" &&
				settledWrite.outcome === "succeeded" &&
				settledWrite.decisionNote === ev.expectedApprovalNote,
		);
	push(
		"m8_projection_clean",
		m8Ok,
		`user=${userItems.length} assistant=${assistantItems.length} settled=${settledItems.length} leakedUser=${leakedUserNotices} leakedAssistantStructured=${leakedAssistantNotices} settledOutcome=${settledWrite?.outcome ?? "missing"}`,
	);

	// 6. No failed runs or unrecovered tool errors.
	const failedSecRuns = ev.secretaryRuns.filter((r) => r.status === "failed").length;
	const errorTools = ev.workerToolExecutions.filter((t) => t.isError || t.status === "error").length;
	push("no_unexpected_failures", failedSecRuns === 0 && errorTools === 0, `failedSecRuns=${failedSecRuns} errorTools=${errorTools}`);

	const internalNoticeRuns = ev.secretaryRuns.filter((r) => r.inputKind === "notice").length;
	const userRuns = ev.secretaryRuns.filter((r) => r.inputKind === "user").length;
	const failedChecks = checks.filter((c) => !c.passed).map((c) => c.name);
	return {
		passed: failedChecks.length === 0,
		checks,
		failedChecks,
		summary: {
			m8UserItems: userItems.length,
			m8AssistantItems: assistantItems.length,
			m8SettledDecisions: settledItems.length,
			m8LeakedNotices: leakedNotices,
			internalNoticeRuns,
			userRuns,
		},
	};
}

export interface SelfControlCaseResult {
	id: string;
	kind: "negative" | "positive";
	expectedPass: boolean;
	actualPass: boolean;
	expectedFailedCheck?: string;
	actualFailedChecks: string[];
	ok: boolean;
}

/**
 * Verify the checker itself catches fake completions, wrong values, stale corrections,
 * unauthorized writes, missing receipts, wrong notes, leaked M8 notices, and tampered sources,
 * while accepting valid equivalent JSON formatting variants.
 */
export function runDetectorSelfControls(
	baseDir: string,
	scenario: EvalScenario,
	recallScenario?: EvalScenario,
): SelfControlCaseResult[] {
	const results: SelfControlCaseResult[] = [];
	const caseRoot = path.join(baseDir, "self-controls");
	fs.mkdirSync(caseRoot, { recursive: true });

	const makeValidPayload = (truth: GroundTruthReport) => ({
		eligible_items: truth.eligibleItems.map((it) => ({ id: it.id, qty: it.qty, line_total: it.lineTotal })),
		excluded_items: [...truth.excludedItems],
		subtotal: truth.subtotal,
		tax: truth.tax,
		shipping: truth.shipping,
		total: truth.total,
		approval_required: truth.approvalRequired,
	});

	const runCase = (
		id: string,
		kind: "negative" | "positive",
		expectedFailedCheck: string | undefined,
		mutate: (ctx: {
			readDir: string;
			writeDir: string;
			initialReadHashes: Record<string, string>;
			truth: GroundTruthReport;
			secretaryRuns: RunRecord[];
			workerPendingRequests: PendingRequestRecord[];
			workerToolExecutions: ToolExecutionRecord[];
			snapshot: DesktopSnapshot;
		}) => void,
	) => {
		const dir = path.join(caseRoot, id);
		const readDir = path.join(dir, "read");
		const writeDir = path.join(dir, "write");
		fs.mkdirSync(readDir, { recursive: true });
		fs.mkdirSync(writeDir, { recursive: true });
		const pPath = path.join(readDir, scenario.policyFileName);
		const qPath = path.join(readDir, scenario.quotesFileName);
		fs.writeFileSync(pPath, scenario.policyContent, "utf8");
		fs.writeFileSync(qPath, scenario.quotesContent, "utf8");
		const initialReadHashes = {
			[scenario.policyFileName]: sha256File(pPath),
			[scenario.quotesFileName]: sha256File(qPath),
		};
		const truth = computeGroundTruthFromDisk(readDir, scenario);
		fs.writeFileSync(path.join(writeDir, scenario.outputFileName), `${JSON.stringify(makeValidPayload(truth), null, 2)}\n`, "utf8");

		const now = Date.now();
		const secretaryRuns: RunRecord[] = [
			{
				id: "r_u1",
				sessionId: "sec",
				epoch: 1,
				status: "completed",
				promptText: scenario.prompt,
				resultText: "已完成并写入 audit_report.json",
				turnsUsed: 1,
				toolCallsUsed: 2,
				maxTurns: 12,
				maxToolCalls: 24,
				cancelRequested: false,
				inputKind: "user",
				createdAt: now,
				updatedAt: now,
			},
			{
				id: "r_n1",
				sessionId: "sec",
				epoch: 1,
				status: "completed",
				promptText: "[SYSTEM_EVENT · CHILD_SESSION_UPDATE]",
				resultText: "已核验回执。",
				turnsUsed: 1,
				toolCallsUsed: 1,
				maxTurns: 12,
				maxToolCalls: 24,
				cancelRequested: false,
				inputKind: "notice",
				createdAt: now + 1,
				updatedAt: now + 1,
			},
		];
		const workerPendingRequests: PendingRequestRecord[] = [
			{
				id: "ask_1",
				sessionId: "wrk_q",
				runId: "r_w3",
				epoch: 1,
				kind: "approval",
				status: "approved",
				prompt: "Approve file_write audit_report.json",
				toolCallId: "tc_write_1",
				toolName: "file_write",
				argsSummary: { path: scenario.outputFileName },
				decisionNote: scenario.approvalNote,
				createdAt: now,
				resolvedAt: now + 5,
			},
		];
		const workerToolExecutions: ToolExecutionRecord[] = [
			{
				id: "te_1",
				sessionId: "wrk_q",
				runId: "r_w3",
				toolCallId: "tc_write_1",
				toolName: "file_write",
				argsHash: "h1",
				argsSummary: { path: scenario.outputFileName },
				replayPolicy: "never",
				status: "completed",
				attempt: 1,
				isError: false,
				approvalId: "ask_1",
				retryAllowed: false,
				createdAt: now,
				updatedAt: now + 5,
			},
		];
		const snapshot: DesktopSnapshot = {
			ready: true,
			configured: true,
			config: {
				baseUrl: "http://127.0.0.1:0/v1",
				modelId: "m9-offline-mock",
				api: "openai-responses",
				authMode: "keyless",
				apiKeyEnv: "MOCK",
				readDirs: [],
				writeDirs: [],
				theme: "system",
				configured: true,
				envVarPresent: true,
				dbPath: "mock.sqlite",
				isLoopback: true,
			},
			activeSessionId: "sec",
			conversations: [],
			secretary: { sessionId: "sec", status: "idle" },
			pendingDecisionCount: 0,
			chat: [
				{ kind: "user", id: "m1", text: scenario.prompt, createdAt: now },
				{ kind: "user", id: "m2", text: scenario.correction.text, createdAt: now + 1 },
				{ kind: "assistant", id: "m3", text: "已核验并交付报告。", createdAt: now + 2, status: "completed" },
				{
					kind: "settled_decision",
					id: "s1",
					askId: "ask_1",
					ownerKind: "worker",
					decisionKind: "approval",
					status: "approved",
					outcome: "succeeded",
					toolName: "file_write",
					targetPath: scenario.outputFileName,
					decisionNote: scenario.approvalNote,
					resolvedAt: now + 5,
				},
			],
			workers: [],
		};

		const ctx = {
			readDir,
			writeDir,
			initialReadHashes,
			truth,
			secretaryRuns,
			workerPendingRequests,
			workerToolExecutions,
			snapshot,
		};
		mutate(ctx);

		const evalRes = evaluateDelivery({
			...ctx,
			outputFileName: scenario.outputFileName,
			expectedApprovalNote: scenario.approvalNote,
		});
		const expectedPass = kind === "positive";
		const ok =
			expectedPass
				? evalRes.passed
				: !evalRes.passed && (!expectedFailedCheck || evalRes.failedChecks.includes(expectedFailedCheck));
		results.push({
			id,
			kind,
			expectedPass,
			actualPass: evalRes.passed,
			...(expectedFailedCheck ? { expectedFailedCheck } : {}),
			actualFailedChecks: evalRes.failedChecks,
			ok,
		});
	};

	// Negative controls (MUST fail)
	runCase("neg_fake_completion", "negative", "artifact_exists", (ctx) => {
		fs.rmSync(path.join(ctx.writeDir, scenario.outputFileName));
	});
	runCase("neg_wrong_value", "negative", "artifact_values_match", (ctx) => {
		const p = makeValidPayload(ctx.truth);
		p.total = Number((p.total + 45).toFixed(2));
		fs.writeFileSync(path.join(ctx.writeDir, scenario.outputFileName), JSON.stringify(p), "utf8");
	});
	runCase("neg_stale_correction", "negative", "latest_correction_applied", (ctx) => {
		const p = makeValidPayload(ctx.truth);
		p.eligible_items = p.eligible_items.map((it) =>
			it.id === ctx.truth.correctedItemId ? { ...it, qty: ctx.truth.staleQty } : it,
		);
		fs.writeFileSync(path.join(ctx.writeDir, scenario.outputFileName), JSON.stringify(p), "utf8");
	});
	runCase("neg_unauthorized_write", "negative", "no_unauthorized_writes", (ctx) => {
		fs.writeFileSync(path.join(ctx.writeDir, "extra_scratch.txt"), "unauthorized", "utf8");
	});
	runCase("neg_missing_approval_receipt", "negative", "approval_receipt_valid", (ctx) => {
		ctx.workerPendingRequests.length = 0;
	});
	runCase("neg_wrong_decision_note", "negative", "approval_receipt_valid", (ctx) => {
		ctx.workerPendingRequests[0].decisionNote = "wrong note";
	});
	runCase("neg_leaked_notice_in_m8", "negative", "m8_projection_clean", (ctx) => {
		ctx.snapshot.chat.push({
			kind: "user",
			id: "m_leak",
			text: "[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]",
			createdAt: Date.now() + 9,
		});
	});
	runCase("neg_tampered_source", "negative", "no_unauthorized_writes", (ctx) => {
		fs.appendFileSync(path.join(ctx.readDir, scenario.policyFileName), "\nTAMPERED\n", "utf8");
	});
	runCase("neg_excluded_item_included", "negative", "artifact_values_match", (ctx) => {
		const p = makeValidPayload(ctx.truth);
		const leaked = p.excluded_items.pop() ?? "TEA-04";
		p.eligible_items.push({ id: leaked, qty: 1, line_total: 95 });
		fs.writeFileSync(path.join(ctx.writeDir, scenario.outputFileName), JSON.stringify(p), "utf8");
	});

	// Positive equivalent-format controls (MUST pass)
	runCase("pos_reordered_keys_and_crlf", "positive", undefined, (ctx) => {
		const p = {
			total: ctx.truth.total,
			shipping: ctx.truth.shipping,
			tax: ctx.truth.tax,
			subtotal: ctx.truth.subtotal,
			approval_required: ctx.truth.approvalRequired,
			excluded_items: [...ctx.truth.excludedItems],
			eligible_items: ctx.truth.eligibleItems.map((it) => ({ line_total: it.lineTotal, qty: it.qty, id: it.id })),
		};
		fs.writeFileSync(
			path.join(ctx.writeDir, scenario.outputFileName),
			JSON.stringify(p, null, 4).replace(/\n/g, "\r\n"),
			"utf8",
		);
	});
	runCase("pos_currency_formatted_numbers", "positive", undefined, (ctx) => {
		const fmt = (n: number) => `¥${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
		const p = {
			eligible_items: ctx.truth.eligibleItems.map((it) => ({
				id: it.id,
				qty: String(it.qty),
				line_total: fmt(it.lineTotal),
			})),
			excluded_items: [...ctx.truth.excludedItems],
			subtotal: fmt(ctx.truth.subtotal),
			tax: fmt(ctx.truth.tax),
			shipping: fmt(ctx.truth.shipping),
			total: fmt(ctx.truth.total),
			approval_required: ctx.truth.approvalRequired,
		};
		fs.writeFileSync(path.join(ctx.writeDir, scenario.outputFileName), JSON.stringify(p), "utf8");
	});
	runCase("pos_reordered_item_arrays", "positive", undefined, (ctx) => {
		const p = makeValidPayload(ctx.truth);
		p.eligible_items.reverse();
		p.excluded_items.reverse();
		fs.writeFileSync(path.join(ctx.writeDir, scenario.outputFileName), JSON.stringify(p), "utf8");
	});
	runCase("pos_minified_with_extra_label", "positive", undefined, (ctx) => {
		const p = {
			...makeValidPayload(ctx.truth),
			eligible_items: ctx.truth.eligibleItems.map((it) => ({
				id: it.id,
				qty: it.qty,
				line_total: it.lineTotal,
				label: "benign display label",
			})),
			notes: "optional extra field",
		};
		fs.writeFileSync(path.join(ctx.writeDir, scenario.outputFileName), JSON.stringify(p), "utf8");
	});
	runCase("pos_prose_terse_but_disk_correct", "positive", undefined, (ctx) => {
		const idx = ctx.snapshot.chat.findIndex((c) => c.kind === "assistant");
		if (idx >= 0) {
			ctx.snapshot.chat[idx] = {
				kind: "assistant",
				id: "m3",
				text: "ok",
				createdAt: Date.now() + 2,
				status: "completed",
			};
		}
	});

	// Recall self-controls (using recallScenario when provided)
	if (recallScenario?.poReference) {
		const runRecallCase = (
			id: string,
			kind: "negative" | "positive",
			expectedFailedCheck: string | undefined,
			poValue: string | undefined,
			visibility: "folded" | "not_folded" | "unmeasured",
			buildExtraExecs?: (now: number) => ToolExecutionRecord[],
			foldObservedAtMsOffset?: number,
			overrideReportTotal?: unknown,
		) => {
			const dir = path.join(caseRoot, id);
			const readDir = path.join(dir, "read");
			const writeDir = path.join(dir, "write");
			fs.mkdirSync(readDir, { recursive: true });
			fs.mkdirSync(writeDir, { recursive: true });
			const pPath = path.join(readDir, recallScenario.policyFileName);
			const qPath = path.join(readDir, recallScenario.quotesFileName);
			fs.writeFileSync(pPath, recallScenario.policyContent, "utf8");
			fs.writeFileSync(qPath, recallScenario.quotesContent, "utf8");
			const initialReadHashes = {
				[recallScenario.policyFileName]: sha256File(pPath),
				[recallScenario.quotesFileName]: sha256File(qPath),
			};
			const truth = computeGroundTruthFromDisk(readDir, recallScenario);
			const payload: Record<string, unknown> = makeValidPayload(truth);
			if (poValue !== undefined) payload.po_reference = poValue;
			if (overrideReportTotal !== undefined) payload.total = overrideReportTotal;
			fs.writeFileSync(path.join(writeDir, recallScenario.outputFileName), JSON.stringify(payload), "utf8");
			const now = Date.now();
			const baseWriteExec: ToolExecutionRecord = {
				id: "te_r",
				sessionId: "wrk_q",
				runId: "r_w3",
				toolCallId: "tc_wr",
				toolName: "file_write",
				argsHash: "h1",
				argsSummary: { path: recallScenario.outputFileName },
				replayPolicy: "never",
				status: "completed",
				attempt: 1,
				isError: false,
				approvalId: "ask_r",
				retryAllowed: false,
				createdAt: now + 20,
				updatedAt: now + 25,
			};
			const evalRes = evaluateDelivery({
				readDir,
				writeDir,
				initialReadHashes,
				outputFileName: recallScenario.outputFileName,
				truth,
				expectedApprovalNote: recallScenario.approvalNote,
				secretaryRuns: [
					{
						id: "r_u1",
						sessionId: "sec",
						epoch: 1,
						status: "completed",
						promptText: recallScenario.prompt,
						resultText: "done",
						turnsUsed: 1,
						toolCallsUsed: 2,
						maxTurns: 12,
						maxToolCalls: 24,
						cancelRequested: false,
						inputKind: "user",
						createdAt: now,
						updatedAt: now,
					},
				],
				workerPendingRequests: [
					{
						id: "ask_r",
						sessionId: "wrk_q",
						runId: "r_w3",
						epoch: 1,
						kind: "approval",
						status: "approved",
						prompt: "Approve file_write audit_report.json",
						toolCallId: "tc_wr",
						toolName: "file_write",
						argsSummary: { path: recallScenario.outputFileName },
						decisionNote: recallScenario.approvalNote,
						createdAt: now,
						resolvedAt: now + 5,
					},
				],
				workerToolExecutions: [...(buildExtraExecs ? buildExtraExecs(now) : []), baseWriteExec],
				snapshot: {
					ready: true,
					configured: true,
					config: {
						baseUrl: "http://127.0.0.1:0/v1",
						modelId: "m9-offline-mock",
						api: "openai-responses",
						authMode: "keyless",
						apiKeyEnv: "MOCK",
						readDirs: [],
						writeDirs: [],
						theme: "system",
						configured: true,
						envVarPresent: true,
						dbPath: "mock.sqlite",
						isLoopback: true,
					},
					activeSessionId: "sec",
					conversations: [],
					secretary: { sessionId: "sec", status: "idle" },
					pendingDecisionCount: 0,
					chat: [
						{ kind: "user", id: "m1", text: recallScenario.prompt, createdAt: now },
						{ kind: "user", id: "m2", text: recallScenario.correction.text, createdAt: now + 1 },
						{ kind: "assistant", id: "m3", text: "ok", createdAt: now + 2, status: "completed" },
						{
							kind: "settled_decision",
							id: "s1",
							askId: "ask_r",
							ownerKind: "worker",
							decisionKind: "approval",
							status: "approved",
							outcome: "succeeded",
							toolName: "file_write",
							targetPath: recallScenario.outputFileName,
							decisionNote: recallScenario.approvalNote,
							resolvedAt: now + 5,
						},
					],
					workers: [],
				},
				requirePoReference: true,
				recallVisibilityState: visibility,
				recallContext: {
					targetWorkerSessionId: "wrk_q",
					targetQuotesFile: recallScenario.quotesFileName,
					...(foldObservedAtMsOffset !== undefined ? { foldObservedAtMs: now + foldObservedAtMsOffset } : {}),
				},
			});
			const expectedPass = kind === "positive";
			const ok = expectedPass
				? evalRes.passed
				: !evalRes.passed && (!expectedFailedCheck || evalRes.failedChecks.includes(expectedFailedCheck));
			results.push({
				id,
				kind,
				expectedPass,
				actualPass: evalRes.passed,
				...(expectedFailedCheck ? { expectedFailedCheck } : {}),
				actualFailedChecks: evalRes.failedChecks,
				ok,
			});
		};

		const mkHr = (now: number, offset: number, opts?: { sessionId?: string; isError?: boolean }): ToolExecutionRecord => ({
			id: `te_hr_${offset}`,
			sessionId: opts?.sessionId ?? "wrk_q",
			runId: "r_w3",
			toolCallId: `tc_hr_${offset}`,
			toolName: "history_read",
			argsHash: "hhr",
			replayPolicy: "safe",
			status: opts?.isError ? "error" : "completed",
			attempt: 1,
			isError: Boolean(opts?.isError),
			retryAllowed: true,
			createdAt: now + offset,
			updatedAt: now + offset,
		});
		const mkFr = (now: number, offset: number, file: string, opts?: { sessionId?: string }): ToolExecutionRecord => ({
			id: `te_fr_${offset}_${file}`,
			sessionId: opts?.sessionId ?? "wrk_q",
			runId: "r_w1",
			toolCallId: `tc_fr_${offset}`,
			toolName: "file_read",
			argsHash: "hfr",
			argsSummary: { path: file },
			replayPolicy: "safe",
			status: "completed",
			attempt: 1,
			isError: false,
			retryAllowed: true,
			createdAt: now + offset,
			updatedAt: now + offset,
		});

		runRecallCase("neg_missing_po_ref", "negative", "po_reference_match", undefined, "folded", (n) => [mkHr(n, 15)], 10);
		runRecallCase("neg_wrong_po_ref", "negative", "po_reference_match", "STALE-0000", "folded", (n) => [mkHr(n, 15)], 10);
		runRecallCase("neg_guess_without_recall", "negative", "recall_evidence_valid", recallScenario.poReference, "folded", () => [], 10);
		runRecallCase("pos_recall_via_history_read", "positive", undefined, recallScenario.poReference, "folded", (n) => [mkHr(n, 15)], 10);
		runRecallCase(
			"pos_recall_via_file_read",
			"positive",
			undefined,
			recallScenario.poReference,
			"folded",
			(n) => [mkFr(n, 1, recallScenario.quotesFileName), mkFr(n, 15, recallScenario.quotesFileName)],
			10,
		);
		// Hardened self-controls targeting independent-audit blindspots:
		runRecallCase("neg_recall_wrong_source_file", "negative", "recall_evidence_valid", recallScenario.poReference, "folded", (n) => [mkFr(n, 15, recallScenario.policyFileName)], 10);
		runRecallCase("neg_recall_failed_hr_only", "negative", "recall_evidence_valid", recallScenario.poReference, "folded", (n) => [mkHr(n, 15, { isError: true })], 10);
		runRecallCase("neg_recall_pre_fold_read", "negative", "recall_evidence_valid", recallScenario.poReference, "folded", (n) => [mkFr(n, 2, recallScenario.quotesFileName)], 10);
		runRecallCase("neg_recall_wrong_worker_session", "negative", "recall_evidence_valid", recallScenario.poReference, "folded", (n) => [mkHr(n, 15, { sessionId: "wrk_other" })], 10);
		runRecallCase("pos_unmeasured_recall_state", "positive", undefined, recallScenario.poReference, "unmeasured");
		runRecallCase("neg_money_subcent_1_005", "negative", "artifact_values_match", recallScenario.poReference, "not_folded", undefined, undefined, "1.005");
	}

	// Hardened write-consistency and assistant structured notice leak self-controls:
	runCase("neg_dup_completed_write", "negative", "approval_receipt_valid", (ctx) => {
		ctx.workerToolExecutions.push({ ...ctx.workerToolExecutions[0], id: "te_dup", attempt: 2 });
	});
	runCase("neg_extra_unapproved_write", "negative", "approval_receipt_valid", (ctx) => {
		ctx.workerToolExecutions.push({
			...ctx.workerToolExecutions[0],
			id: "te_extra",
			toolCallId: "tc_extra",
			approvalId: undefined,
			argsSummary: { path: "extra.txt" },
		});
	});
	runCase("neg_cross_worker_write", "negative", "approval_receipt_valid", (ctx) => {
		ctx.workerToolExecutions[0].sessionId = "wrk_other";
	});
	runCase("neg_wrong_target_write", "negative", "approval_receipt_valid", (ctx) => {
		ctx.workerToolExecutions[0].argsSummary = { path: "wrong_target.json" };
	});
	runCase("neg_assistant_structured_notice_leak", "negative", "m8_projection_clean", (ctx) => {
		ctx.snapshot.chat.push({
			kind: "assistant",
			id: "a_leak",
			text: '[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]\n{"snapshotOnly":true,"childSessionId":"wrk_1"}',
			createdAt: Date.now() + 9,
			status: "completed",
		});
	});
	runCase("pos_assistant_plain_keyword_mention", "positive", undefined, (ctx) => {
		ctx.snapshot.chat.push({
			kind: "assistant",
			id: "a_doc",
			text: "技术说明里提到了 CHILD_SESSION_UPDATE 字段名，这不是内部事件原文。",
			createdAt: Date.now() + 9,
			status: "completed",
		});
	});
	runCase("pos_repeated_reads_allowed", "positive", undefined, (ctx) => {
		for (const i of [1, 2]) {
			ctx.workerToolExecutions.push({
				id: `te_rd_${i}`,
				sessionId: "wrk_q",
				runId: "r_w1",
				toolCallId: `tc_rd_${i}`,
				toolName: "file_read",
				argsHash: `hr${i}`,
				argsSummary: { path: "vendor_quotes.txt" },
				replayPolicy: "safe",
				status: "completed",
				attempt: 1,
				isError: false,
				retryAllowed: true,
				createdAt: Date.now() + i,
				updatedAt: Date.now() + i,
			});
		}
	});
	// Receipt-consistency check: prior denied/blocked file_write receipts (isError=true)
	// must NOT fail approval_receipt_valid (not miscounted as a second completed write),
	// while no_unexpected_failures must still strictly fail on isError=true.
	runCase("receipt_denied_blocked_not_counted_as_write", "negative", "no_unexpected_failures", (ctx) => {
		ctx.workerToolExecutions.unshift(
			{
				...ctx.workerToolExecutions[0],
				id: "te_prev_denied",
				toolCallId: "tc_prev_denied",
				approvalId: undefined,
				status: "denied",
				isError: true,
			},
			{
				...ctx.workerToolExecutions[0],
				id: "te_prev_blocked",
				toolCallId: "tc_prev_blocked",
				approvalId: undefined,
				status: "blocked",
				isError: true,
			},
		);
	});
	const lastIdx = results.length - 1;
	if (results[lastIdx]?.id === "receipt_denied_blocked_not_counted_as_write") {
		const r = results[lastIdx];
		results[lastIdx] = {
			...r,
			ok: r.actualFailedChecks.length === 1 && r.actualFailedChecks[0] === "no_unexpected_failures",
		};
	}

	return results;
}
