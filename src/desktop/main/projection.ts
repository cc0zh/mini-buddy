import path from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { PendingRequestRecord, RunRecord, RunStatus, Runtime, StoredMessageRecord } from "../../runtime/index.ts";
import type {
	ArtifactRef,
	BlockingRunView,
	ChatItem,
	ConversationSummaryView,
	DecisionCardView,
	DeliveryGroup,
	DeliveryHistoryRecord,
	DesktopConfigView,
	DesktopSnapshot,
	LibraryArtifactView,
	MessageSearchResultView,
	NotificationChatItem,
	ResolvedDecisionView,
	SessionContextUsageView,
	SettledDecisionChatItem,
	WorkerBadgeStatus,
	WorkerDetailView,
	WorkerSummaryView,
	WorkerToolStepView,
} from "../shared/contracts.ts";
import { extractApprovalPreview } from "./diff.ts";

const MAX_CHAT_ITEMS = 160;
const MAX_VISIBLE_NOTIFICATIONS = 20;
const MAX_MESSAGE_CHARS = 24_000;
const MAX_WORKER_SUMMARY_CHARS = 240;
const MAX_RESULT_CHARS = 16_000;
const CHILD_SINGLE_HEADER = "[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]";
const CHILD_BATCH_HEADER = "[SYSTEM_EVENT · CHILD_SESSION_BATCH_UPDATE · NOT_USER_INSTRUCTION]";
const TERMINAL_NOTICE_EVENTS = new Set(["run.completed", "run.failed", "run.cancelled", "run.interrupted"]);
const INTERIM_NOTICE_EVENTS = new Set([
	"run.queued",
	"run.started",
	"run.progress",
	"run.waiting_approval",
	"run.waiting_input",
]);

interface ParsedChildNoticeUpdate {
	childSessionId: string;
	childRunId: string;
	eventType: string;
	freshness?: string;
}

function parseStructuredChildNoticeRun(
	run: RunRecord | undefined,
	ownedWorkerIds: ReadonlySet<string>,
): ParsedChildNoticeUpdate[] | null {
	if (!run || run.inputKind !== "notice" || !run.sourceEventId) return null;
	if (run.triggerChainId !== undefined) return null;
	const raw = run.promptText;
	const isBatch = raw.startsWith(`${CHILD_BATCH_HEADER}\n`);
	const isSingle = !isBatch && raw.startsWith(`${CHILD_SINGLE_HEADER}\n`);
	if (!isBatch && !isSingle) return null;
	const jsonLine = raw.split("\n").find((l) => l.startsWith("{"));
	if (!jsonLine) return null;
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(jsonLine) as Record<string, unknown>;
	} catch {
		return null;
	}
	const rawItems: unknown[] = isBatch ? (Array.isArray(parsed.updates) ? parsed.updates : []) : [parsed];
	if (rawItems.length === 0) return null;
	const out: ParsedChildNoticeUpdate[] = [];
	for (const entry of rawItems) {
		if (!entry || typeof entry !== "object") return null;
		const rec = entry as Record<string, unknown>;
		const cid = typeof rec.childSessionId === "string" ? rec.childSessionId : "";
		const crid = typeof rec.childRunId === "string" ? rec.childRunId : "";
		const eventType = typeof rec.eventType === "string" ? rec.eventType : "";
		if (!cid || !crid || !eventType) return null;
		if (!ownedWorkerIds.has(cid)) return null;
		out.push({
			childSessionId: cid,
			childRunId: crid,
			eventType,
			...(typeof rec.freshness === "string" ? { freshness: rec.freshness } : {}),
		});
	}
	return out;
}

function extractVisibleText(message: StoredMessageRecord["message"]): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	const parts: string[] = [];
	for (const block of message.content) {
		if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
			if (typeof block.text === "string" && block.text.length > 0) parts.push(block.text);
		}
	}
	return parts.join("");
}

function redact(runtime: Runtime, text: string, maxChars = MAX_MESSAGE_CHARS): string {
	return runtime.getRedactor().text(text, maxChars);
}

