import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "../engine/index.ts";
import { estimateMessageTokensConservative, estimateTextTokensConservative } from "./budget.ts";
import { buildStructuralOutline, extractMessageText } from "./provenance.ts";
import type { ContextStage, SelectionDecision, ToolResultRefInfo, ToolResultSourceMeta } from "./types.ts";

export interface RecallSignal {
	count: number;
	lastTurnIdx: number;
}

export interface TranscriptSignals {
	stage: ContextStage;
	turnGroups: number[][];
	turnOfIdx: Map<number, number>;
	historyReadIndices: number[];
	pairedIndices: Set<number>;
	recallByRef: Map<string, RecallSignal>;
	/** Map from older message index -> ref string of newer snapshot of the same resource. */
	supersededSnapshotByIdx: Map<number, string>;
	lastDelegationUserIdx: number;
	hasActiveErrorOrPending: boolean;
}

const PROTECTED_SIGNAL_RE =
	/^Error \(|VERSION_CONFLICT|WAITING_USER_APPROVAL|WAITING_USER_INPUT|APPROVAL_|REQUEST_EXPIRED|CANCELLED|LIMIT_REACHED|OPERATION_DENIED|blocked_before_execution/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		return asRecord(parsed);
	} catch {
		return undefined;
	}
}

export function shouldProtectBySignal(toolMsg: ToolResultMessage, text: string): boolean {
	if (toolMsg.isError) return true;
	const det = asRecord(toolMsg.details);
	const code = typeof det?.code === "string" ? det.code : undefined;
	if (code && /DENIED|BLOCKED|CONFLICT|EXPIRED|UNKNOWN|ERROR|CANCELLED|LIMIT/i.test(code)) {
		return true;
	}
	if (det?.pending === true) return true;
	if (PROTECTED_SIGNAL_RE.test(text.slice(0, 300))) return true;
	if (toolMsg.toolName === "session_read") {
		const parsed = tryParseJsonObject(text);
		if (parsed && Array.isArray(parsed.pendingRequests) && parsed.pendingRequests.length > 0) {
			return true;
		}
	}
	return false;
}

/**
 * Track pairing strictly per assistant tool-call batch so duplicate toolCallIds
 * across different runs in the same session can never falsely pair with each other.
 */
export function collectPairedToolResultIndices(messages: readonly AgentMessage[]): Set<number> {
	const pairedResultIndices = new Set<number>();
	let openCallIds = new Set<string>();
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		if (msg.role === "assistant") {
			openCallIds = new Set<string>();
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "toolCall" && typeof block.id === "string") {
						openCallIds.add(block.id);
					}
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
			if (openCallIds.has(msg.toolCallId)) {
				pairedResultIndices.add(i);
			}
		} else if (msg.role === "user") {
			openCallIds = new Set<string>();
		}
	}
	return pairedResultIndices;
}

function resourceKeyForSnapshot(
	msg: ToolResultMessage,
	extractMeta: (toolName: string, text: string, details: unknown) => ToolResultSourceMeta,
): string | undefined {
	if (msg.toolName === "file_read") {
		const det = asRecord(msg.details);
		const p = typeof det?.path === "string" && det.path ? det.path : undefined;
		if (!p) return undefined;
		const startLine = typeof det?.startLine === "number" ? det.startLine : "";
		const endLine = typeof det?.endLine === "number" ? det.endLine : "";
		return `file_read:${p}:${startLine}:${endLine}`;
	}
	if (msg.toolName === "session_read") {
		const text = extractMessageText(msg);
		const meta = extractMeta("session_read", text, msg.details);
		const sid = typeof meta.fields.sessionId === "string" ? meta.fields.sessionId : undefined;
		if (!sid) return undefined;
		if (meta.fields.mode === "recall") {
			const ref = typeof meta.fields.ref === "string" ? meta.fields.ref : undefined;
			if (!ref) return undefined;
			const recallMode = typeof meta.fields.recallMode === "string" ? meta.fields.recallMode : "page";
			const offset = typeof meta.fields.offset === "number" ? meta.fields.offset : 0;
			return `session_read:${sid}:recall:${ref}:${recallMode}:${offset}`;
		}
		if (meta.fields.mode === "overview") {
			return `session_read:${sid}:overview`;
		}
		return `session_read:${sid}`;
	}
	if (msg.toolName === "session_list") {
		return "session_list:all";
	}
	return undefined;
}

/**
 * Analyze structural signals directly from the transcript (zero extra storage, zero LLM call):
 * - tool turns & `history_read` indices
 * - `history_read` recall counts per `msg:<id>` (scoring / diagnostics)
 * - superseded older snapshots of the exact same `file_read` range, post-write stale reads, or `session_read` target
 * - active task stage (`initial`, `exploring`, `recalling`)
 */
