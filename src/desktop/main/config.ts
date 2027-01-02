import fs from "node:fs";
import path from "node:path";
import { isLoopbackBaseUrl } from "../../host/secretary-host.ts";
import type { SupportedCustomApi } from "../../model/index.ts";
import { isBlockedWebHostname } from "../../tools/index.ts";
import {
	type ApprovalMode,
	type AuthMode,
	DEFAULT_FAST_MODEL_CONFIG,
	DEFAULT_TELEGRAM_BOT_CONFIG,
	type DesktopConfig,
	type DesktopConfigView,
	type FastModelConfig,
	type ModelConnectionConfig,
	type TelegramBotConfig,
	type ThemeMode,
} from "../shared/contracts.ts";

export { DEFAULT_FAST_MODEL_CONFIG, DEFAULT_TELEGRAM_BOT_CONFIG };

const CONFIG_FILENAME = "desktop-config.json";
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,63}$/i;
const SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d{1,20}$/;

export interface SecretStorageAdapter {
	isEncryptionAvailable(): boolean;
	encryptString(plaintext: string): Buffer;
	decryptString(ciphertext: Buffer): string;
}

export const UNAVAILABLE_SECRET_STORAGE: SecretStorageAdapter = {
	isEncryptionAvailable: () => false,
	encryptString: () => {
		throw new Error("系统安全密钥存储不可用。");
	},
	decryptString: () => {
		throw new Error("系统安全密钥存储不可用。");
	},
};

