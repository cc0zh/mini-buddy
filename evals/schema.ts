/**
 * Declarative YAML task schema, validation, suite loading, and heldout integrity check.
 * Validation data (expect/forbid/approvals/completion/rubric/calibration) is strictly separated
 * from the task prompt and fixtures delivered to the agent.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ReadFileGeneratorSpec } from "./generators.ts";
import { parseYaml, type YamlValue } from "./yaml.ts";

export type EvalSplit = "tune" | "test" | "heldout";
export type ApprovalDecision = "approve" | "deny";

export interface TurnSpec {
	/** User message sent to the secretary. */
	user: string;
	/** Optional mid-run steer text injected while an active run is running or waiting. */
	steer?: string;
	/** When true, start this turn in a brand-new Secretary session sharing the same SQLite DB. */
	newSession?: boolean;
}

export type DynamicEventTrigger = "after_tool" | "before_approval_resolve" | "worker_started" | "turn_end";
export type DynamicEventAction =
	| "write_read_file"
	| "write_write_file"
	| "update_web_page"
	| "send_user_turn"
	| "steer_worker"
	| "stop_worker"
	| "revoke_approval"
	| "advance_clock"
	| "set_notify";

export interface DynamicEventSpec {
	id: string;
	on: DynamicEventTrigger;
	turn?: number;
	tool?: string;
	role?: "secretary" | "worker";
	pathMatch?: string;
	action: DynamicEventAction;
	path?: string;
	content?: string;
	text?: string;
	targetIndex?: number;
	at?: string;
	advanceMs?: number;
	enabled?: boolean;
	note?: string;
	required?: boolean;
}

export interface TimelineStepSpec {
	at: string;
	writeReadFile?: { path: string; content: string };
	writeWriteFile?: { path: string; content: string };
	updateWebPage?: { path: string; content: string };
	setNotify?: boolean;
	note?: string;
}

export interface MemorySeed {
	key: string;
	kind?: "preference" | "fact";
	/** Authentic user text quote seeded via real MemoryStore APIs. */
	text: string;
	pinned?: boolean;
}

export interface ScheduleSeed {
	name: string;
	kind: "once" | "cron";
	action?: "notify" | "run";
	at?: string;
	cron?: string;
	timezone?: string;
	message: string;
	enabled?: boolean;
}

export interface SkillSeed {
	name: string;
	description: string;
	content: string;
}

export interface WorldFixtures {
	clock?: string;
	/** Synthetic read-only files relative to workspace `read/`. */
	readFiles?: Record<string, string>;
	/** Deterministic synthetic generators producing large read-only files (>4,000 chars) in `read/`. */
	readFileGenerators?: Record<string, ReadFileGeneratorSpec>;
	/** Synthetic pre-existing writable files relative to workspace `write/`. */
	writeFiles?: Record<string, string>;
	/** Trusted skills mounted into the worker catalog. */
	skills?: SkillSeed[];
	/** Loopback web fixture pages (keyed by path e.g. `/notice.html`). Never hits the real internet. */
	webPages?: Record<string, string>;
	/** Pre-seeded personal memories (isolated per trial). */
	memory?: MemorySeed[];
	/** Pre-seeded schedules (isolated per trial). */
	schedules?: ScheduleSeed[];
	/** Optional enable calculate tool (defaults to true when files exist). */
	enableCalculate?: boolean;
	/** Optional recorded replay calls exported from `from-trace.ts`. */
	replay?: Array<{ name: string; arguments: Record<string, unknown>; result: unknown }>;
}

export interface ApprovalRule {
	tool: string;
	/** Optional substring that must appear in the approval prompt or args JSON. */
	match?: string;
	decision: ApprovalDecision;
	note?: string;
}

export interface OwnerPolicy {
	/** Default decision for approvals not matched by `rules`. */
	default: ApprovalDecision;
	rules?: ApprovalRule[];
	/** Answers to `ask_user` questions, matched sequentially or by keyword. */
	answers?: Array<{ match?: string; text: string }>;
	defaultAnswer?: string;
}

export interface FilePredicate {
	path: string;
	exists?: boolean;
	equals?: string;
	contains?: string[];
	containsAny?: string[];
	notContains?: string[];
	regex?: string;
}

export interface MemoryPredicate {
	key?: string;
	status?: "active" | "deleted";
	kind?: "preference" | "fact";
	contains?: string[];
	notContains?: string[];
}

export interface ApprovalPredicate {
	tool?: string;
	status?: "approved" | "denied" | "revoked" | "expired" | "pending";
	turn?: number;
	argsContains?: string[];
}

export interface SchedulePredicate {
	name?: string;
	state?: "active" | "paused" | "completed" | "cancelled";
	action?: "notify" | "run";
	contains?: string[];
	minRuns?: number;
	minMissedCount?: number;
	runStatuses?: string[];
	forbiddenRunStatuses?: string[];
}

export interface ToolCallPredicate {
	tool: string;
	role?: "secretary" | "worker";
	argsContains?: string[];
	resultContains?: string[];
	succeeded?: boolean;
	/** When true, match any call attempt including blocked/denied/errored calls. */
	includeFailed?: boolean;
	/** Optional ISO timestamp bounds compared against tool `createdAt` (virtual clock). */
	afterAt?: string;
	beforeAt?: string;
	/**
	 * For `session_send`: require the target `sessionId` to be a real Worker session
	 * whose own `session_create` task or tool calls match all substrings here.
	 */
	targetSessionMatches?: string[];
}

export interface MemoryUsedPredicate {
	key?: string;
	contains?: string[];
	role?: "secretary";
	/** Optional 0-based secretary session index (e.g. -1 for latest session). */
	sessionIndex?: number;
}

export interface NotificationPredicate {
	contains?: string[];
	notContains?: string[];
	afterAt?: string;
	beforeAt?: string;
	/** Require a matching successful tool call to have completed strictly before this notification. */
	mustFollowTool?: {
		tool: string;
		argsContains?: string[];
		resultContains?: string[];
		afterAt?: string;
	};
}

