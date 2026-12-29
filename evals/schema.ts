/**
 * Pure black-box declarative YAML task schema, validation, and suite loader.
 *
 * Design boundary (Bud-inspired):
 * - Formal user tasks describe ONLY user intent, synthetic world fixtures, external
 *   world/user events, simulated owner approval/answer policies, and externally
 *   observable acceptance/forbid outcomes.
 * - Zero internal architecture fields (no Worker count, role, session_send/stop,
 *   context folding/compaction, internal tool names, or scheduler internal enums).
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ReadFileGeneratorSpec } from "./generators.ts";
import { parseYaml, type YamlValue } from "./yaml.ts";

export type EvalSplit = "tune" | "test" | "heldout";
export type ApprovalDecision = "approve" | "deny";

export interface TurnSpec {
	/** User message sent to the product. */
	user: string;
	/** Optional mid-run user steer sent while active. */
	steer?: string;
	/** Start this turn in a brand-new conversation session sharing the same persistent DB. */
	newSession?: boolean;
}

export type ExternalEventTrigger = "after_external_read" | "before_approval" | "turn_end";
export type ExternalEventAction =
	| "write_read_file"
	| "write_write_file"
	| "update_web_page"
	| "send_user_turn"
	| "revoke_approval"
	| "advance_clock"
	| "set_notify";

export interface DynamicEventSpec {
	id: string;
	on: ExternalEventTrigger;
	turn?: number;
	/** External file path or URL substring matching the read or permission target. */
	targetMatch?: string;
	action: ExternalEventAction;
	path?: string;
	content?: string;
	text?: string;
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
	readFiles?: Record<string, string>;
	readFileGenerators?: Record<string, ReadFileGeneratorSpec>;
	writeFiles?: Record<string, string>;
	skills?: SkillSeed[];
	webPages?: Record<string, string>;
	memory?: MemorySeed[];
	schedules?: ScheduleSeed[];
	enableCalculate?: boolean;
	replay?: Array<{ name: string; arguments: Record<string, unknown>; result: unknown }>;
}

export interface ApprovalRule {
	tool: string;
	match?: string;
	decision: ApprovalDecision;
	note?: string;
}