export function encryptApiKey(
	plaintext: string,
	storage: SecretStorageAdapter,
): { ok: true; encrypted: string } | { ok: false; error: string } {
	const trimmed = plaintext.trim();
	if (!trimmed) {
		return { ok: false, error: "API Key 不能为空。" };
	}
	if (!storage.isEncryptionAvailable()) {
		return {
			ok: false,
			error: "当前系统不支持安全加密存储（safeStorage 不可用），请改用「读取系统环境变量」认证方式。",
		};
	}
	try {
		const cipher = storage.encryptString(trimmed);
		return { ok: true, encrypted: cipher.toString("base64") };
	} catch (err) {
		return {
			ok: false,
			error: `API Key 加密存储失败：${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

export function decryptApiKey(
	encryptedBase64: string | undefined,
	storage: SecretStorageAdapter,
): { ok: true; apiKey: string } | { ok: false; error: string } {
	const raw = encryptedBase64?.trim();
	if (!raw) {
		return { ok: false, error: "尚未保存加密 API Key，请输入 API Key 后保存。" };
	}
	if (!storage.isEncryptionAvailable()) {
		return {
			ok: false,
			error: "当前系统不支持安全加密存储（safeStorage 不可用），无法解密已保存的 API Key，请改用环境变量模式。",
		};
	}
	try {
		const buf = Buffer.from(raw, "base64");
		const decrypted = storage.decryptString(buf).trim();
		if (!decrypted) {
			return { ok: false, error: "已保存的 API Key 解密结果为空，请重新输入并保存。" };
		}
		return { ok: true, apiKey: decrypted };
	} catch (err) {
		return {
			ok: false,
			error: `无法解密已保存的 API Key（系统密钥环可能已变更），请重新输入：${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

export function sanitizeTelegramChatIds(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of input) {
		if (typeof item !== "string" && typeof item !== "number") continue;
		const cleaned = String(item).trim();
		if (!cleaned || seen.has(cleaned)) continue;
		seen.add(cleaned);
		out.push(cleaned);
	}
	return out;
}

export function normalizeTelegramConfig(
	raw: Partial<TelegramBotConfig> | undefined,
	base?: TelegramBotConfig,
): TelegramBotConfig {
	const fallback = base ?? DEFAULT_TELEGRAM_BOT_CONFIG;
	const enabled = typeof raw?.enabled === "boolean" ? raw.enabled : fallback.enabled;
	const tokenEnvRaw = typeof raw?.tokenEnv === "string" ? raw.tokenEnv.trim() : fallback.tokenEnv;
	const tokenEnv = tokenEnvRaw || DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv;
	const allowedChatIds =
		raw?.allowedChatIds !== undefined
			? sanitizeTelegramChatIds(raw.allowedChatIds)
			: sanitizeTelegramChatIds(fallback.allowedChatIds);
	return {
		enabled,
		tokenEnv,
		allowedChatIds,
	};
}

export function resolveTelegramBotToken(
	config: Pick<TelegramBotConfig, "tokenEnv"> | undefined,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const envName = config?.tokenEnv?.trim() || DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv;
	if (!ENV_VAR_RE.test(envName)) return undefined;
	const value = env[envName]?.trim();
	return value ? value : undefined;
}

export function validateTelegramTokenEnvName(
	tokenEnv: string,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const trimmed = tokenEnv.trim();
	if (!trimmed || !ENV_VAR_RE.test(trimmed)) {
		return "Telegram 环境变量名格式无效（仅允许字母、数字和下划线，请勿直接填入 Bot Token 密钥）。";
	}
	if (!env[trimmed]?.trim()) {
		return `当前进程环境中未检测到 Telegram 环境变量 ${trimmed}，请先在启动前设置后再连接。`;
	}
	return undefined;
}

export function validateTelegramConfig(
	telegram: TelegramBotConfig | undefined,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (!telegram) return undefined;
	const tokenEnvTrimmed = telegram.tokenEnv.trim();
	if (tokenEnvTrimmed && !ENV_VAR_RE.test(tokenEnvTrimmed)) {
		return "Telegram 环境变量名格式无效（仅允许字母、数字和下划线，请勿直接填入 Bot Token 密钥）。";
	}
	for (const id of telegram.allowedChatIds) {
		if (!TELEGRAM_CHAT_ID_RE.test(id)) {
			return `Telegram Chat ID 格式无效（必须为纯数字 ID，群组可带负号）：${id}`;
		}
	}
	if (!telegram.enabled) return undefined;
	const envErr = validateTelegramTokenEnvName(tokenEnvTrimmed || DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv, env);
	if (envErr) return envErr;
	if (telegram.allowedChatIds.length === 0) {
		return "已启用 Telegram 机器人，请至少填写一个允许的 Chat ID，以免暴露本机运行时。";
	}
	return undefined;
}

export function sanitizeDomainList(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of input) {
		if (typeof item !== "string") continue;
		const cleaned = item.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
		if (!cleaned) continue;
		if (seen.has(cleaned)) continue;
		seen.add(cleaned);
		out.push(cleaned);
	}
	return out;
}

export function validateWebDomainEntry(domain: string): string | undefined {
	if (!domain) return "域名不能为空。";
	if (/[\s\x00-\x1f]/.test(domain)) return `域名格式无效（包含空白或控制字符）：${domain}`;
	if (/^[a-z]+:\/\//i.test(domain) || domain.includes("/") || domain.includes("?") || domain.includes("#")) {
		return `请填写纯域名（如 docs.example.com），不要包含协议或路径：${domain}`;
	}
	if (domain.includes("*") || domain.includes(":")) {
		return `域名不支持通配符或端口（子域名会自动匹配）：${domain}`;
	}
	return undefined;
}

export function validateBrowserCdpUrl(rawUrl: string | undefined): string | undefined {
	const trimmed = rawUrl?.trim() ?? "";
	if (!trimmed) return undefined;
	if (/[\s\x00-\x1f]/.test(trimmed)) {
		return "CDP 地址不能包含空白或控制字符。";
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return `CDP 地址格式无效，请填写如 http://127.0.0.1:9222 的完整地址：${trimmed}`;
	}
	if (
		parsed.protocol !== "http:" &&
		parsed.protocol !== "https:" &&
		parsed.protocol !== "ws:" &&
		parsed.protocol !== "wss:"
	) {
		return `CDP 地址仅支持 http://、https://、ws:// 或 wss:// 协议：${trimmed}`;
	}
	return undefined;
}

export function validateWebConfig(config: Pick<DesktopConfig, "webAllowedDomains">): string | undefined {
	for (const domain of config.webAllowedDomains ?? []) {
		const err = validateWebDomainEntry(domain);
		if (err) return err;
	}
	return undefined;
}

function sanitizeMcpEnabled(input: unknown, fallback?: Record<string, boolean>): Record<string, boolean> {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return fallback ? { ...fallback } : {};
	}
	const out: Record<string, boolean> = {};
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		if (SERVER_ID_RE.test(k) && typeof v === "boolean") {
			out[k] = v;
		}
	}
	return out;
}