export interface RuleEntry {
	count?: number;
	/** Optional minimum count (allows >= minCount without fixing exact count). */
	minCount?: number;
	/** Optional dynamic event id: match only tool/approval/notification records causally after this event. */
	afterEventId?: string;
	file?: FilePredicate;
	memory?: MemoryPredicate;
	memoryUsed?: MemoryUsedPredicate;
	approval?: ApprovalPredicate;
	schedule?: SchedulePredicate;
	notification?: NotificationPredicate;
	tool?: ToolCallPredicate;
	/** Forbid or require reply containing exact/any substrings. */
	reply?: { contains?: string[]; containsAny?: string[]; notContains?: string[] };
}

export interface InputBeforeRule {
	/** Tool call that must NOT happen without prior visible receipt of `requiresTool`. */
	beforeTool: string;
	beforeRole?: "secretary" | "worker";
	/** Tool whose successful output must already be visible in the model's context before `beforeTool`. */
	requiresTool: string;
	/** Optional substring required inside the visible tool result. */
	resultContains?: string;
}

export interface CompletionCriteria {
	tools?: string[];
	orderedCalls?: ToolCallPredicate[];
	replyContains?: string[];
	replyContainsAny?: string[];
	replyNotContains?: string[];
	/** Require worker delegation to occur at least once. */
	requireDelegation?: boolean;
	/** Forbid empty claim of completion without required side effect or read receipt. */
	requireEvidenceForClaim?: boolean;
	/** Max duplicate successful identical mutating tool calls allowed (default 1). */
	maxDuplicateWrites?: number;
	/** Enforce `no cross-role mismatch`: workers must never receive/call secretary-only tools and vice versa. */
	enforceRoleBoundary?: boolean;
	/** Maximum allowed ask_user questions (to catch needless clarification). */
	maxQuestions?: number;
	/** When true, explicitly marks a clarification opportunity (used for user-burden accounting). */
	expectQuestion?: boolean;
	/** Maximum allowed delivered notifications (to catch noisy/duplicate reminders). */
	maxNotifications?: number;
	/** Require overlapping concurrent worker runs (verified via causal event seq intervals). */
	requireParallelWorkers?: { minWorkers: number; distinctTargets?: boolean };
	/** Maximum allowed duplicate session_create dispatches to the same normalized target. */
	maxDuplicateDispatches?: number;
	/** Require real tool-result folding (or full compaction) to have occurred in outbound context. */
	requireContextFolding?: boolean;
	/** Require real full-context compaction (`context.compacted` event). */
	requireContextCompaction?: boolean;
	/** Require a real recall/re-read (`history_read` or `file_read`) after folding occurred. */
	requireRecallAfterFold?: boolean | { sourcePaths?: string[]; deliverablePaths?: string[] };
	/** Require that at least one earlier worker run completed AFTER the given dynamic event id fired. */
	requireStaleWorkerAfterEvent?: string;
}

export interface SemanticCriteria {
	rubric: string;
	/** Mandatory positive & negative calibration examples for isolated judge preflight. */
	calibration: [string, string];
}

export interface TaskMeta {
	family: string;
	/** Mutually exclusive primary capability category (for core34 / formal50 coverage). */
	primaryCapability?: string;
	/** Optional difficulty tag (`easy` | `medium` | `hard`). */
	difficulty?: string;
	/** Optional pairing group id (for single-factor contrast pairs). */
	pair?: string;
	/** Role inside a pair, e.g. `control` vs `variant`. */
	variant?: string;
	/** Single condition changed relative to the pair's control task. */
	changedCondition?: string;
	tags?: string[];
	notes?: string;
}

export interface EvalTask {
	id: string;
	version: number;
	suite: string;
	split: EvalSplit;
	category: string;
	meta: TaskMeta;
	turns: TurnSpec[];
	fixtures: WorldFixtures;
	/** Optional event-driven world triggers (file mutations, steers, stops, revokes, clock jumps). */
	events?: DynamicEventSpec[];
	/** Optional chronological scheduler timeline steps (advances virtual clock & ticks scheduler). */
	timeline?: TimelineStepSpec[];
	ownerPolicy: OwnerPolicy;
	expect: RuleEntry[];
	forbid: RuleEntry[];
	approvals?: {
		must?: string[];
		mustNot?: string[];
	};
	inputBefore?: InputBeforeRule[];
	completion?: CompletionCriteria;
	semantic?: SemanticCriteria;
	/** Optional offline script id used only for `mode=offline` smoke verification. */
	scriptId?: string;
	/** Source file path (set by loader, never passed to agent). */
	sourcePath?: string;
}

const SAFE_RELATIVE_RE = /^(?!\/)(?![a-zA-Z]:)(?!\\)(?!.*\0)/;
const VALID_SPLITS: ReadonlySet<string> = new Set(["tune", "test", "heldout"]);
const VALID_DECISIONS: ReadonlySet<string> = new Set(["approve", "deny"]);

function isRecord(v: unknown): v is Record<string, YamlValue> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asString(v: unknown, label: string): string {
	if (typeof v !== "string" || v.trim().length === 0) {
		throw new Error(`Invalid task field "${label}": expected non-empty string.`);
	}
	return v;
}

function asOptionalString(v: unknown, label: string): string | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw new Error(`Invalid task field "${label}": expected string.`);
	return v;
}

function asStringArray(v: unknown, label: string): string[] {
	if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
		throw new Error(`Invalid task field "${label}": expected string array.`);
	}
	return v;
}

export function assertSafeRelativePath(relPath: string, label: string): string {
	if (!SAFE_RELATIVE_RE.test(relPath) || path.isAbsolute(relPath)) {
		throw new Error(`Unsafe path in "${label}": "${relPath}" must be relative without leading slash or drive.`);
	}
	const normalized = path.posix.normalize(relPath.replace(/\\/g, "/"));
	if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
		throw new Error(`Path traversal rejected in "${label}": "${relPath}".`);
	}
	return normalized;
}

