import type { MemoryCategory } from "../../memory/index.ts";
import type { SupportedCustomApi } from "../../model/index.ts";
import type { RunStatus } from "../../runtime/index.ts";

export type ThemeMode = "system" | "light" | "dark";
export type AuthMode = "keyless" | "env" | "stored";
export type ApprovalMode = "ask" | "auto-edit";

export interface ModelConnectionConfig {
	baseUrl: string;
	modelId: string;
	api: SupportedCustomApi;
	authMode: AuthMode;
	apiKeyEnv: string;
	/** Base64 ciphertext encrypted via Electron safeStorage; never plaintext on disk and stripped from ConfigView. */
	encryptedApiKey?: string;
}

export interface ModelConnectionSecretPatch {
	/** Transient plaintext API key sent over IPC to be encrypted via safeStorage in main process (never persisted plaintext). */
	apiKey?: string;
	/** Explicitly remove a previously stored encrypted API key. */
	clearStoredApiKey?: boolean;
}

export interface ModelConnectionTestInput {
	baseUrl: string;
	modelId: string;
	api: SupportedCustomApi;
	authMode: AuthMode;
	apiKeyEnv: string;
	apiKey?: string;
	target?: "main" | "fast";
}

export type SaveDesktopConfigInput = Omit<Partial<DesktopConfig>, "fastModel"> &
	ModelConnectionSecretPatch & {
		fastModel?: Partial<FastModelConfig> & ModelConnectionSecretPatch;
	};

export interface FastModelConfig extends ModelConnectionConfig {
	enabled: boolean;
}

export const DEFAULT_FAST_MODEL_CONFIG: FastModelConfig = {
	enabled: false,
	baseUrl: "",
	modelId: "",
	api: "openai-responses",
	authMode: "keyless",
	apiKeyEnv: "OPENAI_API_KEY",
};

export interface TelegramBotConfig {
	enabled: boolean;
	/** Name of the environment variable holding the Telegram Bot API token (never the raw secret). */
	tokenEnv: string;
	/** Allowlisted Telegram chat IDs (numeric strings). Empty allowlist fails closed. */
	allowedChatIds: string[];
}

export const DEFAULT_TELEGRAM_BOT_CONFIG: TelegramBotConfig = {
	enabled: false,
	tokenEnv: "TELEGRAM_BOT_TOKEN",
	allowedChatIds: [],
};

export type TelegramBridgeState = "disabled" | "disconnected" | "connecting" | "connected" | "error";

export interface TelegramBridgeStatusView {
	state: TelegramBridgeState;
	botUsername?: string;
	botId?: number;
	error?: string;
	lastPollAt?: number;
}

export interface DesktopConfig extends ModelConnectionConfig {
	/** Optional lightweight/fast model for triage, summaries, distillation, and quiet checks. */
	fastModel?: FastModelConfig;
	/** Optional Telegram Bot bridge configuration (env-var-only token, strict chat allowlist). */
	telegram?: TelegramBotConfig;
	readDirs: string[];
	writeDirs: string[];
	theme: ThemeMode;
	lastSessionId?: string;
	memoryEnabled?: boolean;
	shellEnabled?: boolean;
	codeExecutionEnabled?: boolean;
	hideHintShown?: boolean;
	mcpEnabled?: Record<string, boolean>;
	webEnabled?: boolean;
	webAllowedDomains?: string[];
	browserEnabled?: boolean;
	/** Default false (visible Chromium window so user can directly watch & interact). */
	browserHeadless?: boolean;
	/** Optional CDP URL (e.g. http://127.0.0.1:9222) to attach to user's existing Chrome/Chromium. */
	browserCdpUrl?: string;
	fileWatcherEnabled?: boolean;
	supportsVision?: boolean;
	/** Enable debounced pure-text AI inline ghost-text autocomplete in Composer (default true). */
	composerGhostTextEnabled?: boolean;
	/** Tool approval policy mode: "ask" (default) or "auto-edit" (auto-approves file_write/file_patch in authorized write roots). */
	approvalMode?: ApprovalMode;
}