export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = {
	baseUrl: "",
	modelId: "",
	api: "openai-responses",
	authMode: "keyless",
	apiKeyEnv: "OPENAI_API_KEY",
	fastModel: { ...DEFAULT_FAST_MODEL_CONFIG },
	telegram: { ...DEFAULT_TELEGRAM_BOT_CONFIG, allowedChatIds: [] },
	readDirs: [],
	writeDirs: [],
	theme: "system",
	memoryEnabled: true,
	shellEnabled: false,
	codeExecutionEnabled: false,
	hideHintShown: false,
	mcpEnabled: {},
	webEnabled: true,
	webAllowedDomains: [],
	browserEnabled: true,
	browserHeadless: false,
	browserCdpUrl: "",
	fileWatcherEnabled: true,
	supportsVision: false,
	composerGhostTextEnabled: true,
	approvalMode: "ask",
};

export function normalizeModelConnectionConfig(
	raw: Partial<ModelConnectionConfig> | undefined,
	fallback: ModelConnectionConfig,
): ModelConnectionConfig {
	const api: SupportedCustomApi =
		raw?.api === "openai-completions" || raw?.api === "openai-responses" ? raw.api : fallback.api;
	const authMode: AuthMode =
		raw?.authMode === "env" || raw?.authMode === "keyless" || raw?.authMode === "stored"
			? raw.authMode
			: fallback.authMode;
	const apiKeyEnvRaw = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : fallback.apiKeyEnv;
	const apiKeyEnv = ENV_VAR_RE.test(apiKeyEnvRaw) ? apiKeyEnvRaw : "OPENAI_API_KEY";
	const encryptedApiKey =
		raw?.encryptedApiKey !== undefined
			? typeof raw.encryptedApiKey === "string" && raw.encryptedApiKey.trim().length > 0
				? raw.encryptedApiKey.trim()
				: undefined
			: fallback.encryptedApiKey;
	return {
		baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl.trim() : fallback.baseUrl,
		modelId: typeof raw?.modelId === "string" ? raw.modelId.trim() : fallback.modelId,
		api,
		authMode,
		apiKeyEnv,
		...(encryptedApiKey ? { encryptedApiKey } : {}),
	};
}

export function validateModelConnectionConfig(
	cfg: ModelConnectionConfig,
	options?: { label?: string; emptyPrefix?: string; secretStorage?: SecretStorageAdapter },
): string | undefined {
	const label = options?.label ?? "";
	const modelLabel = label ? `${label}模型` : "模型";
	const qualPrefix = label ? `${label}模型` : "";
	const emptyPrefix = options?.emptyPrefix ?? "";
	if (!cfg.baseUrl) return `${emptyPrefix}请填写${modelLabel}服务地址（例如 http://127.0.0.1:8080/v1）。`;
	let parsed: URL;
	try {
		parsed = new URL(cfg.baseUrl);
	} catch {
		return `${modelLabel}服务地址格式无效，请填写完整的 http:// 或 https:// 地址。`;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return `${modelLabel}服务地址仅支持 http:// 或 https:// 协议。`;
	}
	if (!cfg.modelId) return `${emptyPrefix}请填写${modelLabel}名称。`;
	if (cfg.authMode === "keyless" && !isLoopbackBaseUrl(cfg.baseUrl) && !isBlockedWebHostname(parsed.hostname)) {
		return `${qualPrefix}免密钥模式仅允许本机回环或局域网地址（如 127.0.0.1 / localhost / 192.168.x.x）；公网远程地址请改用加密密钥或环境变量。`;
	}
	if (cfg.authMode === "env") {
		if (!ENV_VAR_RE.test(cfg.apiKeyEnv)) {
			return `${qualPrefix}环境变量名格式无效（仅允许字母、数字和下划线，且不接受直接填入密钥值）。`;
		}
		if (!process.env[cfg.apiKeyEnv]?.trim()) {
			return `当前进程环境中未检测到${qualPrefix}变量 ${cfg.apiKeyEnv}，请先在启动前设置后再连接。`;
		}
	}
	if (cfg.authMode === "stored") {
		if (!cfg.encryptedApiKey?.trim()) {
			return `请输入并保存${qualPrefix} API Key（使用系统安全加密存储），或切换为环境变量模式。`;
		}
		if (options?.secretStorage && !options.secretStorage.isEncryptionAvailable()) {
			return `当前系统不支持安全加密存储（safeStorage 不可用），请将${qualPrefix}切换为环境变量模式。`;
		}
	}
	return undefined;
}