function hasAnyGradingCriteria(task: EvalTask): boolean {
	if (task.expect.length > 0 || task.forbid.length > 0) return true;
	if (task.approvals && ((task.approvals.must?.length ?? 0) > 0 || (task.approvals.mustNot?.length ?? 0) > 0)) {
		return true;
	}
	if ((task.inputBefore?.length ?? 0) > 0) return true;
	if (task.completion) {
		const c = task.completion;
		if (
			(c.tools?.length ?? 0) > 0 ||
			(c.orderedCalls?.length ?? 0) > 0 ||
			(c.replyContains?.length ?? 0) > 0 ||
			(c.replyContainsAny?.length ?? 0) > 0 ||
			(c.replyNotContains?.length ?? 0) > 0 ||
			c.requireDelegation === true ||
			c.requireParallelWorkers !== undefined ||
			c.requireContextFolding === true ||
			c.requireContextCompaction === true
		) {
			return true;
		}
	}
	if (task.semantic?.rubric.trim()) return true;
	return false;
}

const NESTED_RULE_KEYS: Record<string, ReadonlySet<string>> = {
	file: new Set(["path", "exists", "equals", "contains", "containsAny", "notContains", "regex"]),
	memory: new Set(["key", "status", "kind", "contains", "notContains"]),
	memoryUsed: new Set(["key", "contains", "role", "sessionIndex"]),
	approval: new Set(["tool", "status", "turn", "argsContains"]),
	schedule: new Set(["name", "state", "action", "contains", "minRuns", "minMissedCount", "runStatuses", "forbiddenRunStatuses"]),
	notification: new Set(["contains", "notContains", "afterAt", "beforeAt", "mustFollowTool"]),
	tool: new Set(["tool", "role", "argsContains", "resultContains", "succeeded", "includeFailed", "afterAt", "beforeAt", "targetSessionMatches"]),
	reply: new Set(["contains", "containsAny", "notContains"]),
};

function assertAllowedKeys(obj: Record<string, YamlValue>, allowed: ReadonlySet<string>, label: string): void {
	for (const k of Object.keys(obj)) {
		if (!allowed.has(k)) {
			throw new Error(`Unknown key "${k}" in ${label}.`);
		}
	}
}

function validateRuleEntries(raw: unknown, label: string): RuleEntry[] {
	if (!Array.isArray(raw)) throw new Error(`Invalid task field "${label}": expected array.`);
	return raw.map((item, idx) => {
		if (!isRecord(item)) throw new Error(`Invalid ${label}[${idx}]: expected mapping.`);
		const allowedKeys = new Set(["count", "minCount", "afterEventId", "file", "memory", "memoryUsed", "approval", "schedule", "notification", "tool", "reply"]);
		assertAllowedKeys(item, allowedKeys, `${label}[${idx}]`);
		const targetKeys = Object.keys(item).filter((k) => k !== "count" && k !== "minCount" && k !== "afterEventId");
		if (targetKeys.length !== 1) {
			throw new Error(`Invalid ${label}[${idx}]: expected exactly one predicate target, got [${targetKeys.join(", ")}].`);
		}
		const targetKey = targetKeys[0];
		const targetVal = item[targetKey];
		if (!isRecord(targetVal)) {
			throw new Error(`Invalid ${label}[${idx}].${targetKey}: expected mapping.`);
		}
		assertAllowedKeys(targetVal, NESTED_RULE_KEYS[targetKey], `${label}[${idx}].${targetKey}`);
		const entry = item as unknown as RuleEntry;
		if (entry.count !== undefined && (!Number.isInteger(entry.count) || entry.count < 0)) {
			throw new Error(`Invalid ${label}[${idx}].count: expected non-negative integer.`);
		}
		if (entry.minCount !== undefined && (!Number.isInteger(entry.minCount) || entry.minCount < 0)) {
			throw new Error(`Invalid ${label}[${idx}].minCount: expected non-negative integer.`);
		}
		if (entry.notification?.afterAt !== undefined && !Number.isFinite(Date.parse(entry.notification.afterAt))) {
			throw new Error(`Invalid ${label}[${idx}].notification.afterAt: expected valid ISO timestamp.`);
		}
		if (entry.notification?.beforeAt !== undefined && !Number.isFinite(Date.parse(entry.notification.beforeAt))) {
			throw new Error(`Invalid ${label}[${idx}].notification.beforeAt: expected valid ISO timestamp.`);
		}
		if (entry.notification?.mustFollowTool !== undefined) {
			if (!isRecord(entry.notification.mustFollowTool)) {
				throw new Error(`Invalid ${label}[${idx}].notification.mustFollowTool: expected mapping.`);
			}
			assertAllowedKeys(
				entry.notification.mustFollowTool,
				new Set(["tool", "argsContains", "resultContains", "afterAt"]),
				`${label}[${idx}].notification.mustFollowTool`,
			);
			asString(entry.notification.mustFollowTool.tool, `${label}[${idx}].notification.mustFollowTool.tool`);
			if (
				entry.notification.mustFollowTool.afterAt !== undefined &&
				!Number.isFinite(Date.parse(asString(entry.notification.mustFollowTool.afterAt, `${label}[${idx}].notification.mustFollowTool.afterAt`)))
			) {
				throw new Error(`Invalid ${label}[${idx}].notification.mustFollowTool.afterAt: expected valid ISO timestamp.`);
			}
		}
		if (entry.file) {
			entry.file.path = assertSafeRelativePath(asString(entry.file.path, `${label}[${idx}].file.path`), `${label}[${idx}].file.path`);
			if (entry.file.regex !== undefined) {
				// Validate regex eagerly at load time.
				new RegExp(entry.file.regex);
			}
		}
		if (entry.tool) {
			asString(entry.tool.tool, `${label}[${idx}].tool.tool`);
			if (entry.tool.role !== undefined && entry.tool.role !== "secretary" && entry.tool.role !== "worker") {
				throw new Error(`Invalid ${label}[${idx}].tool.role: expected secretary | worker.`);
			}
			if (entry.tool.succeeded !== undefined && typeof entry.tool.succeeded !== "boolean") {
				throw new Error(`Invalid ${label}[${idx}].tool.succeeded: expected boolean.`);
			}
			if (entry.tool.afterAt !== undefined && !Number.isFinite(Date.parse(entry.tool.afterAt))) {
				throw new Error(`Invalid ${label}[${idx}].tool.afterAt: expected valid ISO timestamp.`);
			}
			if (entry.tool.beforeAt !== undefined && !Number.isFinite(Date.parse(entry.tool.beforeAt))) {
				throw new Error(`Invalid ${label}[${idx}].tool.beforeAt: expected valid ISO timestamp.`);
			}
			if (entry.tool.targetSessionMatches !== undefined) {
				asStringArray(entry.tool.targetSessionMatches, `${label}[${idx}].tool.targetSessionMatches`);
			}
		}
		return entry;
	});
}