export interface McpServerView {
	id: string;
	label: string;
	description: string;
	builtin: boolean;
	runtimeLabel: string;
	enabled: boolean;
	status: "connected" | "disabled" | "error" | "connecting";
	error?: string;
	allowedTools: string[];
	discoveredTools: Array<{
		rawName: string;
		toolName: string;
		label: string;
		description: string;
		allowed: boolean;
	}>;
	skippedTools: Array<{ rawName: string; reason: string }>;
	serverInfo?: { name: string; version: string };
}

export interface SkillInfoView {
	name: string;
	description: string;
	available: boolean;
}

export interface WebCapabilitiesView {
	enabled: boolean;
	fetchAvailable: boolean;
	searchAvailable: boolean;
	/** Active model's native search channel (undefined when unsupported -> Exa MCP fallback only). */
	nativeSearchKind?: string;
	searchModeLabel: string;
	allowedDomains: string[];
	fallbackEndpoint: string;
}

export interface BrowserCapabilitiesView {
	enabled: boolean;
	headless: boolean;
	cdpUrl?: string;
	embeddedAvailable?: boolean;
	available: boolean;
	executableLabel?: string;
	reason?: string;
}

export interface EmbeddedBrowserBounds {
	x: number;
	y: number;
	width: number;
	height: number;
	visible: boolean;
}

export interface EmbeddedBrowserStateView {
	available: boolean;
	open: boolean;
	url: string;
	title: string;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	lastError?: string;
}

export interface WorkspaceWatchEvent {
	id: string;
	rootPath: string;
	rootLabel: string;
	relativePath: string;
	fullPath: string;
	kind: "created" | "modified" | "deleted";
	coalescedCount: number;
	timestamp: number;
}

export interface WorkspaceWatcherStatusView {
	enabled: boolean;
	state: "disabled" | "idle" | "watching" | "error";
	watchedDirs: string[];
	error?: string;
	lastEventAt?: number;
}

export interface CapabilitiesView {
	hasReadDirs: boolean;
	hasWriteDirs: boolean;
	hasCalculate: boolean;
	shellEnabled: boolean;
	shellAvailable: boolean;
	shellDialectLabel: string;
	codeExecutionEnabled: boolean;
	web: WebCapabilitiesView;
	browser: BrowserCapabilitiesView;
	fileWatcherEnabled: boolean;
	skills: SkillInfoView[];
	mcpServers: McpServerView[];
}

export interface ScheduleFormInput {
	name: string;
	message: string;
	action: "notify" | "run";
	preset: "once_after" | "once_at" | "hourly" | "daily" | "weekdays" | "weekly" | "custom_cron";
	afterMinutes?: number;
	at?: string;
	timeOfDay?: string;
	dayOfWeek?: number;
	cron?: string;
	timezone?: string;
}

export interface ScheduleItemView {
	id: string;
	ownerSessionId: string;
	ownerTitle: string;
	name: string;
	kind: "once" | "cron";
	action: "notify" | "run";
	state: "active" | "paused" | "completed" | "cancelled";
	enabled: boolean;
	revision: number;
	timezone: string;
	cronExpr?: string;
	atLocal?: string;
	message: string;
	nextRunAtLocal?: string;
	nextRunAtMs?: number;
	missedCount: number;
	isRunning: boolean;
	latestRun?: {
		id: string;
		status: string;
		statusLabel: string;
		scheduledForLocal: string;
		delayed: boolean;
		detail?: string;
	};
	recentRuns: Array<{
		id: string;
		status: string;
		statusLabel: string;
		scheduledForLocal: string;
		delayed: boolean;
		detail?: string;
	}>;
	updatedAt: number;
}

export interface MemoryItemView {
	key: string;
	kind: "preference" | "fact";
	category?: MemoryCategory;
	relativePath?: string;
	abstract?: string;
	title: string;
	content: string;
	pinned: boolean;
	version: number;
	updatedAt: number;
}

export interface MemoryListView {
	enabled: boolean;
	items: MemoryItemView[];
	query: string;
}