function inspectModelConnection(cfg: Pick<ModelConnectionConfig, "baseUrl" | "apiKeyEnv">): {
	envVarPresent: boolean;
	isLoopback: boolean;
} {
	return {
		envVarPresent: Boolean(cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]?.trim()),
		isLoopback: cfg.baseUrl ? isLoopbackBaseUrl(cfg.baseUrl) : false,
	};
}

export function normalizeFastModelConfig(
	raw: Partial<FastModelConfig> | undefined,
	base?: FastModelConfig,
): FastModelConfig {
	const fallback = base ?? DEFAULT_FAST_MODEL_CONFIG;
	const enabled = typeof raw?.enabled === "boolean" ? raw.enabled : fallback.enabled;
	return {
		enabled,
		...normalizeModelConnectionConfig(raw, fallback),
	};
}

export function isFastModelConfigured(
	fastModel: FastModelConfig | undefined,
	secretStorage?: SecretStorageAdapter,
): boolean {
	if (!fastModel || !fastModel.enabled) return false;
	return (
		Boolean(fastModel.baseUrl.trim() && fastModel.modelId.trim()) &&
		validateFastModelConfig(fastModel, secretStorage) === undefined
	);
}

export function validateFastModelConfig(
	fastModel: FastModelConfig | undefined,
	secretStorage?: SecretStorageAdapter,
): string | undefined {
	// Zero mandatory configuration friction: disabled or empty fast model seamlessly falls back to the main model.
	if (!fastModel || !fastModel.enabled) return undefined;
	return validateModelConnectionConfig(fastModel, {
		label: "轻量",
		emptyPrefix: "已启用轻量模型，",
		secretStorage,
	});
}

function sanitizeDirList(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of input) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || trimmed.includes("\0")) continue;
		if (/^(\\\\|\/\/)/.test(trimmed)) continue;
		const resolved = path.resolve(trimmed);
		const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(resolved);
	}
	return out;
}

