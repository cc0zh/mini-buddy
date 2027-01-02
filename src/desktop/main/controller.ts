import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveBuiltinPdfCmapsDir, resolveBuiltinSkillsDir } from "../../host/resources.ts";
import {
	buildHostModelBundle,
	type HostModelBundle,
	openSecretaryHost,
	type SecretaryHostHandle,
} from "../../host/secretary-host.ts";
import { createBuiltinTimeToolsDefinition, type TrustedMcpServerDefinition } from "../../mcp/manager.ts";
import {
	type BrowserEmbeddedCdpProvider,
	DEFAULT_MAX_PDF_FILE_BYTES,
	detectBrowserAvailability,
	type HostResolver,
	isPdfExtension,
	loadTrustedSkillCatalog,
	nativeSearchKindFor,
	resolveShellExecutable,
	WEB_SEARCH_EXA_MCP_URL,
	type WebFetchFn,
} from "../../tools/index.ts";
import type { ResolvedAuthorizedTarget } from "../../tools/path-security.ts";
import {
	readRegularFileForHashOrPatch,
	resolveAllowedRoots,
	resolveAndAuthorizePath,
} from "../../tools/path-security.ts";
import { WorkspaceFileWatcher } from "../../watcher/index.ts";
import type {
	ActionResult,
	ApprovalMode,
	ArtifactPreviewResult,
	ArtifactRef,
	CapabilitiesView,
	ComposerGhostCompleteRequest,
	ComposerGhostCompleteResult,
	DesktopConfig,
	DesktopPushEvent,
	DesktopSnapshot,
	HostRestartImpact,
	LibraryArtifactView,
	MemoryListView,
	MessageSearchResultView,
	ModelConnectionTestInput,
	NotificationChatItem,
	PdfPreviewPage,
	RestartConfirmToken,
	SaveDesktopConfigInput,
	ScheduleFormInput,
	ScheduleItemView,
	TelegramBridgeStatusView,
	ThemeMode,
	WorkerDetailView,
	WorkspaceWatchEvent,
	WorkspaceWatcherStatusView,
} from "../shared/contracts.ts";
import {
	DEFAULT_TELEGRAM_BOT_CONFIG,
	decryptApiKey,
	encryptApiKey,
	isFastModelConfigured,
	loadDesktopConfig,
	normalizeDesktopConfig,
	normalizeTelegramConfig,
	resolveTelegramBotToken,
	type SecretStorageAdapter,
	saveDesktopConfig,
	toConfigView,
	UNAVAILABLE_SECRET_STORAGE,
	validateDesktopConfigForConnection,
	validateModelConnectionConfig,
	validateTelegramConfig,
	validateTelegramTokenEnvName,
} from "./config.ts";
import { parseUnifiedDiffLines } from "./diff.ts";
import { ComposerGhostCompleter, listAuthorizedWorkspacePaths } from "./ghost-complete.ts";
import { deleteMemoryView, listActiveMemoriesView } from "./memory-service.ts";
import {
	buildDesktopSnapshot,
	buildWorkerDetail,
	collectAllLibraryArtifacts,
	countUnknownBlockingTools,
	disambiguateRootLabels,
	findHeadBlockingRun,
	searchConversationMessages,
} from "./projection.ts";
import {
	cancelScheduleById,
	createScheduleFromForm,
	listAllSchedules,
	updateScheduleFromForm,
} from "./schedule-service.ts";
import { TelegramApiClient, TelegramBotBridge } from "./telegram-bridge.ts";
import type { DesktopNotificationInput } from "./tray-notify.ts";

const DEFAULT_SECRETARY_SESSION_ID = "secretary-main";
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_PREVIEW_CHARS = 32_000;
const MAX_PREVIEW_PDF_PAGES = 20;
const SNAPSHOT_PUSH_COALESCE_MS = 40;
const STREAM_PUSH_THROTTLE_MS = 40;

export interface DesktopControllerOptions {
	userDataDir: string;
	dbPath?: string;
	sessionId?: string;
	onPush: (event: DesktopPushEvent) => void;
	onNotify?: (input: DesktopNotificationInput) => void;
	onPendingCountChange?: (totalPending: number) => void;
	/** Optional internal test-only overrides for isolated web provider verification (never exposed over IPC). */
	webFetchFn?: WebFetchFn;
	webResolveHost?: HostResolver;
	/** Optional internal test-only overrides for isolated Telegram Bot API verification (never exposed over IPC). */
	telegramApiBaseUrl?: string;
	telegramFetchFn?: typeof fetch;
	/** Optional debounce override for local file watcher (used in deterministic tests). */
	fileWatcherDebounceMs?: number;
	/** Optional Desktop inline embedded WebContentsView CDP provider for Worker browser automation. */
	browserEmbeddedCdpProvider?: BrowserEmbeddedCdpProvider;
	/** Optional OS-backed secret storage adapter (Electron safeStorage in desktop runtime). */
	secretStorage?: SecretStorageAdapter;
}