export interface CapturedNotification {
	id: string;
	kind: "reminder" | "report" | "waiting_input" | "waiting_approval" | "error";
	sessionId: string;
	workerSessionId?: string;
	title: string;
	body: string;
	createdAt: number;
}

export interface ConversationSummaryView {
	sessionId: string;
	title: string;
	status: "idle" | "running" | "waiting_input" | "waiting_approval" | "interrupted";
	streaming?: boolean;
	pendingCount: number;
	updatedAt: number;
}

export interface DesktopConfigView extends DesktopConfig {
	configured: boolean;
	envVarPresent: boolean;
	hasStoredApiKey?: boolean;
	safeStorageAvailable?: boolean;
	fastModelConfigured?: boolean;
	fastModelEnvVarPresent?: boolean;
	fastModelHasStoredApiKey?: boolean;
	fastModelIsLoopback?: boolean;
	telegramTokenEnvPresent?: boolean;
	dbPath: string;
	isLoopback: boolean;
	error?: string;
}

export type WorkerBadgeStatus =
	| "awaiting_approval"
	| "awaiting_input"
	| "running"
	| "queued"
	| "failed"
	| "cancelled"
	| "denied"
	| "completed"
	| "interrupted";

export interface DiffLine {
	type: "meta" | "hunk" | "context" | "add" | "del";
	oldLine?: number;
	newLine?: number;
	text: string;
}

export interface ArtifactRef {
	id: string;
	workerSessionId: string;
	label: string;
	path: string;
	rootLabel?: string;
	rootPath?: string;
	fullPath?: string;
	displayRoot?: string;
	kind: "created" | "patched";
	version?: string;
	bytes?: number;
	runId?: string;
	diffText?: string;
	updatedAt?: number;
}

export interface LibraryArtifactView extends ArtifactRef {
	ownerSessionId: string;
	ownerTitle: string;
	workerTitle: string;
	exists: boolean;
}

export interface MessageSearchResultView {
	id: string;
	sessionId: string;
	sessionTitle: string;
	role: "user" | "assistant";
	snippet: string;
	createdAt: number;
}

export interface ReferenceFileItem {
	fullPath: string;
	displayPath: string;
	rootLabel: string;
	bytes: number;
}

export interface DecisionCardView {
	kind: "decision";
	id: string;
	askId: string;
	ownerKind: "secretary" | "worker";
	sessionId: string;
	workerTitle?: string;
	runId: string;
	decisionKind: "question" | "approval";
	toolName?: string;
	prompt: string;
	options?: string[];
	targetPath?: string;
	previewText?: string;
	diffLines?: DiffLine[];
	isTruncated?: boolean;
	warning?: string;
	blocked?: boolean;
	expiresAt?: number;
	createdAt: number;
}

export interface SettledDecisionChatItem {
	kind: "settled_decision";
	id: string;
	askId: string;
	ownerKind: "secretary" | "worker";
	workerTitle?: string;
	decisionKind: "question" | "approval";
	status: string;
	outcome?: "succeeded" | "failed" | "pending_exec";
	toolName?: string;
	targetPath?: string;
	responseText?: string;
	decisionNote?: string;
	resolvedAt: number;
}

export interface UserChatItem {
	kind: "user";
	id: string;
	runId?: string;
	text: string;
	createdAt: number;
	status?: RunStatus;
}

export interface DeliveryHistoryRecord {
	kind: "message" | "settled_decision";
	id: string;
	createdAt: number;
	role?: "user" | "assistant";
	text?: string;
	askId?: string;
	status?: string;
	outcome?: "succeeded" | "failed" | "pending_exec";
	toolName?: string;
	targetPath?: string;
	decisionNote?: string;
	workerSessionId?: string;
	runId?: string;
}

export interface DeliveryGroup {
	workerSessionId: string;
	workerTitle: string;
	runId?: string;
	status: WorkerBadgeStatus;
	artifacts: ArtifactRef[];
	records: DeliveryHistoryRecord[];
	toolCount: number;
	delivered: boolean;
}

export interface AssistantChatItem {
	kind: "assistant";
	id: string;
	runId?: string;
	text: string;
	createdAt: number;
	status?: RunStatus;
	errorSummary?: string;
	deliveries?: DeliveryGroup[];
}