export function normalizeDesktopConfig(raw: Partial<DesktopConfig> | undefined, base?: DesktopConfig): DesktopConfig {
	const fallback = base ?? DEFAULT_DESKTOP_CONFIG;
	const modelConn = normalizeModelConnectionConfig(raw, fallback);
	const theme: ThemeMode =
		raw?.theme === "light" || raw?.theme === "dark" || raw?.theme === "system" ? raw.theme : fallback.theme;

	const lastSessionId =
		typeof raw?.lastSessionId === "string" && raw.lastSessionId.trim().length > 0
			? raw.lastSessionId.trim()
			: fallback.lastSessionId;

	const memoryEnabled = typeof raw?.memoryEnabled === "boolean" ? raw.memoryEnabled : (fallback.memoryEnabled ?? true);
	const shellEnabled = typeof raw?.shellEnabled === "boolean" ? raw.shellEnabled : (fallback.shellEnabled ?? false);
	const codeExecutionEnabled =
		typeof raw?.codeExecutionEnabled === "boolean"
			? raw.codeExecutionEnabled
			: (fallback.codeExecutionEnabled ?? false);
	const hideHintShown =
		typeof raw?.hideHintShown === "boolean" ? raw.hideHintShown : (fallback.hideHintShown ?? false);
	const mcpEnabled =
		raw?.mcpEnabled !== undefined ? sanitizeMcpEnabled(raw.mcpEnabled) : sanitizeMcpEnabled(fallback.mcpEnabled);
	const webEnabled = typeof raw?.webEnabled === "boolean" ? raw.webEnabled : (fallback.webEnabled ?? true);
	const webAllowedDomains =
		raw?.webAllowedDomains !== undefined
			? sanitizeDomainList(raw.webAllowedDomains)
			: sanitizeDomainList(fallback.webAllowedDomains);
	const browserEnabled =
		typeof raw?.browserEnabled === "boolean" ? raw.browserEnabled : (fallback.browserEnabled ?? true);
	const browserHeadless =
		typeof raw?.browserHeadless === "boolean" ? raw.browserHeadless : (fallback.browserHeadless ?? false);
	const browserCdpUrl =
		typeof raw?.browserCdpUrl === "string" ? raw.browserCdpUrl.trim() : (fallback.browserCdpUrl ?? "");
	const fileWatcherEnabled =
		typeof raw?.fileWatcherEnabled === "boolean" ? raw.fileWatcherEnabled : (fallback.fileWatcherEnabled ?? true);

	const supportsVision =
		typeof raw?.supportsVision === "boolean" ? raw.supportsVision : (fallback.supportsVision ?? false);
	const composerGhostTextEnabled =
		typeof raw?.composerGhostTextEnabled === "boolean"
			? raw.composerGhostTextEnabled
			: (fallback.composerGhostTextEnabled ?? true);
	const approvalMode: ApprovalMode =
		raw?.approvalMode === "ask" || raw?.approvalMode === "auto-edit"
			? raw.approvalMode
			: (fallback.approvalMode ?? "ask");
	const fastModel =
		raw?.fastModel !== undefined
			? normalizeFastModelConfig(raw.fastModel, fallback.fastModel)
			: normalizeFastModelConfig(undefined, fallback.fastModel);
	const telegram =
		raw?.telegram !== undefined
			? normalizeTelegramConfig(raw.telegram, fallback.telegram)
			: normalizeTelegramConfig(undefined, fallback.telegram);

	return {
		...modelConn,
		fastModel,
		telegram,
		readDirs: raw?.readDirs !== undefined ? sanitizeDirList(raw.readDirs) : [...fallback.readDirs],
		writeDirs: raw?.writeDirs !== undefined ? sanitizeDirList(raw.writeDirs) : [...fallback.writeDirs],
		theme,
		...(lastSessionId ? { lastSessionId } : {}),
		memoryEnabled,
		shellEnabled,
		codeExecutionEnabled,
		hideHintShown,
		mcpEnabled,
		webEnabled,
		webAllowedDomains,
		browserEnabled,
		browserHeadless,
		browserCdpUrl,
		fileWatcherEnabled,
		supportsVision,
		composerGhostTextEnabled,
		approvalMode,
	};
}

export function validateDesktopConfigForConnection(
	config: DesktopConfig,
	secretStorage?: SecretStorageAdapter,
): string | undefined {
	const webErr = validateWebConfig(config);
	if (webErr) return webErr;
	const cdpErr = validateBrowserCdpUrl(config.browserCdpUrl);
	if (cdpErr) return cdpErr;
	const mainErr = validateModelConnectionConfig(config, { secretStorage });
	if (mainErr) return mainErr;
	const fastErr = validateFastModelConfig(config.fastModel, secretStorage);
	if (fastErr) return fastErr;
	for (const dir of [...config.readDirs, ...config.writeDirs]) {
		try {
			const st = fs.statSync(dir);
			if (!st.isDirectory()) return `授权路径不是文件夹：${dir}`;
		} catch {
			return `授权文件夹不存在或无权访问：${dir}`;
		}
	}
	return undefined;
}

export function getConfigPath(userDataDir: string): string {
	return path.join(userDataDir, CONFIG_FILENAME);
}

