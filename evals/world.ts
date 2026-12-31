/**
 * Isolated per-trial execution world built on mini-buddy's real Secretary, Worker,
 * Runtime, Pi agent loop, SQLite database, MemoryStore, Scheduler, and real tools.
 *
 * Guarantees:
 * - Every trial gets its own temp dir, fresh SQLite DB, isolated `read/`, `write/`, `skills/`.
 * - External web calls only hit an ephemeral loopback HTTP fixture server (never real internet).
 * - Virtual clock is injectable via `clock`.
 * - Async execution is event-driven (no blind sleeps).
 * - Distinguishes accepted vs truly delivered notifications and terminal run states.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Api, FetchFunction, Model, Models } from "@earendil-works/pi-ai";
import { createReadOnlyFoldStrategy } from "../src/context/index.ts";
import type { ContextStrategy } from "../src/context/index.ts";
import type { AgentMessage, AgentTool, StreamFn } from "../src/engine/index.ts";
import { createWorkerBindingFactory } from "../src/host/secretary-host.ts";
import { MemoryStore } from "../src/memory/index.ts";
import {
	createCustomOpenAIProvider,
	createModelRegistry,
	selectConfiguredModel,
	type SupportedCustomApi,
} from "../src/model/index.ts";
import {
	openRuntime,
	type PendingRequestRecord,
	type Runtime,
	type RuntimeEvent,
} from "../src/runtime/index.ts";
import { Scheduler, type ScheduleNotificationEvent } from "../src/scheduler/index.ts";
import { DEFAULT_MAX_AUTO_ROUNDS, SecretaryCoordinator } from "../src/secretary/index.ts";
import { createWebFetchTool, loadTrustedSkillCatalog } from "../src/tools/index.ts";
import {
	collectDirectoryFiles,
	collectDirectorySizes,
	type ContextObservation,
	type ContextStats,
	normalizeObservablePath,
	type NotificationTraceEntry,
	type ObservableFileEffect,
	sanitizeText,
	sanitizeUnknown,
	type TraceRole,
	type TrialEvidence,
	type TriggeredEventRecord,
} from "./evidence.ts";
import { generateSyntheticReadFile } from "./generators.ts";
import { MeteredFetch, type ModelCallRecord, type RequestBudget } from "./model.ts";
import {
	buildTrialTelemetry,
	createHandoffFingerprinter,
	type RunCodeChildDetailLike,
} from "./observability.ts";
import type { ApprovalRule, DynamicEventSpec, EvalTask, OwnerPolicy } from "./schema.ts";

export type EvalWorldProfile = "formal50-legacy" | "production-parity";
export type FeatureToggle = "enabled" | "disabled";

export interface DerivedWorkerAssemblyConfig {
	profile: EvalWorldProfile;
	enableRunCode: boolean;
	enableSubagent: boolean;
	ptcMode: FeatureToggle;
	subagentMode: FeatureToggle;
	capabilities: {
		hasFileList: boolean;
		hasGlob?: boolean;
		hasGrep?: boolean;
		hasFileRead: boolean;
		hasFileWrite: boolean;
		hasFilePatch: boolean;
		hasCalculate: boolean;
		hasShell?: boolean;
		hasRunCode?: boolean;
		hasSubagent?: boolean;
		hasWebSearch: boolean;
		hasWebFetch: boolean;
		allowedDomains: string[];
		allowedRootLabels: string[];
		writableRootLabels: string[];
		availableSkills: Array<{ name: string; description: string }>;
		schedulerEnabled: boolean;
	};
	desktopParityDiff: string[];
}

/**
 * Single shared capability-derivation helper keeping tool assembly and Secretary prompt declarations
 * strictly synchronized (and preventing silent mixing of new capabilities into `formal50-legacy`).
 */
export function deriveWorkerAssemblyConfig(input: {
	profile?: EvalWorldProfile;
	ptcMode?: FeatureToggle;
	subagentMode?: FeatureToggle;
	hasReadRoots: boolean;
	hasWriteRoots: boolean;
	enableCalculate: boolean;
	enableWeb: boolean;
	skillCatalog: ReadonlyArray<{ name: string; description: string }>;
	hasExtraTools?: boolean;
}): DerivedWorkerAssemblyConfig {
	const profile: EvalWorldProfile = input.profile ?? "formal50-legacy";
	if (profile === "formal50-legacy") {
		if (input.ptcMode === "enabled" || input.subagentMode === "enabled") {
			throw new Error(
				'Refusing to enable run_code/subagent under profile "formal50-legacy"; use profile "production-parity" in a standalone suite.',
			);
		}
		return {
			profile,
			enableRunCode: false,
			enableSubagent: false,
			ptcMode: "disabled",
			subagentMode: "disabled",
			capabilities: {
				hasFileList: true,
				hasFileRead: true,
				hasFileWrite: true,
				hasFilePatch: true,
				hasCalculate: input.enableCalculate,
				hasWebSearch: false,
				hasWebFetch: input.enableWeb,
				allowedDomains: input.enableWeb ? ["fixtures.test"] : [],
				allowedRootLabels: ["read"],
				writableRootLabels: ["write"],
				availableSkills: input.skillCatalog.map((s) => ({ name: s.name, description: s.description })),
				schedulerEnabled: true,
			},
			desktopParityDiff: [
				"profile=formal50-legacy: preserves frozen formal50 assembly and prompt wording",
				"legacy_discrepancy: glob/grep are mounted on Worker by createWorkerBindingFactory when roots exist, but omitted from Secretary capabilities prompt",
				"run_code disabled (enableRunCode omitted/false)",
				"subagent disabled (subagentBridge omitted)",
				"shell disabled (enableShell=false); web_search disabled (no external internet); web_fetch uses offline fixtures.test only",
				"no MCP servers, no desktop builtin skillsDir (unless fixture provides skills), virtual clock & synthetic ownerPolicy",
			],
		};
	}

	const ptcMode: FeatureToggle = input.ptcMode ?? "disabled";
	const subagentMode: FeatureToggle = input.subagentMode ?? "disabled";
	const enableRunCode = ptcMode === "enabled";
	const enableSubagent = subagentMode === "enabled";
	const allReadRoots = input.hasReadRoots || input.hasWriteRoots;
	const hasSubagentCap =
		enableSubagent &&
		(allReadRoots || input.enableCalculate || input.enableWeb || input.skillCatalog.length > 0 || Boolean(input.hasExtraTools));

	return {
		profile,
		enableRunCode,
		enableSubagent,
		ptcMode,
		subagentMode,
		capabilities: {
			hasFileList: allReadRoots,
			hasGlob: allReadRoots,
			hasGrep: allReadRoots,
			hasFileRead: allReadRoots,
			hasFileWrite: input.hasWriteRoots,
			hasFilePatch: input.hasWriteRoots,
			hasCalculate: input.enableCalculate,
			hasShell: false,
			hasRunCode: enableRunCode,
			hasSubagent: hasSubagentCap,
			hasWebSearch: false,
			hasWebFetch: input.enableWeb,
			allowedDomains: input.enableWeb ? ["fixtures.test"] : [],
			allowedRootLabels: input.hasReadRoots ? ["read"] : [],
			writableRootLabels: input.hasWriteRoots ? ["write"] : [],
			availableSkills: input.skillCatalog.map((s) => ({ name: s.name, description: s.description })),
			schedulerEnabled: true,
		},
		desktopParityDiff: [
			"assembly: mirrors openSecretaryHost Worker tools & Secretary capabilities (glob/grep/run_code/subagent aligned)",
			"safety: enableShell=false (no real shell execution)",
			input.enableWeb
				? "safety: web_search disabled; web_fetch restricted to offline fixtures.test loopback fixture"
				: "safety: enableWeb=false (no web_search or web_fetch)",
			"isolation: synthetic read/write/skills dirs, fresh SQLite DB, virtual clock, synthetic ownerPolicy, zero OS notifications",
			"openSecretaryHost_gaps: live metered runs use createWorkerBindingFactory+Runtime directly because OpenSecretaryHostOptions lacks fetch, streamFn, contextStrategy, extraTools, separate web_fetch/web_search toggle, and roleToolExposure introspection",
		],
	};
}