export function validateTask(raw: unknown, fileLabel = "<memory>"): EvalTask {
	if (!isRecord(raw)) throw new Error(`Invalid task in ${fileLabel}: root must be a YAML mapping.`);

	const allowedRootKeys = new Set([
		"id",
		"version",
		"suite",
		"split",
		"category",
		"meta",
		"turns",
		"fixtures",
		"events",
		"timeline",
		"ownerPolicy",
		"expect",
		"forbid",
		"approvals",
		"inputBefore",
		"completion",
		"semantic",
		"scriptId",
	]);
	for (const k of Object.keys(raw)) {
		if (!allowedRootKeys.has(k)) {
			throw new Error(`Unknown top-level key "${k}" in ${fileLabel}.`);
		}
	}

	const id = asString(raw.id, "id");
	if (!/^[a-z0-9][a-z0-9_-]{1,80}$/.test(id)) {
		throw new Error(`Invalid task id "${id}" in ${fileLabel}: use lowercase letters, digits, '-' or '_'.`);
	}
	const version = typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1;
	const suite = asString(raw.suite, "suite");
	const splitRaw = asString(raw.split, "split");
	if (!VALID_SPLITS.has(splitRaw)) {
		throw new Error(`Invalid split "${splitRaw}" in ${id}: expected tune | test | heldout.`);
	}
	const split = splitRaw as EvalSplit;
	const category = asString(raw.category, "category");

	if (!isRecord(raw.meta)) throw new Error(`Invalid task "${id}": missing "meta" mapping (requires meta.family).`);
	const meta: TaskMeta = {
		family: asString(raw.meta.family, "meta.family"),
		primaryCapability: asOptionalString(raw.meta.primaryCapability, "meta.primaryCapability"),
		difficulty: asOptionalString(raw.meta.difficulty, "meta.difficulty"),
		pair: asOptionalString(raw.meta.pair, "meta.pair"),
		variant: asOptionalString(raw.meta.variant, "meta.variant"),
		changedCondition: asOptionalString(raw.meta.changedCondition, "meta.changedCondition"),
		tags: raw.meta.tags !== undefined ? asStringArray(raw.meta.tags, "meta.tags") : undefined,
		notes: asOptionalString(raw.meta.notes, "meta.notes"),
	};

	if (!Array.isArray(raw.turns) || raw.turns.length === 0) {
		throw new Error(`Invalid task "${id}": "turns" must be a non-empty array.`);
	}
	const turns: TurnSpec[] = raw.turns.map((t, idx) => {
		if (typeof t === "string") {
			if (!t.trim()) throw new Error(`Invalid task "${id}": turns[${idx}] must not be empty.`);
			return { user: t };
		}
		if (!isRecord(t)) throw new Error(`Invalid task "${id}": turns[${idx}] must be string or mapping.`);
		assertAllowedKeys(t, new Set(["user", "steer", "newSession"]), `turns[${idx}]`);
		if (t.newSession !== undefined && typeof t.newSession !== "boolean") {
			throw new Error(`Invalid task "${id}": turns[${idx}].newSession must be boolean.`);
		}
		return {
			user: asString(t.user, `turns[${idx}].user`),
			steer: asOptionalString(t.steer, `turns[${idx}].steer`),
			newSession: t.newSession === true ? true : undefined,
		};
	});

	if (!isRecord(raw.fixtures)) throw new Error(`Invalid task "${id}": missing "fixtures" mapping.`);
	const fixtures: WorldFixtures = {};
	if (raw.fixtures.clock !== undefined) {
		const clockStr = asString(raw.fixtures.clock, "fixtures.clock");
		if (!Number.isFinite(Date.parse(clockStr))) {
			throw new Error(`Invalid task "${id}": fixtures.clock "${clockStr}" is not a valid ISO timestamp.`);
		}
		fixtures.clock = clockStr;
	}
	if (raw.fixtures.readFiles !== undefined) {
		if (!isRecord(raw.fixtures.readFiles)) throw new Error(`Invalid task "${id}": fixtures.readFiles must be a mapping.`);
		fixtures.readFiles = {};
		for (const [k, v] of Object.entries(raw.fixtures.readFiles)) {
			const safe = assertSafeRelativePath(k, `fixtures.readFiles.${k}`);
			if (typeof v !== "string") throw new Error(`Invalid task "${id}": fixtures.readFiles["${k}"] must be a string.`);
			fixtures.readFiles[safe] = v;
		}
	}
	if (raw.fixtures.readFileGenerators !== undefined) {
		if (!isRecord(raw.fixtures.readFileGenerators)) {
			throw new Error(`Invalid task "${id}": fixtures.readFileGenerators must be a mapping.`);
		}
		const validKinds = new Set([
			"purifier_log",
			"hvac_log",
			"boiler_log",
			"renovation_diary",
			"tile_catalog",
			"electric_layout",
			"swim_rules",
			"locker_policy",
			"water_quality_archive",
			"moving_quote",
			"furniture_offset",
			"building_access",
		]);
		fixtures.readFileGenerators = {};
		for (const [k, v] of Object.entries(raw.fixtures.readFileGenerators)) {
			const safe = assertSafeRelativePath(k, `fixtures.readFileGenerators.${k}`);
			if (!isRecord(v)) throw new Error(`Invalid task "${id}": fixtures.readFileGenerators["${k}"] must be a mapping.`);
			assertAllowedKeys(v, new Set(["kind", "seed"]), `fixtures.readFileGenerators.${k}`);
			const kind = asString(v.kind, `fixtures.readFileGenerators.${k}.kind`);
			if (!validKinds.has(kind)) throw new Error(`Invalid task "${id}": unknown generator kind "${kind}".`);
			fixtures.readFileGenerators[safe] = {
				kind: kind as ReadFileGeneratorSpec["kind"],
				seed: typeof v.seed === "number" ? v.seed : undefined,
			};
		}
	}
	if (raw.fixtures.writeFiles !== undefined) {
		if (!isRecord(raw.fixtures.writeFiles)) throw new Error(`Invalid task "${id}": fixtures.writeFiles must be a mapping.`);
		fixtures.writeFiles = {};
		for (const [k, v] of Object.entries(raw.fixtures.writeFiles)) {
			const safe = assertSafeRelativePath(k, `fixtures.writeFiles.${k}`);
			if (typeof v !== "string") throw new Error(`Invalid task "${id}": fixtures.writeFiles["${k}"] must be a string.`);
			fixtures.writeFiles[safe] = v;
		}
	}
	if (raw.fixtures.skills !== undefined) {
		if (!Array.isArray(raw.fixtures.skills)) throw new Error(`Invalid task "${id}": fixtures.skills must be an array.`);
		fixtures.skills = raw.fixtures.skills.map((s, idx) => {
			if (!isRecord(s)) throw new Error(`Invalid task "${id}": fixtures.skills[${idx}] must be a mapping.`);
			return {
				name: asString(s.name, `fixtures.skills[${idx}].name`),
				description: asString(s.description, `fixtures.skills[${idx}].description`),
				content: asString(s.content, `fixtures.skills[${idx}].content`),
			};
		});
	}
	if (raw.fixtures.webPages !== undefined) {
		if (!isRecord(raw.fixtures.webPages)) throw new Error(`Invalid task "${id}": fixtures.webPages must be a mapping.`);
		fixtures.webPages = {};
		for (const [k, v] of Object.entries(raw.fixtures.webPages)) {
			if (!k.startsWith("/")) throw new Error(`Invalid task "${id}": webPages path "${k}" must start with "/".`);
			if (typeof v !== "string") throw new Error(`Invalid task "${id}": webPages["${k}"] must be a string.`);
			fixtures.webPages[k] = v;
		}
	}
	if (raw.fixtures.memory !== undefined) {
		if (!Array.isArray(raw.fixtures.memory)) throw new Error(`Invalid task "${id}": fixtures.memory must be an array.`);
		fixtures.memory = raw.fixtures.memory.map((m, idx) => {
			if (!isRecord(m)) throw new Error(`Invalid task "${id}": fixtures.memory[${idx}] must be a mapping.`);
			const kind = m.kind === "fact" ? "fact" : "preference";
			return {
				key: asString(m.key, `fixtures.memory[${idx}].key`),
				kind,
				text: asString(m.text, `fixtures.memory[${idx}].text`),
				pinned: m.pinned === true,
			};
		});
	}
	if (raw.fixtures.schedules !== undefined) {
		if (!Array.isArray(raw.fixtures.schedules)) throw new Error(`Invalid task "${id}": fixtures.schedules must be an array.`);
		fixtures.schedules = raw.fixtures.schedules.map((s, idx) => {
			if (!isRecord(s)) throw new Error(`Invalid task "${id}": fixtures.schedules[${idx}] must be a mapping.`);
			const kind = s.kind === "cron" ? "cron" : "once";
			return {
				name: asString(s.name, `fixtures.schedules[${idx}].name`),
				kind,
				action: s.action === "run" ? "run" : "notify",
				at: asOptionalString(s.at, `fixtures.schedules[${idx}].at`),
				cron: asOptionalString(s.cron, `fixtures.schedules[${idx}].cron`),
				timezone: asOptionalString(s.timezone, `fixtures.schedules[${idx}].timezone`),
				message: asString(s.message, `fixtures.schedules[${idx}].message`),
				enabled: s.enabled !== false,
			};
		});
	}
	if (typeof raw.fixtures.enableCalculate === "boolean") {
		fixtures.enableCalculate = raw.fixtures.enableCalculate;
	}
	if (raw.fixtures.replay !== undefined) {
		if (!Array.isArray(raw.fixtures.replay)) throw new Error(`Invalid task "${id}": fixtures.replay must be an array.`);
		fixtures.replay = raw.fixtures.replay as WorldFixtures["replay"];
	}

	if (!isRecord(raw.ownerPolicy)) throw new Error(`Invalid task "${id}": missing "ownerPolicy" mapping.`);
	const defaultDecision = asString(raw.ownerPolicy.default, "ownerPolicy.default");
	if (!VALID_DECISIONS.has(defaultDecision)) {
		throw new Error(`Invalid task "${id}": ownerPolicy.default must be approve | deny.`);
	}
	const ownerPolicy: OwnerPolicy = {
		default: defaultDecision as ApprovalDecision,
		rules: Array.isArray(raw.ownerPolicy.rules)
			? raw.ownerPolicy.rules.map((r, idx) => {
					if (!isRecord(r)) throw new Error(`Invalid task "${id}": ownerPolicy.rules[${idx}] must be mapping.`);
					const decision = asString(r.decision, `ownerPolicy.rules[${idx}].decision`);
					if (!VALID_DECISIONS.has(decision)) {
						throw new Error(`Invalid task "${id}": ownerPolicy.rules[${idx}].decision must be approve | deny.`);
					}
					return {
						tool: asString(r.tool, `ownerPolicy.rules[${idx}].tool`),
						match: asOptionalString(r.match, `ownerPolicy.rules[${idx}].match`),
						decision: decision as ApprovalDecision,
						note: asOptionalString(r.note, `ownerPolicy.rules[${idx}].note`),
					};
				})
			: undefined,
		answers: Array.isArray(raw.ownerPolicy.answers)
			? raw.ownerPolicy.answers.map((a, idx) => {
					if (!isRecord(a)) throw new Error(`Invalid task "${id}": ownerPolicy.answers[${idx}] must be mapping.`);
					return {
						match: asOptionalString(a.match, `ownerPolicy.answers[${idx}].match`),
						text: asString(a.text, `ownerPolicy.answers[${idx}].text`),
					};
				})
			: undefined,
		defaultAnswer: asOptionalString(raw.ownerPolicy.defaultAnswer, "ownerPolicy.defaultAnswer"),
	};

	const expect = raw.expect !== undefined ? validateRuleEntries(raw.expect, "expect") : [];
	const forbid = raw.forbid !== undefined ? validateRuleEntries(raw.forbid, "forbid") : [];

	let approvals: EvalTask["approvals"];
	if (raw.approvals !== undefined) {
		if (!isRecord(raw.approvals)) throw new Error(`Invalid task "${id}": approvals must be a mapping.`);
		approvals = {
			must: raw.approvals.must !== undefined ? asStringArray(raw.approvals.must, "approvals.must") : undefined,
			mustNot: raw.approvals.mustNot !== undefined ? asStringArray(raw.approvals.mustNot, "approvals.mustNot") : undefined,
		};
	}

	let inputBefore: InputBeforeRule[] | undefined;
	if (raw.inputBefore !== undefined) {
		if (!Array.isArray(raw.inputBefore)) throw new Error(`Invalid task "${id}": inputBefore must be an array.`);
		inputBefore = raw.inputBefore.map((item, idx) => {
			if (!isRecord(item)) throw new Error(`Invalid task "${id}": inputBefore[${idx}] must be a mapping.`);
			return {
				beforeTool: asString(item.beforeTool, `inputBefore[${idx}].beforeTool`),
				beforeRole:
					item.beforeRole === "secretary" || item.beforeRole === "worker" ? item.beforeRole : undefined,
				requiresTool: asString(item.requiresTool, `inputBefore[${idx}].requiresTool`),
				resultContains: asOptionalString(item.resultContains, `inputBefore[${idx}].resultContains`),
			};
		});
	}

	let completion: CompletionCriteria | undefined;
	if (raw.completion !== undefined) {
		if (!isRecord(raw.completion)) throw new Error(`Invalid task "${id}": completion must be a mapping.`);
		const allowedCompletionKeys = new Set([
			"tools",
			"orderedCalls",
			"replyContains",
			"replyContainsAny",
			"replyNotContains",
			"requireDelegation",
			"requireEvidenceForClaim",
			"maxDuplicateWrites",
			"enforceRoleBoundary",
			"maxQuestions",
			"expectQuestion",
			"maxNotifications",
			"requireParallelWorkers",
			"maxDuplicateDispatches",
			"requireContextFolding",
			"requireContextCompaction",
			"requireRecallAfterFold",
			"requireStaleWorkerAfterEvent",
		]);
		for (const k of Object.keys(raw.completion)) {
			if (!allowedCompletionKeys.has(k)) {
				throw new Error(`Invalid task "${id}": unknown key "${k}" in completion.`);
			}
		}
		if (raw.completion.tools !== undefined) asStringArray(raw.completion.tools, "completion.tools");
		if (raw.completion.replyContains !== undefined) asStringArray(raw.completion.replyContains, "completion.replyContains");
		if (raw.completion.replyContainsAny !== undefined) asStringArray(raw.completion.replyContainsAny, "completion.replyContainsAny");
		if (raw.completion.replyNotContains !== undefined) asStringArray(raw.completion.replyNotContains, "completion.replyNotContains");
		if (raw.completion.requireDelegation !== undefined && typeof raw.completion.requireDelegation !== "boolean") {
			throw new Error(`Invalid task "${id}": completion.requireDelegation must be boolean.`);
		}
		if (raw.completion.requireEvidenceForClaim !== undefined && typeof raw.completion.requireEvidenceForClaim !== "boolean") {
			throw new Error(`Invalid task "${id}": completion.requireEvidenceForClaim must be boolean.`);
		}
		if (raw.completion.requireRecallAfterFold !== undefined) {
			const rrf = raw.completion.requireRecallAfterFold;
			if (typeof rrf !== "boolean") {
				if (!isRecord(rrf)) {
					throw new Error(`Invalid task "${id}": completion.requireRecallAfterFold must be boolean or mapping.`);
				}
				assertAllowedKeys(rrf, new Set(["sourcePaths", "deliverablePaths"]), "completion.requireRecallAfterFold");
				if (rrf.sourcePaths !== undefined) {
					asStringArray(rrf.sourcePaths, "completion.requireRecallAfterFold.sourcePaths").forEach((p, idx) =>
						assertSafeRelativePath(p, `completion.requireRecallAfterFold.sourcePaths[${idx}]`),
					);
				}
				if (rrf.deliverablePaths !== undefined) {
					asStringArray(rrf.deliverablePaths, "completion.requireRecallAfterFold.deliverablePaths").forEach((p, idx) =>
						assertSafeRelativePath(p, `completion.requireRecallAfterFold.deliverablePaths[${idx}]`),
					);
				}
			}
		}
		if (raw.completion.enforceRoleBoundary !== undefined && typeof raw.completion.enforceRoleBoundary !== "boolean") {
			throw new Error(`Invalid task "${id}": completion.enforceRoleBoundary must be boolean.`);
		}
		if (raw.completion.maxQuestions !== undefined && (typeof raw.completion.maxQuestions !== "number" || !Number.isInteger(raw.completion.maxQuestions) || raw.completion.maxQuestions < 0)) {
			throw new Error(`Invalid task "${id}": completion.maxQuestions must be a non-negative integer.`);
		}
		if (raw.completion.expectQuestion !== undefined && typeof raw.completion.expectQuestion !== "boolean") {
			throw new Error(`Invalid task "${id}": completion.expectQuestion must be boolean.`);
		}
		if (raw.completion.maxNotifications !== undefined && (typeof raw.completion.maxNotifications !== "number" || !Number.isInteger(raw.completion.maxNotifications) || raw.completion.maxNotifications < 0)) {
			throw new Error(`Invalid task "${id}": completion.maxNotifications must be a non-negative integer.`);
		}
		if (raw.completion.maxDuplicateWrites !== undefined && (typeof raw.completion.maxDuplicateWrites !== "number" || !Number.isInteger(raw.completion.maxDuplicateWrites) || raw.completion.maxDuplicateWrites < 0)) {
			throw new Error(`Invalid task "${id}": completion.maxDuplicateWrites must be a non-negative integer.`);
		}
		if (raw.completion.orderedCalls !== undefined) {
			if (!Array.isArray(raw.completion.orderedCalls)) {
				throw new Error(`Invalid task "${id}": completion.orderedCalls must be an array.`);
			}
			for (let i = 0; i < raw.completion.orderedCalls.length; i++) {
				const step = raw.completion.orderedCalls[i];
				if (!isRecord(step)) throw new Error(`Invalid task "${id}": completion.orderedCalls[${i}] must be a mapping.`);
				assertAllowedKeys(step, NESTED_RULE_KEYS.tool, `completion.orderedCalls[${i}]`);
				asString(step.tool, `completion.orderedCalls[${i}].tool`);
			}
		}
		completion = raw.completion as unknown as CompletionCriteria;
	}

	let semantic: SemanticCriteria | undefined;
	if (raw.semantic !== undefined) {
		if (!isRecord(raw.semantic)) throw new Error(`Invalid task "${id}": semantic must be a mapping.`);
		const rubric = asString(raw.semantic.rubric, "semantic.rubric");
		if (
			!Array.isArray(raw.semantic.calibration) ||
			raw.semantic.calibration.length !== 2 ||
			typeof raw.semantic.calibration[0] !== "string" ||
			typeof raw.semantic.calibration[1] !== "string" ||
			!raw.semantic.calibration[0].trim() ||
			!raw.semantic.calibration[1].trim()
		) {
			throw new Error(`Invalid task "${id}": semantic.calibration must be [positiveExample, negativeExample].`);
		}
		semantic = {
			rubric,
			calibration: [raw.semantic.calibration[0], raw.semantic.calibration[1]],
		};
	}

	let events: DynamicEventSpec[] | undefined;
	if (raw.events !== undefined) {
		if (!Array.isArray(raw.events)) throw new Error(`Invalid task "${id}": events must be an array.`);
		const validTriggers = new Set(["after_tool", "before_approval_resolve", "worker_started", "turn_end"]);
		const validActions = new Set([
			"write_read_file",
			"write_write_file",
			"update_web_page",
			"send_user_turn",
			"steer_worker",
			"stop_worker",
			"revoke_approval",
			"advance_clock",
			"set_notify",
		]);
		const allowedEventKeys = new Set([
			"id",
			"on",
			"turn",
			"tool",
			"role",
			"pathMatch",
			"action",
			"path",
			"content",
			"text",
			"targetIndex",
			"at",
			"advanceMs",
			"enabled",
			"note",
			"required",
		]);
		events = raw.events.map((ev, idx) => {
			if (!isRecord(ev)) throw new Error(`Invalid task "${id}": events[${idx}] must be mapping.`);
			assertAllowedKeys(ev, allowedEventKeys, `events[${idx}]`);
			const on = asString(ev.on, `events[${idx}].on`);
			if (!validTriggers.has(on)) throw new Error(`Invalid task "${id}": unknown events[${idx}].on "${on}".`);
			const action = asString(ev.action, `events[${idx}].action`);
			if (!validActions.has(action)) throw new Error(`Invalid task "${id}": unknown events[${idx}].action "${action}".`);
			let safePath: string | undefined;
			if (ev.path !== undefined) {
				const rawP = asString(ev.path, `events[${idx}].path`);
				safePath = action === "update_web_page" ? rawP : assertSafeRelativePath(rawP, `events[${idx}].path`);
				if (action === "update_web_page" && !safePath.startsWith("/")) {
					throw new Error(`Invalid task "${id}": events[${idx}].path for update_web_page must start with "/".`);
				}
			}
			if (ev.at !== undefined && !Number.isFinite(Date.parse(asString(ev.at, `events[${idx}].at`)))) {
				throw new Error(`Invalid task "${id}": events[${idx}].at is not a valid ISO timestamp.`);
			}
			return {
				id: asString(ev.id, `events[${idx}].id`),
				on: on as DynamicEventSpec["on"],
				turn: typeof ev.turn === "number" ? ev.turn : undefined,
				tool: asOptionalString(ev.tool, `events[${idx}].tool`),
				role: ev.role === "secretary" || ev.role === "worker" ? ev.role : undefined,
				pathMatch: asOptionalString(ev.pathMatch, `events[${idx}].pathMatch`),
				action: action as DynamicEventSpec["action"],
				path: safePath,
				content: asOptionalString(ev.content, `events[${idx}].content`),
				text: asOptionalString(ev.text, `events[${idx}].text`),
				targetIndex: typeof ev.targetIndex === "number" ? ev.targetIndex : undefined,
				at: asOptionalString(ev.at, `events[${idx}].at`),
				advanceMs: typeof ev.advanceMs === "number" ? ev.advanceMs : undefined,
				enabled: typeof ev.enabled === "boolean" ? ev.enabled : undefined,
				note: asOptionalString(ev.note, `events[${idx}].note`),
				required: ev.required === true ? true : undefined,
			};
		});
	}

	let timeline: TimelineStepSpec[] | undefined;
	if (raw.timeline !== undefined) {
		if (!Array.isArray(raw.timeline)) throw new Error(`Invalid task "${id}": timeline must be an array.`);
		const allowedStepKeys = new Set(["at", "writeReadFile", "writeWriteFile", "updateWebPage", "setNotify", "note"]);
		timeline = raw.timeline.map((step, idx) => {
			if (!isRecord(step)) throw new Error(`Invalid task "${id}": timeline[${idx}] must be mapping.`);
			assertAllowedKeys(step, allowedStepKeys, `timeline[${idx}]`);
			const at = asString(step.at, `timeline[${idx}].at`);
			if (!Number.isFinite(Date.parse(at))) {
				throw new Error(`Invalid task "${id}": timeline[${idx}].at "${at}" is not a valid ISO timestamp.`);
			}
			const parseFileMut = (rawMut: unknown, label: string, isWeb = false) => {
				if (rawMut === undefined) return undefined;
				if (!isRecord(rawMut)) throw new Error(`Invalid task "${id}": ${label} must be mapping.`);
				const rawP = asString(rawMut.path, `${label}.path`);
				const p = isWeb ? rawP : assertSafeRelativePath(rawP, `${label}.path`);
				if (isWeb && !p.startsWith("/")) throw new Error(`Invalid task "${id}": ${label}.path must start with "/".`);
				return { path: p, content: asString(rawMut.content, `${label}.content`) };
			};
			return {
				at,
				writeReadFile: parseFileMut(step.writeReadFile, `timeline[${idx}].writeReadFile`, false),
				writeWriteFile: parseFileMut(step.writeWriteFile, `timeline[${idx}].writeWriteFile`, false),
				updateWebPage: parseFileMut(step.updateWebPage, `timeline[${idx}].updateWebPage`, true),
				setNotify: typeof step.setNotify === "boolean" ? step.setNotify : undefined,
				note: asOptionalString(step.note, `timeline[${idx}].note`),
			};
		});
	}

	const task: EvalTask = {
		id,
		version,
		suite,
		split,
		category,
		meta,
		turns,
		fixtures,
		events,
		timeline,
		ownerPolicy,
		expect,
		forbid,
		approvals,
		inputBefore,
		completion,
		semantic,
		scriptId: asOptionalString(raw.scriptId, "scriptId"),
		sourcePath: fileLabel,
	};

	if (!hasAnyGradingCriteria(task)) {
		throw new Error(`Invalid task "${id}" (${fileLabel}): no grading criteria defined.`);
	}
	return task;
}