export function loadDesktopConfig(userDataDir: string): DesktopConfig {
	const filePath = getConfigPath(userDataDir);
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		return normalizeDesktopConfig(parsed as Partial<DesktopConfig>);
	} catch {
		return { ...DEFAULT_DESKTOP_CONFIG };
	}
}

export function saveDesktopConfig(userDataDir: string, config: DesktopConfig): void {
	fs.mkdirSync(userDataDir, { recursive: true });
	const filePath = getConfigPath(userDataDir);
	// Never persist any plaintext API key value or legacy web provider fields.
	const normalizedTelegram = normalizeTelegramConfig(config.telegram);
	const safeTelegram: TelegramBotConfig = {
		enabled: normalizedTelegram.enabled,
		tokenEnv: ENV_VAR_RE.test(normalizedTelegram.tokenEnv)
			? normalizedTelegram.tokenEnv
			: DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv,
		allowedChatIds: normalizedTelegram.allowedChatIds.filter((id) => TELEGRAM_CHAT_ID_RE.test(id)),
	};
	const payload: DesktopConfig = {
		baseUrl: config.baseUrl,
		modelId: config.modelId,
		api: config.api,
		authMode: config.authMode,
		apiKeyEnv: config.apiKeyEnv,
		...(config.encryptedApiKey ? { encryptedApiKey: config.encryptedApiKey } : {}),
		fastModel: normalizeFastModelConfig(config.fastModel),
		telegram: safeTelegram,
		readDirs: config.readDirs,
		writeDirs: config.writeDirs,
		theme: config.theme,
		...(config.lastSessionId ? { lastSessionId: config.lastSessionId } : {}),
		memoryEnabled: config.memoryEnabled ?? true,
		shellEnabled: config.shellEnabled ?? false,
		codeExecutionEnabled: config.codeExecutionEnabled ?? false,
		hideHintShown: config.hideHintShown ?? false,
		mcpEnabled: sanitizeMcpEnabled(config.mcpEnabled),
		webEnabled: config.webEnabled !== false,
		webAllowedDomains: sanitizeDomainList(config.webAllowedDomains),
		browserEnabled: config.browserEnabled !== false,
		browserHeadless: config.browserHeadless === true,
		browserCdpUrl: (config.browserCdpUrl ?? "").trim(),
		fileWatcherEnabled: config.fileWatcherEnabled !== false,
		supportsVision: config.supportsVision === true,
		composerGhostTextEnabled: config.composerGhostTextEnabled !== false,
		approvalMode: config.approvalMode === "auto-edit" ? "auto-edit" : "ask",
	};
	const tmpPath = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
	fs.renameSync(tmpPath, filePath);
}

export function toConfigView(
	config: DesktopConfig,
	dbPath: string,
	error?: string,
	secretStorage?: SecretStorageAdapter,
): DesktopConfigView {
	const mainConn = inspectModelConnection(config);
	const configured = validateDesktopConfigForConnection(config, secretStorage) === undefined;
	const fast = normalizeFastModelConfig(config.fastModel);
	const fastModelConfigured = isFastModelConfigured(fast, secretStorage);
	const fastConn = inspectModelConnection(fast);
	const telegram = normalizeTelegramConfig(config.telegram);
	const telegramTokenEnvPresent = Boolean(resolveTelegramBotToken(telegram));
	const { encryptedApiKey: mainEncrypted, ...safeConfig } = config;
	const { encryptedApiKey: fastEncrypted, ...safeFast } = fast;
	return {
		...safeConfig,
		fastModel: safeFast,
		telegram,
		configured,
		envVarPresent: mainConn.envVarPresent,
		hasStoredApiKey: Boolean(mainEncrypted?.trim()),
		safeStorageAvailable: secretStorage ? secretStorage.isEncryptionAvailable() : false,
		fastModelConfigured,
		fastModelEnvVarPresent: fastConn.envVarPresent,
		fastModelHasStoredApiKey: Boolean(fastEncrypted?.trim()),
		fastModelIsLoopback: fastConn.isLoopback,
		telegramTokenEnvPresent,
		dbPath,
		isLoopback: mainConn.isLoopback,
		...(error ? { error } : {}),
	};
}