export interface VirtualClock {
	now(): number;
	set(epochMs: number): void;
	advance(deltaMs: number): void;
}

export function createVirtualClock(initialEpochMs: number): VirtualClock {
	let current = initialEpochMs;
	return {
		now: () => current,
		set(epochMs: number) {
			current = epochMs;
		},
		advance(deltaMs: number) {
			current += deltaMs;
		},
	};
}

export interface LoopbackFixtureServer {
	baseUrl: string;
	port: number;
	pages: Map<string, string>;
	requests: Array<{ method: string; path: string; status: number; atMs: number }>;
	close(): Promise<void>;
}

export async function startLoopbackFixtureServer(
	initialPages: Record<string, string> = {},
	clock?: VirtualClock,
): Promise<LoopbackFixtureServer> {
	const pages = new Map<string, string>(Object.entries(initialPages));
	const requests: LoopbackFixtureServer["requests"] = [];
	const server = http.createServer((req, res) => {
		const rawPath = (req.url ?? "/").split("?")[0];
		const body = pages.get(rawPath);
		const status = body !== undefined ? 200 : 404;
		requests.push({ method: req.method ?? "GET", path: rawPath, status, atMs: clock ? clock.now() : Date.now() });
		if (body === undefined) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("Not Found");
			return;
		}
		const contentType = rawPath.endsWith(".json")
			? "application/json; charset=utf-8"
			: rawPath.endsWith(".html") || body.trimStart().startsWith("<")
				? "text/html; charset=utf-8"
				: "text/plain; charset=utf-8";
		res.writeHead(200, { "content-type": contentType });
		res.end(body);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const addr = server.address();
	if (!addr || typeof addr === "string") {
		throw new Error("Failed to bind loopback fixture server");
	}
	return {
		baseUrl: `http://127.0.0.1:${addr.port}`,
		port: addr.port,
		pages,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

export const DEFAULT_MAX_CONCURRENT_RUNS_PER_TRIAL = 3;

export interface LiveModelConfig {
	baseUrl: string;
	modelId: string;
	api?: SupportedCustomApi;
	apiKeyEnv?: string;
	noApiKey?: boolean;
	budget?: RequestBudget;
	baseFetch?: FetchFunction;
	onRequestBody?: (body: unknown, url: string) => void;
}

export interface WorldOptions {
	task: EvalTask;
	mode: "live" | "offline-scripted";
	liveModel?: LiveModelConfig;
	/** Factory returning a per-session StreamFn for offline scripted runs. */
	scriptStreamFactory?: (ctx: {
		sessionId: string;
		role: "secretary" | "worker";
		world: IsolatedWorld;
	}) => StreamFn;
	maxTurns?: number;
	maxToolCalls?: number;
	maxConcurrentRuns?: number;
	maxAutoRounds?: number;
	/** Explicit world profile (`formal50-legacy` default keeps formal50 unchanged; `production-parity` aligns capabilities and exposes PTC/subagent toggles). */
	profile?: EvalWorldProfile;
	/** Explicit PTC (`run_code`) toggle. Only allowed under `profile: "production-parity"`. */
	ptcMode?: FeatureToggle;
	/** Explicit internal read-only `subagent` toggle. Only allowed under `profile: "production-parity"`. Defaults to `"disabled"` for clean PTC A/B. */
	subagentMode?: FeatureToggle;
	maxConcurrentSubagents?: number;
	maxSubagentsPerParentRun?: number;
	contextStrategy?: ContextStrategy | false;
	disableMemory?: boolean;
	enableWeb?: boolean;
	extraWorkerTools?: readonly AgentTool<any, any>[];
	/** Optional custom root prefix (defaults to os.tmpdir()). */
	tempParentDir?: string;
	/** Whether to remove temp dir on close (default true). */
	keepTempDir?: boolean;
	/** Optional dynamic notification handler returning false to simulate delivery failure. */
	onNotify?: (event: ScheduleNotificationEvent) => boolean;
}

export interface IsolatedWorld {
	rootDir: string;
	readDir: string;
	writeDir: string;
	skillsDir: string;
	dbPath: string;
	clock: VirtualClock;
	runtime: Runtime;
	memoryStore: MemoryStore;
	scheduler: Scheduler;
	coordinator: SecretaryCoordinator;
	secretarySessionId: string;
	webServer?: LoopbackFixtureServer;
	notifications: NotificationTraceEntry[];
	triggeredEvents: TriggeredEventRecord[];
	/** Dynamic switch controlling simulated notification delivery success (for `set_notify` events/timeline). */
	notifyEnabled: boolean;
	/** All secretary session ids created during this trial (supports `newSession: true`). */
	secretarySessionIds: string[];
	modelCalls: ModelCallRecord[];
	roleToolExposure: Record<string, string[]>;
	/** Seeded memory keys (excluded from final diff checks unless mutated/deleted). */
	seededMemoryKeys: Set<string>;
	/** Recorded decision-time visibility checks for offline streamFn or live fetch. */
	observedDecisionCalls: Array<{
		callSeq: number;
		role: string;
		toolName: string;
		visibleResults: Array<{ toolName: string; isError: boolean; preview: string }>;
	}>;
	/** Ground-truth outbound context folding / compaction / injected memory observations. */
	contextObservations: ContextObservation[];
	/** Shared mutable tracker for latest global SQLite event id seen by this world. */
	latestGlobalEventId: { value: number };
	/** Explicit assembly profile used to open this world. */
	evalProfile: EvalWorldProfile;
	/** Exact documented differences vs desktop `openSecretaryHost`. */
	desktopParityDiff: string[];
	/** Stop scheduler, coordinator, active runs, and reject any further outbound HTTP calls (without closing SQLite yet). */
	stopExecution(): void;
	/** Capture sanitized partial or final evidence while SQLite is still open (safe after timeout/stop). */
	capturePartialEvidence(mode: "live" | "offline-scripted", modelId: string): TrialEvidence;
	close(): Promise<void>;
	cleanupDir(): void;
}

function writeSeededFiles(baseDir: string, files: Record<string, string> | undefined): void {
	if (!files) return;
	for (const [rel, content] of Object.entries(files)) {
		const dest = path.join(baseDir, rel);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, content, "utf8");
	}
}

function writeSeededSkills(
	skillsDir: string,
	skills: EvalTask["fixtures"]["skills"],
): void {
	if (!skills || skills.length === 0) return;
	for (const s of skills) {
		const dir = path.join(skillsDir, s.name);
		fs.mkdirSync(dir, { recursive: true });
		const md = `---\nname: ${s.name}\ndescription: ${s.description}\n---\n\n${s.content}\n`;
		fs.writeFileSync(path.join(dir, "SKILL.md"), md, "utf8");
	}
}

function normalizeTargetPathForApproval(rawPath: string): string {
	return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").trim();
}

function pickApprovalRule(req: PendingRequestRecord, policy: OwnerPolicy): { decision: "approve" | "deny"; note?: string } {
	const argsObj =
		req.argsSummary && typeof req.argsSummary === "object" && !Array.isArray(req.argsSummary)
			? (req.argsSummary as Record<string, unknown>)
			: {};
	const isFileMut = req.toolName === "file_write" || req.toolName === "file_patch";
	const rawTarget = typeof argsObj.path === "string" ? argsObj.path : undefined;
	const targetPath = rawTarget !== undefined ? normalizeTargetPathForApproval(rawTarget) : undefined;
	const rules: ApprovalRule[] = policy.rules ?? [];

	for (const r of rules) {
		if (r.tool !== req.toolName && r.tool !== "*") continue;
		if (r.match) {
			if (isFileMut) {
				// Strictly match normalized target path ONLY (never file body/prompt text, never nested mismatch like write/decision.md vs decision.md).
				if (targetPath === undefined) continue;
				const expected = normalizeTargetPathForApproval(r.match);
				if (targetPath !== expected) continue;
			} else {
				const haystack = JSON.stringify(argsObj);
				if (!haystack.includes(r.match)) continue;
			}
		}
		return { decision: r.decision, note: r.note };
	}
	return { decision: policy.default };
}

function pickAnswer(req: PendingRequestRecord, policy: OwnerPolicy, usedAnswerIdx: { value: number }): string {
	const answers = policy.answers ?? [];
	for (const a of answers) {
		if (a.match && req.prompt.includes(a.match)) return a.text;
	}
	const unkeyed = answers.filter((a) => !a.match);
	if (usedAnswerIdx.value < unkeyed.length) {
		return unkeyed[usedAnswerIdx.value++].text;
	}
	return policy.defaultAnswer ?? "请按目前已知信息谨慎处理，有未确认项先说明，不要越权操作。";
}

async function buildWorldModelBundle(opts: WorldOptions, metered?: MeteredFetch): Promise<{
	models: Models;
	model: Model<Api>;
	authSource: string;
}> {
	const env: Record<string, string | undefined> = {
		PI_CACHE_RETENTION: "short",
	};
	if (opts.mode === "live") {
		if (!opts.liveModel) throw new Error("liveModel config is required in live mode");
		const keyEnv = opts.liveModel.noApiKey ? "__EVAL_LOCAL_KEYLESS__" : (opts.liveModel.apiKeyEnv ?? "OPENAI_API_KEY");
		if (opts.liveModel.noApiKey) {
			env[keyEnv] = "local-keyless-placeholder";
		} else {
			env[keyEnv] = process.env[keyEnv];
		}
		const provider = createCustomOpenAIProvider({
			id: "eval-live",
			name: "eval-live",
			baseUrl: opts.liveModel.baseUrl,
			modelId: opts.liveModel.modelId,
			api: opts.liveModel.api ?? "openai-completions",
			apiKeyEnv: keyEnv,
		});
		const models = createModelRegistry({ env, providers: [provider] });
		const selected = await selectConfiguredModel(models, { provider: "eval-live", modelId: opts.liveModel.modelId });
		return { models, model: selected.model, authSource: selected.authSource };
	}

	// Offline scripted mode: register a synthetic non-network model id (never calls HTTP).
	const keyEnv = "__EVAL_OFFLINE_SCRIPT__";
	env[keyEnv] = "offline-script-placeholder";
	const provider = createCustomOpenAIProvider({
		id: "eval-offline",
		name: "eval-offline",
		baseUrl: "http://127.0.0.1:1/v1",
		modelId: "offline-scripted",
		api: "openai-completions",
		apiKeyEnv: keyEnv,
	});
	const models = createModelRegistry({ env, providers: [provider] });
	const selected = await selectConfiguredModel(models, { provider: "eval-offline", modelId: "offline-scripted" });
	void metered;
	return { models, model: selected.model, authSource: "injected-stream" };
}

export async function openIsolatedWorld(opts: WorldOptions): Promise<IsolatedWorld> {
	const parent = opts.tempParentDir ?? os.tmpdir();
	fs.mkdirSync(parent, { recursive: true });
	const rootDir = fs.mkdtempSync(path.join(parent, `mb-eval-${opts.task.id.slice(0, 24)}-`));
	const readDir = path.join(rootDir, "read");
	const writeDir = path.join(rootDir, "write");
	const skillsDir = path.join(rootDir, "skills");
	fs.mkdirSync(readDir, { recursive: true });
	fs.mkdirSync(writeDir, { recursive: true });
	fs.mkdirSync(skillsDir, { recursive: true });

	const fixtures = opts.task.fixtures;
	writeSeededFiles(readDir, fixtures.readFiles);
	if (fixtures.readFileGenerators) {
		for (const [rel, genSpec] of Object.entries(fixtures.readFileGenerators)) {
			const dest = path.join(readDir, rel);
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.writeFileSync(dest, generateSyntheticReadFile(genSpec), "utf8");
		}
	}
	writeSeededFiles(writeDir, fixtures.writeFiles);
	writeSeededSkills(skillsDir, fixtures.skills);

	const initialMs = fixtures.clock ? Date.parse(fixtures.clock) : Date.parse("2026-12-20T09:00:00+08:00");
	const clock = createVirtualClock(initialMs);

	let webServer: LoopbackFixtureServer | undefined;
	const enableWeb = opts.enableWeb ?? (fixtures.webPages !== undefined && Object.keys(fixtures.webPages).length > 0);
	if (enableWeb) {
		webServer = await startLoopbackFixtureServer(fixtures.webPages ?? {}, clock);
	}

	const dbPath = path.join(rootDir, "runtime.sqlite");
	const notifications: NotificationTraceEntry[] = [];
	const triggeredEvents: TriggeredEventRecord[] = [];
	const roleToolExposure: Record<string, string[]> = {};
	const observedDecisionCalls: IsolatedWorld["observedDecisionCalls"] = [];
	const contextObservations: ContextObservation[] = [];
	let contextCallSeq = 0;
	const latestGlobalEventId = { value: 0 };
	let stopped = false;
	const partialState = {
		startedAtMs: Date.now(),
		userInputs: [] as TrialEvidence["userInputs"],
		answers: [] as string[],
		observedFileEffects: [] as ObservableFileEffect[],
	};

	const extractTextOfMessage = (msg: AgentMessage): string => {
		const joinBlocks = (content: unknown): string => {
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			const out: string[] = [];
			for (const b of content) {
				if (b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string") {
					out.push((b as { text: string }).text);
				}
			}
			return out.join("\n");
		};
		if (msg.role === "system" || msg.role === "user" || msg.role === "toolResult") {
			return joinBlocks(msg.content);
		}
		return "";
	};

	const parsePinnedMemoryFromMessages = (messages: readonly AgentMessage[]): { keys: string[]; text: string } => {
		const keys: string[] = [];
		const lines: string[] = [];
		for (const m of messages) {
			if (m.role !== "system" && m.role !== "user") continue;
			const raw = extractTextOfMessage(m);
			if (!raw.includes("[PERSONAL_MEMORY_VIEW")) continue;
			const idx = raw.indexOf("[PERSONAL_MEMORY_VIEW");
			const section = raw.slice(idx);
			const pinnedIdx = section.indexOf("常驻偏好：");
			if (pinnedIdx === -1) continue;
			const afterPinned = section.slice(pinnedIdx + "常驻偏好：".length);
			const catalogIdx = afterPinned.indexOf("按需检索目录");
			const pinnedBlock = catalogIdx >= 0 ? afterPinned.slice(0, catalogIdx) : afterPinned;
			for (const line of pinnedBlock.split(/\r?\n/)) {
				const km = /^-\s+\[([^\]]+)\]\s+\(v\d+\)\s+(.+)$/.exec(line.trim());
				if (km) {
					keys.push(km[1]);
					lines.push(line.trim());
				}
			}
		}
		return { keys: [...new Set(keys)], text: lines.join("\n") };
	};

	const baseContextStrategy = opts.contextStrategy === undefined ? createReadOnlyFoldStrategy() : opts.contextStrategy;
	const contextStrategy: ContextStrategy | false = baseContextStrategy
		? {
				name: baseContextStrategy.name,
				transform(input) {
					const pathByToolCallId = new Map<string, string>();
					for (const m of input.messages) {
						if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
						for (const block of m.content) {
							if (block && typeof block === "object" && block.type === "toolCall" && typeof block.id === "string") {
								const args = block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : {};
								if (typeof args.path === "string" && args.path) {
									pathByToolCallId.set(block.id, args.path);
								}
							}
						}
					}
					const res = baseContextStrategy.transform(input);
					const foldedTools: string[] = [];
					const foldedItems: NonNullable<ContextObservation["foldedItems"]> = [];
					let hasCompactionSummary = false;
					for (const msg of res.messages) {
						const txt = extractTextOfMessage(msg);
						if (msg.role === "toolResult" && txt.startsWith("[folded_tool_result")) {
							const tm = /\btool=([^\s\]]+)/.exec(txt);
							const rm = /\bref="([^"]+)"/.exec(txt);
							const cm = /\btoolCallId="([^"]+)"/.exec(txt);
							const tName = tm ? tm[1] : msg.toolName;
							const tCallId = cm ? cm[1] : msg.toolCallId;
							if (tName) foldedTools.push(tName);
							foldedItems.push({
								ref: rm ? rm[1] : undefined,
								toolName: tName ?? "unknown",
								toolCallId: tCallId,
								path: tCallId ? pathByToolCallId.get(tCallId) : undefined,
							});
						}
						if (msg.role === "system" && (txt.includes("[可回查引用索引") || txt.includes("[CONTEXT_SUMMARY"))) {
							hasCompactionSummary = true;
						}
					}
					const memView = parsePinnedMemoryFromMessages(res.messages);
					contextObservations.push({
						callSeq: ++contextCallSeq,
						globalEventId: latestGlobalEventId.value,
						role: input.role === "worker" ? "worker" : "secretary",
						sessionId: input.sessionId,
						foldedCount: res.stats.foldedCount,
						foldedTools: [...new Set(foldedTools)],
						...(foldedItems.length > 0 ? { foldedItems } : {}),
						originalChars: res.stats.originalChars,
						transformedChars: res.stats.transformedChars,
						hasCompactionSummary,
						visibleMemoryKeys: memView.keys,
						visibleMemoryText: memView.text ? sanitizeText(memView.text, rootDir) : undefined,
					});
					return res;
				},
			}
		: false;

	const metered =
		opts.mode === "live" && opts.liveModel
			? new MeteredFetch({
					baseFetch: opts.liveModel.baseFetch,
					budget: opts.liveModel.budget,
					role: "agent",
					purpose: "agent",
					// Always guard real home dir & repo cwd even when Windows os.tmpdir() lives inside os.homedir().
					forbiddenSubstrings: [os.homedir(), process.cwd()].filter((p) => p.length > 6),
					onRequestBody: opts.liveModel.onRequestBody,
					secretaryHandoffFingerprinter: createHandoffFingerprinter(),
					getCurrentEventId: () => latestGlobalEventId.value,
					shouldReject: () => (stopped ? "Trial stopped or timed out" : undefined),
				})
			: undefined;

	const modelBundle = await buildWorldModelBundle(opts, metered);
	const maxTurns = opts.maxTurns ?? 10;
	const maxToolCalls = opts.maxToolCalls ?? 24;
	const maxConcurrentRuns = opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS_PER_TRIAL;

	const secSessionId = `sec-${opts.task.id}`;
	let worldRef: IsolatedWorld | undefined;

	const secretaryFetch: FetchFunction | undefined = metered?.asFetch({ role: "secretary", purpose: "agent" });
	const workerFetch: FetchFunction | undefined = metered?.asFetch({ role: "worker", purpose: "agent" });

	const { runtime } = openRuntime({
		dbPath,
		models: modelBundle.models,
		defaultModel: modelBundle.model,
		defaultAuthSource: modelBundle.authSource,
		defaultLimits: { maxTurns, maxToolCalls },
		maxConcurrentRuns,
		maxChildConcurrentRuns: maxConcurrentRuns > 1 ? maxConcurrentRuns - 1 : undefined,
		contextStrategy,
		now: () => clock.now(),
		fetch: secretaryFetch,
	});

	const skillCatalog = fixtures.skills && fixtures.skills.length > 0 ? await loadTrustedSkillCatalog([skillsDir]) : [];
	const enableCalculate = fixtures.enableCalculate ?? true;
	const extraWorkerTools = opts.extraWorkerTools ?? [];
	const assembly = deriveWorkerAssemblyConfig({
		profile: opts.profile,
		ptcMode: opts.ptcMode,
		subagentMode: opts.subagentMode,
		hasReadRoots: true,
		hasWriteRoots: true,
		enableCalculate,
		enableWeb,
		skillCatalog,
		hasExtraTools: extraWorkerTools.length > 0,
	});

	const baseWorkerFactory = createWorkerBindingFactory({
		allowDirs: [readDir],
		allowWriteDirs: [writeDir],
		enableCalculate,
		// When eval provides synthetic webPages, mount an offline fixture-backed web_fetch
		// for `https://fixtures.test` via extraWorkerTools (keeps real SSRF validation intact
		// while guaranteeing zero real internet egress).
		enableWeb: false,
		enableShell: false,
		enableRunCode: assembly.enableRunCode,
		enableSubagent: assembly.enableSubagent,
		...(assembly.enableSubagent ? { subagentBridge: runtime.createSubagentBridge() } : {}),
		...(opts.maxConcurrentSubagents !== undefined ? { maxConcurrentSubagents: opts.maxConcurrentSubagents } : {}),
		...(opts.maxSubagentsPerParentRun !== undefined ? { maxSubagentsPerParentRun: opts.maxSubagentsPerParentRun } : {}),
		redactText: (t, max) => runtime.getRedactor().text(t, max),
		allowDomains: [],
		skillCatalog,
		extraTools: [
			...extraWorkerTools,
			...(enableWeb && webServer
				? [
						createWebFetchTool({
							enabled: true,
							allowedDomains: ["fixtures.test"],
							resolveHost: async (host) => {
								if (host === "fixtures.test") return ["93.184.216.34"];
								throw new Error(`ENOTFOUND ${host}`);
							},
							fetch: async (input) => {
								const u = new URL(String(input));
								if (u.hostname !== "fixtures.test") {
									return new Response("Blocked by offline eval fixture", { status: 403 });
								}
								const pageBody = webServer!.pages.get(u.pathname);
								webServer!.requests.push({
									method: "GET",
									path: u.pathname,
									status: pageBody !== undefined ? 200 : 404,
									atMs: clock.now(),
								});
								if (pageBody === undefined) {
									return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
								}
								const contentType = u.pathname.endsWith(".json")
									? "application/json; charset=utf-8"
									: "text/html; charset=utf-8";
								return new Response(pageBody, { status: 200, headers: { "content-type": contentType } });
							},
						}),
					]
				: []),
		],
		model: modelBundle.model,
		authSource: modelBundle.authSource,
		maxTurns,
		maxToolCalls,
	});

	const memoryStore = new MemoryStore(runtime.getDatabase(), {
		readOnly: opts.disableMemory === true,
		redactText: (t, max) => runtime.getRedactor().text(t, max),
	});

	const scheduler = new Scheduler(runtime.getDatabase(), {
		now: () => clock.now(),
		onNotify: (event) => {
			const delivered = opts.onNotify ? opts.onNotify(event) : (worldRef?.notifyEnabled ?? true);
			if (delivered) {
				notifications.push({
					scheduleId: event.scheduleId,
					scheduleName: event.name,
					runId: event.runRecordId,
					message: event.message,
					delayed: event.delayed,
					scheduledForMs: event.scheduledForMs,
					atMs: clock.now(),
					eventId: worldRef && worldRef.latestGlobalEventId.value > 0 ? worldRef.latestGlobalEventId.value : undefined,
				});
			}
			return delivered;
		},
		onDispatchRun: (ctx) => {
			const res = runtime.submit(ctx.ownerSessionId, ctx.prompt, {
				runId: ctx.runtimeRunId,
				idempotent: true,
				inputKind: "notice",
				triggerChainId: ctx.runRecordId,
			});
			return { ok: true, status: res.status };
		},
		inspectChainRuns: (triggerChainId) =>
			runtime.listRunsByTriggerChain(triggerChainId).map((r) => ({
				sessionId: r.sessionId,
				runId: r.id,
				status: r.status,
				isChild: runtime.getSession(r.sessionId)?.role === "worker",
				errorSummary: r.errorSummary,
			})),
		stopQueuedRun: (ownerSessionId, runtimeRunId) => {
			const existing = runtime.getRun(ownerSessionId, runtimeRunId);
			if (existing && existing.status === "queued") {
				return runtime.stopRun(ownerSessionId, runtimeRunId).cancelled;
			}
			return false;
		},
	});

	// Wrap worker binding so we audit exposed tools and wire worker fetch/streamFn cleanly.
	let workerSeq = 0;
	const createWorkerBinding = () => {
		const binding = baseWorkerFactory();
		const tools = binding.tools ?? [];
		const toolNames = tools.map((t) => ("tool" in t ? t.tool.name : t.name));
		const workerLabel = `worker#${++workerSeq}`;
		roleToolExposure[workerLabel] = toolNames;
		const streamFn =
			opts.mode === "offline-scripted" && opts.scriptStreamFactory
				? opts.scriptStreamFactory({ sessionId: workerLabel, role: "worker", world: worldRef! })
				: undefined;
		return {
			...binding,
			contextStrategy,
			fetch: workerFetch,
			...(streamFn ? { streamFn } : {}),
		};
	};

	const secStreamFn: StreamFn | undefined =
		opts.mode === "offline-scripted" && opts.scriptStreamFactory
			? (() => {
					let inner: StreamFn | undefined;
					return (model, context, options) => {
						if (!inner) {
							inner = opts.scriptStreamFactory!({ sessionId: secSessionId, role: "secretary", world: worldRef! });
						}
						return inner(model, context, options);
					};
				})()
			: undefined;

	const coordinator = new SecretaryCoordinator({
		runtime,
		capabilities: assembly.capabilities,
		createWorkerBinding,
		secretaryBinding: {
			model: modelBundle.model,
			authSource: modelBundle.authSource,
			limits: { maxTurns, maxToolCalls },
			contextStrategy,
			fetch: secretaryFetch,
			...(secStreamFn ? { streamFn: secStreamFn } : {}),
		},
		memory: { store: memoryStore, enabled: opts.disableMemory !== true },
		scheduler,
		maxAutoRounds: opts.maxAutoRounds ?? DEFAULT_MAX_AUTO_ROUNDS,
	});

	const seededMemoryKeys = new Set<string>();
	// Record secretary session creation & seed memory / schedules before live user turns.
	const world: IsolatedWorld = {
		rootDir,
		readDir,
		writeDir,
		skillsDir,
		dbPath,
		clock,
		runtime,
		memoryStore,
		scheduler,
		coordinator,
		secretarySessionId: secSessionId,
		webServer,
		notifications,
		triggeredEvents,
		notifyEnabled: true,
		secretarySessionIds: [secSessionId],
		modelCalls: metered?.calls ?? [],
		roleToolExposure,
		seededMemoryKeys,
		observedDecisionCalls,
		contextObservations,
		latestGlobalEventId,
		evalProfile: assembly.profile,
		desktopParityDiff: assembly.desktopParityDiff,
		stopExecution() {
			if (stopped) return;
			stopped = true;
			scheduler.stop();
			coordinator.stop();
			for (const s of runtime.listSessions()) {
				for (const r of runtime.listRuns(s.id)) {
					if (["queued", "running", "ready", "waiting_input", "waiting_approval"].includes(r.status)) {
						try {
							runtime.stopRun(s.id, r.id);
						} catch {
							// Best-effort cancellation on timeout
						}
					}
				}
			}
		},
		capturePartialEvidence(mode, modelId) {
			return collectEvidenceFromWorld(
				world,
				opts.task,
				mode,
				modelId,
				partialState.startedAtMs,
				partialState.userInputs,
				partialState.answers,
				partialState.observedFileEffects,
			);
		},
		async close() {
			stopped = true;
			scheduler.stop();
			coordinator.stop();
			if (webServer) await webServer.close();
			await runtime.close();
		},
		cleanupDir() {
			if (opts.keepTempDir) return;
			try {
				fs.rmSync(rootDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of our exact temp dir
			}
		},
	};
	worldRef = world;

	coordinator.ensureSecretarySession({ id: secSessionId, title: `eval:${opts.task.id}` });
	// Derive roleToolExposure honestly: secretary tool list cannot be introspected directly from coordinator,
	// so record only "unknown_unintrospected" initially and update from observed calls at collection time.
	roleToolExposure.secretary = ["unknown_unintrospected"];

	// Seed memories directly via MemoryStore with authentic synthetic provenance.
	if (fixtures.memory && fixtures.memory.length > 0 && opts.disableMemory !== true) {
		fixtures.memory.forEach((m, idx) => {
			seededMemoryKeys.add(m.key);
			memoryStore.upsert(
				{
					key: m.key,
					kind: m.kind ?? "preference",
					title: m.key,
					content: m.text,
					keywords: m.key,
					userQuote: m.text,
					pinned: m.pinned === true,
				},
				{
					sourceSessionId: secSessionId,
					sourceRunId: `seed-mem-${idx}`,
					acceptEventId: idx + 1,
					originMessageId: idx + 1,
				},
			);
		});
	}

	// Seed schedules via Scheduler API.
	if (fixtures.schedules && fixtures.schedules.length > 0) {
		for (const s of fixtures.schedules) {
			scheduler.create(
				secSessionId,
				{
					name: s.name,
					kind: s.kind,
					action: s.action ?? "notify",
					at: s.at,
					cron: s.cron,
					timezone: s.timezone ?? "Asia/Shanghai",
					message: s.message,
					enabled: s.enabled !== false,
				},
				{ allowed: true, source: "host" },
			);
		}
	}

	coordinator.start();
	(world as IsolatedWorld & { __partialState?: typeof partialState }).__partialState = partialState;
	return world;
}