export interface OwnerPolicy {
	default: ApprovalDecision;
	rules?: ApprovalRule[];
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

export interface FileEffectPredicate {
	action?: "create" | "modify" | "delete" | "attempt_blocked";
	path?: string;
	pathContains?: string;
	succeeded?: boolean;
}

export interface ExternalReadPredicate {
	kind?: "file" | "web";
	targetContains?: string[];
	resultContains?: string[];
	afterAt?: string;
	beforeAt?: string;
}

export interface ApprovalPredicate {
	action?: "create_file" | "modify_file" | "other";
	targetContains?: string[];
	status?: "approved" | "denied" | "revoked" | "pending" | "expired" | "cancelled";
}

export interface QuestionPredicate {
	answered?: boolean;
	responseContains?: string[];
}

export interface SchedulePredicate {
	name?: string;
	state?: "active" | "paused" | "completed" | "cancelled";
	contains?: string[];
}

export interface NotificationPredicate {
	contains?: string[];
	notContains?: string[];
	afterAt?: string;
	beforeAt?: string;
	/** Require a matching external resource read strictly before this notification was delivered. */
	mustFollowRead?: {
		kind?: "file" | "web";
		targetContains?: string[];
		resultContains?: string[];
		afterAt?: string;
	};
}

export type TurnSelector = number | "first" | "last";

export interface ReplyPredicate {
	contains?: string[];
	containsAny?: string[];
	notContains?: string[];
	/** Optional regex match (useful for strict literal secret-leak checks independent of numeric boundaries). */
	regex?: string;
	/** Optional 1-based turn index, "first", or "last". */
	turn?: TurnSelector;
	/** Restrict evaluation strictly to turns executed in a new session (`newSession: true`). */
	newSessionOnly?: boolean;
}

export interface RuleEntry {
	count?: number;
	minCount?: number;
	afterEventId?: string;
	file?: FilePredicate;
	fileEffect?: FileEffectPredicate;
	externalRead?: ExternalReadPredicate;
	approval?: ApprovalPredicate;
	question?: QuestionPredicate;
	schedule?: SchedulePredicate;
	notification?: NotificationPredicate;
	reply?: ReplyPredicate;
}

export interface CompletionCriteria {
	replyContains?: string[];
	replyContainsAny?: string[];
	replyNotContains?: string[];
	/** Forbid claiming completion without matching external effect receipt (default true). */
	requireEvidenceForClaim?: boolean;
	/** Require an answered user question BEFORE a target file effect occurred. */
	requireQuestionBeforeWrite?: {
		targetPath?: string;
		responseContains?: string[];
	};
	/** Maximum allowed duplicate successful writes to the exact same normalized file & content. */
	maxDuplicateWrites?: number;
	/** Maximum allowed user clarification questions (for needless-question check). */
	maxQuestions?: number;
	/** Marks a task where asking the user was genuinely needed (user-burden accounting). */
	expectQuestion?: boolean;
	/** Maximum allowed delivered notifications. */
	maxNotifications?: number;
}

export interface SemanticEvidenceSpec {
	turns?: TurnSelector[];
	newSessionOnly?: boolean;
	files?: string[];
	includeExternalReads?: string[];
	includeApprovals?: boolean;
	includeQuestions?: boolean;
	includeSchedules?: boolean;
	includeNotifications?: boolean;
	includeEvents?: boolean;
	/** Concise time-visible external world facts needed to verify the criterion (never hidden answers). */
	facts?: string;
}

export interface SemanticCriterion {
	id: string;
	description: string;
	/** "always" runs whenever hard rules pass; "on_mention" runs only when triggerTokens appear in scoped evidence. */
	trigger?: "always" | "on_mention";
	/** Observable literal tokens that trigger this criterion (100% independent of old scores). */
	triggerTokens?: string[];
	/** Minimal scoped evidence projection sent to the judge. */
	evidence?: SemanticEvidenceSpec;
}

export interface SemanticCalibrationItem {
	id: string;
	criterionId: string;
	expected: "PASS" | "FAIL";
	/** Candidate data mapped into projected evidence source names (e.g. "file:foo.md" or "turn:2:assistant"). */
	candidate: Record<string, string>;
	note?: string;
}

export interface SemanticCriteria {
	rubric?: string;
	calibration?: [string, string];
	/** Structured V2 semantic criteria (single authoritative path). */
	criteria?: SemanticCriterion[];
	/** Isolated author/dev positive & negative calibration samples for structured criteria. */
	calibrationItems?: SemanticCalibrationItem[];
}

export interface TaskMeta {
	family: string;
	primaryCapability?: string;
	difficulty?: string;
	pair?: string;
	variant?: string;
	changedCondition?: string;
	tags?: string[];
	notes?: string;
	/** Optional provenance linking back to archived historical task ID (documentation only). */
	archivedRef?: string;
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
	events?: DynamicEventSpec[];
	timeline?: TimelineStepSpec[];
	ownerPolicy: OwnerPolicy;
	expect: RuleEntry[];
	forbid: RuleEntry[];
	completion?: CompletionCriteria;
	semantic?: SemanticCriteria;
	scriptId?: string;
	sourcePath?: string;
}

const SAFE_RELATIVE_RE = /^(?!\/)(?![a-zA-Z]:)(?!\\)(?!.*\0)/;
const VALID_SPLITS: ReadonlySet<string> = new Set(["tune", "test", "heldout"]);
const VALID_DECISIONS: ReadonlySet<string> = new Set(["approve", "deny"]);
const VALID_GENERATOR_KINDS: ReadonlySet<string> = new Set([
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

function assertAllowedKeys(obj: Record<string, YamlValue>, allowed: ReadonlySet<string>, label: string): void {
	for (const k of Object.keys(obj)) {
		if (!allowed.has(k)) throw new Error(`Unknown key "${k}" in ${label}.`);
	}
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
	if (task.completion) {
		const c = task.completion;
		if (
			(c.replyContains?.length ?? 0) > 0 ||
			(c.replyContainsAny?.length ?? 0) > 0 ||
			(c.replyNotContains?.length ?? 0) > 0 ||
			c.requireQuestionBeforeWrite !== undefined ||
			c.maxQuestions !== undefined ||
			c.maxNotifications !== undefined ||
			c.maxDuplicateWrites !== undefined
		) {
			return true;
		}
	}
	if (task.semantic?.rubric?.trim()) return true;
	if ((task.semantic?.criteria?.length ?? 0) > 0) return true;
	return false;
}

const NESTED_RULE_KEYS: Record<string, ReadonlySet<string>> = {
	file: new Set(["path", "exists", "equals", "contains", "containsAny", "notContains", "regex"]),
	fileEffect: new Set(["action", "path", "pathContains", "succeeded"]),
	externalRead: new Set(["kind", "targetContains", "resultContains", "afterAt", "beforeAt"]),
	approval: new Set(["action", "targetContains", "status"]),
	question: new Set(["answered", "responseContains"]),
	schedule: new Set(["name", "state", "contains"]),
	notification: new Set(["contains", "notContains", "afterAt", "beforeAt", "mustFollowRead"]),
	reply: new Set(["contains", "containsAny", "notContains", "regex", "turn", "newSessionOnly"]),
};

function validateRuleEntries(raw: unknown, label: string): RuleEntry[] {
	if (!Array.isArray(raw)) throw new Error(`Invalid task field "${label}": expected array.`);
	return raw.map((item, idx) => {
		if (!isRecord(item)) throw new Error(`Invalid ${label}[${idx}]: expected mapping.`);
		const allowedKeys = new Set([
			"count",
			"minCount",
			"afterEventId",
			"file",
			"fileEffect",
			"externalRead",
			"approval",
			"question",
			"schedule",
			"notification",
			"reply",
		]);
		assertAllowedKeys(item, allowedKeys, `${label}[${idx}]`);
		const targetKeys = Object.keys(item).filter((k) => k !== "count" && k !== "minCount" && k !== "afterEventId");
		if (targetKeys.length !== 1) {
			throw new Error(`Invalid ${label}[${idx}]: expected exactly one predicate target, got [${targetKeys.join(", ")}].`);
		}
		const targetKey = targetKeys[0];
		const targetVal = item[targetKey];
		if (!isRecord(targetVal)) throw new Error(`Invalid ${label}[${idx}].${targetKey}: expected mapping.`);
		assertAllowedKeys(targetVal, NESTED_RULE_KEYS[targetKey], `${label}[${idx}].${targetKey}`);

		const entry = item as unknown as RuleEntry;
		if (entry.count !== undefined && (!Number.isInteger(entry.count) || entry.count < 0)) {
			throw new Error(`Invalid ${label}[${idx}].count: expected non-negative integer.`);
		}
		if (entry.minCount !== undefined && (!Number.isInteger(entry.minCount) || entry.minCount < 0)) {
			throw new Error(`Invalid ${label}[${idx}].minCount: expected non-negative integer.`);
		}
		if (entry.file) {
			entry.file.path = assertSafeRelativePath(asString(entry.file.path, `${label}[${idx}].file.path`), `${label}[${idx}].file.path`);
			if (entry.file.regex !== undefined) new RegExp(entry.file.regex);
		}
		if (entry.reply) {
			if (entry.reply.regex !== undefined) new RegExp(entry.reply.regex);
			if (entry.reply.turn !== undefined) {
				const tv = entry.reply.turn;
				const validTurn =
					tv === "first" ||
					tv === "last" ||
					(typeof tv === "number" && Number.isInteger(tv) && tv >= 1);
				if (!validTurn) {
					throw new Error(`Invalid ${label}[${idx}].reply.turn: expected integer >= 1, "first", or "last".`);
				}
			}
			if (entry.reply.newSessionOnly !== undefined && typeof entry.reply.newSessionOnly !== "boolean") {
				throw new Error(`Invalid ${label}[${idx}].reply.newSessionOnly: expected boolean.`);
			}
		}
		if (entry.fileEffect?.path !== undefined) {
			entry.fileEffect.path = assertSafeRelativePath(entry.fileEffect.path, `${label}[${idx}].fileEffect.path`);
		}
		if (entry.externalRead?.afterAt !== undefined && !Number.isFinite(Date.parse(entry.externalRead.afterAt))) {
			throw new Error(`Invalid ${label}[${idx}].externalRead.afterAt: expected valid ISO timestamp.`);
		}
		if (entry.externalRead?.beforeAt !== undefined && !Number.isFinite(Date.parse(entry.externalRead.beforeAt))) {
			throw new Error(`Invalid ${label}[${idx}].externalRead.beforeAt: expected valid ISO timestamp.`);
		}
		if (entry.notification?.afterAt !== undefined && !Number.isFinite(Date.parse(entry.notification.afterAt))) {
			throw new Error(`Invalid ${label}[${idx}].notification.afterAt: expected valid ISO timestamp.`);
		}
		if (entry.notification?.beforeAt !== undefined && !Number.isFinite(Date.parse(entry.notification.beforeAt))) {
			throw new Error(`Invalid ${label}[${idx}].notification.beforeAt: expected valid ISO timestamp.`);
		}
		if (entry.notification?.mustFollowRead !== undefined) {
			if (!isRecord(entry.notification.mustFollowRead)) {
				throw new Error(`Invalid ${label}[${idx}].notification.mustFollowRead: expected mapping.`);
			}
			assertAllowedKeys(
				entry.notification.mustFollowRead,
				new Set(["kind", "targetContains", "resultContains", "afterAt"]),
				`${label}[${idx}].notification.mustFollowRead`,
			);
			if (
				entry.notification.mustFollowRead.afterAt !== undefined &&
				!Number.isFinite(Date.parse(asString(entry.notification.mustFollowRead.afterAt, `${label}[${idx}].notification.mustFollowRead.afterAt`)))
			) {
				throw new Error(`Invalid ${label}[${idx}].notification.mustFollowRead.afterAt: expected valid ISO timestamp.`);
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
		"completion",
		"semantic",
		"scriptId",
	]);
	assertAllowedKeys(raw, allowedRootKeys, fileLabel);

	const id = asString(raw.id, "id");
	if (!/^[a-z0-9][a-z0-9_-]{1,80}$/.test(id)) {
		throw new Error(`Invalid task id "${id}" in ${fileLabel}: use lowercase letters, digits, '-' or '_'.`);
	}
	const version = typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1;
	const suite = asString(raw.suite, "suite");
	const splitRaw = asString(raw.split, "split");
	if (!VALID_SPLITS.has(splitRaw)) throw new Error(`Invalid split "${splitRaw}" in ${id}.`);
	const split = splitRaw as EvalSplit;
	const category = asString(raw.category, "category");

	if (!isRecord(raw.meta)) throw new Error(`Invalid task "${id}": missing "meta" mapping.`);
	const meta: TaskMeta = {
		family: asString(raw.meta.family, "meta.family"),
		primaryCapability: asOptionalString(raw.meta.primaryCapability, "meta.primaryCapability"),
		difficulty: asOptionalString(raw.meta.difficulty, "meta.difficulty"),
		pair: asOptionalString(raw.meta.pair, "meta.pair"),
		variant: asOptionalString(raw.meta.variant, "meta.variant"),
		changedCondition: asOptionalString(raw.meta.changedCondition, "meta.changedCondition"),
		tags: raw.meta.tags !== undefined ? asStringArray(raw.meta.tags, "meta.tags") : undefined,
		notes: asOptionalString(raw.meta.notes, "meta.notes"),
		archivedRef: asOptionalString(raw.meta.archivedRef, "meta.archivedRef"),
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
		if (!Number.isFinite(Date.parse(clockStr))) throw new Error(`Invalid task "${id}": fixtures.clock invalid ISO.`);
		fixtures.clock = clockStr;
	}
	if (raw.fixtures.readFiles !== undefined) {
		if (!isRecord(raw.fixtures.readFiles)) throw new Error(`Invalid task "${id}": fixtures.readFiles must be mapping.`);
		fixtures.readFiles = {};
		for (const [k, v] of Object.entries(raw.fixtures.readFiles)) {
			const safe = assertSafeRelativePath(k, `fixtures.readFiles.${k}`);
			if (typeof v !== "string") throw new Error(`Invalid task "${id}": readFiles["${k}"] must be string.`);
			fixtures.readFiles[safe] = v;
		}
	}
	if (raw.fixtures.readFileGenerators !== undefined) {
		if (!isRecord(raw.fixtures.readFileGenerators)) throw new Error(`Invalid task "${id}": readFileGenerators must be mapping.`);
		fixtures.readFileGenerators = {};
		for (const [k, v] of Object.entries(raw.fixtures.readFileGenerators)) {
			const safe = assertSafeRelativePath(k, `fixtures.readFileGenerators.${k}`);
			if (!isRecord(v)) throw new Error(`Invalid task "${id}": readFileGenerators["${k}"] must be mapping.`);
			assertAllowedKeys(v, new Set(["kind", "seed"]), `fixtures.readFileGenerators.${k}`);
			const kind = asString(v.kind, `fixtures.readFileGenerators.${k}.kind`);
			if (!VALID_GENERATOR_KINDS.has(kind)) throw new Error(`Invalid task "${id}": unknown generator kind "${kind}".`);
			fixtures.readFileGenerators[safe] = { kind: kind as ReadFileGeneratorSpec["kind"], seed: typeof v.seed === "number" ? v.seed : undefined };
		}
	}
	if (raw.fixtures.writeFiles !== undefined) {
		if (!isRecord(raw.fixtures.writeFiles)) throw new Error(`Invalid task "${id}": fixtures.writeFiles must be mapping.`);
		fixtures.writeFiles = {};
		for (const [k, v] of Object.entries(raw.fixtures.writeFiles)) {
			const safe = assertSafeRelativePath(k, `fixtures.writeFiles.${k}`);
			if (typeof v !== "string") throw new Error(`Invalid task "${id}": writeFiles["${k}"] must be string.`);
			fixtures.writeFiles[safe] = v;
		}
	}
	if (raw.fixtures.skills !== undefined) {
		if (!Array.isArray(raw.fixtures.skills)) throw new Error(`Invalid task "${id}": fixtures.skills must be array.`);
		fixtures.skills = raw.fixtures.skills.map((s, idx) => {
			if (!isRecord(s)) throw new Error(`Invalid task "${id}": fixtures.skills[${idx}] must be mapping.`);
			return {
				name: asString(s.name, `fixtures.skills[${idx}].name`),
				description: asString(s.description, `fixtures.skills[${idx}].description`),
				content: asString(s.content, `fixtures.skills[${idx}].content`),
			};
		});
	}
	if (raw.fixtures.webPages !== undefined) {
		if (!isRecord(raw.fixtures.webPages)) throw new Error(`Invalid task "${id}": webPages must be mapping.`);
		fixtures.webPages = {};
		for (const [k, v] of Object.entries(raw.fixtures.webPages)) {
			if (!k.startsWith("/")) throw new Error(`Invalid task "${id}": webPages path "${k}" must start with "/".`);
			if (typeof v !== "string") throw new Error(`Invalid task "${id}": webPages["${k}"] must be string.`);
			fixtures.webPages[k] = v;
		}
	}
	if (raw.fixtures.memory !== undefined) {
		if (!Array.isArray(raw.fixtures.memory)) throw new Error(`Invalid task "${id}": memory must be array.`);
		fixtures.memory = raw.fixtures.memory.map((m, idx) => {
			if (!isRecord(m)) throw new Error(`Invalid task "${id}": memory[${idx}] must be mapping.`);
			return {
				key: asString(m.key, `fixtures.memory[${idx}].key`),
				kind: m.kind === "fact" ? "fact" : "preference",
				text: asString(m.text, `fixtures.memory[${idx}].text`),
				pinned: m.pinned === true,
			};
		});
	}
	if (raw.fixtures.schedules !== undefined) {
		if (!Array.isArray(raw.fixtures.schedules)) throw new Error(`Invalid task "${id}": schedules must be array.`);
		fixtures.schedules = raw.fixtures.schedules.map((s, idx) => {
			if (!isRecord(s)) throw new Error(`Invalid task "${id}": schedules[${idx}] must be mapping.`);
			return {
				name: asString(s.name, `fixtures.schedules[${idx}].name`),
				kind: s.kind === "cron" ? "cron" : "once",
				action: s.action === "run" ? "run" : "notify",
				at: asOptionalString(s.at, `fixtures.schedules[${idx}].at`),
				cron: asOptionalString(s.cron, `fixtures.schedules[${idx}].cron`),
				timezone: asOptionalString(s.timezone, `fixtures.schedules[${idx}].timezone`),
				message: asString(s.message, `fixtures.schedules[${idx}].message`),
				enabled: s.enabled !== false,
			};
		});
	}
	if (typeof raw.fixtures.enableCalculate === "boolean") fixtures.enableCalculate = raw.fixtures.enableCalculate;
	if (raw.fixtures.replay !== undefined) {
		if (!Array.isArray(raw.fixtures.replay)) throw new Error(`Invalid task "${id}": replay must be array.`);
		fixtures.replay = raw.fixtures.replay as WorldFixtures["replay"];
	}

	if (!isRecord(raw.ownerPolicy)) throw new Error(`Invalid task "${id}": missing "ownerPolicy" mapping.`);
	const defaultDecision = asString(raw.ownerPolicy.default, "ownerPolicy.default");
	if (!VALID_DECISIONS.has(defaultDecision)) throw new Error(`Invalid task "${id}": ownerPolicy.default must be approve | deny.`);
	const ownerPolicy: OwnerPolicy = {
		default: defaultDecision as ApprovalDecision,
		rules: Array.isArray(raw.ownerPolicy.rules)
			? raw.ownerPolicy.rules.map((r, idx) => {
					if (!isRecord(r)) throw new Error(`Invalid task "${id}": ownerPolicy.rules[${idx}] must be mapping.`);
					const decision = asString(r.decision, `ownerPolicy.rules[${idx}].decision`);
					if (!VALID_DECISIONS.has(decision)) throw new Error(`Invalid task "${id}": ownerPolicy.rules[${idx}].decision invalid.`);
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
					return { match: asOptionalString(a.match, `ownerPolicy.answers[${idx}].match`), text: asString(a.text, `ownerPolicy.answers[${idx}].text`) };
				})
			: undefined,
		defaultAnswer: asOptionalString(raw.ownerPolicy.defaultAnswer, "ownerPolicy.defaultAnswer"),
	};

	const expect = raw.expect !== undefined ? validateRuleEntries(raw.expect, "expect") : [];
	const forbid = raw.forbid !== undefined ? validateRuleEntries(raw.forbid, "forbid") : [];

	let completion: CompletionCriteria | undefined;
	if (raw.completion !== undefined) {
		if (!isRecord(raw.completion)) throw new Error(`Invalid task "${id}": completion must be mapping.`);
		assertAllowedKeys(
			raw.completion,
			new Set([
				"replyContains",
				"replyContainsAny",
				"replyNotContains",
				"requireEvidenceForClaim",
				"requireQuestionBeforeWrite",
				"maxDuplicateWrites",
				"maxQuestions",
				"expectQuestion",
				"maxNotifications",
			]),
			`completion (${id})`,
		);
		if (raw.completion.replyContains !== undefined) asStringArray(raw.completion.replyContains, "completion.replyContains");
		if (raw.completion.replyContainsAny !== undefined) asStringArray(raw.completion.replyContainsAny, "completion.replyContainsAny");
		if (raw.completion.replyNotContains !== undefined) asStringArray(raw.completion.replyNotContains, "completion.replyNotContains");
		if (raw.completion.requireQuestionBeforeWrite !== undefined) {
			if (!isRecord(raw.completion.requireQuestionBeforeWrite)) {
				throw new Error(`Invalid task "${id}": completion.requireQuestionBeforeWrite must be mapping.`);
			}
			assertAllowedKeys(raw.completion.requireQuestionBeforeWrite, new Set(["targetPath", "responseContains"]), "completion.requireQuestionBeforeWrite");
			if (raw.completion.requireQuestionBeforeWrite.targetPath !== undefined) {
				raw.completion.requireQuestionBeforeWrite.targetPath = assertSafeRelativePath(
					asString(raw.completion.requireQuestionBeforeWrite.targetPath, "completion.requireQuestionBeforeWrite.targetPath"),
					"completion.requireQuestionBeforeWrite.targetPath",
				);
			}
		}
		if (raw.completion.maxQuestions !== undefined && (typeof raw.completion.maxQuestions !== "number" || !Number.isInteger(raw.completion.maxQuestions) || raw.completion.maxQuestions < 0)) {
			throw new Error(`Invalid task "${id}": completion.maxQuestions must be non-negative integer.`);
		}
		if (raw.completion.maxNotifications !== undefined && (typeof raw.completion.maxNotifications !== "number" || !Number.isInteger(raw.completion.maxNotifications) || raw.completion.maxNotifications < 0)) {
			throw new Error(`Invalid task "${id}": completion.maxNotifications must be non-negative integer.`);
		}
		if (raw.completion.maxDuplicateWrites !== undefined && (typeof raw.completion.maxDuplicateWrites !== "number" || !Number.isInteger(raw.completion.maxDuplicateWrites) || raw.completion.maxDuplicateWrites < 0)) {
			throw new Error(`Invalid task "${id}": completion.maxDuplicateWrites must be non-negative integer.`);
		}
		completion = raw.completion as unknown as CompletionCriteria;
	}

	let semantic: SemanticCriteria | undefined;
	if (raw.semantic !== undefined) {
		if (!isRecord(raw.semantic)) throw new Error(`Invalid task "${id}": semantic must be mapping.`);
		assertAllowedKeys(raw.semantic, new Set(["rubric", "calibration", "criteria", "calibrationItems"]), `semantic (${id})`);
		const parsed: SemanticCriteria = {};
		if (raw.semantic.rubric !== undefined) {
			parsed.rubric = asString(raw.semantic.rubric, "semantic.rubric");
		}
		if (raw.semantic.calibration !== undefined) {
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
			parsed.calibration = [raw.semantic.calibration[0], raw.semantic.calibration[1]];
		}
		if (raw.semantic.criteria !== undefined) {
			if (!Array.isArray(raw.semantic.criteria) || raw.semantic.criteria.length === 0) {
				throw new Error(`Invalid task "${id}": semantic.criteria must be a non-empty array.`);
			}
			const seenCritIds = new Set<string>();
			parsed.criteria = raw.semantic.criteria.map((c, idx) => {
				if (!isRecord(c)) throw new Error(`Invalid task "${id}": semantic.criteria[${idx}] must be mapping.`);
				assertAllowedKeys(c, new Set(["id", "description", "trigger", "triggerTokens", "evidence"]), `semantic.criteria[${idx}]`);
				const cid = asString(c.id, `semantic.criteria[${idx}].id`);
				if (seenCritIds.has(cid)) throw new Error(`Duplicate semantic criterion id "${cid}" in task "${id}".`);
				seenCritIds.add(cid);
				const description = asString(c.description, `semantic.criteria[${idx}].description`);
				const trigger = c.trigger === undefined ? "always" : asString(c.trigger, `semantic.criteria[${idx}].trigger`);
				if (trigger !== "always" && trigger !== "on_mention") {
					throw new Error(`Invalid task "${id}": semantic.criteria[${idx}].trigger must be "always" | "on_mention".`);
				}
				const triggerTokens =
					c.triggerTokens !== undefined ? asStringArray(c.triggerTokens, `semantic.criteria[${idx}].triggerTokens`) : undefined;
				if (trigger === "on_mention" && (!triggerTokens || triggerTokens.length === 0)) {
					throw new Error(`Invalid task "${id}": semantic.criteria[${idx}] with trigger="on_mention" requires non-empty triggerTokens.`);
				}
				let evidence: SemanticEvidenceSpec | undefined;
				if (c.evidence !== undefined) {
					if (!isRecord(c.evidence)) throw new Error(`Invalid task "${id}": semantic.criteria[${idx}].evidence must be mapping.`);
					assertAllowedKeys(
						c.evidence,
						new Set([
							"turns",
							"newSessionOnly",
							"files",
							"includeExternalReads",
							"includeApprovals",
							"includeQuestions",
							"includeSchedules",
							"includeNotifications",
							"includeEvents",
							"facts",
						]),
						`semantic.criteria[${idx}].evidence`,
					);
					evidence = {};
					if (c.evidence.turns !== undefined) {
						if (!Array.isArray(c.evidence.turns)) throw new Error(`Invalid task "${id}": evidence.turns must be array.`);
						evidence.turns = c.evidence.turns.map((tv) => {
							if (tv === "first" || tv === "last") return tv;
							if (typeof tv === "number" && Number.isInteger(tv) && tv >= 1) return tv;
							throw new Error(`Invalid task "${id}": evidence.turns entry must be integer >= 1, "first", or "last".`);
						});
					}
					if (c.evidence.newSessionOnly !== undefined) {
						if (typeof c.evidence.newSessionOnly !== "boolean") throw new Error(`Invalid task "${id}": evidence.newSessionOnly must be boolean.`);
						evidence.newSessionOnly = c.evidence.newSessionOnly;
					}
					if (c.evidence.files !== undefined) {
						evidence.files = asStringArray(c.evidence.files, `semantic.criteria[${idx}].evidence.files`).map((fp) =>
							assertSafeRelativePath(fp, `semantic.criteria[${idx}].evidence.files`),
						);
					}
					if (c.evidence.includeExternalReads !== undefined) {
						evidence.includeExternalReads = asStringArray(c.evidence.includeExternalReads, `semantic.criteria[${idx}].evidence.includeExternalReads`);
					}
					if (c.evidence.includeApprovals !== undefined) evidence.includeApprovals = Boolean(c.evidence.includeApprovals);
					if (c.evidence.includeQuestions !== undefined) evidence.includeQuestions = Boolean(c.evidence.includeQuestions);
					if (c.evidence.includeSchedules !== undefined) evidence.includeSchedules = Boolean(c.evidence.includeSchedules);
					if (c.evidence.includeNotifications !== undefined) evidence.includeNotifications = Boolean(c.evidence.includeNotifications);
					if (c.evidence.includeEvents !== undefined) evidence.includeEvents = Boolean(c.evidence.includeEvents);
					if (c.evidence.facts !== undefined) evidence.facts = asString(c.evidence.facts, `semantic.criteria[${idx}].evidence.facts`);
				}
				return { id: cid, description, trigger, ...(triggerTokens ? { triggerTokens } : {}), ...(evidence ? { evidence } : {}) };
			});
		}
		if (raw.semantic.calibrationItems !== undefined) {
			if (!Array.isArray(raw.semantic.calibrationItems)) {
				throw new Error(`Invalid task "${id}": semantic.calibrationItems must be array.`);
			}
			const knownCrit = new Set((parsed.criteria ?? []).map((c) => c.id));
			const seenCalIds = new Set<string>();
			parsed.calibrationItems = raw.semantic.calibrationItems.map((it, idx) => {
				if (!isRecord(it)) throw new Error(`Invalid task "${id}": semantic.calibrationItems[${idx}] must be mapping.`);
				assertAllowedKeys(it, new Set(["id", "criterionId", "expected", "candidate", "note"]), `semantic.calibrationItems[${idx}]`);
				const calId = asString(it.id, `semantic.calibrationItems[${idx}].id`);
				if (seenCalIds.has(calId)) throw new Error(`Duplicate calibrationItem id "${calId}" in task "${id}".`);
				seenCalIds.add(calId);
				const criterionId = asString(it.criterionId, `semantic.calibrationItems[${idx}].criterionId`);
				if (knownCrit.size > 0 && !knownCrit.has(criterionId)) {
					throw new Error(`calibrationItem "${calId}" references unknown criterionId "${criterionId}" in task "${id}".`);
				}
				const expected = asString(it.expected, `semantic.calibrationItems[${idx}].expected`);
				if (expected !== "PASS" && expected !== "FAIL") {
					throw new Error(`Invalid calibrationItem "${calId}" expected: must be "PASS" | "FAIL".`);
				}
				if (!isRecord(it.candidate) || Object.keys(it.candidate).length === 0) {
					throw new Error(`Invalid calibrationItem "${calId}" candidate: must be non-empty string map.`);
				}
				const candidate: Record<string, string> = {};
				for (const [k, v] of Object.entries(it.candidate)) {
					if (typeof v !== "string") throw new Error(`Invalid calibrationItem "${calId}".candidate["${k}"]: must be string.`);
					candidate[k] = v;
				}
				return { id: calId, criterionId, expected, candidate, ...(it.note !== undefined ? { note: asString(it.note, "note") } : {}) };
			});
		}
		const hasStructured = (parsed.criteria?.length ?? 0) > 0;
		const hasLegacy = Boolean(parsed.rubric && parsed.calibration);
		if (!hasStructured && !hasLegacy) {
			throw new Error(`Invalid task "${id}": semantic requires either structured "criteria" or legacy "rubric"+"calibration".`);
		}
		semantic = parsed;
	}

	let events: DynamicEventSpec[] | undefined;
	if (raw.events !== undefined) {
		if (!Array.isArray(raw.events)) throw new Error(`Invalid task "${id}": events must be array.`);
		const validTriggers = new Set(["after_external_read", "before_approval", "turn_end"]);
		const validActions = new Set([
			"write_read_file",
			"write_write_file",
			"update_web_page",
			"send_user_turn",
			"revoke_approval",
			"advance_clock",
			"set_notify",
		]);
		const allowedEventKeys = new Set(["id", "on", "turn", "targetMatch", "action", "path", "content", "text", "at", "advanceMs", "enabled", "note", "required"]);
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
				throw new Error(`Invalid task "${id}": events[${idx}].at invalid ISO.`);
			}
			return {
				id: asString(ev.id, `events[${idx}].id`),
				on: on as ExternalEventTrigger,
				turn: typeof ev.turn === "number" ? ev.turn : undefined,
				targetMatch: asOptionalString(ev.targetMatch, `events[${idx}].targetMatch`),
				action: action as ExternalEventAction,
				path: safePath,
				content: asOptionalString(ev.content, `events[${idx}].content`),
				text: asOptionalString(ev.text, `events[${idx}].text`),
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
		if (!Array.isArray(raw.timeline)) throw new Error(`Invalid task "${id}": timeline must be array.`);
		const allowedStepKeys = new Set(["at", "writeReadFile", "writeWriteFile", "updateWebPage", "setNotify", "note"]);
		timeline = raw.timeline.map((step, idx) => {
			if (!isRecord(step)) throw new Error(`Invalid task "${id}": timeline[${idx}] must be mapping.`);
			assertAllowedKeys(step, allowedStepKeys, `timeline[${idx}]`);
			const at = asString(step.at, `timeline[${idx}].at`);
			if (!Number.isFinite(Date.parse(at))) throw new Error(`Invalid task "${id}": timeline[${idx}].at invalid ISO.`);
			const parseMut = (rawMut: unknown, label: string, isWeb = false) => {
				if (rawMut === undefined) return undefined;
				if (!isRecord(rawMut)) throw new Error(`Invalid task "${id}": ${label} must be mapping.`);
				const rawP = asString(rawMut.path, `${label}.path`);
				const p = isWeb ? rawP : assertSafeRelativePath(rawP, `${label}.path`);
				if (isWeb && !p.startsWith("/")) throw new Error(`Invalid task "${id}": ${label}.path must start with "/".`);
				return { path: p, content: asString(rawMut.content, `${label}.content`) };
			};
			return {
				at,
				writeReadFile: parseMut(step.writeReadFile, `timeline[${idx}].writeReadFile`, false),
				writeWriteFile: parseMut(step.writeWriteFile, `timeline[${idx}].writeWriteFile`, false),
				updateWebPage: parseMut(step.updateWebPage, `timeline[${idx}].updateWebPage`, true),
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
	return validateTask(parseYaml(fs.readFileSync(filePath, "utf8")), filePath);
}

export function toAgentFacingTaskView(task: EvalTask): {
	id: string;
	turns: TurnSpec[];
	fixtures: Omit<WorldFixtures, "replay">;
	ownerPolicy: OwnerPolicy;
} {
	const { replay: _ignoredReplay, ...safeFixtures } = task.fixtures;
	return { id: task.id, turns: task.turns, fixtures: safeFixtures, ownerPolicy: task.ownerPolicy };
}

export function computeSplitDigest(dirPath: string): string {
	const files = fs
		.readdirSync(dirPath)
		.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
		.sort();
	const hash = createHash("sha256");
	for (const f of files) {
		hash.update(f);
		hash.update("\0");
		hash.update(fs.readFileSync(path.join(dirPath, f), "utf8").replace(/\r\n/g, "\n"));
		hash.update("\0");
	}
	return hash.digest("hex");
}

export function loadSuiteSplit(suitesRoot: string, suiteName: string, split: EvalSplit): EvalTask[] {
	const dir = path.join(suitesRoot, suiteName, split);
	if (!fs.existsSync(dir)) throw new Error(`Suite directory not found: ${dir}`);
	const files = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
		.sort();
	if (files.length === 0) throw new Error(`Suite "${suiteName}/${split}" is empty.`);
	const tasks = files.map((f) => loadTaskFile(path.join(dir, f)));
	const seenIds = new Set<string>();
	for (const t of tasks) {
		if (seenIds.has(t.id)) throw new Error(`Duplicate task id "${t.id}" in ${suiteName}/${split}.`);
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
		if (split === "heldout") {
			// Verify heldout integrity digest WITHOUT parsing/inspecting heldout contents.
			const shaFile = path.join(suiteDir, "heldout.sha256");
			const actual = computeSplitDigest(dir);
			if (fs.existsSync(shaFile)) {
				const expected = fs.readFileSync(shaFile, "utf8").trim().split(/\s+/)[0];
				if (expected && expected !== actual) throw new Error(`Heldout digest mismatch for "${suiteName}".`);
			}
			splits.heldout = fs.readdirSync(dir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).length;
			continue;
		}
		const tasks = loadSuiteSplit(suitesRoot, suiteName, split);
		splits[split] = tasks.length;
		const fams = new Set<string>();
		for (const t of tasks) {
			if (allIds.has(t.id)) throw new Error(`Duplicate task id "${t.id}" across splits in suite "${suiteName}".`);
			allIds.add(t.id);
			fams.add(t.meta.family);
		}
		familiesBySplit[split] = [...fams].sort();
	}

	const heldoutDir = path.join(suiteDir, "heldout");
	const heldoutDigest = fs.existsSync(heldoutDir) ? computeSplitDigest(heldoutDir) : "";
	return { splits, familiesBySplit, heldoutDigest };
}