export interface NotificationChatItem {
	kind: "notification";
	id: string;
	severity: "reminder" | "report" | "error";
	title: string;
	text: string;
	createdAt: number;
}

export interface WorkerCardChatItem {
	kind: "worker_card";
	id: string;
	workerSessionId: string;
	title: string;
	status: WorkerBadgeStatus;
	runId?: string;
	summary?: string;
	toolCount: number;
	pendingCount: number;
	createdAt: number;
	finishedAt?: number;
	artifacts: ArtifactRef[];
	records?: DeliveryHistoryRecord[];
	standaloneDelivery?: boolean;
}

export type ChatItem =
	| UserChatItem
	| AssistantChatItem
	| NotificationChatItem
	| WorkerCardChatItem
	| DecisionCardView
	| SettledDecisionChatItem;

export interface WorkerSummaryView {
	sessionId: string;
	title: string;
	status: WorkerBadgeStatus;
	latestRunId?: string;
	latestStatus?: RunStatus;
	turnsUsed: number;
	toolCallsUsed: number;
	pendingCount: number;
	pendingKind?: "question" | "approval";
	summary?: string;
	errorSummary?: string;
	updatedAt: number;
	artifacts: ArtifactRef[];
}

export interface WorkerToolStepView {
	toolCallId: string;
	runId: string;
	toolName: string;
	status: string;
	isError: boolean;
	durationMs?: number;
	errorSummary?: string;
	targetPath?: string;
	inputSummary?: string;
	outputSnippet?: string;
	exitCode?: number;
	checkpointId?: string;
	stdoutSpillPath?: string;
	stderrSpillPath?: string;
}

export interface ResolvedDecisionView {
	askId: string;
	runId: string;
	kind: "question" | "approval";
	status: string;
	toolName?: string;
	targetPath?: string;
	summary: string;
	decisionNote?: string;
	resolvedAt?: number;
}

export interface WorkerDetailView {
	sessionId: string;
	title: string;
	status: WorkerBadgeStatus;
	runs: Array<{
		runId: string;
		status: RunStatus;
		promptPreview: string;
		resultText?: string;
		errorSummary?: string;
		turnsUsed: number;
		toolCallsUsed: number;
		createdAt: number;
		finishedAt?: number;
	}>;
	tools: WorkerToolStepView[];
	pendingDecisions: DecisionCardView[];
	resolvedDecisions: ResolvedDecisionView[];
	artifacts: ArtifactRef[];
	latestResultText?: string;
	activeRunId?: string;
}

export interface PdfPreviewPage {
	page: number;
	text: string;
}

export type ArtifactPreviewResult =
	| {
			ok: true;
			path: string;
			displayPath: string;
			rootLabel: string;
			contentKind: "markdown" | "text" | "diff" | "pdf" | "table" | "mermaid";
			content: string;
			tableFormat?: "csv" | "tsv";
			pdfPages?: PdfPreviewPage[];
			pdfTotalPages?: number;
			pdfNoText?: boolean;
			diffLines?: DiffLine[];
			bytes: number;
			truncated: boolean;
	  }
	| { ok: false; error: string };

export interface HostRestartImpact {
	totalAffected: number;
	affectedSessions: number;
	runningCount: number;
	queuedCount: number;
	pendingCount: number;
	interruptedCount: number;
	signature: string;
}

export interface RestartConfirmToken {
	forceRestart: boolean;
	expectedSignature: string;
}

export interface ActionResult {
	ok: boolean;
	error?: string;
	runId?: string;
	status?: string;
	needsRestartConfirm?: boolean;
	impact?: HostRestartImpact;
}

export interface BlockingRunView {
	runId: string;
	inputKind: "user" | "notice";
	status: "interrupted";
	createdAt: number;
	summary: string;
	queuedAfterCount: number;
	unknownToolCount: number;
	canResume: boolean;
}