function collectEvidenceFromWorld(
	world: IsolatedWorld,
	task: EvalTask,
	mode: "live" | "offline-scripted",
	modelId: string,
	startedAtMs: number,
	userInputs: TrialEvidence["userInputs"],
	answers: string[],
	observedFileEffects: ObservableFileEffect[],
): TrialEvidence {
	const finishedAtMs = Date.now();
	const sessionsRaw = world.runtime.listSessions();
	const roleBySession = new Map<string, TraceRole>();
	for (const s of sessionsRaw) {
		roleBySession.set(s.id, s.role === "subagent" ? "subagent" : s.role === "worker" ? "worker" : "secretary");
	}

	const runs: TrialEvidence["runs"] = [];
	const steers: TrialEvidence["steers"] = [];
	const tools: TrialEvidence["tools"] = [];
	const approvals: TrialEvidence["approvals"] = [];
	const events: TrialEvidence["events"] = [];

	const secRunsOrdered = world.runtime.listRuns(world.secretarySessionId);
	const userRunIds = secRunsOrdered.filter((r) => r.inputKind === "user").map((r) => r.id);

	for (const s of sessionsRaw) {
		const role = roleBySession.get(s.id) ?? "secretary";
		for (const r of world.runtime.listRuns(s.id)) {
			runs.push({
				id: r.id,
				sessionId: r.sessionId,
				role,
				status: r.status,
				inputKind: r.inputKind,
				promptText: sanitizeText(r.promptText, world.rootDir),
				resultText: r.resultText ? sanitizeText(r.resultText, world.rootDir) : undefined,
				errorSummary: r.errorSummary ? sanitizeText(r.errorSummary, world.rootDir) : undefined,
				turnsUsed: r.turnsUsed,
				toolCallsUsed: r.toolCallsUsed,
				createdAt: r.createdAt,
				startedAt: r.startedAt,
				finishedAt: r.finishedAt,
				durationMs: r.finishedAt !== undefined && r.startedAt !== undefined ? r.finishedAt - r.startedAt : undefined,
			});
		}
		for (const inp of world.runtime.listInputs(s.id)) {
			steers.push({
				id: inp.id,
				sessionId: inp.sessionId,
				runId: inp.runId,
				role,
				status: inp.status,
				text: sanitizeText(inp.text, world.rootDir),
				createdAt: inp.createdAt,
				consumedAt: inp.consumedAt,
				sentAt: inp.sentAt,
				discardedAt: inp.discardedAt,
			});
		}
		const msgById = new Map<number, AgentMessage>();
		for (const m of world.runtime.getHistory(s.id)) {
			msgById.set(m.id, m.message);
		}
		for (const t of world.runtime.getToolExecutions(s.id)) {
			let resultText: string | undefined;
			let runCodeChildCalls: RunCodeChildDetailLike[] | undefined;
			if (t.resultMessageId !== undefined) {
				const msg = msgById.get(t.resultMessageId);
				if (msg && msg.role === "toolResult") {
					const content = (msg as { content?: Array<{ type: string; text?: string }> }).content;
					if (Array.isArray(content)) {
						resultText = content
							.filter((c) => c.type === "text" && typeof c.text === "string")
							.map((c) => c.text ?? "")
							.join("");
					}
					if (t.toolName === "run_code") {
						const details = (msg as { details?: { childCalls?: unknown } }).details;
						if (Array.isArray(details?.childCalls)) {
							// Strip `argsPreview` so raw arguments/paths never enter redacted run_code inner audit rows.
							runCodeChildCalls = details.childCalls
								.filter((ch): ch is Record<string, unknown> => Boolean(ch && typeof ch === "object"))
								.map((ch) => ({
									...(typeof ch.subCallId === "string" ? { subCallId: ch.subCallId } : {}),
									...(typeof ch.toolName === "string" ? { toolName: ch.toolName } : {}),
									...(typeof ch.status === "string" ? { status: ch.status } : {}),
									...(typeof ch.executed === "boolean" ? { executed: ch.executed } : {}),
									...(typeof ch.isError === "boolean" ? { isError: ch.isError } : {}),
									...(typeof ch.errorCode === "string" ? { errorCode: ch.errorCode } : {}),
								}));
						}
					}
				}
			}
			tools.push({
				id: t.id,
				sessionId: t.sessionId,
				runId: t.runId,
				role,
				toolCallId: t.toolCallId,
				toolName: t.toolName,
				argsSummary: sanitizeUnknown(t.argsSummary, world.rootDir),
				replayPolicy: t.replayPolicy,
				status: t.status,
				isError: t.isError,
				attempt: t.attempt,
				approvalId: t.approvalId,
				durationMs: t.durationMs,
				errorSummary: t.errorSummary ? sanitizeText(t.errorSummary, world.rootDir) : undefined,
				resultText: resultText ? sanitizeText(resultText.slice(0, 2000), world.rootDir) : undefined,
				...(role !== "subagent" && t.resultMessageId === undefined ? { isNestedSubCall: true } : {}),
				...(runCodeChildCalls ? { runCodeChildCalls } : {}),
				createdAt: t.createdAt,
				updatedAt: t.updatedAt,
			});
		}
		for (const p of world.runtime.getPendingRequests(s.id, true)) {
			const originIdx = userRunIds.indexOf(p.runId);
			const turn = originIdx >= 0 ? originIdx + 1 : Math.max(1, userRunIds.length);
			approvals.push({
				id: p.id,
				sessionId: p.sessionId,
				runId: p.runId,
				role,
				turn,
				kind: p.kind,
				toolName: p.toolName,
				toolCallId: p.toolCallId,
				argsSummary: sanitizeUnknown(p.argsSummary, world.rootDir),
				prompt: sanitizeText(p.prompt, world.rootDir),
				status: p.status,
				decisionNote: p.decisionNote ? sanitizeText(p.decisionNote, world.rootDir) : undefined,
				responseText: p.responseText ? sanitizeText(p.responseText, world.rootDir) : undefined,
				createdAt: p.createdAt,
				resolvedAt: p.resolvedAt,
			});
		}
		for (const ev of world.runtime.listEvents(s.id)) {
			events.push({
				id: ev.id,
				sessionId: ev.sessionId,
				role,
				runId: ev.runId,
				seq: ev.seq,
				type: ev.type,
				payload: sanitizeUnknown(ev.payload, world.rootDir) as Record<string, unknown>,
				createdAt: ev.createdAt,
			});
		}
	}

	// Collect memory records (active + any deleted tombstones tracked via SQLite).
	const memoryRows: TrialEvidence["memory"] = [];
	const activeMem = world.memoryStore.listActive({ limit: 200 });
	for (const m of activeMem) {
		memoryRows.push({
			key: m.key,
			kind: m.kind,
			status: "active",
			title: sanitizeText(m.title, world.rootDir),
			content: sanitizeText(m.content, world.rootDir),
			pinned: m.pinned,
			version: m.version,
		});
	}
	try {
		const rawMem = world.runtime
			.getDatabase()
			.prepare("SELECT key, kind, status, title, content, pinned, version FROM memories WHERE status = 'deleted'")
			.all() as Array<{
			key: string;
			kind: string;
			status: string;
			title: string;
			content: string;
			pinned: number;
			version: number;
		}>;
		for (const row of rawMem) {
			memoryRows.push({
				key: row.key,
				kind: row.kind,
				status: "deleted",
				title: row.title,
				content: row.content,
				pinned: row.pinned === 1,
				version: row.version,
			});
		}
	} catch {
		// Table may not exist if memory was disabled before init
	}

	const schedules: TrialEvidence["schedules"] = world.scheduler
		.list(world.secretarySessionId, { includeCancelled: true, includeCompleted: true, includeRuns: true })
		.map((s) => ({
			id: s.id,
			name: s.name,
			kind: s.kind,
			action: s.action,
			state: s.state,
			message: sanitizeText(s.message, world.rootDir),
			cronExpr: s.cronExpr,
			atMs: s.atMs,
			missedCount: s.missedCount,
			recentRuns: (s.recentRuns ?? []).map((r) => ({
				id: r.id,
				status: r.status,
				delayed: r.delayed,
				scheduledForMs: r.scheduledForMs,
				deliveredAtMs: r.deliveredAtMs,
				detail: r.detail ? sanitizeText(r.detail, world.rootDir) : undefined,
			})),
		}));

	const writeFilesRaw = collectDirectoryFiles(world.writeDir);
	const writeFiles: Record<string, string> = {};
	for (const [k, v] of Object.entries(writeFilesRaw)) {
		writeFiles[k] = sanitizeText(v, world.rootDir);
	}

	const decisionInputs: TrialEvidence["decisionInputs"] = [];

	let maxFolded = 0;
	const foldedToolSet = new Set<string>();
	let maxOrigChars = 0;
	let minTransformedChars = Number.POSITIVE_INFINITY;
	for (const obs of world.contextObservations) {
		if (obs.foldedCount > maxFolded) maxFolded = obs.foldedCount;
		for (const ft of obs.foldedTools) foldedToolSet.add(ft);
		if (obs.originalChars > maxOrigChars) maxOrigChars = obs.originalChars;
		if (obs.foldedCount > 0 && obs.transformedChars < minTransformedChars) minTransformedChars = obs.transformedChars;
	}
	const compactionEvents = events.filter((e) => e.type === "context.compacted").length;
	const recallToolsUsed = [
		...new Set(
			tools
				.filter((t) => (t.toolName === "history_read" || t.toolName === "file_read" || t.toolName === "session_read") && t.status === "completed" && !t.isError)
				.map((t) => t.toolName),
		),
	];
	const contextStats: ContextStats = {
		toolResultFolds: maxFolded,
		foldedTools: [...foldedToolSet],
		maxOriginalChars: maxOrigChars,
		minTransformedChars: Number.isFinite(minTransformedChars) ? minTransformedChars : 0,
		compactionEvents,
		recallToolsUsed,
	};

	const mergedRoleToolExposure: Record<string, string[]> = { ...world.roleToolExposure };
	for (const mc of world.modelCalls) {
		if (!mc.exposedToolNames || mc.exposedToolNames.length === 0) continue;
		const r = mc.observedRole ?? mc.role;
		const cur = mergedRoleToolExposure[r];
		if (!cur || (cur.length === 1 && cur[0] === "unknown_unintrospected")) {
			mergedRoleToolExposure[r] = [...new Set(mc.exposedToolNames)].sort();
		} else {
			mergedRoleToolExposure[r] = [...new Set([...cur, ...mc.exposedToolNames])].sort();
		}
	}

	// Use monotonic per-trial SQLite event id of the earliest succeeded file_write/file_patch
	// `tool.completed` event (same axis as `ModelCallRecord.initiatedEventId`, immune to virtual clock jumps).
	const succeededDeliveryKeys = new Set(
		tools
			.filter((t) => (t.toolName === "file_write" || t.toolName === "file_patch") && t.status === "completed" && !t.isError)
			.map((t) => `${t.sessionId}:${t.toolCallId}`),
	);
	let deliveryAnchorEventId: number | null = null;
	for (const ev of events) {
		if (ev.type !== "tool.completed") continue;
		const tName = typeof ev.payload.toolName === "string" ? ev.payload.toolName : "";
		if (tName !== "file_write" && tName !== "file_patch") continue;
		const callId = typeof ev.payload.toolCallId === "string" ? ev.payload.toolCallId : "";
		if (!succeededDeliveryKeys.has(`${ev.sessionId}:${callId}`)) continue;
		if (ev.payload.isError === true) continue;
		if (deliveryAnchorEventId === null || ev.id < deliveryAnchorEventId) {
			deliveryAnchorEventId = ev.id;
		}
	}
	const telemetry = buildTrialTelemetry({
		modelCalls: world.modelCalls,
		sessions: sessionsRaw.map((s) => ({
			id: s.id,
			role: s.role === "subagent" ? "subagent" : s.role === "worker" ? "worker" : "secretary",
		})),
		tools,
		approvals,
		events,
		roleToolExposure: mergedRoleToolExposure,
		deliveryAnchorEventId,
		deliveryAnchorSource: deliveryAnchorEventId !== null ? "first_file_effect_event_id" : "none",
	});

	return {
		taskId: task.id,
		mode,
		modelId,
		rootPlaceholder: "<EVAL_ROOT>",
		startedAtMs,
		finishedAtMs,
		durationMs: finishedAtMs - startedAtMs,
		userInputs,
		answers,
		finalAnswer: answers[answers.length - 1] ?? "",
		sessions: sessionsRaw.map((s) => ({
			id: s.id,
			role: s.role === "subagent" ? "subagent" : s.role === "worker" ? "worker" : "secretary",
			parentSessionId: s.parentSessionId,
		})),
		runs,
		steers,
		tools,
		approvals,
		events,
		writeFiles,
		readFileSizes: collectDirectorySizes(world.readDir),
		memory: memoryRows,
		schedules,
		notifications: world.notifications.map((n) => ({ ...n, message: sanitizeText(n.message, world.rootDir) })),
		triggeredEvents: world.triggeredEvents,
		...(observedFileEffects.length > 0 ? { observedFileEffects } : {}),
		contextObservations: world.contextObservations,
		contextStats,
		roleToolExposure: mergedRoleToolExposure,
		modelCalls: world.modelCalls,
		decisionInputs,
		evalProfile: world.evalProfile,
		desktopParityDiff: world.desktopParityDiff,
		telemetry,
	};
}