export function analyzeTranscriptSignals(
	messages: readonly AgentMessage[],
	resolveRef: (msg: AgentMessage) => ToolResultRefInfo | undefined,
	extractMeta: (toolName: string, text: string, details: unknown) => ToolResultSourceMeta,
): TranscriptSignals {
	const turnGroups: number[][] = [];
	const turnOfIdx = new Map<number, number>();
	const historyReadIndices: number[] = [];
	const recallByRef = new Map<string, RecallSignal>();
	const supersededSnapshotByIdx = new Map<number, string>();
	const latestSnapshotByKey = new Map<string, { idx: number; ref?: string }>();
	let lastDelegationUserIdx = -1;
	let hasActiveErrorOrPending = false;
	let curGroup: number[] = [];

	const pairedIndices = collectPairedToolResultIndices(messages);

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		if (msg.role === "user") {
			lastDelegationUserIdx = i;
		}
		if (msg.role === "toolResult") {
			curGroup.push(i);
			const turnIdx = turnGroups.length;
			turnOfIdx.set(i, turnIdx);
			if (msg.toolName === "history_read") {
				historyReadIndices.push(i);
				const det = asRecord(msg.details);
				const recalledRef = typeof det?.ref === "string" ? det.ref : undefined;
				if (recalledRef) {
					const prev = recallByRef.get(recalledRef);
					recallByRef.set(recalledRef, {
						count: (prev?.count ?? 0) + 1,
						lastTurnIdx: turnIdx,
					});
				}
			}
			const text = extractMessageText(msg);
			if (shouldProtectBySignal(msg, text)) {
				hasActiveErrorOrPending = true;
			}
			// Track snapshot superseding only for completed non-error reads/writes.
			if (!msg.isError && pairedIndices.has(i)) {
				if (
					msg.toolName === "file_write" ||
					msg.toolName === "file_patch" ||
					msg.toolName === "file_checkpoint_restore"
				) {
					const det = asRecord(msg.details);
					const writeRef = resolveRef(msg)?.ref;
					if (writeRef) {
						const affectedPaths = new Set<string>();
						if (typeof det?.path === "string" && det.path) {
							affectedPaths.add(det.path);
						}
						if (Array.isArray(det?.operations)) {
							for (const op of det.operations) {
								const opRec = asRecord(op);
								if (typeof opRec?.path === "string" && opRec.path) {
									affectedPaths.add(opRec.path);
								}
								if (typeof opRec?.movePath === "string" && opRec.movePath) {
									affectedPaths.add(opRec.movePath);
								}
							}
						}
						if (Array.isArray(det?.restoredPaths)) {
							for (const rp of det.restoredPaths) {
								if (typeof rp === "string" && rp) affectedPaths.add(rp);
							}
						}
						if (Array.isArray(det?.deletedPaths)) {
							for (const dp of det.deletedPaths) {
								if (typeof dp === "string" && dp) affectedPaths.add(dp);
							}
						}
						for (const wp of affectedPaths) {
							const prefix = `file_read:${wp}:`;
							for (const [key, prev] of latestSnapshotByKey.entries()) {
								if (key.startsWith(prefix)) {
									supersededSnapshotByIdx.set(prev.idx, writeRef);
									latestSnapshotByKey.delete(key);
								}
							}
						}
					}
				} else {
					const resKey = resourceKeyForSnapshot(msg, extractMeta);
					if (resKey) {
						const curRef = resolveRef(msg)?.ref;
						const prev = latestSnapshotByKey.get(resKey);
						if (prev && curRef) {
							supersededSnapshotByIdx.set(prev.idx, curRef);
						}
						latestSnapshotByKey.set(resKey, { idx: i, ref: curRef });
					}
				}
			}
		} else if (curGroup.length > 0) {
			turnGroups.push(curGroup);
			curGroup = [];
		}
	}
	if (curGroup.length > 0) turnGroups.push(curGroup);

	const totalTurns = turnGroups.length;
	let stage: ContextStage = "initial";
	if (totalTurns > 0) {
		const lastRecallTurn =
			historyReadIndices.length > 0 ? (turnOfIdx.get(historyReadIndices[historyReadIndices.length - 1]!) ?? -1) : -1;
		if (lastRecallTurn >= totalTurns - 2 && lastRecallTurn >= 0) {
			stage = "recalling";
		} else if (totalTurns >= 2) {
			stage = "exploring";
		}
	}

	return {
		stage,
		turnGroups,
		turnOfIdx,
		historyReadIndices,
		pairedIndices,
		recallByRef,
		supersededSnapshotByIdx,
		lastDelegationUserIdx,
		hasActiveErrorOrPending,
	};
}

/**
 * Render a compact structural outline snippet (<= maxChars) ONLY when the text contains
 * genuine structural landmarks (`hasUsefulStructure === true`: Markdown headings, top-level
 * JSON keys, or distinct bracketed section headers). Never fabricates equidistant pseudo-outlines.
 */
export function buildCompactOutlineSnippet(
	toolName: string,
	text: string,
	contentTrust: ToolResultSourceMeta["contentTrust"],
	maxChars = 300,
): string | undefined {
	if (contentTrust === "untrusted_external_web") return undefined;
	if (toolName === "session_read" || toolName === "session_list") return undefined;
	if (text.length < 1_200) return undefined;
	const outline = buildStructuralOutline(text, 6);
	if (!outline.hasUsefulStructure) return undefined;
	const parts = outline.anchors.map((a) => `@${a.offset} ${a.label}`);
	let joined = `[outline lines=${outline.totalLines} cp=${outline.totalCodePoints}] ${parts.join(" | ")}`;
	if (joined.length > maxChars) {
		joined = `${Array.from(joined)
			.slice(0, maxChars - 1)
			.join("")}…`;
	}
	return joined;
}

export function conservativeMessageTokens(msg: AgentMessage): number {
	if (msg.role === "toolResult") {
		const text = extractMessageText(msg);
		return Math.max(estimateTextTokensConservative(text), Math.ceil(Buffer.byteLength(text, "utf8") / 3));
	}
	return estimateMessageTokensConservative(msg);
}

export function recordDecision(decisions: SelectionDecision[], entry: SelectionDecision): void {
	decisions.push(entry);
}