export interface SessionContextUsageView {
	/** True only when at least one real provider-reported usage payload was recorded in this session. */
	hasUsage: boolean;
	reportedTurns: number;
	lastInputTokens?: number;
	lastOutputTokens?: number;
	lastCacheReadTokens?: number;
	lastCacheWriteTokens?: number;
	lastTotalTokens?: number;
	lastContextTokens?: number;
	lastReportedAt?: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalTokens: number;
	/** Model context window in tokens from runtime model metadata, if known. */
	contextWindow?: number;
	messageCount: number;
	summaryRevision?: number;
	summaryCoveredUpToMessageId?: number;
	summaryUpdatedAt?: number;
	canCompact: boolean;
	compactDisabledReason?: string;
}

export interface DesktopSnapshot {
	snapshotSeq?: number;
	ready: boolean;
	configured: boolean;
	config: DesktopConfigView;
	activeSessionId: string;
	conversations: ConversationSummaryView[];
	secretary: {
		sessionId: string;
		activeRunId?: string;
		status: "idle" | "running" | "waiting_input" | "waiting_approval" | "interrupted";
		blockingRun?: BlockingRunView;
		errorSummary?: string;
	};
	contextUsage?: SessionContextUsageView;
	pendingDecisionCount: number;
	restartImpact?: HostRestartImpact;
	telegramStatus?: TelegramBridgeStatusView;
	watcherStatus?: WorkspaceWatcherStatusView;
	recentFileChanges?: WorkspaceWatchEvent[];
	chat: ChatItem[];
	hasOlderChat?: boolean;
	olderChatCount?: number;
	workers: WorkerSummaryView[];
	streaming?: {
		runId: string;
		text: string;
	};
}

export type DesktopPushEvent =
	| { type: "snapshot"; snapshot: DesktopSnapshot }
	| { type: "stream"; sessionId: string; runId: string; phase: "streaming" | "clear"; text: string }
	| { type: "file_watch"; status: WorkspaceWatcherStatusView; recentChanges: WorkspaceWatchEvent[] }
	| { type: "browser_state"; state: EmbeddedBrowserStateView; focusTab?: boolean }
	| { type: "navigate"; sessionId?: string; workerSessionId?: string }
	| { type: "window_state"; maximized: boolean };

export interface ComposerGhostCompleteRequest {
	requestId: string;
	sessionId: string;
	prefix: string;
	recentTurns?: Array<{ role: "user" | "assistant"; text: string }>;
}

export interface ComposerGhostCompleteResult {
	ok: boolean;
	requestId: string;
	suggestion: string;
	source?: "fast" | "main";
	aborted?: boolean;
}