/** Redact secrets first, then truncate display titles naturally with `…` (never literal `[truncated]`). */
function redactTitle(runtime: Runtime, text: string, maxChars: number): string {
	const cleaned = runtime.getRedactor().text(text, 400).replace(/\s+/g, " ").trim();
	const chars = Array.from(cleaned);
	if (chars.length <= maxChars) return cleaned;
	if (maxChars <= 1) return "…";
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function extractTargetPath(req: PendingRequestRecord): string | undefined {
	if (req.kind !== "approval") return undefined;
	const argsObj =
		typeof req.argsSummary === "object" && req.argsSummary !== null
			? (req.argsSummary as Record<string, unknown>)
			: undefined;
	if (typeof argsObj?.path === "string") return argsObj.path;
	const targetMatch = /^Target:\s+(.+?)(?:\s+\(\d+\s+bytes\))?$/m.exec(req.prompt);
	if (targetMatch) return targetMatch[1].trim();
	const patchMatch =
		/^Approve file_patch on\s+(.+)\s+\((?:VERSION MISMATCH.*|version=.*|BLOCKED:.*|WILL FAIL:.*)\):?$/m.exec(
			req.prompt,
		);
	return patchMatch ? patchMatch[1].trim() : undefined;
}

export function disambiguateRootLabels(roots: readonly string[]): Map<string, string> {
	const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
	const byBase = new Map<string, string[]>();
	for (const r of roots) {
		const resolved = path.resolve(r);
		const base = path.basename(resolved) || resolved;
		const list = byBase.get(base) ?? [];
		list.push(resolved);
		byBase.set(base, list);
	}
	const labels = new Map<string, string>();
	for (const [base, list] of byBase) {
		if (list.length === 1) {
			labels.set(normKey(list[0]), base);
		} else {
			for (const full of list) {
				const parent = path.basename(path.dirname(full));
				labels.set(normKey(full), parent ? `${parent}/${base}` : full);
			}
		}
	}
	return labels;
}

function extractWorkerArtifacts(
	runtime: Runtime,
	workerSessionId: string,
	displayRootByPath?: ReadonlyMap<string, string>,
	cacheHint?: { latestRunId?: string; isTerminal?: boolean; rootKey?: string },
): ArtifactRef[] {
	return extractWorkerArtifactsByRun(runtime, workerSessionId, displayRootByPath, cacheHint).latest;
}

const MAX_WORKER_ARTIFACT_CACHE = 256;
const workerArtifactCache = new Map<string, { latest: ArtifactRef[]; byRunId: Map<string, ArtifactRef[]> }>();

function extractWorkerArtifactsByRun(
	runtime: Runtime,
	workerSessionId: string,
	displayRootByPath?: ReadonlyMap<string, string>,
	cacheHint?: { latestRunId?: string; isTerminal?: boolean; rootKey?: string },
): { latest: ArtifactRef[]; byRunId: Map<string, ArtifactRef[]> } {
	let cacheKey: string | undefined;
	if (cacheHint?.isTerminal && cacheHint.latestRunId) {
		const msgCount = runtime.countMessages(workerSessionId);
		cacheKey = `${workerSessionId}::${cacheHint.latestRunId}::${msgCount}::${cacheHint.rootKey ?? ""}`;
		const cached = workerArtifactCache.get(cacheKey);
		if (cached) {
			return cached;
		}
	}
	const history = runtime.getHistory(workerSessionId);
	const byPath = new Map<string, ArtifactRef>();
	const byRunPath = new Map<string, Map<string, ArtifactRef>>();

	for (const row of history) {
		if (row.role !== "toolResult") continue;
		const tr = row.message as ToolResultMessage;
		if (tr.isError) continue;
		const details =
			typeof tr.details === "object" && tr.details !== null ? (tr.details as Record<string, unknown>) : undefined;
		if (!details || details.ok !== true) continue;

		let art: ArtifactRef | undefined;
		let key = "";
		if (tr.toolName === "file_write" && typeof details.path === "string") {
			const relPath = details.path;
			const rootLabel = typeof details.rootLabel === "string" && details.rootLabel ? details.rootLabel : undefined;
			const rootPath = typeof details.rootPath === "string" && details.rootPath ? details.rootPath : undefined;
			const fullPath = rootPath ? path.join(rootPath, relPath) : undefined;
			const normRoot = rootPath ? (process.platform === "win32" ? rootPath.toLowerCase() : rootPath) : "";
			const displayRoot = (normRoot && displayRootByPath?.get(normRoot)) || rootLabel;
			key = `${rootPath ? (process.platform === "win32" ? rootPath.toLowerCase() : rootPath) : (rootLabel ?? "")}::${process.platform === "win32" ? relPath.toLowerCase() : relPath}`;
			art = {
				id: `art_${workerSessionId}_${row.id}`,
				workerSessionId,
				label: path.basename(relPath),
				path: relPath,
				...(rootLabel ? { rootLabel } : {}),
				...(rootPath ? { rootPath } : {}),
				...(fullPath ? { fullPath } : {}),
				...(displayRoot ? { displayRoot } : {}),
				kind: "created",
				...(typeof details.version === "string" ? { version: details.version } : {}),
				...(typeof details.bytesWritten === "number" ? { bytes: details.bytesWritten } : {}),
				...(row.runId ? { runId: row.runId } : {}),
				updatedAt: row.createdAt,
			};
		} else if (tr.toolName === "file_patch" && typeof details.path === "string") {
			const relPath = details.path;
			const rootLabel = typeof details.rootLabel === "string" && details.rootLabel ? details.rootLabel : undefined;
			const rootPath = typeof details.rootPath === "string" && details.rootPath ? details.rootPath : undefined;
			const fullPath = rootPath ? path.join(rootPath, relPath) : undefined;
			const normRoot = rootPath ? (process.platform === "win32" ? rootPath.toLowerCase() : rootPath) : "";
			const displayRoot = (normRoot && displayRootByPath?.get(normRoot)) || rootLabel;
			key = `${rootPath ? (process.platform === "win32" ? rootPath.toLowerCase() : rootPath) : (rootLabel ?? "")}::${process.platform === "win32" ? relPath.toLowerCase() : relPath}`;
			art = {
				id: `art_${workerSessionId}_${row.id}`,
				workerSessionId,
				label: path.basename(relPath),
				path: relPath,
				...(rootLabel ? { rootLabel } : {}),
				...(rootPath ? { rootPath } : {}),
				...(fullPath ? { fullPath } : {}),
				...(displayRoot ? { displayRoot } : {}),
				kind: "patched",
				...(typeof details.newVersion === "string" ? { version: details.newVersion } : {}),
				...(typeof details.bytesAfter === "number" ? { bytes: details.bytesAfter } : {}),
				...(row.runId ? { runId: row.runId } : {}),
				...(typeof details.diff === "string" ? { diffText: redact(runtime, details.diff, 16_000) } : {}),
				updatedAt: row.createdAt,
			};
		}
		if (art) {
			byPath.set(key, art);
			if (row.runId) {
				let runMap = byRunPath.get(row.runId);
				if (!runMap) {
					runMap = new Map();
					byRunPath.set(row.runId, runMap);
				}
				runMap.set(key, art);
			}
		}
	}
	const byRunId = new Map<string, ArtifactRef[]>();
	for (const [rid, map] of byRunPath) {
		byRunId.set(rid, [...map.values()]);
	}
	const result = { latest: [...byPath.values()], byRunId };
	if (cacheKey) {
		if (workerArtifactCache.size >= MAX_WORKER_ARTIFACT_CACHE) {
			const oldest = workerArtifactCache.keys().next().value;
			if (oldest !== undefined) workerArtifactCache.delete(oldest);
		}
		workerArtifactCache.set(cacheKey, result);
	}
	return result;
}

function normalizeFsKey(p: string): string {
	const norm = path.normalize(p).replace(/\\/g, "/");
	return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function isAbsPathLike(p: string): boolean {
	return path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

/**
 * Resolve an exact canonical target key strictly from structured path + authorized root.
 * Returns `undefined` when identity is ambiguous (e.g., relative path with multiple roots and no root hint).
 * NEVER falls back to basename or trailing path suffix.
 */
function canonicalizeExactTarget(
	rawPath: string | undefined,
	rootPath: string | undefined,
	allowedRoots?: readonly string[],
): string | undefined {
	const trimmed = rawPath?.trim();
	if (!trimmed) return undefined;
	if (isAbsPathLike(trimmed)) {
		return normalizeFsKey(path.resolve(trimmed));
	}
	if (rootPath?.trim()) {
		return normalizeFsKey(path.resolve(rootPath, trimmed));
	}
	if (allowedRoots && allowedRoots.length === 1) {
		return normalizeFsKey(path.resolve(allowedRoots[0], trimmed));
	}
	return undefined;
}

function computeWorkerBadgeStatus(
	runs: readonly RunRecord[],
	pending: readonly PendingRequestRecord[],
	allReqs?: readonly PendingRequestRecord[],
	artifacts?: readonly ArtifactRef[],
	runtime?: Runtime,
	workerSessionId?: string,
	allowedRoots?: readonly string[],
	toolExecsByRunId?: ReadonlyMap<string, ReturnType<Runtime["getToolExecutions"]>>,
): WorkerBadgeStatus {
	if (pending.some((p) => p.kind === "approval" && p.status === "pending")) return "awaiting_approval";
	if (pending.some((p) => p.kind === "question" && p.status === "pending")) return "awaiting_input";
	if (runs.some((r) => r.status === "running" || r.status === "ready")) return "running";
	if (runs.some((r) => r.status === "queued")) return "queued";
	const latest = runs[runs.length - 1];
	if (!latest) return "completed";
	if (latest.status === "waiting_approval") return "awaiting_approval";
	if (latest.status === "waiting_input") return "awaiting_input";
	if (latest.status === "failed") return "failed";
	if (latest.status === "cancelled") return "cancelled";
	if (latest.status === "interrupted") return "interrupted";
	// Never show green "completed" when latest run's approval was denied or failed
	// and no subsequent write succeeded on the EXACT same target identity.
	if (latest.status === "completed" && allReqs) {
		const latestReqs = allReqs.filter((r) => r.runId === latest.id && r.kind === "approval");
		const artTimesByExactKey = new Map<string, number>();
		for (const art of artifacts ?? []) {
			const exactKey = canonicalizeExactTarget(art.fullPath ?? art.path, art.rootPath, allowedRoots);
			if (!exactKey) continue;
			artTimesByExactKey.set(exactKey, Math.max(artTimesByExactKey.get(exactKey) ?? 0, art.updatedAt ?? 0));
		}
		const hasUnresolvedFail = latestReqs.some((req) => {
			if (req.status !== "approved" || !runtime || !workerSessionId) return false;
			const execs = toolExecsByRunId?.get(req.runId) ?? runtime.getToolExecutions(workerSessionId, req.runId);
			const linked =
				execs.find((t) => t.approvalId === req.id) ?? execs.find((t) => t.toolCallId === req.toolCallId);
			if (!linked || linked.status === "completed") return Boolean(linked?.isError);
			const reqKey = canonicalizeExactTarget(extractTargetPath(req), undefined, allowedRoots);
			if (!reqKey) return true;
			const laterSuccess = (artTimesByExactKey.get(reqKey) ?? 0) > (req.resolvedAt ?? req.createdAt);
			return !laterSuccess;
		});
		if (hasUnresolvedFail) return "failed";
		const hasUnresolvedDenial = latestReqs.some((req) => {
			if (req.status !== "denied" && req.status !== "revoked") return false;
			const reqTime = req.resolvedAt ?? req.createdAt;
			const reqKey = canonicalizeExactTarget(extractTargetPath(req), undefined, allowedRoots);
			// Insufficient target identity MUST NOT optimistically clear a real denial!
			if (!reqKey) return true;
			const laterArtifactTime = artTimesByExactKey.get(reqKey);
			if (laterArtifactTime === undefined) return true;
			const laterArtifact = laterArtifactTime > reqTime;
			return !laterArtifact;
		});
		if (hasUnresolvedDenial) return "denied";
	}
	return "completed";
}

function buildDecisionCard(
	runtime: Runtime,
	req: PendingRequestRecord,
	ownerKind: "secretary" | "worker",
	workerTitle?: string,
): DecisionCardView {
	const safePrompt = redact(runtime, req.prompt, 8_000);
	const preview =
		req.kind === "approval" ? extractApprovalPreview(safePrompt, req.toolName, req.argsSummary) : undefined;
	return {
		kind: "decision",
		id: `dec_${req.id}`,
		askId: req.id,
		ownerKind,
		sessionId: req.sessionId,
		...(workerTitle ? { workerTitle } : {}),
		runId: req.runId,
		decisionKind: req.kind,
		...(req.kind === "approval" ? { toolName: req.toolName } : {}),
		prompt: req.kind === "question" ? safePrompt : redact(runtime, req.prompt, 2_000),
		...(req.options && req.options.length > 0 ? { options: req.options.map((o) => redact(runtime, o, 300)) } : {}),
		...(preview?.targetPath ? { targetPath: preview.targetPath } : {}),
		...(preview?.previewText ? { previewText: redact(runtime, preview.previewText, 12_000) } : {}),
		...(preview?.diffLines ? { diffLines: preview.diffLines } : {}),
		...(preview?.isTruncated ? { isTruncated: true } : {}),
		...(preview?.warning ? { warning: preview.warning } : {}),
		...(preview?.blocked ? { blocked: true } : {}),
		...(req.expiresAt !== undefined ? { expiresAt: req.expiresAt } : {}),
		createdAt: req.createdAt,
	};
}

function buildSettledItem(
	runtime: Runtime,
	req: PendingRequestRecord,
	ownerKind: "secretary" | "worker",
	workerTitle?: string,
	toolExecsByRunId?: ReadonlyMap<string, ReturnType<Runtime["getToolExecutions"]>>,
): SettledDecisionChatItem {
	const targetPath = extractTargetPath(req);
	let outcome: SettledDecisionChatItem["outcome"];
	if (req.kind === "approval" && req.status === "approved") {
		const execs = toolExecsByRunId?.get(req.runId) ?? runtime.getToolExecutions(req.sessionId, req.runId);
		const linked = execs.find((t) => t.approvalId === req.id) ?? execs.find((t) => t.toolCallId === req.toolCallId);
		if (!linked || linked.status === "intent") {
			outcome = "pending_exec";
		} else if (linked.status === "completed" && !linked.isError) {
			outcome = "succeeded";
		} else {
			outcome = "failed";
		}
	}
	return {
		kind: "settled_decision",
		id: `settled_${req.id}`,
		askId: req.id,
		ownerKind,
		...(workerTitle ? { workerTitle } : {}),
		decisionKind: req.kind,
		status: req.status,
		...(outcome ? { outcome } : {}),
		...(req.kind === "approval" ? { toolName: req.toolName } : {}),
		...(targetPath ? { targetPath } : {}),
		...(req.responseText ? { responseText: redact(runtime, req.responseText, 240) } : {}),
		...(req.decisionNote ? { decisionNote: redact(runtime, req.decisionNote, 240) } : {}),
		resolvedAt: req.resolvedAt ?? req.createdAt,
	};
}

const BLOCKING_RUN_STATUSES = new Set<RunStatus>([
	"running",
	"waiting_input",
	"waiting_approval",
	"ready",
	"interrupted",
]);

/** Match `RuntimeStore.getBlockingRun()` ordering (`created_at ASC`, deterministic tie-breakers). */
export function sortRunsByCreation(runs: readonly RunRecord[]): RunRecord[] {
	return [...runs].sort((a, b) =>
		a.createdAt !== b.createdAt
			? a.createdAt - b.createdAt
			: a.epoch !== b.epoch
				? a.epoch - b.epoch
				: a.id.localeCompare(b.id),
	);
}

export function findHeadBlockingRun(runs: readonly RunRecord[]): RunRecord | undefined {
	return sortRunsByCreation(runs).find((r) => BLOCKING_RUN_STATUSES.has(r.status));
}

export function countUnknownBlockingTools(runtime: Runtime, sessionId: string, runId: string): number {
	return runtime
		.getToolExecutions(sessionId, runId)
		.filter((t) => t.status === "unknown" || (t.status === "intent" && t.replayPolicy === "never" && !t.retryAllowed))
		.length;
}

const DEFAULT_SECRETARY_TITLES = new Set(["personal-secretary", "新对话", "主对话", "Desktop"]);

export function listSecretaryConversations(
	runtime: Runtime,
	streamingSessionIds?: ReadonlySet<string>,
): ConversationSummaryView[] {
	// Fetch all sessions in one query, then batch runs & pending requests across all sessions (eliminating N+1).
	const allSessions = runtime.listSessions({});
	const allSessionIds = allSessions.map((s) => s.id);
	const runsBySessionId = runtime.listRunsBySessionIds(allSessionIds);
	const pendingBySessionId = runtime.getPendingRequestsBySessionIds(allSessionIds, false);
	const secretaries = allSessions.filter((s) => s.role === "secretary" && s.parentSessionId === undefined);
	const workersByParent = new Map<string, typeof allSessions>();
	for (const s of allSessions) {
		if (s.role === "worker" && s.parentSessionId) {
			const bucket = workersByParent.get(s.parentSessionId);
			if (bucket) bucket.push(s);
			else workersByParent.set(s.parentSessionId, [s]);
		}
	}
	const out: ConversationSummaryView[] = [];
	for (const sec of secretaries) {
		const runs = runsBySessionId.get(sec.id) ?? [];
		const trimmedTitle = sec.title?.trim();
		const customTitle = trimmedTitle && !DEFAULT_SECRETARY_TITLES.has(trimmedTitle) ? trimmedTitle : undefined;
		const firstUserRun = customTitle
			? undefined
			: runs.find((r) => r.inputKind === "user" && r.triggerChainId === undefined && r.promptText.trim());
		const rawTitle = customTitle || firstUserRun?.promptText.trim().replace(/\s+/g, " ") || "新对话";
		const title = redactTitle(runtime, rawTitle, 32);

		const secPending = pendingBySessionId.get(sec.id) ?? [];
		const workers = workersByParent.get(sec.id) ?? [];
		const headBlocking = findHeadBlockingRun(runs);
		let pendingCount = secPending.length;
		let waitingApproval = secPending.some((p) => p.kind === "approval");
		let waitingInput = secPending.some((p) => p.kind === "question");
		const hasInterrupted = headBlocking?.status === "interrupted";
		let running = !hasInterrupted && runs.some((r) => r.status === "running" || r.status === "ready");
		let latestAt = Math.max(sec.updatedAt, runs[runs.length - 1]?.updatedAt ?? 0);

		for (const w of workers) {
			const wp = pendingBySessionId.get(w.id) ?? [];
			pendingCount += wp.length;
			if (wp.some((p) => p.kind === "approval")) waitingApproval = true;
			if (wp.some((p) => p.kind === "question")) waitingInput = true;
			const workerRuns = runsBySessionId.get(w.id) ?? [];
			const latestWorkerRun = workerRuns[workerRuns.length - 1];
			if (latestWorkerRun && (latestWorkerRun.status === "running" || latestWorkerRun.status === "ready")) {
				running = true;
			}
			latestAt = Math.max(latestAt, w.updatedAt, latestWorkerRun?.updatedAt ?? 0);
		}

		const isStreaming = Boolean(streamingSessionIds?.has(sec.id));
		const status = waitingApproval
			? "waiting_approval"
			: waitingInput
				? "waiting_input"
				: hasInterrupted
					? "interrupted"
					: running || isStreaming
						? "running"
						: "idle";
		out.push({
			sessionId: sec.id,
			title,
			status,
			...(isStreaming ? { streaming: true } : {}),
			pendingCount,
			updatedAt: latestAt,
		});
	}
	out.sort((a, b) => b.updatedAt - a.updatedAt);
	return out;
}

function isZeroUsageSynthesizedAssistant(message: StoredMessageRecord["message"]): boolean {
	if (message.role !== "assistant") return false;
	const usage = (message as { usage?: { input?: number; output?: number; totalTokens?: number } }).usage;
	if (!usage) return false;
	return usage.input === 0 && usage.output === 0 && usage.totalTokens === 0;
}

function buildExpectedDispatchedTokenList(
	runtime: Runtime,
	secretarySessionId: string,
	runId: string,
	toolResultByRunAndCallId?: ReadonlyMap<string, StoredMessageRecord>,
): string[] | null {
	const execs = runtime.getToolExecutions(secretarySessionId, runId);
	if (execs.length === 0) return null;
	const dispatched: string[] = [];
	for (const ex of execs) {
		if (ex.toolName !== "session_create" && ex.toolName !== "session_send") return null;
		if (ex.status !== "completed" || ex.isError) return null;
		const trRow = toolResultByRunAndCallId?.get(`${runId}::${ex.toolCallId}`);
		if (!trRow) return null;
		const tr = trRow.message as ToolResultMessage;
		const det = tr.details && typeof tr.details === "object" ? (tr.details as Record<string, unknown>) : undefined;
		if (det?.ok !== true) return null;
		const st = typeof det.status === "string" ? det.status : "";
		if (st !== "queued" && st !== "running" && st !== "accepted") return null;
		const sid = typeof det.sessionId === "string" ? det.sessionId : "worker";
		const rid = typeof det.runId === "string" ? det.runId : "";
		dispatched.push(rid ? `${sid}:${rid}` : sid);
	}
	return dispatched;
}

/**
 * Identify ONLY the kernel-synthesized zero-token `shouldEndAfterToolBatch` acceptance receipt
 * (`coordinator.ts:528`), verified against the exact run's real `session_create`/`session_send`
 * tool receipts. NEVER matches real user messages, real LLM replies (non-zero usage), or arbitrary text.
 */
function matchKernelAutoAcceptanceReceipt(
	runtime: Runtime,
	secretarySessionId: string,
	row: StoredMessageRecord,
	text: string,
	toolResultByRunAndCallId?: ReadonlyMap<string, StoredMessageRecord>,
): { dispatchedSessionIds: string[]; humanFallback: string } | null {
	if (row.role !== "assistant" || !row.runId) return null;
	if (!isZeroUsageSynthesizedAssistant(row.message)) return null;
	const tokens = buildExpectedDispatchedTokenList(runtime, secretarySessionId, row.runId, toolResultByRunAndCallId);
	if (!tokens || tokens.length === 0) return null;
	const exact = `已受理并交办后台执行（${tokens.join("、")}），完成后汇报；当前尚未交付。`;
	if (text.trim() !== exact) return null;
	const dispatchedSessionIds = tokens.map((tok) => tok.split(":", 1)[0] || tok);
	return {
		dispatchedSessionIds,
		humanFallback: "已交办后台处理，完成后会向你汇报。",
	};
}

function buildSessionContextUsage(opts: {
	runtime: Runtime;
	secretarySessionId: string;
	secHistory: readonly StoredMessageRecord[];
	secretaryStatus: DesktopSnapshot["secretary"]["status"];
	configured: boolean;
	contextWindow?: number;
}): SessionContextUsageView {
	const { runtime, secretarySessionId, secHistory, secretaryStatus, configured, contextWindow } = opts;
	let reportedTurns = 0;
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let totalCacheReadTokens = 0;
	let totalCacheWriteTokens = 0;
	let totalTokens = 0;
	let lastInputTokens: number | undefined;
	let lastOutputTokens: number | undefined;
	let lastCacheReadTokens: number | undefined;
	let lastCacheWriteTokens: number | undefined;
	let lastTotalTokens: number | undefined;
	let lastContextTokens: number | undefined;
	let lastReportedAt: number | undefined;

	for (const row of secHistory) {
		if (row.role !== "assistant") continue;
		const usage = (
			row.message as {
				usage?: {
					input?: number;
					output?: number;
					cacheRead?: number;
					cacheWrite?: number;
					totalTokens?: number;
				};
			}
		).usage;
		if (!usage) continue;
		const inp = typeof usage.input === "number" && Number.isFinite(usage.input) ? Math.max(0, usage.input) : 0;
		const out = typeof usage.output === "number" && Number.isFinite(usage.output) ? Math.max(0, usage.output) : 0;
		const cRead =
			typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? Math.max(0, usage.cacheRead) : 0;
		const cWrite =
			typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) ? Math.max(0, usage.cacheWrite) : 0;
		const tot =
			typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)
				? Math.max(0, usage.totalTokens)
				: inp + out + cRead + cWrite;
		// Skip zero-usage synthetic messages (tool receipts, error placeholders).
		if (inp === 0 && out === 0 && cRead === 0 && cWrite === 0 && tot === 0) continue;

		reportedTurns++;
		totalInputTokens += inp;
		totalOutputTokens += out;
		totalCacheReadTokens += cRead;
		totalCacheWriteTokens += cWrite;
		totalTokens += tot;

		lastInputTokens = inp;
		lastOutputTokens = out;
		lastCacheReadTokens = cRead;
		lastCacheWriteTokens = cWrite;
		lastTotalTokens = tot;
		const promptTokens = inp + cRead + cWrite;
		lastContextTokens = promptTokens > 0 ? promptTokens : tot;
		lastReportedAt = row.createdAt;
	}

	const summary = runtime.getSessionSummary(secretarySessionId);
	const messageCount = secHistory.length;
	const hasUncoveredCompressible =
		messageCount > 4 && (!summary || secHistory.slice(0, -4).some((row) => row.id > summary.coveredUpToMessageId));

	let canCompact = true;
	let compactDisabledReason: string | undefined;
	if (!configured) {
		canCompact = false;
		compactDisabledReason = "请先在设置中连接模型服务";
	} else if (secretaryStatus !== "idle") {
		canCompact = false;
		compactDisabledReason = "当前对话进行中，请等待回复完成后再压缩";
	} else if (!hasUncoveredCompressible) {
		canCompact = false;
		compactDisabledReason = summary ? "较早历史已压缩，暂无新的可压缩内容" : "当前对话较短，暂无可压缩历史";
	}

	return {
		hasUsage: reportedTurns > 0,
		reportedTurns,
		...(lastInputTokens !== undefined ? { lastInputTokens } : {}),
		...(lastOutputTokens !== undefined ? { lastOutputTokens } : {}),
		...(lastCacheReadTokens !== undefined ? { lastCacheReadTokens } : {}),
		...(lastCacheWriteTokens !== undefined ? { lastCacheWriteTokens } : {}),
		...(lastTotalTokens !== undefined ? { lastTotalTokens } : {}),
		...(lastContextTokens !== undefined ? { lastContextTokens } : {}),
		...(lastReportedAt !== undefined ? { lastReportedAt } : {}),
		totalInputTokens,
		totalOutputTokens,
		totalCacheReadTokens,
		totalCacheWriteTokens,
		totalTokens,
		...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
		messageCount,
		...(summary
			? {
					summaryRevision: summary.revision,
					summaryCoveredUpToMessageId: summary.coveredUpToMessageId,
					summaryUpdatedAt: summary.updatedAt,
				}
			: {}),
		canCompact,
		...(compactDisabledReason ? { compactDisabledReason } : {}),
	};
}

export function buildDesktopSnapshot(opts: {
	runtime: Runtime;
	secretarySessionId: string;
	config: DesktopConfigView;
	notifications: readonly NotificationChatItem[];
	streaming?: { runId: string; text: string };
	streamingSessionIds?: ReadonlySet<string>;
	chatLimit?: number;
	contextWindow?: number;
}): DesktopSnapshot {
	const {
		runtime,
		secretarySessionId,
		config,
		notifications,
		streaming,
		streamingSessionIds,
		chatLimit,
		contextWindow,
	} = opts;
	const allRoots = [...config.writeDirs, ...config.readDirs];
	const displayRootByPath = disambiguateRootLabels(allRoots);
	const conversations = listSecretaryConversations(runtime, streamingSessionIds);
	const secRuns = runtime.listRuns(secretarySessionId);
	const secRunById = new Map(secRuns.map((r) => [r.id, r]));
	const secHistory = runtime.getHistory(secretarySessionId);
	const secAllReqs = runtime.getPendingRequests(secretarySessionId, true);
	const secPending = secAllReqs.filter((p) => p.status === "pending");
	const secResolved = secAllReqs.filter((p) => p.status !== "pending");

	const workersRaw = runtime.listSessions({ parentSessionId: secretarySessionId, role: "worker" });
	const workers: WorkerSummaryView[] = [];
	const pendingDecisions: DecisionCardView[] = [];
	const secSettledDecisions: SettledDecisionChatItem[] = [];
	const workerSettledEntries: Array<{
		workerSessionId: string;
		runId: string;
		item: SettledDecisionChatItem;
	}> = [];
	interface WorkerMeta {
		sessionId: string;
		title: string;
		runs: RunRecord[];
		runById: Map<string, RunRecord>;
		allReqs: PendingRequestRecord[];
		pending: PendingRequestRecord[];
		pendingByRunId: Map<string, PendingRequestRecord[]>;
		reqsByRunId: Map<string, PendingRequestRecord[]>;
		toolExecs: ReturnType<Runtime["getToolExecutions"]>;
		toolExecsByRunId: Map<string, ReturnType<Runtime["getToolExecutions"]>>;
		toolCountByRunId: Map<string, number>;
		artifactsByRunId: Map<string, ArtifactRef[]>;
		status: WorkerBadgeStatus;
		hasPending: boolean;
		createdAt: number;
		isScheduledOnly: boolean;
		hasFailure: boolean;
	}
	const workerMetaById = new Map<string, WorkerMeta>();

	for (const p of secPending) {
		pendingDecisions.push(buildDecisionCard(runtime, p, "secretary"));
	}
	for (const p of secResolved) {
		secSettledDecisions.push(buildSettledItem(runtime, p, "secretary"));
	}

	const workerIds = workersRaw.map((w) => w.id);
	const workerRunsById = runtime.listRunsBySessionIds(workerIds);
	const workerReqsById = runtime.getPendingRequestsBySessionIds(workerIds, true);
	const rootCacheKey = [...displayRootByPath.entries()]
		.map(([k, v]) => `${k}=${v}`)
		.sort()
		.join("|");

	for (const w of workersRaw) {
		const runs = workerRunsById.get(w.id) ?? [];
		const latest = runs[runs.length - 1];
		const allReqs = workerReqsById.get(w.id) ?? [];
		const pending = allReqs.filter((p) => p.status === "pending");
		const resolved = allReqs.filter((p) => p.status !== "pending");
		const isScheduledOnly =
			runs.length > 0 && runs.every((r) => r.triggerChainId !== undefined) && pending.length === 0;
		const hasFailure = runs.some((r) => r.status === "failed");
		if (isScheduledOnly && !hasFailure) continue;

		const safeTitle = redactTitle(runtime, w.title || "后台任务", 80);
		const isLatestTerminal =
			latest !== undefined &&
			(latest.status === "completed" ||
				latest.status === "failed" ||
				latest.status === "cancelled" ||
				latest.status === "interrupted");
		const { latest: artifacts, byRunId: artifactsByRunId } = extractWorkerArtifactsByRun(
			runtime,
			w.id,
			displayRootByPath,
			{ latestRunId: latest?.id, isTerminal: isLatestTerminal, rootKey: rootCacheKey },
		);
		const toolExecs = runtime.getToolExecutions(w.id);
		const toolCountByRunId = new Map<string, number>();
		const toolExecsByRunId = new Map<string, typeof toolExecs>();
		for (const tx of toolExecs) {
			toolCountByRunId.set(tx.runId, (toolCountByRunId.get(tx.runId) ?? 0) + 1);
			const bucket = toolExecsByRunId.get(tx.runId);
			if (bucket) bucket.push(tx);
			else toolExecsByRunId.set(tx.runId, [tx]);
		}
		const status = computeWorkerBadgeStatus(
			runs,
			pending,
			allReqs,
			artifacts,
			runtime,
			w.id,
			allRoots,
			toolExecsByRunId,
		);
		const pendingByRunId = new Map<string, PendingRequestRecord[]>();
		for (const p of pending) {
			const list = pendingByRunId.get(p.runId) ?? [];
			list.push(p);
			pendingByRunId.set(p.runId, list);
		}
		const reqsByRunId = new Map<string, PendingRequestRecord[]>();
		for (const r of allReqs) {
			const list = reqsByRunId.get(r.runId) ?? [];
			list.push(r);
			reqsByRunId.set(r.runId, list);
		}
		const summaryText = latest?.resultText
			? redact(runtime, latest.resultText, MAX_WORKER_SUMMARY_CHARS)
			: latest?.errorSummary
				? redact(runtime, latest.errorSummary, MAX_WORKER_SUMMARY_CHARS)
				: undefined;
		const firstPending = pending[0];
		const updatedAt = Math.max(w.updatedAt, latest?.updatedAt ?? 0, firstPending?.createdAt ?? 0);

		workerMetaById.set(w.id, {
			sessionId: w.id,
			title: safeTitle,
			runs,
			runById: new Map(runs.map((r) => [r.id, r])),
			allReqs,
			pending,
			pendingByRunId,
			reqsByRunId,
			toolExecs,
			toolExecsByRunId,
			toolCountByRunId,
			artifactsByRunId,
			status,
			hasPending: pending.length > 0,
			createdAt: w.createdAt,
			isScheduledOnly,
			hasFailure,
		});

		workers.push({
			sessionId: w.id,
			title: safeTitle,
			status,
			...(latest ? { latestRunId: latest.id, latestStatus: latest.status } : {}),
			turnsUsed: runs.reduce((acc, r) => acc + r.turnsUsed, 0),
			toolCallsUsed: toolExecs.length,
			pendingCount: pending.length,
			...(firstPending ? { pendingKind: firstPending.kind } : {}),
			...(summaryText ? { summary: summaryText } : {}),
			...(latest?.errorSummary ? { errorSummary: redact(runtime, latest.errorSummary, 300) } : {}),
			updatedAt,
			artifacts,
		});

		for (const p of pending) {
			pendingDecisions.push(buildDecisionCard(runtime, p, "worker", safeTitle));
		}
		for (const p of resolved) {
			workerSettledEntries.push({
				workerSessionId: w.id,
				runId: p.runId,
				item: buildSettledItem(runtime, p, "worker", safeTitle, toolExecsByRunId),
			});
		}
	}

	workers.sort((a, b) => {
		const rank = (s: WorkerBadgeStatus) =>
			s === "awaiting_approval" || s === "awaiting_input" ? 0 : s === "running" || s === "queued" ? 1 : 2;
		const diff = rank(a.status) - rank(b.status);
		return diff !== 0 ? diff : b.updatedAt - a.updatedAt;
	});

	const timeline: Array<{ item: ChatItem; sortAt: number; seq: number }> = [];
	const visibleWorkerIds = new Set(workers.map((w) => w.sessionId));
	const isRunPending = (wid: string, rid: string): boolean => {
		const meta = workerMetaById.get(wid);
		if (!meta) return false;
		return (meta.pendingByRunId.get(rid)?.length ?? 0) > 0;
	};
	const makeRunKey = (wid: string, rid: string) => `${wid}::${rid}`;
	const runStatusFor = (wid: string, rid: string): WorkerBadgeStatus => {
		const meta = workerMetaById.get(wid);
		if (!meta) return "completed";
		const r = meta.runById.get(rid);
		if (!r) return meta.status;
		return computeWorkerBadgeStatus(
			[r],
			meta.pendingByRunId.get(rid) ?? [],
			meta.reqsByRunId.get(rid) ?? [],
			meta.artifactsByRunId.get(rid) ?? [],
			runtime,
			wid,
			allRoots,
			meta.toolExecsByRunId,
		);
	};

	// Pass 1: collect visible secretary rows and identify strict provenance for notice runs.
	interface StagedAssistantEntry {
		sortAt: number;
		seq: number;
		msgId: string;
		runId?: string;
		text: string;
		createdAt: number;
		status?: RunStatus;
		terminalTargets: ParsedChildNoticeUpdate[];
		singleInterimTarget?: { childSessionId: string; childRunId: string };
		isAutoFallback?: boolean;
	}
	const stagedAssistants: StagedAssistantEntry[] = [];
	const deliveredRunKeys = new Set<string>();
	const toolResultByRunAndCallId = new Map<string, StoredMessageRecord>();
	for (const row of secHistory) {
		if (row.role === "toolResult" && row.runId && row.toolCallId) {
			toolResultByRunAndCallId.set(`${row.runId}::${row.toolCallId}`, row);
		}
	}
	const timelineUserRunIds = new Set<string>();
	const timelineAssistantRunIds = new Set<string>();

	// Strictly project ONLY user-facing Secretary conversation (no system, no notice, no quiet scheduled runs, no toolResult/thinking).
	for (const row of secHistory) {
		if (row.role === "system" || row.role === "toolResult") continue;
		const run = row.runId ? secRunById.get(row.runId) : undefined;
		if (run) {
			if (run.triggerChainId !== undefined) continue;
			if (row.role === "user" && run.inputKind !== "user") continue;
		}
		const text = extractVisibleText(row.message);
		if (!text.trim()) continue;
		if (row.role === "user") {
			const userRunStatus =
				run && (run.status === "queued" || run.status === "interrupted" || run.status === "cancelled")
					? run.status
					: undefined;
			if (row.runId) timelineUserRunIds.add(row.runId);
			timeline.push({
				sortAt: row.createdAt,
				seq: row.id,
				item: {
					kind: "user",
					id: `msg_${row.id}`,
					runId: row.runId,
					text: redact(runtime, text, MAX_MESSAGE_CHARS),
					createdAt: row.createdAt,
					...(userRunStatus ? { status: userRunStatus } : {}),
				},
			});
		} else if (row.role === "assistant") {
			const autoReceipt = matchKernelAutoAcceptanceReceipt(
				runtime,
				secretarySessionId,
				row,
				text,
				toolResultByRunAndCallId,
			);
			if (autoReceipt) {
				const supersededByWorkerCard = autoReceipt.dispatchedSessionIds.every((id) => visibleWorkerIds.has(id));
				if (supersededByWorkerCard) continue;
				stagedAssistants.push({
					sortAt: row.createdAt,
					seq: row.id,
					msgId: `msg_${row.id}`,
					runId: row.runId,
					text: autoReceipt.humanFallback,
					createdAt: row.createdAt,
					status: run?.status,
					terminalTargets: [],
					isAutoFallback: true,
				});
				continue;
			}
			const parsedNotice = parseStructuredChildNoticeRun(run, visibleWorkerIds);
			const allTerminal =
				parsedNotice !== null &&
				parsedNotice.length > 0 &&
				parsedNotice.every((u) => TERMINAL_NOTICE_EVENTS.has(u.eventType));
			const allInterim =
				parsedNotice !== null &&
				parsedNotice.length > 0 &&
				parsedNotice.every((u) => INTERIM_NOTICE_EVENTS.has(u.eventType));
			let singleInterimTarget: { childSessionId: string; childRunId: string } | undefined;
			if (allInterim && parsedNotice) {
				const firstKey = makeRunKey(parsedNotice[0].childSessionId, parsedNotice[0].childRunId);
				if (parsedNotice.every((u) => makeRunKey(u.childSessionId, u.childRunId) === firstKey)) {
					singleInterimTarget = {
						childSessionId: parsedNotice[0].childSessionId,
						childRunId: parsedNotice[0].childRunId,
					};
				}
			}
			const terminalTargets: ParsedChildNoticeUpdate[] = [];
			if (allTerminal && parsedNotice) {
				const seenTarget = new Set<string>();
				for (const u of parsedNotice) {
					const key = makeRunKey(u.childSessionId, u.childRunId);
					if (seenTarget.has(key)) continue;
					seenTarget.add(key);
					terminalTargets.push(u);
					deliveredRunKeys.add(key);
				}
			}
			stagedAssistants.push({
				sortAt: row.createdAt,
				seq: row.id,
				msgId: `msg_${row.id}`,
				runId: row.runId,
				text: redact(runtime, text, MAX_MESSAGE_CHARS),
				createdAt: row.createdAt,
				status: run?.status,
				terminalTargets,
				...(singleInterimTarget ? { singleInterimTarget } : {}),
			});
		}
	}

	// Identify standalone worker runs (active, waiting without pending card, or terminal with no secretary summary).
	const standaloneDeliveredKeys = new Set<string>();
	for (const meta of workerMetaById.values()) {
		for (const r of meta.runs) {
			if (meta.isScheduledOnly && !meta.hasFailure) continue;
			const key = makeRunKey(meta.sessionId, r.id);
			if (deliveredRunKeys.has(key)) continue;
			if (
				r.status === "completed" ||
				r.status === "failed" ||
				r.status === "cancelled" ||
				r.status === "interrupted"
			) {
				standaloneDeliveredKeys.add(key);
			}
		}
	}

	// A run qualifies for folding strictly proven interim messages & succeeded approval receipts
	// ONLY when it has a visible terminal delivery and zero unresolved pending approvals/questions.
	const canFoldRunKey = (wid: string, rid: string): boolean => {
		const key = makeRunKey(wid, rid);
		if (isRunPending(wid, rid)) return false;
		return deliveredRunKeys.has(key) || standaloneDeliveredKeys.has(key);
	};
	const recordsByRunKey = new Map<string, DeliveryHistoryRecord[]>();
	const pushRunRecord = (key: string, rec: DeliveryHistoryRecord) => {
		const list = recordsByRunKey.get(key) ?? [];
		list.push(rec);
		recordsByRunKey.set(key, list);
	};

	// Fold strictly proven single-target interim notice replies into their delivery's expandable records.
	const foldedAssistantIds = new Set<string>();
	for (const sa of stagedAssistants) {
		if (!sa.singleInterimTarget) continue;
		const { childSessionId, childRunId } = sa.singleInterimTarget;
		if (!canFoldRunKey(childSessionId, childRunId)) continue;
		foldedAssistantIds.add(sa.msgId);
		pushRunRecord(makeRunKey(childSessionId, childRunId), {
			kind: "message",
			id: sa.msgId,
			createdAt: sa.createdAt,
			role: "assistant",
			text: sa.text,
			workerSessionId: childSessionId,
			runId: childRunId,
		});
	}

	// Fold ONLY succeeded approvals / answered questions into delivered runs.
	// Keep pending_exec, denied, revoked, failed, expired, and cancelled visibly surfaced!
	for (const sd of secSettledDecisions) {
		timeline.push({ sortAt: sd.resolvedAt, seq: 1_750_000_000 + sd.resolvedAt, item: sd });
	}
	for (const entry of workerSettledEntries) {
		const sd = entry.item;
		const key = makeRunKey(entry.workerSessionId, entry.runId);
		const isCollapsible =
			sd.decisionKind === "approval"
				? sd.status === "approved" && sd.outcome === "succeeded"
				: sd.status === "answered";
		if (isCollapsible && canFoldRunKey(entry.workerSessionId, entry.runId)) {
			pushRunRecord(key, {
				kind: "settled_decision",
				id: sd.id,
				createdAt: sd.resolvedAt,
				askId: sd.askId,
				status: sd.status,
				...(sd.outcome ? { outcome: sd.outcome } : {}),
				...(sd.toolName ? { toolName: sd.toolName } : {}),
				...(sd.targetPath ? { targetPath: sd.targetPath } : {}),
				...(sd.decisionNote ? { decisionNote: sd.decisionNote } : {}),
				workerSessionId: entry.workerSessionId,
				runId: entry.runId,
			});
		} else {
			timeline.push({ sortAt: sd.resolvedAt, seq: 1_750_000_000 + sd.resolvedAt, item: sd });
		}
	}

	// Emit secretary assistant messages (attaching verified DeliveryGroup[] at the delivery moment!).
	const consumedRecordsKeys = new Set<string>();
	const lastAssistantIdxByRunId = new Map<string, number>();
	for (let i = 0; i < stagedAssistants.length; i++) {
		const sa = stagedAssistants[i];
		if (foldedAssistantIds.has(sa.msgId) || !sa.runId || sa.terminalTargets.length === 0) continue;
		lastAssistantIdxByRunId.set(sa.runId, i);
	}
	for (let i = 0; i < stagedAssistants.length; i++) {
		const sa = stagedAssistants[i];
		if (foldedAssistantIds.has(sa.msgId)) continue;
		let deliveries: DeliveryGroup[] | undefined;
		const isAnchor = sa.terminalTargets.length > 0 && (!sa.runId || lastAssistantIdxByRunId.get(sa.runId) === i);
		if (isAnchor) {
			deliveries = [];
			for (const t of sa.terminalTargets) {
				const meta = workerMetaById.get(t.childSessionId);
				if (!meta) continue;
				const key = makeRunKey(t.childSessionId, t.childRunId);
				const rawRecords = consumedRecordsKeys.has(key) ? [] : (recordsByRunKey.get(key) ?? []);
				consumedRecordsKeys.add(key);
				const sortedRecords = [...rawRecords].sort((a, b) => a.createdAt - b.createdAt);
				deliveries.push({
					workerSessionId: t.childSessionId,
					workerTitle: meta.title,
					runId: t.childRunId,
					status: runStatusFor(t.childSessionId, t.childRunId),
					artifacts: meta.artifactsByRunId.get(t.childRunId) ?? [],
					records: sortedRecords,
					toolCount: meta.toolCountByRunId.get(t.childRunId) ?? 0,
					delivered: true,
				});
			}
			if (deliveries.length === 0) deliveries = undefined;
		}
		if (sa.runId) timelineAssistantRunIds.add(sa.runId);
		timeline.push({
			sortAt: sa.sortAt,
			seq: sa.seq,
			item: {
				kind: "assistant",
				id: sa.msgId,
				runId: sa.runId,
				text: sa.text,
				createdAt: sa.createdAt,
				...(sa.status ? { status: sa.status } : {}),
				...(deliveries ? { deliveries } : {}),
			},
		});
	}

	for (const run of secRuns) {
		if (run.triggerChainId !== undefined) continue;
		if (run.inputKind !== "user") continue;
		if (run.status !== "queued" && run.status !== "interrupted" && run.status !== "cancelled") continue;
		if (!timelineUserRunIds.has(run.id) && run.promptText.trim()) {
			timelineUserRunIds.add(run.id);
			timeline.push({
				sortAt: run.createdAt,
				seq: 900_000_000 + run.createdAt,
				item: {
					kind: "user",
					id: `queued_user_${run.id}`,
					runId: run.id,
					text: redact(runtime, run.promptText, MAX_MESSAGE_CHARS),
					createdAt: run.createdAt,
					status: run.status,
				},
			});
		}
	}

	for (const run of secRuns) {
		if (run.triggerChainId !== undefined) continue;
		if (run.status !== "failed") continue;
		if (!timelineAssistantRunIds.has(run.id) && run.errorSummary) {
			timelineAssistantRunIds.add(run.id);
			timeline.push({
				sortAt: run.finishedAt ?? run.updatedAt,
				seq: 1_000_000_000 + (run.finishedAt ?? run.updatedAt),
				item: {
					kind: "assistant",
					id: `fail_${run.id}`,
					runId: run.id,
					text: redact(runtime, `本次处理未完成：${run.errorSummary}`, 2_000),
					createdAt: run.finishedAt ?? run.updatedAt,
					status: "failed",
					errorSummary: redact(runtime, run.errorSummary, 1_000),
				},
			});
		}
	}

	// Emit standalone worker items:
	// - Active (running/queued): lightweight single-line progress indicator (no fake completion, no stale files).
	// - Terminal with no secretary delivery reply: standalone delivery block so real analysis/files are never lost.
	// - Waiting approval/input with an active DecisionCard: skip redundant duplicate worker card.
	for (const meta of workerMetaById.values()) {
		for (const r of meta.runs) {
			if (meta.isScheduledOnly && !meta.hasFailure) continue;
			const key = makeRunKey(meta.sessionId, r.id);
			if (deliveredRunKeys.has(key)) continue;
			const runPending = meta.pendingByRunId.get(r.id) ?? [];
			const runStatus = runStatusFor(meta.sessionId, r.id);
			const runToolCount = meta.toolCountByRunId.get(r.id) ?? 0;
			const runArtifacts = meta.artifactsByRunId.get(r.id) ?? [];
			if (r.status === "waiting_approval" || r.status === "waiting_input") {
				if (runPending.length > 0) continue;
			}
			const isTerminal =
				r.status === "completed" || r.status === "failed" || r.status === "cancelled" || r.status === "interrupted";
			const sortAt = isTerminal ? (r.finishedAt ?? r.updatedAt) : r.createdAt;
			const rawRecords = consumedRecordsKeys.has(key) ? [] : (recordsByRunKey.get(key) ?? []);
			if (isTerminal) consumedRecordsKeys.add(key);
			const sortedRecords = [...rawRecords].sort((a, b) => a.createdAt - b.createdAt);
			const summaryText = r.resultText
				? redact(runtime, r.resultText, isTerminal ? MAX_RESULT_CHARS : MAX_WORKER_SUMMARY_CHARS)
				: r.errorSummary
					? redact(runtime, r.errorSummary, MAX_WORKER_SUMMARY_CHARS)
					: undefined;
			timeline.push({
				sortAt,
				seq: 1_600_000_000 + sortAt,
				item: {
					kind: "worker_card",
					id: `wrkcard_${meta.sessionId}_${r.id}`,
					workerSessionId: meta.sessionId,
					title: meta.title,
					status: runStatus,
					runId: r.id,
					...(summaryText && isTerminal ? { summary: summaryText } : {}),
					toolCount: runToolCount,
					pendingCount: runPending.length,
					createdAt: r.createdAt,
					...(isTerminal ? { finishedAt: r.finishedAt ?? r.updatedAt } : {}),
					artifacts: isTerminal ? runArtifacts : [],
					...(sortedRecords.length > 0 ? { records: sortedRecords } : {}),
					...(isTerminal ? { standaloneDelivery: true } : {}),
				},
			});
		}
	}
	timeline.sort((a, b) => (a.sortAt !== b.sortAt ? a.sortAt - b.sortAt : a.seq - b.seq));

	const effectiveLimit = Math.max(MAX_CHAT_ITEMS, chatLimit ?? MAX_CHAT_ITEMS);
	const olderChatCount = Math.max(0, timeline.length - effectiveLimit);
	const visibleCore = timeline.slice(-effectiveLimit);
	const visibleNotes = [...notifications]
		.sort((a, b) => a.createdAt - b.createdAt)
		.slice(-MAX_VISIBLE_NOTIFICATIONS)
		.map((note) => ({ sortAt: note.createdAt, seq: 1_500_000_000 + note.createdAt, item: note as ChatItem }));
	const visiblePending = pendingDecisions.map((dec) => ({
		sortAt: dec.createdAt,
		seq: 1_900_000_000 + dec.createdAt,
		item: dec as ChatItem,
	}));
	const merged = [...visibleCore, ...visibleNotes, ...visiblePending];
	merged.sort((a, b) => (a.sortAt !== b.sortAt ? a.sortAt - b.sortAt : a.seq - b.seq));
	const chat = merged.map((t) => t.item);

	const headBlockingRun = findHeadBlockingRun(secRuns);
	const interruptedBlocker = headBlockingRun?.status === "interrupted" ? headBlockingRun : undefined;
	const blockingRun: BlockingRunView | undefined = interruptedBlocker
		? (() => {
				const unknownToolCount = countUnknownBlockingTools(runtime, secretarySessionId, interruptedBlocker.id);
				const queuedAfterCount = secRuns.filter((r) => r.status === "queued").length;
				const summary =
					interruptedBlocker.inputKind === "notice"
						? "后台任务进度通知"
						: redactTitle(runtime, interruptedBlocker.promptText, 48) || "上一条消息";
				return {
					runId: interruptedBlocker.id,
					inputKind: interruptedBlocker.inputKind,
					status: "interrupted",
					createdAt: interruptedBlocker.createdAt,
					summary,
					queuedAfterCount,
					unknownToolCount,
					canResume: unknownToolCount === 0,
				};
			})()
		: undefined;

	// Never point `activeRunId` at a trailing `queued` follow-up while an `interrupted` head blocker holds the queue.
	const activeSecRun = interruptedBlocker
		? undefined
		: [...secRuns].reverse().find((r) => r.status === "running" || r.status === "ready");
	const waitingApproval = secPending.some((p) => p.kind === "approval");
	const waitingInput = secPending.some((p) => p.kind === "question");
	const secretaryStatus = waitingApproval
		? "waiting_approval"
		: waitingInput
			? "waiting_input"
			: interruptedBlocker
				? "interrupted"
				: activeSecRun
					? "running"
					: "idle";
	const latestSecRun = secRuns[secRuns.length - 1];
	const contextUsage = buildSessionContextUsage({
		runtime,
		secretarySessionId,
		secHistory,
		secretaryStatus,
		configured: config.configured,
		contextWindow,
	});

	return {
		ready: true,
		configured: config.configured,
		config,
		activeSessionId: secretarySessionId,
		conversations,
		secretary: {
			sessionId: secretarySessionId,
			...(activeSecRun ? { activeRunId: activeSecRun.id } : {}),
			status: secretaryStatus,
			...(blockingRun ? { blockingRun } : {}),
			...(latestSecRun?.status === "failed" && latestSecRun.errorSummary
				? { errorSummary: redact(runtime, latestSecRun.errorSummary, 600) }
				: {}),
		},
		contextUsage,
		pendingDecisionCount: pendingDecisions.length,
		chat,
		...(olderChatCount > 0 ? { hasOlderChat: true, olderChatCount } : {}),
		workers,
		...(streaming ? { streaming } : {}),
	};
}

export function buildWorkerDetail(
	runtime: Runtime,
	secretarySessionId: string,
	workerSessionId: string,
	allowedRoots?: readonly string[],
): WorkerDetailView | null {
	const w = runtime.getSession(workerSessionId);
	if (!w || w.role !== "worker" || w.parentSessionId !== secretarySessionId) return null;

	const runs = runtime.listRuns(w.id);
	const allReqs = runtime.getPendingRequests(w.id, true);
	const pending = allReqs.filter((p) => p.status === "pending");
	const resolved = allReqs.filter((p) => p.status !== "pending").slice(-20);
	const tools = runtime.getToolExecutions(w.id);
	const displayRootByPath = allowedRoots && allowedRoots.length > 0 ? disambiguateRootLabels(allowedRoots) : undefined;
	const latestRun = runs[runs.length - 1];
	const isLatestTerminal =
		latestRun !== undefined &&
		(latestRun.status === "completed" ||
			latestRun.status === "failed" ||
			latestRun.status === "cancelled" ||
			latestRun.status === "interrupted");
	const rootCacheKey = allowedRoots && allowedRoots.length > 0 ? allowedRoots.join("|") : "";
	const artifacts = extractWorkerArtifacts(runtime, w.id, displayRootByPath, {
		latestRunId: latestRun?.id,
		isTerminal: isLatestTerminal,
		rootKey: rootCacheKey,
	});
	const status = computeWorkerBadgeStatus(runs, pending, allReqs, artifacts, runtime, w.id, allowedRoots);
	const activeRun = [...runs]
		.reverse()
		.find(
			(r) =>
				r.status === "running" ||
				r.status === "waiting_input" ||
				r.status === "waiting_approval" ||
				r.status === "ready",
		);

	const resultMessageIds: number[] = [];
	for (const t of tools) {
		if (typeof t.resultMessageId === "number") {
			resultMessageIds.push(t.resultMessageId);
		}
	}
	const resultMessagesById = resultMessageIds.length > 0 ? runtime.getMessagesByIds(resultMessageIds) : new Map();

	const toolViews: WorkerToolStepView[] = tools.map((t) => {
		const argsObj =
			typeof t.argsSummary === "object" && t.argsSummary !== null
				? (t.argsSummary as Record<string, unknown>)
				: undefined;
		const targetPath = typeof argsObj?.path === "string" ? argsObj.path : undefined;
		let inputSummary: string | undefined;
		if (t.argsSummary !== undefined && t.argsSummary !== null) {
			try {
				const rawArgs = typeof t.argsSummary === "string" ? t.argsSummary : JSON.stringify(t.argsSummary, null, 2);
				if (rawArgs && rawArgs !== "{}") {
					inputSummary = redact(runtime, rawArgs, 600);
				}
			} catch {
				// ignore unserializable args
			}
		}
		let outputSnippet: string | undefined;
		let exitCode: number | undefined;
		let checkpointId: string | undefined;
		let stdoutSpillPath: string | undefined;
		let stderrSpillPath: string | undefined;
		if (typeof t.resultMessageId === "number") {
			const resultRow = resultMessagesById.get(t.resultMessageId);
			if (resultRow && resultRow.role === "toolResult") {
				const tr = resultRow.message as ToolResultMessage;
				const details =
					typeof tr.details === "object" && tr.details !== null
						? (tr.details as Record<string, unknown>)
						: undefined;
				if (typeof details?.exitCode === "number" && Number.isFinite(details.exitCode)) {
					exitCode = details.exitCode;
				}
				if (typeof details?.checkpointId === "string" && details.checkpointId.trim()) {
					checkpointId = details.checkpointId.trim();
				}
				if (typeof details?.stdoutSpillPath === "string" && details.stdoutSpillPath.trim()) {
					stdoutSpillPath = details.stdoutSpillPath.trim();
				}
				if (typeof details?.stderrSpillPath === "string" && details.stderrSpillPath.trim()) {
					stderrSpillPath = details.stderrSpillPath.trim();
				}
				const visible = extractVisibleText(resultRow.message).trim();
				if (visible) {
					outputSnippet = redact(runtime, visible, 2_400);
				}
			}
		}
		return {
			toolCallId: t.toolCallId,
			runId: t.runId,
			toolName: t.toolName,
			status: t.status,
			isError: t.isError,
			...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
			...(t.errorSummary ? { errorSummary: redact(runtime, t.errorSummary, 300) } : {}),
			...(targetPath ? { targetPath } : {}),
			...(inputSummary ? { inputSummary } : {}),
			...(outputSnippet ? { outputSnippet } : {}),
			...(exitCode !== undefined ? { exitCode } : {}),
			...(checkpointId ? { checkpointId } : {}),
			...(stdoutSpillPath ? { stdoutSpillPath } : {}),
			...(stderrSpillPath ? { stderrSpillPath } : {}),
		};
	});

	const resolvedViews: ResolvedDecisionView[] = resolved.map((p) => {
		const rawTargetPath = p.kind === "approval" ? extractTargetPath(p) : undefined;
		return {
			askId: p.id,
			runId: p.runId,
			kind: p.kind,
			status: p.status,
			...(p.kind === "approval" ? { toolName: p.toolName } : {}),
			...(rawTargetPath ? { targetPath: redact(runtime, rawTargetPath, 500) } : {}),
			summary: redact(runtime, p.prompt, 240),
			...(p.decisionNote ? { decisionNote: redact(runtime, p.decisionNote, 240) } : {}),
			...(p.resolvedAt !== undefined ? { resolvedAt: p.resolvedAt } : {}),
		};
	});

	return {
		sessionId: w.id,
		title: redactTitle(runtime, w.title || "后台任务", 80),
		status,
		runs: runs.map((r) => ({
			runId: r.id,
			status: r.status as RunStatus,
			promptPreview: redact(runtime, r.promptText, 400),
			...(r.resultText ? { resultText: redact(runtime, r.resultText, MAX_RESULT_CHARS) } : {}),
			...(r.errorSummary ? { errorSummary: redact(runtime, r.errorSummary, 400) } : {}),
			turnsUsed: r.turnsUsed,
			toolCallsUsed: r.toolCallsUsed,
			createdAt: r.createdAt,
			...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
		})),
		tools: toolViews,
		pendingDecisions: pending.map((p) =>
			buildDecisionCard(runtime, p, "worker", redactTitle(runtime, w.title || "后台任务", 60)),
		),
		resolvedDecisions: resolvedViews,
		artifacts,
		...(latestRun?.resultText ? { latestResultText: redact(runtime, latestRun.resultText, MAX_RESULT_CHARS) } : {}),
		...(activeRun ? { activeRunId: activeRun.id } : {}),
	};
}

export function collectAllLibraryArtifacts(
	runtime: Runtime,
	checkExists: (art: ArtifactRef) => boolean,
	query?: string,
	displayRootByPath?: ReadonlyMap<string, string>,
): LibraryArtifactView[] {
	const q = query?.trim().toLowerCase() ?? "";
	const secretaries = runtime.listSessions({ role: "secretary" }).filter((s) => s.parentSessionId === undefined);
	const titleBySecId = new Map<string, string>();
	for (const sec of secretaries) {
		const runs = runtime.listRuns(sec.id);
		const firstUser = runs.find(
			(r) => r.inputKind === "user" && r.triggerChainId === undefined && r.promptText.trim(),
		);
		titleBySecId.set(sec.id, redactTitle(runtime, firstUser?.promptText.trim().replace(/\s+/g, " ") || "新对话", 32));
	}

	const latestByKey = new Map<string, LibraryArtifactView>();
	for (const sec of secretaries) {
		const ownerTitle = titleBySecId.get(sec.id) ?? "对话";
		const workers = runtime.listSessions({ parentSessionId: sec.id, role: "worker" });
		for (const w of workers) {
			const workerTitle = redactTitle(runtime, w.title || "后台任务", 60);
			const latestRun = runtime.getLatestRun(w.id);
			const isTerminal =
				latestRun !== undefined &&
				(latestRun.status === "completed" ||
					latestRun.status === "failed" ||
					latestRun.status === "cancelled" ||
					latestRun.status === "interrupted");
			const artifacts = extractWorkerArtifacts(runtime, w.id, undefined, {
				latestRunId: latestRun?.id,
				isTerminal,
			});
			for (const art of artifacts) {
				const normPath = process.platform === "win32" ? art.path.toLowerCase() : art.path;
				const normRoot = art.rootPath
					? process.platform === "win32"
						? art.rootPath.toLowerCase()
						: art.rootPath
					: (art.rootLabel ?? "");
				const key = `${normRoot}::${normPath}`;
				const entry: LibraryArtifactView = {
					...art,
					...(art.rootPath && displayRootByPath?.get(normRoot)
						? { displayRoot: displayRootByPath.get(normRoot) }
						: {}),
					ownerSessionId: sec.id,
					ownerTitle,
					workerTitle,
					exists: checkExists(art),
				};
				const prev = latestByKey.get(key);
				if (!prev || (entry.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
					latestByKey.set(key, entry);
				}
			}
		}
	}

	let items = [...latestByKey.values()];
	if (q) {
		items = items.filter((item) => {
			const hay =
				`${item.label} ${item.path} ${item.rootLabel ?? ""} ${item.ownerTitle} ${item.workerTitle}`.toLowerCase();
			return hay.includes(q);
		});
	}
	items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
	return items;
}

function buildSearchSnippet(text: string, query: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const lower = flat.toLowerCase();
	const qLower = query.toLowerCase();
	const idx = lower.indexOf(qLower);
	if (idx < 0) {
		return flat.length > 96 ? `${flat.slice(0, 95)}…` : flat;
	}
	const start = Math.max(0, idx - 28);
	const end = Math.min(flat.length, idx + query.length + 52);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < flat.length ? "…" : "";
	return `${prefix}${flat.slice(start, end)}${suffix}`;
}

export function searchConversationMessages(
	runtime: Runtime,
	query: string,
	opts?: { sessionId?: string; limit?: number },
): MessageSearchResultView[] {
	const q = query.trim();
	if (!q) return [];
	const qLower = q.toLowerCase();
	const limit = Math.max(1, Math.min(50, opts?.limit ?? 24));
	const secretaries = runtime
		.listSessions({ role: "secretary" })
		.filter((s) => s.parentSessionId === undefined && (!opts?.sessionId || s.id === opts.sessionId));

	const hits: MessageSearchResultView[] = [];
	for (const sec of secretaries) {
		const secRuns = runtime.listRuns(sec.id);
		const runById = new Map(secRuns.map((r) => [r.id, r]));
		const firstUser = secRuns.find(
			(r) => r.inputKind === "user" && r.triggerChainId === undefined && r.promptText.trim(),
		);
		const sessionTitle = redactTitle(runtime, firstUser?.promptText.trim().replace(/\s+/g, " ") || "新对话", 32);
		const history = runtime.getHistory(sec.id);
		for (let i = history.length - 1; i >= 0; i--) {
			const row = history[i];
			if (row.role !== "user" && row.role !== "assistant") continue;
			const run = row.runId ? runById.get(row.runId) : undefined;
			if (run) {
				if (run.triggerChainId !== undefined) continue;
				if (row.role === "user" && run.inputKind !== "user") continue;
			}
			const rawText = extractVisibleText(row.message);
			if (!rawText.trim()) continue;
			const safeText = redact(runtime, rawText, MAX_MESSAGE_CHARS);
			if (!safeText.toLowerCase().includes(qLower)) continue;
			hits.push({
				id: `msg_${row.id}`,
				sessionId: sec.id,
				sessionTitle,
				role: row.role,
				snippet: buildSearchSnippet(safeText, q),
				createdAt: row.createdAt,
			});
			if (hits.length >= limit * 2) break;
		}
	}
	hits.sort((a, b) => b.createdAt - a.createdAt);
	return hits.slice(0, limit);
}