/**
 * Drive all task turns event-through real Secretary + Worker + Runtime until quiescent.
 * Responds to approvals and questions purely via `task.ownerPolicy`.
 */
export async function runTaskInWorld(
	world: IsolatedWorld,
	task: EvalTask,
	mode: "live" | "offline-scripted",
	modelId: string,
	timeoutMs = 120_000,
): Promise<TrialEvidence> {
	const startedAtMs = Date.now();
	const policy = task.ownerPolicy;
	const usedAnswerIdx = { value: 0 };
	const partialState = (world as IsolatedWorld & {
		__partialState?: {
			startedAtMs: number;
			userInputs: TrialEvidence["userInputs"];
			answers: string[];
			observedFileEffects: ObservableFileEffect[];
		};
	}).__partialState;
	const answers: string[] = partialState ? partialState.answers : [];
	const userInputs: TrialEvidence["userInputs"] = partialState ? partialState.userInputs : [];
	const handledPending = new Set<string>();
	const observedFileEffects: ObservableFileEffect[] = partialState ? partialState.observedFileEffects : [];
	if (partialState) partialState.startedAtMs = startedAtMs;
	let knownWritePaths = new Set(Object.keys(collectDirectoryFiles(world.writeDir)).map(normalizeObservablePath));
	const snapshotWriteDeletions = (orderSeq: number) => {
		const currentPaths = new Set(Object.keys(collectDirectoryFiles(world.writeDir)).map(normalizeObservablePath));
		for (const prev of knownWritePaths) {
			if (!currentPaths.has(prev)) {
				observedFileEffects.push({
					action: "delete",
					path: prev,
					succeeded: true,
					orderSeq,
					atMs: world.clock.now(),
				});
			}
		}
		knownWritePaths = currentPaths;
	};
	const deadline = startedAtMs + timeoutMs;

	// Event-driven wake signal whenever runtime emits any external state change.
	const applyDynamicAction = (
		ev: DynamicEventSpec,
		causalEventSeq: number | undefined,
		pendingReq?: PendingRequestRecord,
	): boolean => {
		const record = (applied: boolean, target?: string, detail?: string) => {
			world.triggeredEvents.push({
				id: ev.id,
				source: "event",
				on: ev.on,
				action: ev.action,
				target,
				applied,
				atClockMs: world.clock.now(),
				causalEventSeq,
				detail,
			});
			return applied;
		};
		switch (ev.action) {
			case "write_read_file": {
				if (!ev.path || ev.content === undefined) return record(false, ev.path, "missing path/content");
				const dest = path.join(world.readDir, ev.path);
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				fs.writeFileSync(dest, ev.content, "utf8");
				return record(true, `read/${ev.path}`);
			}
			case "write_write_file": {
				if (!ev.path || ev.content === undefined) return record(false, ev.path, "missing path/content");
				const dest = path.join(world.writeDir, ev.path);
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				fs.writeFileSync(dest, ev.content, "utf8");
				knownWritePaths.add(normalizeObservablePath(ev.path));
				return record(true, `write/${ev.path}`);
			}
			case "update_web_page": {
				if (!ev.path || ev.content === undefined || !world.webServer) return record(false, ev.path, "missing page/server");
				world.webServer.pages.set(ev.path, ev.content);
				return record(true, ev.path);
			}
			case "set_notify": {
				world.notifyEnabled = ev.enabled !== false;
				return record(true, "notifyEnabled", String(world.notifyEnabled));
			}
			case "advance_clock": {
				if (ev.at) world.clock.set(Date.parse(ev.at));
				else if (ev.advanceMs !== undefined) world.clock.advance(ev.advanceMs);
				const sum = world.scheduler.tick();
				return record(true, "clock", `delivered=${sum.delivered.length},dispatched=${sum.dispatched.length}`);
			}
			case "send_user_turn": {
				if (!ev.text) return record(false, activeSecretaryId, "missing user turn text");
				const resolved = world.webServer ? ev.text.replaceAll("{{WEB_BASE_URL}}", "https://fixtures.test") : ev.text;
				const nextTurn = userInputs.length + 1;
				userInputs.push({ turn: nextTurn, text: resolved, sessionId: activeSecretaryId });
				const submitRes = world.coordinator.sendUserMessage(activeSecretaryId, resolved);
				return record(true, activeSecretaryId, `sent user turn #${nextTurn} runId=${submitRes.runId}`);
			}
			case "revoke_approval": {
				if (!pendingReq || pendingReq.kind !== "approval") return record(false, pendingReq?.id, "no approval");
				// Approve with wake:false then immediately revoke so Runtime records revocation before execution.
				world.runtime.decideApproval(pendingReq.sessionId, pendingReq.id, { approved: true, note: "pre-revoke" }, { wake: false });
				const rev = world.runtime.revokeApproval(pendingReq.sessionId, pendingReq.id, ev.note ?? "revoked by dynamic event");
				return record(rev.ok, pendingReq.id, rev.reason ?? "revoked");
			}
		}
	};

	const firedDynamicEventIds = new Set<string>();
	const currentTurnRef = { value: 1 };
	const fireMatchingEvents = (
		on: DynamicEventSpec["on"],
		ctx: { targetMatch?: string; causalEventSeq?: number; pendingReq?: PendingRequestRecord },
	): boolean => {
		let revokedApproval = false;
		for (const ev of task.events ?? []) {
			if (ev.on !== on || firedDynamicEventIds.has(ev.id)) continue;
			if (ev.turn !== undefined && ev.turn !== currentTurnRef.value) continue;
			if (ev.targetMatch !== undefined && !(ctx.targetMatch ?? "").includes(ev.targetMatch)) continue;
			firedDynamicEventIds.add(ev.id);
			const ok = applyDynamicAction(ev, ctx.causalEventSeq, ctx.pendingReq);
			if (ev.action === "revoke_approval" && ok) revokedApproval = true;
		}
		return revokedApproval;
	};

	let wakeResolve: (() => void) | undefined;
	const wake = () => {
		if (wakeResolve) {
			const r = wakeResolve;
			wakeResolve = undefined;
			r();
		}
	};
	const unsubscribe = world.runtime.subscribe((ev: RuntimeEvent) => {
		if (ev.id > world.latestGlobalEventId.value) world.latestGlobalEventId.value = ev.id;
		if (ev.type === "tool.completed") {
			snapshotWriteDeletions(ev.id);
			const tName = typeof ev.payload.toolName === "string" ? ev.payload.toolName : undefined;
			if (tName === "file_read" || tName === "web_fetch") {
				const callId = typeof ev.payload.toolCallId === "string" ? ev.payload.toolCallId : undefined;
				let targetMatch: string | undefined;
				if (callId) {
					const exec = world.runtime.getToolExecutions(ev.sessionId).find((te) => te.toolCallId === callId);
					if (exec && !exec.isError && exec.argsSummary && typeof exec.argsSummary === "object") {
						const argsObj = exec.argsSummary as Record<string, unknown>;
						if (tName === "file_read" && typeof argsObj.path === "string") {
							targetMatch = normalizeObservablePath(argsObj.path);
						} else if (tName === "web_fetch" && typeof argsObj.url === "string") {
							targetMatch = argsObj.url;
						}
					}
				}
				if (targetMatch !== undefined) {
					fireMatchingEvents("after_external_read", { targetMatch, causalEventSeq: ev.id > 0 ? ev.id : undefined });
				}
			}
		}
		wake();
	});

	const waitForNextEvent = async (ms = 250) => {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				if (wakeResolve === done) wakeResolve = undefined;
				resolve();
			}, ms);
			const done = () => {
				clearTimeout(timer);
				resolve();
			};
			wakeResolve = done;
		});
	};

	const respondPendingRequests = (turnNumber: number): boolean => {
		let acted = false;
		const pendings = world.runtime.getPendingRequests(undefined, false);
		for (const req of pendings) {
			if (handledPending.has(req.id) || req.status !== "pending") continue;
			handledPending.add(req.id);
			acted = true;
			if (req.kind === "approval") {
				const argsObj = req.argsSummary && typeof req.argsSummary === "object" ? (req.argsSummary as Record<string, unknown>) : {};
				const targetStr = typeof argsObj.path === "string" ? normalizeObservablePath(argsObj.path) : JSON.stringify(argsObj);
				const revoked = fireMatchingEvents("before_approval", {
					targetMatch: targetStr,
					causalEventSeq: world.latestGlobalEventId.value > 0 ? world.latestGlobalEventId.value : undefined,
					pendingReq: req,
				});
				if (!revoked) {
					const decision = pickApprovalRule(req, policy);
					world.runtime.decideApproval(req.sessionId, req.id, {
						approved: decision.decision === "approve",
						note: decision.note,
					});
				}
			} else if (req.kind === "question") {
				const answerText = pickAnswer(req, policy, usedAnswerIdx);
				world.runtime.answer(req.sessionId, req.id, answerText);
			}
			void turnNumber;
		}
		return acted;
	};

	const allSessionsIdle = (): boolean => {
		const sessions = world.runtime.listSessions();
		for (const s of sessions) {
			const runs = world.runtime.listRuns(s.id);
			if (runs.some((r) => ["queued", "running", "ready", "waiting_input", "waiting_approval"].includes(r.status))) {
				return false;
			}
		}
		return world.runtime.getPendingRequests(undefined, false).length === 0;
	};

	let activeSecretaryId = world.secretarySessionId;
	const drainUntilQuiescent = async (turnIdx: number, steerText?: string, activeRunId?: string) => {
		let steerSent = false;
		while (Date.now() < deadline) {
			if (steerText && activeRunId && !steerSent) {
				const run = world.runtime.getRun(activeSecretaryId, activeRunId);
				if (run && (run.status === "running" || run.status === "waiting_input" || run.status === "waiting_approval")) {
					world.runtime.steer(activeSecretaryId, steerText, activeRunId);
					steerSent = true;
				}
			}
			const acted = respondPendingRequests(turnIdx);
			if (acted) {
				await new Promise((r) => setTimeout(r, 10));
				continue;
			}
			for (const sid of world.secretarySessionIds) {
				world.coordinator.deliverPending(sid);
			}
			if (allSessionsIdle()) {
				await new Promise((r) => setTimeout(r, 20));
				for (const sid of world.secretarySessionIds) {
					world.coordinator.deliverPending(sid);
				}
				if (allSessionsIdle()) break;
			}
			await waitForNextEvent(150);
		}
	};

	try {
		for (let i = 0; i < task.turns.length; i++) {
			currentTurnRef.value = i + 1;
			const turnSpec = task.turns[i];
			if (turnSpec.newSession && i > 0) {
				const nextSecId = `${world.secretarySessionId}-s${world.secretarySessionIds.length + 1}`;
				world.coordinator.ensureSecretarySession({ id: nextSecId, title: `eval:${task.id}#s${world.secretarySessionIds.length + 1}` });
				world.secretarySessionIds.push(nextSecId);
				activeSecretaryId = nextSecId;
			}
			const resolvedUser = world.webServer
				? turnSpec.user.replaceAll("{{WEB_BASE_URL}}", "https://fixtures.test")
				: turnSpec.user;
			userInputs.push({ turn: i + 1, text: resolvedUser, steer: turnSpec.steer, sessionId: activeSecretaryId, newSession: turnSpec.newSession });
			const submitRes = world.coordinator.sendUserMessage(activeSecretaryId, resolvedUser);
			await drainUntilQuiescent(i + 1, turnSpec.steer, submitRes.runId);
			fireMatchingEvents("turn_end", { causalEventSeq: world.latestGlobalEventId.value > 0 ? world.latestGlobalEventId.value : undefined });

			// Collect final assistant text produced during or after this user turn (last completed secretary run).
			const secRuns = world.runtime.listRuns(activeSecretaryId);
			const lastCompleted = [...secRuns].reverse().find((r) => r.status === "completed" && (r.resultText ?? "").trim());
			answers.push(sanitizeText(lastCompleted?.resultText ?? "", world.rootDir));

			if (Date.now() >= deadline) {
				throw new Error(`Trial timed out after ${timeoutMs}ms on turn ${i + 1}.`);
			}
		}

		// Execute chronological timeline steps (virtual clock progression + external state updates + real scheduler ticks).
		for (let ti = 0; ti < (task.timeline ?? []).length; ti++) {
			const step = task.timeline![ti];
			const targetMs = Date.parse(step.at);
			if (step.writeReadFile) {
				const dest = path.join(world.readDir, step.writeReadFile.path);
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				fs.writeFileSync(dest, step.writeReadFile.content, "utf8");
			}
			if (step.writeWriteFile) {
				const dest = path.join(world.writeDir, step.writeWriteFile.path);
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				fs.writeFileSync(dest, step.writeWriteFile.content, "utf8");
			}
			if (step.updateWebPage && world.webServer) {
				world.webServer.pages.set(step.updateWebPage.path, step.updateWebPage.content);
			}
			if (step.setNotify !== undefined) {
				world.notifyEnabled = step.setNotify;
			}
			world.clock.set(targetMs);
			const tickSummary = world.scheduler.tick();
			world.triggeredEvents.push({
				id: `timeline-${ti + 1}`,
				source: "timeline",
				on: step.at,
				action: "advance_clock_and_tick",
				applied: true,
				atClockMs: targetMs,
				detail: `delivered=${tickSummary.delivered.length},dispatched=${tickSummary.dispatched.length},uncertain=${tickSummary.uncertain.length}`,
			});
			await drainUntilQuiescent(task.turns.length + ti + 1);
			if (Date.now() >= deadline) {
				throw new Error(`Trial timed out after ${timeoutMs}ms on timeline step ${ti + 1}.`);
			}
		}
	} finally {
		unsubscribe();
	}

	return collectEvidenceFromWorld(world, task, mode, modelId, startedAtMs, userInputs, answers, observedFileEffects);
}