export interface MiniBuddyDesktopApi {
	getSnapshot(): Promise<DesktopSnapshot>;
	loadOlderChat(): Promise<ActionResult>;
	getHostRestartImpact(): Promise<HostRestartImpact>;
	saveConfig(
		input: SaveDesktopConfigInput,
		restartConfirm?: RestartConfirmToken,
	): Promise<ActionResult & { snapshot?: DesktopSnapshot }>;
	testModelConnection(
		input: ModelConnectionTestInput,
	): Promise<ActionResult & { latencyMs?: number; httpStatus?: number }>;
	pickDirectory(kind: "read" | "write"): Promise<{ ok: boolean; paths: string[] }>;
	sendMessage(text: string, targetSessionId?: string): Promise<ActionResult>;
	stopRun(sessionId: string, runId: string): Promise<ActionResult>;
	resumeInterruptedRun(sessionId: string, runId: string): Promise<ActionResult>;
	skipInterruptedRun(sessionId: string, runId: string): Promise<ActionResult>;
	answerQuestion(sessionId: string, askId: string, text: string): Promise<ActionResult>;
	decideApproval(
		sessionId: string,
		askId: string,
		approved: boolean,
		note?: string,
		allowForSession?: boolean,
	): Promise<ActionResult>;
	sendWorkerFollowUp(
		workerSessionId: string,
		text: string,
		mode?: "next_run" | "steer",
		runId?: string,
	): Promise<ActionResult>;
	getWorkerDetail(workerSessionId: string): Promise<WorkerDetailView | null>;
	previewArtifact(
		targetPath: string,
		diffText?: string,
		rootHint?: { rootLabel?: string; rootPath?: string },
	): Promise<ArtifactPreviewResult>;
	revealArtifactInFolder(
		targetPath: string,
		rootHint?: { rootLabel?: string; rootPath?: string },
	): Promise<ActionResult>;
	listLibraryArtifacts(query?: string): Promise<LibraryArtifactView[]>;
	listWorkspacePaths(limit?: number): Promise<string[]>;
	completeComposerGhostText(req: ComposerGhostCompleteRequest): Promise<ComposerGhostCompleteResult>;
	cancelComposerGhostText(requestId?: string): Promise<void>;
	searchMessages(query: string, opts?: { sessionId?: string; limit?: number }): Promise<MessageSearchResultView[]>;
	pickReferenceFiles(): Promise<{ ok: boolean; files: ReferenceFileItem[]; rejectedCount: number; error?: string }>;
	windowControl(action: "minimize" | "maximize" | "close" | "isMaximized"): Promise<{ maximized: boolean }>;
	setTheme(theme: ThemeMode): Promise<ActionResult>;
	createConversation(excludeSessionIds?: string[]): Promise<ActionResult & { sessionId?: string }>;
	selectConversation(sessionId: string): Promise<ActionResult>;
	renameConversation(sessionId: string, title: string): Promise<ActionResult>;
	deleteConversation(sessionId: string): Promise<ActionResult & { activeSessionId?: string }>;
	revertCheckpoint(
		checkpointId?: string,
		force?: boolean,
	): Promise<
		ActionResult & {
			code?: string;
			checkpointId?: string;
			restoredPaths?: string[];
			deletedPaths?: string[];
			conflictPaths?: string[];
		}
	>;
	setApprovalMode(mode: ApprovalMode): Promise<ActionResult>;
	compactSession(
		sessionId?: string,
	): Promise<ActionResult & { summaryRevision?: number; coveredMessageCount?: number }>;
	listSchedules(): Promise<{ defaultTimezone: string; items: ScheduleItemView[] }>;
	createSchedule(form: ScheduleFormInput, ownerSessionId?: string): Promise<ActionResult & { scheduleId?: string }>;
	updateSchedule(
		ownerSessionId: string,
		scheduleId: string,
		expectedRevision: number,
		patch: Partial<ScheduleFormInput> & { enabled?: boolean },
	): Promise<ActionResult>;
	cancelSchedule(ownerSessionId: string, scheduleId: string): Promise<ActionResult>;
	listMemories(query?: string): Promise<MemoryListView>;
	deleteMemory(key: string): Promise<ActionResult>;
	setMemoryEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult>;
	setShellEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult>;
	setCodeExecutionEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult>;
	setBrowserEnabled(enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult>;
	browserGetState(): Promise<EmbeddedBrowserStateView>;
	browserNavigate(url: string): Promise<ActionResult>;
	browserGoBack(): Promise<ActionResult>;
	browserGoForward(): Promise<ActionResult>;
	browserReload(): Promise<ActionResult>;
	browserOpenExternal(): Promise<ActionResult>;
	openExternalUrl(url: string): Promise<ActionResult>;
	browserSetBounds(bounds: EmbeddedBrowserBounds): Promise<void>;
	browserClose(): Promise<ActionResult>;
	setFileWatcherEnabled(enabled: boolean): Promise<ActionResult>;
	clearWorkspaceChanges(): Promise<ActionResult>;
	getCapabilities(): Promise<CapabilitiesView>;
	setMcpServerEnabled(serverId: string, enabled: boolean, restartConfirm?: RestartConfirmToken): Promise<ActionResult>;
	restartMcpServer(serverId: string): Promise<ActionResult>;
	getTrayStatus(): Promise<{ trayAvailable: boolean; hideHintShown: boolean }>;
	testTelegramConnection(tokenEnv?: string): Promise<ActionResult & { botUsername?: string; botId?: number }>;
	quitApp(): Promise<void>;
	subscribe(listener: (event: DesktopPushEvent) => void): () => void;
}

declare global {
	interface Window {
		miniBuddy: MiniBuddyDesktopApi;
	}
}