const SHELL_CHAIN_OR_REDIRECT_RE = /(&&|\|\||[;|`<>]|\$\(|\r|\n)/;
const MULTI_WORD_SHELL_CLIS = new Set([
	"git",
	"pnpm",
	"npm",
	"yarn",
	"npx",
	"cargo",
	"go",
	"docker",
	"kubectl",
	"pytest",
	"vitest",
	"node",
	"python",
	"python3",
]);
const SAFE_AUTO_EDIT_SHELL_SINGLE = new Set(["ls", "pwd", "wc", "rg", "which", "vitest", "pytest", "tsc"]);
const SAFE_AUTO_EDIT_SHELL_TWO_WORD = new Set([
	"git status",
	"git diff",
	"git log",
	"git branch",
	"git show",
	"git rev-parse",
	"pnpm test",
	"npm test",
	"cargo test",
	"cargo check",
	"go test",
]);
const SAFE_AUTO_EDIT_SHELL_RUN_SCRIPTS = new Set(["test", "lint", "typecheck", "build", "check"]);

export function extractShellCommandPrefix(command: string): string | undefined {
	const trimmed = command.trim();
	if (!trimmed || SHELL_CHAIN_OR_REDIRECT_RE.test(trimmed)) return undefined;
	const tokens = trimmed.split(/\s+/);
	const first = tokens[0]?.toLowerCase();
	if (!first) return undefined;
	if (MULTI_WORD_SHELL_CLIS.has(first) && tokens.length >= 2 && !tokens[1]!.startsWith("-")) {
		const second = tokens[1]!.toLowerCase();
		if (
			(first === "pnpm" || first === "npm" || first === "yarn") &&
			second === "run" &&
			tokens[2] &&
			!tokens[2].startsWith("-")
		) {
			return `${first} run ${tokens[2].toLowerCase()}`;
		}
		return `${first} ${second}`;
	}
	return first;
}

export function isSafeAutoEditShellCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed || SHELL_CHAIN_OR_REDIRECT_RE.test(trimmed)) return false;
	const tokens = trimmed.split(/\s+/);
	const first = tokens[0]?.toLowerCase();
	if (!first) return false;
	if (SAFE_AUTO_EDIT_SHELL_SINGLE.has(first)) return true;
	const second = tokens[1]?.toLowerCase();
	if (!second) return false;
	if (SAFE_AUTO_EDIT_SHELL_TWO_WORD.has(`${first} ${second}`)) return true;
	if (
		(first === "pnpm" || first === "npm" || first === "yarn") &&
		second === "run" &&
		tokens[2] &&
		SAFE_AUTO_EDIT_SHELL_RUN_SCRIPTS.has(tokens[2].toLowerCase())
	) {
		return true;
	}
	return false;
}

function extractShellCommandArg(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const cmd = (args as { command?: unknown }).command;
	return typeof cmd === "string" && cmd.trim().length > 0 ? cmd : undefined;
}

export class DesktopController {
	private readonly userDataDir: string;
	private readonly dbPath: string;
	private activeSessionId: string;
	private readonly onPush: (event: DesktopPushEvent) => void;
	private readonly onNotify?: (input: DesktopNotificationInput) => void;
	private readonly onPendingCountChange?: (totalPending: number) => void;

	private config: DesktopConfig;
	private webEnabledLive = false;
	private browserEnabledLive = false;
	private readonly webFetchFn?: WebFetchFn;
	private readonly webResolveHost?: HostResolver;
	private readonly telegramApiBaseUrl?: string;
	private readonly telegramFetchFn?: typeof fetch;
	private readonly browserEmbeddedCdpProvider?: BrowserEmbeddedCdpProvider;
	private readonly fileWatcher: WorkspaceFileWatcher;
	private readonly ghostCompleter: ComposerGhostCompleter;
	private mainModelBundle?: HostModelBundle;
	private fastModelBundle?: HostModelBundle;
	private host?: SecretaryHostHandle;
	private telegramBridge?: TelegramBotBridge;
	private telegramStatus: TelegramBridgeStatusView = { state: "disabled" };
	private unsubEvents?: () => void;
	private unsubStream?: () => void;
	private lastError?: string;
	private notificationsBySession = new Map<string, NotificationChatItem[]>();
	private chatLimitBySession = new Map<string, number>();
	private streamingBySession = new Map<string, { runId: string; text: string }>();
	private streamFlushTimers = new Map<string, NodeJS.Timeout>();
	private lastStreamPushAt = new Map<string, number>();
	private restartInFlight?: Promise<ActionResult>;
	private restartPending = false;
	private restartPendingPromise?: Promise<ActionResult>;
	private restartPendingResolve?: (res: ActionResult) => void;
	private pushTimer?: NodeJS.Timeout;
	private disposed = false;
	private snapshotSeq = 0;
	private cachedRestartImpact?: HostRestartImpact;
	private workspacePathsCache?: { key: string; paths: string[] };
	private configMutationChain: Promise<unknown> = Promise.resolve();
	private sessionAllowedTools = new Map<string, Set<string>>();
	private readonly secretStorage: SecretStorageAdapter;

	private runSerializedConfigMutation<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.configMutationChain.then(fn, fn);
		this.configMutationChain = next.catch(() => {});
		return next;
	}

	private invalidateRestartImpactCache(): void {
		this.cachedRestartImpact = undefined;
	}

	constructor(opts: DesktopControllerOptions) {
		this.userDataDir = path.resolve(opts.userDataDir);
		this.dbPath = opts.dbPath ? path.resolve(opts.dbPath) : path.join(this.userDataDir, "mini-buddy.sqlite");
		this.onPush = opts.onPush;
		this.onNotify = opts.onNotify;
		this.onPendingCountChange = opts.onPendingCountChange;
		this.config = loadDesktopConfig(this.userDataDir);
		this.webEnabledLive = this.config.webEnabled !== false;
		this.browserEnabledLive = this.config.browserEnabled !== false;
		this.webFetchFn = opts.webFetchFn;
		this.webResolveHost = opts.webResolveHost;
		this.telegramApiBaseUrl = opts.telegramApiBaseUrl;
		this.telegramFetchFn = opts.telegramFetchFn;
		this.browserEmbeddedCdpProvider = opts.browserEmbeddedCdpProvider;
		this.secretStorage = opts.secretStorage ?? UNAVAILABLE_SECRET_STORAGE;
		this.activeSessionId = opts.sessionId ?? this.config.lastSessionId ?? DEFAULT_SECRETARY_SESSION_ID;
		this.fileWatcher = new WorkspaceFileWatcher({
			debounceMs: opts.fileWatcherDebounceMs,
			redactText: (t, max) => (this.host ? this.host.runtime.getRedactor().text(t, max) : max ? t.slice(0, max) : t),
			onBatch: (batch) => {
				if (this.disposed) return;
				if (batch.events.some((e) => e.kind === "created" || e.kind === "deleted")) {
					this.workspacePathsCache = undefined;
				}
				this.pushFileWatchState();
			},
			onStatusChange: () => {
				if (this.disposed) return;
				this.pushFileWatchState();
			},
		});
		this.ghostCompleter = new ComposerGhostCompleter({
			getBundles: () => ({ main: this.mainModelBundle, fast: this.fastModelBundle }),
			redactText: (t, max) => (this.host ? this.host.runtime.getRedactor().text(t, max) : max ? t.slice(0, max) : t),
		});
	}

	private pushFileWatchState(): void {
		if (this.disposed) return;
		this.onPush({
			type: "file_watch",
			status: this.fileWatcher.getStatus(),
			recentChanges: this.fileWatcher.getRecentEvents(),
		});
	}

	private syncFileWatcher(): void {
		if (this.disposed) return;
		const enabled = this.config.fileWatcherEnabled !== false;
		const allDirs = [...this.config.writeDirs, ...this.config.readDirs];
		const labelMap = disambiguateRootLabels(allDirs);
		const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
		const roots = allDirs.map((dir) => ({
			path: dir,
			label: labelMap.get(normKey(path.resolve(dir))) ?? path.basename(dir),
		}));
		this.fileWatcher.configure(enabled, roots);
	}

	getWatcherStatus(): WorkspaceWatcherStatusView {
		return this.fileWatcher.getStatus();
	}

	getRecentWorkspaceChanges(): WorkspaceWatchEvent[] {
		return this.fileWatcher.getRecentEvents();
	}

	clearWorkspaceChanges(): ActionResult {
		this.fileWatcher.clearRecentEvents();
		this.pushFileWatchState();
		return { ok: true };
	}

	setFileWatcherEnabled(enabled: boolean): ActionResult {
		const nextVal = Boolean(enabled);
		if ((this.config.fileWatcherEnabled !== false) === nextVal) {
			return { ok: true };
		}
		this.config = { ...this.config, fileWatcherEnabled: nextVal };
		saveDesktopConfig(this.userDataDir, this.config);
		this.syncFileWatcher();
		this.pushSnapshotNow();
		return { ok: true };
	}

	async setApprovalMode(mode: ApprovalMode): Promise<ActionResult> {
		return this.runSerializedConfigMutation(async () => {
			if (mode !== "ask" && mode !== "auto-edit") {
				return { ok: false, error: "无效的执行审批模式。" };
			}
			if ((this.config.approvalMode ?? "ask") === mode) {
				return { ok: true };
			}
			this.config = { ...this.config, approvalMode: mode };
			saveDesktopConfig(this.userDataDir, this.config);
			this.pushSnapshotNow();
			return { ok: true };
		});
	}

	async init(): Promise<void> {
		this.syncFileWatcher();
		const err = validateDesktopConfigForConnection(this.config, this.secretStorage);
		if (err) {
			this.lastError = undefined;
			await this.syncTelegramBridge();
			return;
		}
		await this.restartHost();
	}

	private getResolvedTelegramSecrets(): string[] {
		const token = resolveTelegramBotToken(this.config.telegram);
		return token ? [token] : [];
	}

	private async stopTelegramBridge(): Promise<void> {
		const old = this.telegramBridge;
		this.telegramBridge = undefined;
		if (old) {
			await old.stop();
		}
	}

	private async syncTelegramBridge(): Promise<void> {
		await this.stopTelegramBridge();
		if (this.disposed) {
			this.telegramStatus = { state: "disabled" };
			return;
		}
		const tg = normalizeTelegramConfig(this.config.telegram);
		if (!tg.enabled) {
			this.telegramStatus = { state: "disabled" };
			this.scheduleSnapshotPush();
			return;
		}
		if (!this.host) {
			this.telegramStatus = {
				state: "disconnected",
				error: "请先完成主模型连接设置，连接后将自动启动 Telegram 机器人。",
			};
			this.scheduleSnapshotPush();
			return;
		}
		const validationErr = validateTelegramConfig(tg);
		if (validationErr) {
			this.telegramStatus = { state: "error", error: validationErr };
			this.scheduleSnapshotPush();
			return;
		}
		const token = resolveTelegramBotToken(tg);
		if (!token) {
			this.telegramStatus = {
				state: "error",
				error: `当前进程环境中未检测到 Telegram 环境变量 ${tg.tokenEnv}。`,
			};
			this.scheduleSnapshotPush();
			return;
		}
		const bridge = new TelegramBotBridge({
			host: this.host,
			token,
			allowedChatIds: tg.allowedChatIds,
			apiBaseUrl: this.telegramApiBaseUrl,
			fetchFn: this.telegramFetchFn,
			onStatusChange: (status) => {
				if (this.telegramBridge === bridge) {
					this.telegramStatus = status;
					this.scheduleSnapshotPush();
				}
			},
			onActivity: () => {
				this.scheduleSnapshotPush();
			},
		});
		this.telegramBridge = bridge;
		bridge.start();
	}

	async testTelegramConnection(tokenEnv?: string): Promise<ActionResult & { botUsername?: string; botId?: number }> {
		const envName = tokenEnv?.trim() || this.config.telegram?.tokenEnv || DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv;
		const envErr = validateTelegramTokenEnvName(envName);
		if (envErr) {
			return { ok: false, error: envErr };
		}
		const token = process.env[envName]?.trim();
		if (!token) {
			return { ok: false, error: `当前进程环境中未检测到 Telegram 环境变量 ${envName}。` };
		}
		this.host?.runtime.getRedactor().addSecrets([token]);
		const client = new TelegramApiClient({
			token,
			apiBaseUrl: this.telegramApiBaseUrl,
			fetchFn: this.telegramFetchFn,
			...(this.host ? { redactText: (t, max) => this.host!.runtime.getRedactor().text(t, max) } : {}),
		});
		try {
			const me = await client.getMe(AbortSignal.timeout(10_000));
			return { ok: true, botUsername: me.username, botId: me.id };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const safeMsg = this.host
				? this.host.runtime.getRedactor().text(msg, 300)
				: msg.split(token).join("[REDACTED]");
			return { ok: false, error: safeMsg };
		}
	}

	private clearAllStreamTimers(): void {
		for (const timer of this.streamFlushTimers.values()) {
			clearTimeout(timer);
		}
		this.streamFlushTimers.clear();
		this.lastStreamPushAt.clear();
	}

	private clearSessionStreamTimer(sessionId: string): void {
		const timer = this.streamFlushTimers.get(sessionId);
		if (timer) {
			clearTimeout(timer);
			this.streamFlushTimers.delete(sessionId);
		}
	}

	private emitStreamUpdate(sessionId: string, runId: string, phase: "streaming" | "clear", text: string): void {
		if (this.disposed) return;
		if (phase === "clear") {
			this.clearSessionStreamTimer(sessionId);
			this.lastStreamPushAt.delete(sessionId);
			if (sessionId === this.activeSessionId) {
				this.onPush({ type: "stream", sessionId, runId, phase: "clear", text });
			}
			return;
		}
		const now = Date.now();
		const lastAt = this.lastStreamPushAt.get(sessionId) ?? 0;
		const elapsed = now - lastAt;
		if (elapsed >= STREAM_PUSH_THROTTLE_MS) {
			this.clearSessionStreamTimer(sessionId);
			this.lastStreamPushAt.set(sessionId, now);
			if (sessionId === this.activeSessionId) {
				this.onPush({ type: "stream", sessionId, runId, phase: "streaming", text });
			}
			return;
		}
		if (this.streamFlushTimers.has(sessionId)) return;
		const delay = Math.max(1, STREAM_PUSH_THROTTLE_MS - elapsed);
		const timer = setTimeout(() => {
			this.streamFlushTimers.delete(sessionId);
			if (this.disposed) return;
			const current = this.streamingBySession.get(sessionId);
			if (!current) return;
			this.lastStreamPushAt.set(sessionId, Date.now());
			if (sessionId === this.activeSessionId) {
				this.onPush({
					type: "stream",
					sessionId,
					runId: current.runId,
					phase: "streaming",
					text: current.text,
				});
			}
		}, delay);
		this.streamFlushTimers.set(sessionId, timer);
	}

	private async teardownHost(): Promise<void> {
		this.ghostCompleter.cancel();
		this.mainModelBundle = undefined;
		this.fastModelBundle = undefined;
		await this.stopTelegramBridge();
		if (this.pushTimer) {
			clearTimeout(this.pushTimer);
			this.pushTimer = undefined;
		}
		this.clearAllStreamTimers();
		this.unsubEvents?.();
		this.unsubEvents = undefined;
		this.unsubStream?.();
		this.unsubStream = undefined;
		this.streamingBySession.clear();
		this.invalidateRestartImpactCache();
		const old = this.host;
		this.host = undefined;
		if (old) {
			await old.close();
		}
	}

	private restartHost(): Promise<ActionResult> {
		if (this.disposed) {
			return Promise.resolve({ ok: false, error: "控制器已关闭。" });
		}
		if (this.restartInFlight) {
			this.restartPending = true;
			if (!this.restartPendingPromise) {
				this.restartPendingPromise = new Promise<ActionResult>((resolve) => {
					this.restartPendingResolve = resolve;
				});
			}
			return this.restartPendingPromise;
		}
		const runLoop = async (): Promise<ActionResult> => {
			let lastResult = await this.executeRestartHost();
			while (this.restartPending && !this.disposed) {
				this.restartPending = false;
				const resolveWaiters = this.restartPendingResolve;
				this.restartPendingPromise = undefined;
				this.restartPendingResolve = undefined;
				lastResult = await this.executeRestartHost();
				resolveWaiters?.(lastResult);
			}
			if (this.restartPendingResolve) {
				const resolveWaiters = this.restartPendingResolve;
				this.restartPending = false;
				this.restartPendingPromise = undefined;
				this.restartPendingResolve = undefined;
				resolveWaiters({ ok: false, error: "控制器已关闭。" });
			}
			return lastResult;
		};
		const task = runLoop().finally(() => {
			if (this.restartInFlight === task) {
				this.restartInFlight = undefined;
			}
		});
		this.restartInFlight = task;
		return task;
	}

	private async executeRestartHost(): Promise<ActionResult> {
		await this.teardownHost();
		if (this.disposed) {
			return { ok: false, error: "控制器已关闭。" };
		}
		const validationError = validateDesktopConfigForConnection(this.config, this.secretStorage);
		if (validationError) {
			this.lastError = validationError;
			this.pushSnapshotNow();
			return { ok: false, error: validationError };
		}
		try {
			const toHostModelOptions = (
				cfg: Pick<DesktopConfig, "baseUrl" | "modelId" | "api" | "apiKeyEnv" | "authMode" | "encryptedApiKey">,
				extra: { supportsVision: boolean; providerId?: string },
			) => {
				let resolvedApiKey: string | undefined;
				if (cfg.authMode === "stored") {
					const dec = decryptApiKey(cfg.encryptedApiKey, this.secretStorage);
					if (!dec.ok) {
						throw new Error(dec.error);
					}
					resolvedApiKey = dec.apiKey;
				}
				return {
					baseUrl: cfg.baseUrl,
					modelId: cfg.modelId,
					api: cfg.api,
					apiKeyEnv: cfg.apiKeyEnv,
					noApiKey: cfg.authMode === "keyless",
					...(resolvedApiKey ? { resolvedApiKey } : {}),
					supportsVision: extra.supportsVision,
					...(extra.providerId ? { providerId: extra.providerId } : {}),
				};
			};
			const modelBundle = await buildHostModelBundle(
				toHostModelOptions(this.config, { supportsVision: this.config.supportsVision === true }),
			);
			const fastModelCfg = this.config.fastModel;
			const fastModelBundle =
				fastModelCfg && isFastModelConfigured(fastModelCfg, this.secretStorage)
					? await buildHostModelBundle(
							toHostModelOptions(fastModelCfg, { supportsVision: false, providerId: "custom-fast" }),
						)
					: undefined;
			const builtinSkillsDir = resolveBuiltinSkillsDir();
			const mcpDefs = this.getTrustedMcpDefinitions();
			const webEnabled = this.config.webEnabled !== false;
			const browserEnabled = this.config.browserEnabled !== false;
			this.webEnabledLive = webEnabled;
			this.browserEnabledLive = browserEnabled;
			const handle = await openSecretaryHost({
				dbPath: this.dbPath,
				memoryDir: path.join(this.userDataDir, "memory"),
				checkpointPersistDir: path.join(this.userDataDir, "checkpoints"),
				sessionId: this.activeSessionId,
				modelBundle,
				...(fastModelBundle ? { fastModelBundle } : {}),
				enableTurnStateView: true,
				allowDirs: this.config.readDirs,
				allowWriteDirs: this.config.writeDirs,
				skillDirs: builtinSkillsDir ? [builtinSkillsDir] : [],
				mcpDefinitions: mcpDefs,
				mcpEnabledOverrides: this.config.mcpEnabled,
				enableShell: this.config.shellEnabled === true,
				isShellEnabled: () => !this.disposed && this.config.shellEnabled === true,
				enableRunCode: this.config.codeExecutionEnabled === true,
				isRunCodeEnabled: () => !this.disposed && this.config.codeExecutionEnabled === true,
				enableWeb: webEnabled,
				isWebEnabled: () => !this.disposed && this.webEnabledLive,
				enableBrowser: browserEnabled,
				isBrowserEnabled: () => !this.disposed && this.browserEnabledLive,
				browserHeadless: this.config.browserHeadless === true,
				browserUserDataDir: path.join(this.userDataDir, "browser-profile"),
				browserCdpUrl: this.config.browserCdpUrl?.trim() || undefined,
				...(this.browserEmbeddedCdpProvider ? { browserEmbeddedCdpProvider: this.browserEmbeddedCdpProvider } : {}),
				allowDomains: this.config.webAllowedDomains ?? [],
				webFetchFn: this.webFetchFn,
				webResolveHost: this.webResolveHost,
				disableMemory: this.config.memoryEnabled === false,
				startScheduler: true,
				redactSecrets: this.getResolvedTelegramSecrets(),
				shouldRequireApproval: ({ sessionId, toolName, args }) => {
					const mode = this.config.approvalMode ?? "ask";
					if (mode === "auto-edit" && (toolName === "file_write" || toolName === "file_patch")) {
						return false;
					}
					const sess = this.host?.runtime.getSession(sessionId);
					const rootId = sess?.parentSessionId ?? sessionId;
					const allowedSet = this.sessionAllowedTools.get(rootId);
					if (toolName === "shell") {
						const cmd = extractShellCommandArg(args);
						if (mode === "auto-edit" && cmd && isSafeAutoEditShellCommand(cmd)) {
							return false;
						}
						const prefix = cmd ? extractShellCommandPrefix(cmd) : undefined;
						if (prefix && allowedSet?.has(`shell:${prefix}`)) {
							return false;
						}
						return true;
					}
					if (allowedSet?.has(toolName)) {
						return false;
					}
					return true;
				},
				onNotify: (event) => {
					const sev =
						event.severity === "error"
							? "error"
							: event.severity === "report" || event.action === "run"
								? "report"
								: "reminder";
					const safeName = handle.runtime.getRedactor().text(event.name, 120);
					const safeMsg = handle.runtime.getRedactor().text(event.message, 2_000);
					const bucket = this.notificationsBySession.get(event.ownerSessionId) ?? [];
					bucket.push({
						kind: "notification",
						id: `note_${event.runRecordId}`,
						severity: sev,
						title: `${safeName} · ${event.scheduledForLocal}`,
						text: safeMsg,
						createdAt: Date.now(),
					});
					this.notificationsBySession.set(event.ownerSessionId, bucket.slice(-50));
					// Privacy-first OS notification: never include full message/file/secret contents.
					this.onNotify?.({
						kind: sev === "error" ? "error" : sev === "report" ? "report" : "reminder",
						sessionId: event.ownerSessionId,
						title: sev === "error" ? "定时任务异常" : sev === "report" ? "任务有新进展" : "定时提醒",
						body: `${safeName}（${event.scheduledForLocal}）`,
					});
					this.telegramBridge?.forwardNotification(
						event.ownerSessionId,
						`${safeName} · ${event.scheduledForLocal}`,
						safeMsg,
					);
					this.scheduleSnapshotPush();
					return true;
				},
			});
			if (this.disposed) {
				await handle.close().catch(() => {});
				return { ok: false, error: "控制器已关闭。" };
			}
			// Bind all other persisted secretary sessions so switching conversations never duplicates Runtime or loses pending work.
			for (const sec of handle.runtime.listSessions({ role: "secretary" })) {
				if (sec.parentSessionId !== undefined || sec.id === handle.secretary.id) continue;
				handle.coordinator.ensureSecretarySession({ id: sec.id });
			}
			this.host = handle;
			this.invalidateRestartImpactCache();
			this.mainModelBundle = modelBundle;
			this.fastModelBundle = fastModelBundle;
			this.activeSessionId = handle.secretary.id;
			this.lastError = undefined;
			this.unsubEvents = handle.runtime.subscribe((ev) => {
				this.invalidateRestartImpactCache();
				if (ev.type === "run.waiting_approval" || ev.type === "run.waiting_input") {
					const sess = handle.runtime.getSession(ev.sessionId);
					const rootSessionId =
						sess?.role === "worker" && sess.parentSessionId ? sess.parentSessionId : ev.sessionId;
					const taskTitle =
						sess?.role === "worker"
							? handle.runtime.getRedactor().text(sess.title || "后台任务", 40)
							: "个人秘书";
					this.onNotify?.({
						kind: ev.type === "run.waiting_approval" ? "waiting_approval" : "waiting_input",
						sessionId: rootSessionId,
						...(sess?.role === "worker" ? { workerSessionId: sess.id } : {}),
						title: ev.type === "run.waiting_approval" ? "需要你确认文件改动" : "需要你回答问题",
						body: `${taskTitle}，点击回到对应对话处理`,
					});
				} else if (ev.type === "run.failed" || ev.type === "run.limit_reached") {
					const sess = handle.runtime.getSession(ev.sessionId);
					const run = ev.runId ? handle.runtime.getRun(ev.sessionId, ev.runId) : undefined;
					if (run?.triggerChainId === undefined) {
						const rootSessionId =
							sess?.role === "worker" && sess.parentSessionId ? sess.parentSessionId : ev.sessionId;
						const taskTitle =
							sess?.role === "worker"
								? handle.runtime.getRedactor().text(sess.title || "后台任务", 40)
								: "个人秘书";
						this.onNotify?.({
							kind: "error",
							sessionId: rootSessionId,
							...(sess?.role === "worker" ? { workerSessionId: sess.id } : {}),
							title: ev.type === "run.limit_reached" ? "任务已达执行上限" : "任务未能完成",
							body: `${taskTitle}，点击查看详情`,
						});
					}
				}
				this.scheduleSnapshotPush();
			});
			this.unsubStream = handle.runtime.subscribeStream((ev) => {
				if (ev.phase === "clear") {
					const existing = this.streamingBySession.get(ev.sessionId);
					if (existing?.runId === ev.runId) {
						this.streamingBySession.delete(ev.sessionId);
						this.scheduleSnapshotPush();
					}
					this.emitStreamUpdate(ev.sessionId, ev.runId, "clear", ev.text);
				} else {
					const wasStreaming = this.streamingBySession.has(ev.sessionId);
					this.streamingBySession.set(ev.sessionId, { runId: ev.runId, text: ev.text });
					if (!wasStreaming) {
						this.scheduleSnapshotPush();
					}
					this.emitStreamUpdate(ev.sessionId, ev.runId, "streaming", ev.text);
				}
			});
			await this.syncTelegramBridge();
			this.pushSnapshotNow();
			return { ok: true };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.lastError = msg;
			this.pushSnapshotNow();
			return { ok: false, error: msg };
		}
	}

	private scheduleSnapshotPush(): void {
		if (this.disposed || this.pushTimer) return;
		this.pushTimer = setTimeout(() => {
			this.pushTimer = undefined;
			this.pushSnapshotNow();
		}, SNAPSHOT_PUSH_COALESCE_MS);
	}

	private pushSnapshotNow(): void {
		if (this.disposed) return;
		if (this.pushTimer) {
			clearTimeout(this.pushTimer);
			this.pushTimer = undefined;
		}
		const snapshot = this.getSnapshot();
		const totalPending = snapshot.conversations.reduce((acc, c) => acc + c.pendingCount, 0);
		this.onPendingCountChange?.(totalPending);
		this.onPush({ type: "snapshot", snapshot });
	}

	getActiveSessionId(): string {
		return this.activeSessionId;
	}

	isHideHintShown(): boolean {
		return Boolean(this.config.hideHintShown);
	}

	markHideHintShown(): void {
		if (this.config.hideHintShown) return;
		this.config = { ...this.config, hideHintShown: true };
		saveDesktopConfig(this.userDataDir, this.config);
	}

	listSchedules(): { defaultTimezone: string; items: ScheduleItemView[] } {
		if (!this.host) {
			return { defaultTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", items: [] };
		}
		return {
			defaultTimezone: this.host.scheduler.getDefaultTimezone(),
			items: listAllSchedules(this.host.runtime, this.host.scheduler),
		};
	}

	createSchedule(form: ScheduleFormInput, ownerSessionId?: string): ActionResult & { scheduleId?: string } {
		if (!this.host) return { ok: false, error: "请先完成模型连接设置。" };
		const targetSession = ownerSessionId?.trim() || this.activeSessionId;
		const sess = this.host.runtime.getSession(targetSession);
		if (!sess || sess.role !== "secretary" || sess.parentSessionId !== undefined) {
			return { ok: false, error: "目标对话不存在。" };
		}
		const res = createScheduleFromForm(this.host.scheduler, targetSession, form);
		if (!res.ok) return { ok: false, error: res.error };
		if (this.host.scheduler.isRunning()) {
			this.host.scheduler.start();
		}
		this.pushSnapshotNow();
		return { ok: true, scheduleId: res.schedule.id };
	}

	updateSchedule(
		ownerSessionId: string,
		scheduleId: string,
		expectedRevision: number,
		patch: Partial<ScheduleFormInput> & { enabled?: boolean },
	): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const res = updateScheduleFromForm(this.host.scheduler, ownerSessionId, scheduleId, expectedRevision, patch);
		if (!res.ok) return { ok: false, error: res.error };
		if (this.host.scheduler.isRunning()) {
			this.host.scheduler.start();
		}
		this.pushSnapshotNow();
		return { ok: true };
	}

	cancelSchedule(ownerSessionId: string, scheduleId: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const res = cancelScheduleById(this.host.scheduler, ownerSessionId, scheduleId);
		if (res.ok) this.pushSnapshotNow();
		return res;
	}

	listMemories(query?: string): MemoryListView {
		const enabled = this.config.memoryEnabled !== false;
		if (!this.host) return { enabled, items: [], query: query?.trim() ?? "" };
		return listActiveMemoriesView(this.host.runtime, this.host.memoryStore, enabled, query);
	}

	deleteMemory(key: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const res = deleteMemoryView(this.host.runtime, this.host.memoryStore, key, this.activeSessionId);
		if (res.ok) this.pushSnapshotNow();
		return res;
	}

	private getTrustedMcpDefinitions(): TrustedMcpServerDefinition[] {
		const defs: TrustedMcpServerDefinition[] = [];
		const timeTools = createBuiltinTimeToolsDefinition(true);
		if (timeTools) defs.push(timeTools);
		return defs;
	}

	private buildWebCapabilitiesView(): CapabilitiesView["web"] {
		const enabled = this.config.webEnabled !== false;
		const allowedDomains = [...(this.config.webAllowedDomains ?? [])];
		const nativeSearchKind =
			this.config.baseUrl && this.config.api ? nativeSearchKindFor(this.config.api, this.config.baseUrl) : undefined;
		const searchModeLabel = nativeSearchKind
			? `优先模型原生（${nativeSearchKind}），失败回退 Exa MCP`
			: "免密钥 Exa MCP（当前模型无原生搜索通道）";
		return {
			enabled,
			fetchAvailable: enabled,
			searchAvailable: enabled,
			...(nativeSearchKind ? { nativeSearchKind } : {}),
			searchModeLabel,
			allowedDomains,
			fallbackEndpoint: WEB_SEARCH_EXA_MCP_URL,
		};
	}

	async getCapabilities(): Promise<CapabilitiesView> {
		const hasReadDirs = this.config.readDirs.length > 0 || this.config.writeDirs.length > 0;
		const hasWriteDirs = this.config.writeDirs.length > 0;
		const hasCalculate = hasReadDirs;
		const shellEnabled = this.config.shellEnabled === true;
		const shellAvailable = hasReadDirs;
		const shellDialectLabel = resolveShellExecutable().dialectLabel;
		const codeExecutionEnabled = this.config.codeExecutionEnabled === true;
		const web = this.buildWebCapabilitiesView();
		const browserAvailability = await detectBrowserAvailability();
		const cdpUrl = this.config.browserCdpUrl?.trim() || undefined;
		const embeddedAvailable = Boolean(this.browserEmbeddedCdpProvider);
		const browser = {
			enabled: this.config.browserEnabled !== false,
			headless: this.config.browserHeadless === true,
			...(cdpUrl ? { cdpUrl } : {}),
			embeddedAvailable,
			available: embeddedAvailable || browserAvailability.available || Boolean(cdpUrl),
			...(browserAvailability.executableLabel ? { executableLabel: browserAvailability.executableLabel } : {}),
			...(browserAvailability.reason ? { reason: browserAvailability.reason } : {}),
		};
		const fileWatcherEnabled = this.config.fileWatcherEnabled !== false;
		if (this.host) {
			return {
				hasReadDirs,
				hasWriteDirs,
				hasCalculate,
				shellEnabled,
				shellAvailable,
				shellDialectLabel,
				codeExecutionEnabled,
				web,
				browser,
				fileWatcherEnabled,
				skills: this.host.skillCatalog.map((s) => ({
					name: s.name,
					description: s.description,
					available: true,
				})),
				mcpServers: this.host.mcpManager.getStatuses(),
			};
		}
		const builtinSkillsDir = resolveBuiltinSkillsDir();
		const fallbackSkills = builtinSkillsDir ? await loadTrustedSkillCatalog([builtinSkillsDir]).catch(() => []) : [];
		const defs = this.getTrustedMcpDefinitions();
		return {
			hasReadDirs,
			hasWriteDirs,
			hasCalculate,
			shellEnabled,
			shellAvailable,
			shellDialectLabel,
			codeExecutionEnabled,
			web,
			browser,
			fileWatcherEnabled,
			skills: fallbackSkills.map((s) => ({
				name: s.name,
				description: s.description,
				available: true,
			})),
			mcpServers: defs.map((d) => {
				const enabled = this.config.mcpEnabled?.[d.id] ?? d.defaultEnabled;
				return {
					id: d.id,
					label: d.label,
					description: d.description,
					builtin: d.builtin,
					runtimeLabel: d.builtin ? "内置运行时（无需全局 Node）" : "可选外部命令",
					enabled,
					status: enabled ? "connecting" : "disabled",
					allowedTools: [...d.allowedTools],
					discoveredTools: [],
					skippedTools: [],
				};
			}),
		};
	}

	getHostRestartImpact(): HostRestartImpact {
		if (!this.host) {
			return {
				totalAffected: 0,
				affectedSessions: 0,
				runningCount: 0,
				queuedCount: 0,
				pendingCount: 0,
				interruptedCount: 0,
				signature: "no-host",
			};
		}
		if (this.cachedRestartImpact) {
			return this.cachedRestartImpact;
		}
		const summary = this.host.runtime.getActiveWorkloadSummary();
		const totalAffected =
			summary.runningCount + summary.queuedCount + summary.pendingCount + summary.interruptedCount;
		const signature =
			totalAffected === 0
				? "idle"
				: createHash("sha256").update(summary.sigParts.join("|"), "utf8").digest("hex").slice(0, 16);
		const impact: HostRestartImpact = {
			totalAffected,
			affectedSessions: summary.affectedSessionIds.length,
			runningCount: summary.runningCount,
			queuedCount: summary.queuedCount,
			pendingCount: summary.pendingCount,
			interruptedCount: summary.interruptedCount,
			signature,
		};
		this.cachedRestartImpact = impact;
		return impact;
	}

	private checkRestartGuard(confirm?: RestartConfirmToken): ActionResult | null {
		if (!this.host) return null;
		const impact = this.getHostRestartImpact();
		if (impact.totalAffected === 0) return null;
		if (confirm?.forceRestart && confirm.expectedSignature === impact.signature) return null;
		const stale = Boolean(confirm?.forceRestart && confirm.expectedSignature !== impact.signature);
		const summary = [
			impact.runningCount > 0 ? `运行中 ${impact.runningCount}` : "",
			impact.queuedCount > 0 ? `排队 ${impact.queuedCount}` : "",
			impact.pendingCount > 0 ? `待确认 ${impact.pendingCount}` : "",
			impact.interruptedCount > 0 ? `已中断 ${impact.interruptedCount}` : "",
		]
			.filter(Boolean)
			.join("、");
		return {
			ok: false,
			needsRestartConfirm: true,
			impact,
			error: stale
				? `待确认期间工作状态已变化（涉及 ${impact.affectedSessions} 个对话：${summary}），请重新确认后再重启运行时。`
				: `此操作需重启共享运行时，将影响 ${impact.affectedSessions} 个对话中的工作（${summary}），请确认后再继续。`,
		};
	}

	private async applyRestartingConfigChange(
		nextConfig: DesktopConfig,
		restartConfirm?: RestartConfirmToken,
		opts?: { syncWatcher?: boolean },
	): Promise<ActionResult> {
		const guard = this.checkRestartGuard(restartConfirm);
		if (guard) return guard;
		const prevConfig = this.config;
		const prevWebLive = this.webEnabledLive;
		const prevBrowserLive = this.browserEnabledLive;
		this.config = nextConfig;
		this.webEnabledLive = nextConfig.webEnabled !== false;
		this.browserEnabledLive = nextConfig.browserEnabled !== false;
		if (!this.host) {
			saveDesktopConfig(this.userDataDir, this.config);
			if (opts?.syncWatcher) this.syncFileWatcher();
			this.pushSnapshotNow();
			return { ok: true };
		}
		const res = await this.restartHost();
		if (res.ok) {
			saveDesktopConfig(this.userDataDir, this.config);
			if (opts?.syncWatcher) this.syncFileWatcher();
			return res;
		}
		// Roll back in-memory config & live flags if restart failed so disk and memory stay consistent.
		this.config = prevConfig;
		this.webEnabledLive = prevWebLive;
		this.browserEnabledLive = prevBrowserLive;
		if (opts?.syncWatcher) this.syncFileWatcher();
		this.pushSnapshotNow();
		return res;
	}

	async setMcpServerEnabled(
		serverId: string,
		enabled: boolean,
		restartConfirm?: RestartConfirmToken,
	): Promise<ActionResult> {
		return this.runSerializedConfigMutation(async () => {
			const defs = this.getTrustedMcpDefinitions();
			if (!defs.some((d) => d.id === serverId)) {
				return { ok: false, error: "未注册的受信服务标识，已拒绝。" };
			}
			const currentEnabled =
				this.config.mcpEnabled?.[serverId] ?? defs.find((d) => d.id === serverId)?.defaultEnabled;
			if (currentEnabled === Boolean(enabled)) return { ok: true };
			const nextOverrides = { ...(this.config.mcpEnabled ?? {}), [serverId]: Boolean(enabled) };
			return this.applyRestartingConfigChange({ ...this.config, mcpEnabled: nextOverrides }, restartConfirm);
		});
	}

	async restartMcpServer(serverId: string): Promise<ActionResult> {
		if (!this.host) return { ok: false, error: "请先完成模型连接设置。" };
		const defs = this.getTrustedMcpDefinitions();
		if (!defs.some((d) => d.id === serverId)) {
			return { ok: false, error: "未注册的受信服务标识，已拒绝。" };
		}
		const res = await this.host.mcpManager.restartServer(serverId);
		this.pushSnapshotNow();
		return res;
	}

	async setMemoryEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult> {
		return this.runSerializedConfigMutation(async () => {
			if ((this.config.memoryEnabled ?? true) === Boolean(enabled)) return { ok: true };
			return this.applyRestartingConfigChange({ ...this.config, memoryEnabled: Boolean(enabled) }, restartConfirm);
		});
	}

	async setShellEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult> {
		return this.runSerializedConfigMutation(async () => {
			if ((this.config.shellEnabled ?? false) === Boolean(enabled)) return { ok: true };
			return this.applyRestartingConfigChange({ ...this.config, shellEnabled: Boolean(enabled) }, restartConfirm);
		});
	}

	async setCodeExecutionEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult> {
		return this.runSerializedConfigMutation(async () => {
			if ((this.config.codeExecutionEnabled ?? false) === Boolean(enabled)) return { ok: true };
			return this.applyRestartingConfigChange(
				{ ...this.config, codeExecutionEnabled: Boolean(enabled) },
				restartConfirm,
			);
		});
	}

	async setBrowserEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult> {
		return this.runSerializedConfigMutation(async () => {
			const nextEnabled = Boolean(enabled);
			if ((this.config.browserEnabled !== false) === nextEnabled) return { ok: true };
			return this.applyRestartingConfigChange({ ...this.config, browserEnabled: nextEnabled }, restartConfirm);
		});
	}

	getTheme(): ThemeMode {
		return this.config.theme;
	}

	getSnapshot(): DesktopSnapshot {
		const snapshotSeq = ++this.snapshotSeq;
		const configView = toConfigView(this.config, this.dbPath, this.lastError, this.secretStorage);
		const notes = this.notificationsBySession.get(this.activeSessionId) ?? [];
		if (!this.host) {
			return {
				snapshotSeq,
				ready: true,
				configured: false,
				config: configView,
				activeSessionId: this.activeSessionId,
				conversations: [],
				secretary: {
					sessionId: this.activeSessionId,
					status: "idle",
					...(this.lastError ? { errorSummary: this.lastError } : {}),
				},
				pendingDecisionCount: 0,
				telegramStatus: { ...this.telegramStatus },
				watcherStatus: this.fileWatcher.getStatus(),
				recentFileChanges: this.fileWatcher.getRecentEvents(),
				chat: [...notes],
				workers: [],
			};
		}
		const snap = buildDesktopSnapshot({
			runtime: this.host.runtime,
			secretarySessionId: this.activeSessionId,
			config: configView,
			notifications: notes,
			streaming: this.streamingBySession.get(this.activeSessionId),
			streamingSessionIds: new Set(this.streamingBySession.keys()),
			chatLimit: this.chatLimitBySession.get(this.activeSessionId),
			contextWindow: this.host.secretaryContextWindow,
		});
		return {
			...snap,
			snapshotSeq,
			restartImpact: this.getHostRestartImpact(),
			telegramStatus: { ...this.telegramStatus },
			watcherStatus: this.fileWatcher.getStatus(),
			recentFileChanges: this.fileWatcher.getRecentEvents(),
		};
	}

	loadOlderChat(): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const cur = this.chatLimitBySession.get(this.activeSessionId) ?? 160;
		this.chatLimitBySession.set(this.activeSessionId, cur + 160);
		this.pushSnapshotNow();
		return { ok: true };
	}

	createConversation(excludeSessionIds?: readonly string[]): ActionResult & { sessionId?: string } {
		if (!this.host) return { ok: false, error: "请先完成模型连接设置。" };
		const excluded = new Set(excludeSessionIds ?? []);
		const isTrulyBlank = (sid: string): boolean => {
			if (!this.host) return false;
			// Never treat a conversation with an active in-memory draft as blank/reusable.
			if (excluded.has(sid)) return false;
			if (this.host.runtime.listRuns(sid).length > 0) return false;
			if (this.host.runtime.getPendingRequests(sid, false).length > 0) return false;
			if (this.host.runtime.listSessions({ parentSessionId: sid, role: "worker" }).length > 0) return false;
			const schedules = this.host.scheduler.list(sid, { includeCancelled: true, includeCompleted: true });
			return schedules.length === 0;
		};
		// Reuse empty current conversation first, otherwise reuse any existing blank secretary session
		// so blank placeholder rows never pile up (never deletes/hides history or active drafts/schedules).
		if (isTrulyBlank(this.activeSessionId)) {
			return { ok: true, sessionId: this.activeSessionId };
		}
		const existingBlank = this.host.runtime
			.listSessions({ role: "secretary" })
			.find((s) => s.parentSessionId === undefined && isTrulyBlank(s.id));
		if (existingBlank) {
			this.host.coordinator.ensureSecretarySession({ id: existingBlank.id });
			this.activeSessionId = existingBlank.id;
			this.config = { ...this.config, lastSessionId: existingBlank.id };
			saveDesktopConfig(this.userDataDir, this.config);
			this.pushSnapshotNow();
			return { ok: true, sessionId: existingBlank.id };
		}
		const id = `sec-${randomUUID().slice(0, 8)}`;
		this.host.coordinator.ensureSecretarySession({ id });
		this.activeSessionId = id;
		this.config = { ...this.config, lastSessionId: id };
		saveDesktopConfig(this.userDataDir, this.config);
		this.pushSnapshotNow();
		return { ok: true, sessionId: id };
	}

	selectConversation(sessionId: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const target = this.host.runtime.getSession(sessionId);
		if (!target || target.role !== "secretary" || target.parentSessionId !== undefined) {
			return { ok: false, error: "目标对话不存在。" };
		}
		this.host.coordinator.ensureSecretarySession({ id: target.id });
		this.activeSessionId = target.id;
		this.config = { ...this.config, lastSessionId: target.id };
		saveDesktopConfig(this.userDataDir, this.config);
		this.pushSnapshotNow();
		const activeStream = this.streamingBySession.get(target.id);
		if (activeStream) {
			this.onPush({
				type: "stream",
				sessionId: target.id,
				runId: activeStream.runId,
				phase: "streaming",
				text: activeStream.text,
			});
		}
		return { ok: true };
	}

	renameConversation(sessionId: string, title: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const target = this.host.runtime.getSession(sessionId);
		if (!target || target.role !== "secretary" || target.parentSessionId !== undefined) {
			return { ok: false, error: "目标对话不存在。" };
		}
		const trimmed = title.trim().slice(0, 80);
		if (!trimmed) {
			return { ok: false, error: "对话名称不能为空。" };
		}
		const updated = this.host.runtime.renameSession(sessionId, trimmed);
		if (!updated) return { ok: false, error: "重命名失败。" };
		this.pushSnapshotNow();
		return { ok: true };
	}

	async deleteConversation(sessionId: string): Promise<ActionResult> {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const target = this.host.runtime.getSession(sessionId);
		if (!target || target.role !== "secretary" || target.parentSessionId !== undefined) {
			return { ok: false, error: "目标对话不存在。" };
		}
		const deleted = await this.host.runtime.deleteSession(sessionId);
		if (!deleted) return { ok: false, error: "删除对话失败。" };
		this.notificationsBySession.delete(sessionId);
		this.chatLimitBySession.delete(sessionId);
		this.streamingBySession.delete(sessionId);
		this.clearSessionStreamTimer(sessionId);
		this.sessionAllowedTools.delete(sessionId);
		this.invalidateRestartImpactCache();
		if (this.activeSessionId === sessionId) {
			const remaining = this.host.runtime
				.listSessions({ role: "secretary" })
				.filter((s) => s.parentSessionId === undefined);
			if (remaining.length > 0) {
				const next = remaining[0]!;
				this.host.coordinator.ensureSecretarySession({ id: next.id });
				this.activeSessionId = next.id;
			} else {
				const id = `sec-${randomUUID().slice(0, 8)}`;
				this.host.coordinator.ensureSecretarySession({ id });
				this.activeSessionId = id;
			}
			this.config = { ...this.config, lastSessionId: this.activeSessionId };
			saveDesktopConfig(this.userDataDir, this.config);
		}
		this.pushSnapshotNow();
		return { ok: true };
	}

	async revertCheckpoint(
		checkpointId?: string,
		force?: boolean,
	): Promise<
		ActionResult & {
			code?: string;
			checkpointId?: string;
			restoredPaths?: string[];
			deletedPaths?: string[];
			conflictPaths?: string[];
			text?: string;
		}
	> {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const res = await this.host.revertCheckpoint(checkpointId, { force });
		this.pushSnapshotNow();
		return {
			ok: res.ok,
			...(res.ok ? {} : { error: res.text || "撤销修改失败。" }),
			...(res.code ? { code: res.code } : {}),
			...(res.checkpointId ? { checkpointId: res.checkpointId } : {}),
			...(res.restoredPaths ? { restoredPaths: res.restoredPaths } : {}),
			...(res.deletedPaths ? { deletedPaths: res.deletedPaths } : {}),
			...(res.conflictPaths ? { conflictPaths: res.conflictPaths } : {}),
			text: res.text,
		};
	}

	async compactSession(
		sessionId?: string,
	): Promise<ActionResult & { summaryRevision?: number; coveredMessageCount?: number }> {
		if (!this.host) return { ok: false, error: "尚未连接模型运行时。" };
		const targetId = sessionId?.trim() || this.activeSessionId;
		const res = await this.host.runtime.compactSession(targetId);
		if (res.ok) {
			this.pushSnapshotNow();
		}
		return res;
	}

	async listWorkspacePaths(limit = 5000): Promise<string[]> {
		const cacheKey = `${limit}|${this.config.readDirs.join("\0")}|${this.config.writeDirs.join("\0")}`;
		if (this.workspacePathsCache && this.workspacePathsCache.key === cacheKey) {
			return [...this.workspacePathsCache.paths];
		}
		const paths = await listAuthorizedWorkspacePaths(this.config.readDirs, this.config.writeDirs, limit);
		this.workspacePathsCache = { key: cacheKey, paths };
		return [...paths];
	}

	async completeComposerGhostText(req: ComposerGhostCompleteRequest): Promise<ComposerGhostCompleteResult> {
		if (this.disposed || this.config.composerGhostTextEnabled === false) {
			return { ok: true, requestId: req.requestId, suggestion: "" };
		}
		return this.ghostCompleter.complete(req);
	}

	cancelComposerGhostText(requestId?: string): void {
		this.ghostCompleter.cancel(requestId);
	}

	async testModelConnection(
		input: ModelConnectionTestInput,
	): Promise<ActionResult & { latencyMs?: number; httpStatus?: number }> {
		const isFast = input.target === "fast";
		const existingEncrypted = isFast ? this.config.fastModel?.encryptedApiKey : this.config.encryptedApiKey;
		const draftCfg = {
			baseUrl: typeof input.baseUrl === "string" ? input.baseUrl.trim() : "",
			modelId: typeof input.modelId === "string" ? input.modelId.trim() : "",
			api: input.api === "openai-completions" ? ("openai-completions" as const) : ("openai-responses" as const),
			authMode: input.authMode === "env" || input.authMode === "stored" ? input.authMode : ("keyless" as const),
			apiKeyEnv: typeof input.apiKeyEnv === "string" ? input.apiKeyEnv.trim() : "OPENAI_API_KEY",
			encryptedApiKey: input.apiKey?.trim() ? "__PENDING_PLAINTEXT__" : existingEncrypted,
		};
		const validationErr = validateModelConnectionConfig(draftCfg, {
			label: isFast ? "轻量" : "",
			secretStorage: input.apiKey?.trim() ? undefined : this.secretStorage,
		});
		if (validationErr) {
			return { ok: false, error: validationErr };
		}
		let bearerKey: string | undefined;
		if (draftCfg.authMode === "env") {
			bearerKey = process.env[draftCfg.apiKeyEnv]?.trim();
		} else if (draftCfg.authMode === "stored") {
			if (input.apiKey?.trim()) {
				bearerKey = input.apiKey.trim();
			} else {
				const dec = decryptApiKey(existingEncrypted, this.secretStorage);
				if (!dec.ok) return { ok: false, error: dec.error };
				bearerKey = dec.apiKey;
			}
		}
		const base = draftCfg.baseUrl.replace(/\/+$/, "");
		const url = `${base}/models`;
		const headers: Record<string, string> = { Accept: "application/json" };
		if (bearerKey) {
			headers.Authorization = `Bearer ${bearerKey}`;
		}
		const startedAt = Date.now();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 10_000);
		timer.unref?.();
		try {
			const res = await fetch(url, {
				method: "GET",
				headers,
				signal: controller.signal,
			});
			const latencyMs = Date.now() - startedAt;
			if (res.status === 401 || res.status === 403) {
				return {
					ok: false,
					httpStatus: res.status,
					latencyMs,
					error: `认证失败（HTTP ${res.status}），请检查 API Key 或环境变量是否正确。`,
				};
			}
			if (res.ok) {
				return { ok: true, httpStatus: res.status, latencyMs };
			}
			if (res.status === 404 || res.status === 405) {
				// Some compatible gateways do not expose GET /models; treat reachability without auth error as reachable.
				return { ok: true, httpStatus: res.status, latencyMs };
			}
			return {
				ok: false,
				httpStatus: res.status,
				latencyMs,
				error: `服务端返回异常状态（HTTP ${res.status}），请检查服务地址与模型网关状态。`,
			};
		} catch (err) {
			const latencyMs = Date.now() - startedAt;
			const aborted = err instanceof Error && err.name === "AbortError";
			return {
				ok: false,
				latencyMs,
				error: aborted
					? "连接超时（10 秒内未响应），请检查服务地址与网络连通性。"
					: `无法连接到模型服务：${err instanceof Error ? err.message : String(err)}`,
			};
		} finally {
			clearTimeout(timer);
		}
	}

	async saveConfig(
		input: SaveDesktopConfigInput,
		restartConfirm?: RestartConfirmToken,
	): Promise<ActionResult & { snapshot?: DesktopSnapshot }> {
		return this.runSerializedConfigMutation(async () => {
			const { apiKey: mainApiKey, clearStoredApiKey: clearMainKey, fastModel: fastInput, ...restInput } = input;
			let nextMainEncrypted = this.config.encryptedApiKey;
			if (clearMainKey) {
				nextMainEncrypted = undefined;
			} else if (typeof mainApiKey === "string" && mainApiKey.trim().length > 0) {
				const enc = encryptApiKey(mainApiKey, this.secretStorage);
				if (!enc.ok) {
					return { ok: false, error: enc.error, snapshot: this.getSnapshot() };
				}
				nextMainEncrypted = enc.encrypted;
			}

			let nextFastPatch: Partial<DesktopConfig["fastModel"]> | undefined;
			if (fastInput !== undefined) {
				const { apiKey: fastApiKey, clearStoredApiKey: clearFastKey, ...restFast } = fastInput;
				let nextFastEncrypted = this.config.fastModel?.encryptedApiKey;
				if (clearFastKey) {
					nextFastEncrypted = undefined;
				} else if (typeof fastApiKey === "string" && fastApiKey.trim().length > 0) {
					const enc = encryptApiKey(fastApiKey, this.secretStorage);
					if (!enc.ok) {
						return { ok: false, error: enc.error, snapshot: this.getSnapshot() };
					}
					nextFastEncrypted = enc.encrypted;
				}
				nextFastPatch = {
					...restFast,
					encryptedApiKey: nextFastEncrypted ?? "",
				};
			}

			const normalizedInput: Partial<DesktopConfig> = {
				...restInput,
				...(clearMainKey || (typeof mainApiKey === "string" && mainApiKey.trim().length > 0)
					? { encryptedApiKey: nextMainEncrypted ?? "" }
					: {}),
				...(nextFastPatch !== undefined ? { fastModel: nextFastPatch as DesktopConfig["fastModel"] } : {}),
			};
			const next = normalizeDesktopConfig(normalizedInput, this.config);
			const telegramChanged = JSON.stringify(next.telegram) !== JSON.stringify(this.config.telegram);
			const watcherConfigChanged =
				next.fileWatcherEnabled !== this.config.fileWatcherEnabled ||
				JSON.stringify(next.readDirs) !== JSON.stringify(this.config.readDirs) ||
				JSON.stringify(next.writeDirs) !== JSON.stringify(this.config.writeDirs);
			const uiOnlyChanged =
				next.composerGhostTextEnabled !== this.config.composerGhostTextEnabled ||
				next.theme !== this.config.theme ||
				next.approvalMode !== this.config.approvalMode;
			const modelConfigChanged =
				next.baseUrl !== this.config.baseUrl ||
				next.modelId !== this.config.modelId ||
				next.api !== this.config.api ||
				next.authMode !== this.config.authMode ||
				next.apiKeyEnv !== this.config.apiKeyEnv ||
				(next.encryptedApiKey ?? "") !== (this.config.encryptedApiKey ?? "") ||
				next.supportsVision !== this.config.supportsVision ||
				JSON.stringify(next.fastModel) !== JSON.stringify(this.config.fastModel);
			if (telegramChanged) {
				const tgErr = validateTelegramConfig(next.telegram);
				if (tgErr) {
					return { ok: false, error: tgErr, snapshot: this.getSnapshot() };
				}
			}
			const hostConfigChanged =
				modelConfigChanged ||
				next.memoryEnabled !== this.config.memoryEnabled ||
				next.shellEnabled !== this.config.shellEnabled ||
				next.codeExecutionEnabled !== this.config.codeExecutionEnabled ||
				next.webEnabled !== this.config.webEnabled ||
				next.browserEnabled !== this.config.browserEnabled ||
				next.browserHeadless !== this.config.browserHeadless ||
				(next.browserCdpUrl ?? "") !== (this.config.browserCdpUrl ?? "") ||
				JSON.stringify(next.readDirs) !== JSON.stringify(this.config.readDirs) ||
				JSON.stringify(next.writeDirs) !== JSON.stringify(this.config.writeDirs) ||
				JSON.stringify(next.webAllowedDomains) !== JSON.stringify(this.config.webAllowedDomains) ||
				JSON.stringify(next.mcpEnabled) !== JSON.stringify(this.config.mcpEnabled);
			const dirsOnlyWhileUnconfigured = !this.host && !modelConfigChanged && watcherConfigChanged;
			if (
				dirsOnlyWhileUnconfigured ||
				(!hostConfigChanged && (this.host || telegramChanged || watcherConfigChanged || uiOnlyChanged))
			) {
				this.config = next;
				saveDesktopConfig(this.userDataDir, this.config);
				if (this.config.composerGhostTextEnabled === false) {
					this.ghostCompleter.cancel();
				}
				if (watcherConfigChanged) {
					this.syncFileWatcher();
				}
				if (telegramChanged) {
					await this.syncTelegramBridge();
				}
				this.pushSnapshotNow();
				return { ok: true, snapshot: this.getSnapshot() };
			}
			const validationError = validateDesktopConfigForConnection(next, this.secretStorage);
			if (validationError) {
				return { ok: false, error: validationError, snapshot: this.getSnapshot() };
			}
			const guard = this.checkRestartGuard(restartConfirm);
			if (guard) {
				return { ...guard, snapshot: this.getSnapshot() };
			}
			const prevConfig = this.config;
			const prevWebLive = this.webEnabledLive;
			const prevBrowserLive = this.browserEnabledLive;
			// Synchronously revoke live web/browser access right away when turning them off.
			if (next.webEnabled === false) {
				this.webEnabledLive = false;
			}
			if (next.browserEnabled === false) {
				this.browserEnabledLive = false;
			}
			this.config = next;
			this.webEnabledLive = next.webEnabled !== false;
			this.browserEnabledLive = next.browserEnabled !== false;
			const res = await this.restartHost();
			if (res.ok) {
				saveDesktopConfig(this.userDataDir, this.config);
				if (watcherConfigChanged) {
					this.syncFileWatcher();
				}
				return { ...res, snapshot: this.getSnapshot() };
			}
			// Roll back in-memory config if restartHost failed.
			this.config = prevConfig;
			this.webEnabledLive = prevWebLive;
			this.browserEnabledLive = prevBrowserLive;
			this.pushSnapshotNow();
			return { ...res, snapshot: this.getSnapshot() };
		});
	}

	setTheme(theme: ThemeMode): ActionResult {
		if (theme !== "system" && theme !== "light" && theme !== "dark") {
			return { ok: false, error: "Invalid theme value." };
		}
		this.config = { ...this.config, theme };
		saveDesktopConfig(this.userDataDir, this.config);
		this.pushSnapshotNow();
		return { ok: true };
	}

	sendMessage(text: string, targetSessionId?: string): ActionResult {
		if (!this.host) {
			return { ok: false, error: this.lastError ?? "请先完成模型服务连接设置。" };
		}
		const trimmed = text.trim();
		if (!trimmed) {
			return { ok: false, error: "请输入内容后再发送。" };
		}
		const sessionId = targetSessionId?.trim() || this.activeSessionId;
		const target = this.host.runtime.getSession(sessionId);
		if (!target || target.role !== "secretary" || target.parentSessionId !== undefined) {
			return { ok: false, error: "目标对话不存在或已失效，未发送消息。" };
		}
		const secPending = this.host.runtime.getPendingRequests(sessionId, false);
		if (secPending.length > 0) {
			return {
				ok: false,
				error: "秘书正在等待你回答或确认上方卡片，请先处理后再发起新对话。",
			};
		}
		try {
			const res = this.host.coordinator.sendUserMessage(sessionId, trimmed);
			this.pushSnapshotNow();
			return { ok: true, runId: res.runId, status: res.status };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	private isOwnedSession(targetSessionId: string): boolean {
		if (!this.host) return false;
		const session = this.host.runtime.getSession(targetSessionId);
		if (!session) return false;
		if (session.role === "secretary" && session.parentSessionId === undefined) {
			return session.id === this.activeSessionId;
		}
		return session.role === "worker" && session.parentSessionId === this.activeSessionId;
	}

	stopRun(sessionId: string, runId: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权停止该会话。" };
		}
		const res = this.host.runtime.stopRun(sessionId, runId);
		this.pushSnapshotNow();
		return { ok: res.cancelled, ...(res.cancelled ? {} : { error: res.reason ?? "当前运行无法停止。" }) };
	}

	private verifyInterruptedHead(sessionId: string, runId: string): ActionResult & { runId?: string } {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权操作该会话。" };
		}
		const runs = this.host.runtime.listRuns(sessionId);
		const target = runs.find((r) => r.id === runId);
		if (!target) {
			return { ok: false, error: "目标中断项不存在或不属于当前对话。" };
		}
		if (target.status !== "interrupted") {
			return { ok: false, error: "该中断项已处理或状态已变化。" };
		}
		const head = findHeadBlockingRun(runs);
		if (!head || head.id !== runId) {
			return { ok: false, error: "前序仍有未完成的任务，请先处理队首项。" };
		}
		return { ok: true, runId };
	}

	async resumeInterruptedRun(sessionId: string, runId: string): Promise<ActionResult> {
		const check = this.verifyInterruptedHead(sessionId, runId);
		if (!check.ok || !this.host) return check;
		if (countUnknownBlockingTools(this.host.runtime, sessionId, runId) > 0) {
			return {
				ok: false,
				runId,
				status: "blocked_unknown",
				error: "检测到有操作结果待核实，为避免重复执行，已阻止自动继续；请核实后选择「跳过并继续」。",
			};
		}
		const res = await this.host.runtime.resumeRun(sessionId, runId);
		this.pushSnapshotNow();
		if (res.status === "resumed") {
			return { ok: true, runId, status: res.status };
		}
		if (res.status === "blocked_unknown") {
			return {
				ok: false,
				runId,
				status: res.status,
				error: "检测到有操作结果待核实，为避免重复执行，无法直接继续；请确认后选择「跳过并继续」。",
			};
		}
		return { ok: false, runId, status: res.status, error: res.reason ?? "当前中断项无法继续。" };
	}

	skipInterruptedRun(sessionId: string, runId: string): ActionResult {
		const check = this.verifyInterruptedHead(sessionId, runId);
		if (!check.ok || !this.host) return check;
		const res = this.host.runtime.stopRun(sessionId, runId);
		this.pushSnapshotNow();
		return {
			ok: res.cancelled,
			runId,
			...(res.cancelled ? { status: "cancelled" } : { error: res.reason ?? "无法跳过该中断项。" }),
		};
	}

	answerQuestion(sessionId: string, askId: string, text: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权答复该会话。" };
		}
		const trimmed = text.trim();
		if (!trimmed) return { ok: false, error: "回答内容不能为空。" };
		const pending = this.host.runtime.getPendingRequests(sessionId, false).find((p) => p.id === askId);
		if (!pending) {
			return { ok: false, error: "该问题已过期或已处理。" };
		}
		if (pending.kind !== "question") {
			return { ok: false, error: "这是操作审批请求，不能作为提问答复。" };
		}
		const res = this.host.runtime.answer(sessionId, askId, trimmed);
		this.pushSnapshotNow();
		return { ok: res.ok, ...(res.ok ? { status: res.runStatus } : { error: res.reason ?? "答复失败。" }) };
	}

	decideApproval(
		sessionId: string,
		askId: string,
		approved: boolean,
		note?: string,
		allowForSession?: boolean,
	): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权审批该会话。" };
		}
		const pending = this.host.runtime.getPendingRequests(sessionId, false).find((p) => p.id === askId);
		if (!pending) {
			return { ok: false, error: "该审批请求已过期或已处理。" };
		}
		if (pending.kind !== "approval") {
			return { ok: false, error: "这是普通提问，不能作为操作审批处理。" };
		}
		if (approved && allowForSession && pending.toolName) {
			const sess = this.host.runtime.getSession(sessionId);
			const rootId = sess?.parentSessionId ?? sessionId;
			let allowed = this.sessionAllowedTools.get(rootId);
			if (!allowed) {
				allowed = new Set();
				this.sessionAllowedTools.set(rootId, allowed);
			}
			if (pending.toolName === "shell") {
				const cmd = extractShellCommandArg(pending.argsSummary);
				const prefix = cmd ? extractShellCommandPrefix(cmd) : undefined;
				if (prefix) {
					allowed.add(`shell:${prefix}`);
				}
			} else {
				allowed.add(pending.toolName);
			}
		}
		const safeNote = note?.trim() ? note.trim().slice(0, 500) : undefined;
		const res = this.host.runtime.decideApproval(sessionId, askId, { approved, note: safeNote });
		this.invalidateRestartImpactCache();
		this.pushSnapshotNow();
		return { ok: res.ok, ...(res.ok ? { status: res.runStatus } : { error: res.reason ?? "审批提交失败。" }) };
	}

	sendWorkerFollowUp(
		workerSessionId: string,
		text: string,
		mode: "next_run" | "steer" = "next_run",
		runId?: string,
	): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const session = this.host.runtime.getSession(workerSessionId);
		if (!session || session.role !== "worker" || session.parentSessionId !== this.activeSessionId) {
			return { ok: false, error: "目标任务不存在或不属于当前对话。" };
		}
		const trimmed = text.trim();
		if (!trimmed) return { ok: false, error: "请输入修改要求后再发送。" };
		if (mode === "steer") {
			if (!runId) return { ok: false, error: "运行中插话需要指定目标 runId。" };
			const res = this.host.runtime.steer(workerSessionId, trimmed, runId);
			this.pushSnapshotNow();
			return {
				ok: res.accepted,
				...(res.accepted ? { runId: res.runId } : { error: res.reason ?? "插话未被受理。" }),
			};
		}
		const res = this.host.runtime.submit(workerSessionId, trimmed, { inputKind: "user" });
		this.pushSnapshotNow();
		return { ok: true, runId: res.runId, status: res.status };
	}

	getWorkerDetail(workerSessionId: string): WorkerDetailView | null {
		if (!this.host) return null;
		return buildWorkerDetail(this.host.runtime, this.activeSessionId, workerSessionId, [
			...this.config.writeDirs,
			...this.config.readDirs,
		]);
	}

	private async authorizeArtifactTarget(
		targetPath: string,
		rootHint?: { rootLabel?: string; rootPath?: string },
	): Promise<{ ok: true; target: ResolvedAuthorizedTarget } | { ok: false; error: string }> {
		const rawRoots = [...this.config.writeDirs, ...this.config.readDirs];
		let allowedRoots: string[];
		try {
			allowedRoots = resolveAllowedRoots(rawRoots);
		} catch {
			return { ok: false, error: "授权目录不可用，请检查设置。" };
		}
		if (allowedRoots.length === 0) {
			return { ok: false, error: "尚未授权任何工作目录，无法访问文件。" };
		}
		const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
		let scopedRoots = allowedRoots;
		let candidatePath = targetPath;
		if (rootHint?.rootPath) {
			const wantRoot = normKey(path.resolve(rootHint.rootPath));
			const matched = allowedRoots.filter((r) => normKey(r) === wantRoot);
			if (matched.length === 0) {
				return { ok: false, error: "目标文件所属目录已不在当前授权列表中。" };
			}
			scopedRoots = matched;
			if (!path.isAbsolute(targetPath)) {
				candidatePath = path.join(matched[0], targetPath);
			}
		} else if (rootHint?.rootLabel && !path.isAbsolute(targetPath)) {
			const matched = allowedRoots.filter((r) => path.basename(r) === rootHint.rootLabel);
			if (matched.length === 0) {
				return { ok: false, error: `找不到授权目录「${rootHint.rootLabel}」，无法准确定位文件。` };
			}
			scopedRoots = matched;
		}
		// Disambiguate relative paths when multiple authorized roots contain same-name files.
		if (!path.isAbsolute(candidatePath) && scopedRoots.length > 1) {
			const existingMatches: ResolvedAuthorizedTarget[] = [];
			for (const root of scopedRoots) {
				const res = await resolveAndAuthorizePath(path.join(root, candidatePath), [root]);
				if (res.ok) {
					try {
						if (fs.statSync(res.target.realPath).isFile()) {
							existingMatches.push(res.target);
						}
					} catch {
						// ignore non-existent match in this root
					}
				}
			}
			if (existingMatches.length > 1) {
				const labelMap = disambiguateRootLabels(existingMatches.map((m) => m.root));
				const labels = existingMatches
					.map((m) => labelMap.get(normKey(m.root)) ?? path.basename(m.root))
					.join("、");
				return {
					ok: false,
					error: `多个授权目录（${labels}）存在同名文件「${candidatePath}」，为避免误开，请从具体任务或目录入口打开。`,
				};
			}
			if (existingMatches.length === 1) {
				return { ok: true, target: existingMatches[0] };
			}
			return { ok: false, error: "文件不存在或无权读取。" };
		}
		const auth = await resolveAndAuthorizePath(candidatePath, scopedRoots);
		if (!auth.ok) {
			return { ok: false, error: `无法访问：${auth.message}` };
		}
		try {
			const st = fs.statSync(auth.target.realPath);
			if (!st.isFile()) return { ok: false, error: "目标路径不是普通文件。" };
		} catch {
			return { ok: false, error: "文件不存在或无权读取。" };
		}
		return { ok: true, target: auth.target };
	}

	async previewArtifact(
		targetPath: string,
		diffText?: string,
		rootHint?: { rootLabel?: string; rootPath?: string },
	): Promise<ArtifactPreviewResult> {
		if (diffText && diffText.trim().length > 0) {
			const safeDiff = this.host
				? this.host.runtime.getRedactor().text(diffText, MAX_PREVIEW_CHARS)
				: diffText.slice(0, MAX_PREVIEW_CHARS);
			return {
				ok: true,
				path: targetPath,
				displayPath: targetPath,
				rootLabel: rootHint?.rootLabel ?? "变更对比",
				contentKind: "diff",
				content: safeDiff,
				diffLines: parseUnifiedDiffLines(safeDiff),
				bytes: Buffer.byteLength(safeDiff, "utf8"),
				truncated: diffText.length > MAX_PREVIEW_CHARS,
			};
		}

		const auth = await this.authorizeArtifactTarget(targetPath, rootHint);
		if (!auth.ok) {
			return auth;
		}
		const displayRootMap = disambiguateRootLabels([...this.config.writeDirs, ...this.config.readDirs]);
		const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
		const resolvedRootLabel = displayRootMap.get(normKey(auth.target.root)) ?? path.basename(auth.target.root);
		const redact = (text: string, maxChars: number) =>
			this.host ? this.host.runtime.getRedactor().text(text, maxChars) : text.slice(0, maxChars);

		if (isPdfExtension(auth.target.displayPath)) {
			return this.previewPdfArtifact(auth.target, resolvedRootLabel, redact);
		}
		if (/\.(png|jpe?g|gif|webp|docx?|xlsx?|pptx?)$/i.test(auth.target.displayPath)) {
			return {
				ok: false,
				error: "暂不支持在预览窗直接显示此类文档或图片，可以在对话里让我帮你读取内容，或用本地应用打开。",
			};
		}
		const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, MAX_PREVIEW_BYTES);
		if (!loaded.ok) {
			return { ok: false, error: loaded.message };
		}
		const rawText = loaded.raw.toString("utf8");
		const safeText = redact(rawText, MAX_PREVIEW_CHARS);
		const isMarkdown = /\.(md|mdx|markdown)$/i.test(auth.target.displayPath);
		const isCsv = /\.csv$/i.test(auth.target.displayPath);
		const isTsv = /\.tsv$/i.test(auth.target.displayPath);
		const isMermaid = /\.(mmd|mermaid)$/i.test(auth.target.displayPath);
		const isDiff = /\.(diff|patch)$/i.test(auth.target.displayPath);
		const contentKind = isDiff
			? "diff"
			: isCsv || isTsv
				? "table"
				: isMermaid
					? "mermaid"
					: isMarkdown
						? "markdown"
						: "text";
		return {
			ok: true,
			path: auth.target.realPath,
			displayPath: auth.target.displayPath,
			rootLabel: resolvedRootLabel,
			contentKind,
			...(isCsv ? { tableFormat: "csv" as const } : isTsv ? { tableFormat: "tsv" as const } : {}),
			...(isDiff ? { diffLines: parseUnifiedDiffLines(safeText) } : {}),
			content: safeText,
			bytes: loaded.raw.length,
			truncated: rawText.length > MAX_PREVIEW_CHARS,
		};
	}

	private async previewPdfArtifact(
		target: ResolvedAuthorizedTarget,
		rootLabel: string,
		redact: (text: string, maxChars: number) => string,
	): Promise<ArtifactPreviewResult> {
		let raw: Buffer;
		try {
			const st = fs.statSync(target.realPath);
			if (!st.isFile()) return { ok: false, error: "目标路径不是普通 PDF 文件。" };
			if (st.size === 0) return { ok: false, error: "PDF 文件为空（0 字节）。" };
			if (st.size > DEFAULT_MAX_PDF_FILE_BYTES) {
				return {
					ok: false,
					error: `PDF 文件过大（超过 ${Math.round(DEFAULT_MAX_PDF_FILE_BYTES / (1024 * 1024))} MB 预览上限）。`,
				};
			}
			raw = fs.readFileSync(target.realPath);
		} catch {
			return { ok: false, error: "无法安全读取 PDF 文件。" };
		}
		const headerWindow = raw.subarray(0, Math.min(raw.length, 1024));
		if (headerWindow.indexOf(Buffer.from("%PDF-", "ascii")) === -1) {
			return { ok: false, error: "文件头不是有效的 PDF 格式（缺少 %PDF- 标识）。" };
		}

		const cmapsDir = resolveBuiltinPdfCmapsDir();
		const cMapUrl = cmapsDir ? `${cmapsDir.replace(/[\\/]+$/, "")}/` : undefined;
		let pdfDoc: { numPages: number; destroy?: () => Promise<void> } | undefined;
		try {
			const { extractText, getDocumentProxy } = await import("unpdf");
			pdfDoc = (await getDocumentProxy(new Uint8Array(raw), {
				...(cMapUrl ? { cMapUrl, cMapPacked: true } : { cMapUrl: undefined }),
				useSystemFonts: false,
				useWorkerFetch: false,
				verbosity: 0,
			})) as { numPages: number; destroy?: () => Promise<void> };
			const totalPages = pdfDoc.numPages;
			if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
				return { ok: false, error: "PDF 文件不包含可读页面。" };
			}
			const pageLimit = Math.min(totalPages, MAX_PREVIEW_PDF_PAGES);
			const pageNums: number[] = [];
			for (let p = 1; p <= pageLimit; p++) pageNums.push(p);
			const extracted = await extractText(pdfDoc as never, { pages: pageNums, mergePages: false });
			const rawPages = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? "")];
			const pdfPages: PdfPreviewPage[] = [];
			let remainingChars = MAX_PREVIEW_CHARS;
			let truncated = totalPages > pageLimit;
			let anyText = false;
			for (let i = 0; i < pageNums.length; i++) {
				const rawPageText = (rawPages[i] ?? "").replace(/\r\n/g, "\n").trim();
				if (rawPageText.length > 0) anyText = true;
				if (remainingChars <= 0) {
					truncated = true;
					break;
				}
				const clipped = rawPageText.length > remainingChars;
				if (clipped) truncated = true;
				const safePageText = redact(rawPageText.slice(0, remainingChars), remainingChars);
				remainingChars -= safePageText.length;
				pdfPages.push({ page: pageNums[i]!, text: safePageText });
			}
			const combined = pdfPages.map((p) => `[第 ${p.page} 页]\n${p.text}`).join("\n\n");
			return {
				ok: true,
				path: target.realPath,
				displayPath: target.displayPath,
				rootLabel,
				contentKind: "pdf",
				content: combined,
				pdfPages,
				pdfTotalPages: totalPages,
				pdfNoText: !anyText,
				bytes: raw.length,
				truncated,
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { ok: false, error: `PDF 解析失败：${redact(msg, 200)}` };
		} finally {
			await pdfDoc?.destroy?.().catch(() => {});
		}
	}

	async resolveAuthorizedFileForReveal(
		targetPath: string,
		rootHint?: { rootLabel?: string; rootPath?: string },
	): Promise<{ ok: true; realPath: string } | { ok: false; error: string }> {
		const auth = await this.authorizeArtifactTarget(targetPath, rootHint);
		if (!auth.ok) return auth;
		return { ok: true, realPath: auth.target.realPath };
	}

	async authorizeSelectedFiles(filePaths: readonly string[]): Promise<{
		files: Array<{ fullPath: string; displayPath: string; rootLabel: string; bytes: number }>;
		rejectedCount: number;
	}> {
		const rawRoots = [...this.config.writeDirs, ...this.config.readDirs];
		let allowedRoots: string[];
		try {
			allowedRoots = resolveAllowedRoots(rawRoots);
		} catch {
			return { files: [], rejectedCount: filePaths.length };
		}
		if (allowedRoots.length === 0) {
			return { files: [], rejectedCount: filePaths.length };
		}
		const files: Array<{ fullPath: string; displayPath: string; rootLabel: string; bytes: number }> = [];
		let rejectedCount = 0;
		for (const fp of filePaths) {
			const auth = await resolveAndAuthorizePath(fp, allowedRoots);
			if (!auth.ok) {
				rejectedCount++;
				continue;
			}
			try {
				const st = fs.statSync(auth.target.realPath);
				if (!st.isFile()) {
					rejectedCount++;
					continue;
				}
				files.push({
					fullPath: auth.target.realPath,
					displayPath: auth.target.displayPath,
					rootLabel: path.basename(auth.target.root),
					bytes: st.size,
				});
			} catch {
				rejectedCount++;
			}
		}
		return { files, rejectedCount };
	}

	listLibraryArtifacts(query?: string): LibraryArtifactView[] {
		if (!this.host) return [];
		let allowedRoots: string[] = [];
		try {
			allowedRoots = resolveAllowedRoots([...this.config.writeDirs, ...this.config.readDirs]);
		} catch {
			allowedRoots = [];
		}
		const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
		const allowedSet = new Set(allowedRoots.map(normKey));
		const checkExists = (art: ArtifactRef): boolean => {
			if (art.rootPath && allowedSet.has(normKey(path.resolve(art.rootPath)))) {
				try {
					return fs.statSync(path.join(art.rootPath, art.path)).isFile();
				} catch {
					return false;
				}
			}
			if (art.rootLabel) {
				const matched = allowedRoots.filter((r) => path.basename(r) === art.rootLabel);
				if (matched.length === 1) {
					try {
						return fs.statSync(path.join(matched[0], art.path)).isFile();
					} catch {
						return false;
					}
				}
			}
			for (const root of allowedRoots) {
				try {
					if (fs.statSync(path.join(root, art.path)).isFile()) return true;
				} catch {
					// continue
				}
			}
			return false;
		};
		const displayRootByPath = disambiguateRootLabels(allowedRoots);
		return collectAllLibraryArtifacts(this.host.runtime, checkExists, query, displayRootByPath);
	}

	searchMessages(query: string, opts?: { sessionId?: string; limit?: number }): MessageSearchResultView[] {
		if (!this.host) return [];
		return searchConversationMessages(this.host.runtime, query, opts);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.restartPending = false;
		this.webEnabledLive = false;
		this.browserEnabledLive = false;
		this.fileWatcher.close();
		if (this.restartInFlight) {
			await this.restartInFlight.catch(() => {});
		}
		await this.teardownHost();
	}
}