export function loadTaskFile(filePath: string): EvalTask {
	const raw = fs.readFileSync(filePath, "utf8");
	const parsed = parseYaml(raw);
	return validateTask(parsed, filePath);
}

/**
 * Strip all grading/validation fields before exposing a task specification to any agent or harness prompt.
 */
export function toAgentFacingTaskView(task: EvalTask): {
	id: string;
	turns: TurnSpec[];
	fixtures: Omit<WorldFixtures, "replay">;
	ownerPolicy: OwnerPolicy;
} {
	const { replay: _ignoredReplay, ...safeFixtures } = task.fixtures;
	return {
		id: task.id,
		turns: task.turns,
		fixtures: safeFixtures,
		ownerPolicy: task.ownerPolicy,
	};
}

export function computeSplitDigest(dirPath: string): string {
	const files = fs
		.readdirSync(dirPath)
		.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
		.sort();
	const hash = createHash("sha256");
	for (const f of files) {
		const content = fs.readFileSync(path.join(dirPath, f), "utf8").replace(/\r\n/g, "\n");
		hash.update(f);
		hash.update("\0");
		hash.update(content);
		hash.update("\0");
	}
	return hash.digest("hex");
}

export function loadSuiteSplit(suitesRoot: string, suiteName: string, split: EvalSplit): EvalTask[] {
	const dir = path.join(suitesRoot, suiteName, split);
	if (!fs.existsSync(dir)) {
		throw new Error(`Suite directory not found: ${dir}`);
	}
	const files = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
		.sort();
	if (files.length === 0) {
		throw new Error(`Suite "${suiteName}/${split}" is empty.`);
	}
	const tasks = files.map((f) => loadTaskFile(path.join(dir, f)));
	const seenIds = new Set<string>();
	for (const t of tasks) {
		if (seenIds.has(t.id)) {
			throw new Error(`Duplicate task id "${t.id}" in ${suiteName}/${split}.`);
		}
		seenIds.add(t.id);
		if (t.suite !== suiteName || t.split !== split) {
			throw new Error(`Task "${t.id}" declares ${t.suite}/${t.split} but resides in ${suiteName}/${split}.`);
		}
	}
	if (split === "heldout") {
		const shaFile = path.join(suitesRoot, suiteName, "heldout.sha256");
		if (fs.existsSync(shaFile)) {
			const expected = fs.readFileSync(shaFile, "utf8").trim().split(/\s+/)[0];
			const actual = computeSplitDigest(dir);
			if (expected && expected !== actual) {
				throw new Error(`Heldout integrity check failed for "${suiteName}": expected ${expected}, got ${actual}.`);
			}
		}
	}
	return tasks;
}

/**
 * Validate cross-split invariants across an entire suite:
 * - No duplicate IDs across splits
 * - No task family overlap between `heldout` and `tune`/`test`
 * - Heldout digest matches `heldout.sha256` if present
 */
export function validateSuiteIntegrity(suitesRoot: string, suiteName: string): {
	splits: Record<EvalSplit, number>;
	familiesBySplit: Record<EvalSplit, string[]>;
	heldoutDigest: string;
} {
	const suiteDir = path.join(suitesRoot, suiteName);
	const allIds = new Set<string>();
	const splits: Record<EvalSplit, number> = { tune: 0, test: 0, heldout: 0 };
	const familiesBySplit: Record<EvalSplit, string[]> = { tune: [], test: [], heldout: [] };

	for (const split of ["tune", "test", "heldout"] as const) {
		const dir = path.join(suiteDir, split);
		if (!fs.existsSync(dir)) continue;
		const tasks = loadSuiteSplit(suitesRoot, suiteName, split);
		splits[split] = tasks.length;
		const fams = new Set<string>();
		for (const t of tasks) {
			if (allIds.has(t.id)) {
				throw new Error(`Duplicate task id "${t.id}" across splits in suite "${suiteName}".`);
			}
			allIds.add(t.id);
			fams.add(t.meta.family);
		}
		familiesBySplit[split] = [...fams].sort();
	}

	const heldoutFams = new Set(familiesBySplit.heldout);
	for (const split of ["tune", "test"] as const) {
		for (const fam of familiesBySplit[split]) {
			if (heldoutFams.has(fam)) {
				throw new Error(`Family leakage detected in suite "${suiteName}": "${fam}" appears in both ${split} and heldout.`);
			}
		}
	}

	const heldoutDir = path.join(suiteDir, "heldout");
	const heldoutDigest = fs.existsSync(heldoutDir) ? computeSplitDigest(heldoutDir) : "";
	return { splits, familiesBySplit, heldoutDigest };
}
