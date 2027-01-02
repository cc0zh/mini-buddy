import fs from "node:fs";
import path from "node:path";
import { isLoopbackBaseUrl } from "../../host/secretary-host.ts";
import type { SupportedCustomApi } from "../../model/index.ts";
import { isBlockedWebHostname } from "../../tools/index.ts";
import type { AuthMode, DesktopConfig, DesktopConfigView, FastModelConfig, ThemeMode } from "../shared/contracts.ts";

const CONFIG_FILENAME = "desktop-config.json";
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,63}$/i;
const SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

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
	if (isBlockedWebHostname(domain)) {
		return `不允许将本机、内网或保留地址/域名加入联网白名单：${domain}`;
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

export const DEFAULT_FAST_MODEL_CONFIG: FastModelConfig = {
	enabled: false,
	baseUrl: "",
	modelId: "",
	api: "openai-responses",
	authMode: "keyless",
	apiKeyEnv: "OPENAI_API_KEY",
};

export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = {
	baseUrl: "",
	modelId: "",
	api: "openai-responses",
	authMode: "keyless",
	apiKeyEnv: "OPENAI_API_KEY",
	fastModel: { ...DEFAULT_FAST_MODEL_CONFIG },
	readDirs: [],
	writeDirs: [],
	theme: "system",
	memoryEnabled: true,
	shellEnabled: false,
	codeExecutionEnabled: false,
	hideHintShown: false,
	mcpEnabled: {},
	webEnabled: false,
	webAllowedDomains: [],
	supportsVision: false,
};

export function normalizeFastModelConfig(
	raw: Partial<FastModelConfig> | undefined,
	base?: FastModelConfig,
): FastModelConfig {
	const fallback = base ?? DEFAULT_FAST_MODEL_CONFIG;
	const enabled = typeof raw?.enabled === "boolean" ? raw.enabled : fallback.enabled;
	const api: SupportedCustomApi =
		raw?.api === "openai-completions" || raw?.api === "openai-responses" ? raw.api : fallback.api;
	const authMode: AuthMode = raw?.authMode === "env" || raw?.authMode === "keyless" ? raw.authMode : fallback.authMode;
	const apiKeyEnvRaw = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : fallback.apiKeyEnv;
	const apiKeyEnv = ENV_VAR_RE.test(apiKeyEnvRaw) ? apiKeyEnvRaw : "OPENAI_API_KEY";
	return {
		enabled,
		baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl.trim() : fallback.baseUrl,
		modelId: typeof raw?.modelId === "string" ? raw.modelId.trim() : fallback.modelId,
		api,
		authMode,
		apiKeyEnv,
	};
}

export function isFastModelConfigured(fastModel: FastModelConfig | undefined): boolean {
	if (!fastModel || !fastModel.enabled) return false;
	return (
		Boolean(fastModel.baseUrl.trim() && fastModel.modelId.trim()) && validateFastModelConfig(fastModel) === undefined
	);
}

export function validateFastModelConfig(fastModel: FastModelConfig | undefined): string | undefined {
	// Zero mandatory configuration friction: disabled or empty fast model seamlessly falls back to the main model.
	if (!fastModel || !fastModel.enabled) return undefined;
	if (!fastModel.baseUrl) return "已启用轻量模型，请填写轻量模型服务地址（例如 http://127.0.0.1:8080/v1）。";
	let parsed: URL;
	try {
		parsed = new URL(fastModel.baseUrl);
	} catch {
		return "轻量模型服务地址格式无效，请填写完整的 http:// 或 https:// 地址。";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return "轻量模型服务地址仅支持 http:// 或 https:// 协议。";
	}
	if (!fastModel.modelId) return "已启用轻量模型，请填写轻量模型名称。";
	if (fastModel.authMode === "keyless" && !isLoopbackBaseUrl(fastModel.baseUrl)) {
		return "轻量模型免密钥模式仅允许本机回环地址（127.0.0.1 / localhost / ::1）；远程地址请改用环境变量名。";
	}
	if (fastModel.authMode === "env") {
		if (!ENV_VAR_RE.test(fastModel.apiKeyEnv)) {
			return "轻量模型环境变量名格式无效（仅允许字母、数字和下划线，且不接受直接填入密钥值）。";
		}
		if (!process.env[fastModel.apiKeyEnv]?.trim()) {
			return `当前进程环境中未检测到轻量模型变量 ${fastModel.apiKeyEnv}，请先在启动前设置后再连接。`;
		}
	}
	return undefined;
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
	const api: SupportedCustomApi =
		raw?.api === "openai-completions" || raw?.api === "openai-responses" ? raw.api : fallback.api;
	const authMode: AuthMode = raw?.authMode === "env" || raw?.authMode === "keyless" ? raw.authMode : fallback.authMode;
	const theme: ThemeMode =
		raw?.theme === "light" || raw?.theme === "dark" || raw?.theme === "system" ? raw.theme : fallback.theme;
	const apiKeyEnvRaw = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : fallback.apiKeyEnv;
	const apiKeyEnv = ENV_VAR_RE.test(apiKeyEnvRaw) ? apiKeyEnvRaw : "OPENAI_API_KEY";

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
	const webEnabled = typeof raw?.webEnabled === "boolean" ? raw.webEnabled : (fallback.webEnabled ?? false);
	const webAllowedDomains =
		raw?.webAllowedDomains !== undefined
			? sanitizeDomainList(raw.webAllowedDomains)
			: sanitizeDomainList(fallback.webAllowedDomains);

	const supportsVision =
		typeof raw?.supportsVision === "boolean" ? raw.supportsVision : (fallback.supportsVision ?? false);
	const fastModel =
		raw?.fastModel !== undefined
			? normalizeFastModelConfig(raw.fastModel, fallback.fastModel)
			: normalizeFastModelConfig(undefined, fallback.fastModel);

	return {
		baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl.trim() : fallback.baseUrl,
		modelId: typeof raw?.modelId === "string" ? raw.modelId.trim() : fallback.modelId,
		api,
		authMode,
		apiKeyEnv,
		fastModel,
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
		supportsVision,
	};
}

export function validateDesktopConfigForConnection(config: DesktopConfig): string | undefined {
	const webErr = validateWebConfig(config);
	if (webErr) return webErr;
	if (!config.baseUrl) return "请填写模型服务地址（例如 http://127.0.0.1:8080/v1）。";
	let parsed: URL;
	try {
		parsed = new URL(config.baseUrl);
	} catch {
		return "模型服务地址格式无效，请填写完整的 http:// 或 https:// 地址。";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return "模型服务地址仅支持 http:// 或 https:// 协议。";
	}
	if (!config.modelId) return "请填写模型名称。";
	if (config.authMode === "keyless" && !isLoopbackBaseUrl(config.baseUrl)) {
		return "免密钥模式仅允许本机回环地址（127.0.0.1 / localhost / ::1）；远程地址请改用环境变量名。";
	}
	if (config.authMode === "env") {
		if (!ENV_VAR_RE.test(config.apiKeyEnv)) {
			return "环境变量名格式无效（仅允许字母、数字和下划线，且不接受直接填入密钥值）。";
		}
		if (!process.env[config.apiKeyEnv]?.trim()) {
			return `当前进程环境中未检测到变量 ${config.apiKeyEnv}，请先在启动前设置后再连接。`;
		}
	}
	const fastErr = validateFastModelConfig(config.fastModel);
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
		const normalized = normalizeDesktopConfig(parsed as Partial<DesktopConfig>);
		// Legacy migration safety: NEVER treat consent under the old search-provider config
		// as automatic consent to send queries to the new Exa MCP fallback service.
		// Preserve any host domain allowlist as-is, and reset webEnabled to false until re-enabled.
		const hasLegacyWebKeys = "webSearchProvider" in parsed || "webSearchApiKeyEnv" in parsed;
		if (hasLegacyWebKeys && normalized.webEnabled) {
			normalized.webEnabled = false;
		}
		return normalized;
	} catch {
		return { ...DEFAULT_DESKTOP_CONFIG };
	}
}

export function saveDesktopConfig(userDataDir: string, config: DesktopConfig): void {
	fs.mkdirSync(userDataDir, { recursive: true });
	const filePath = getConfigPath(userDataDir);
	// Never persist any API key value or legacy web provider fields.
	const payload: DesktopConfig = {
		baseUrl: config.baseUrl,
		modelId: config.modelId,
		api: config.api,
		authMode: config.authMode,
		apiKeyEnv: config.apiKeyEnv,
		fastModel: normalizeFastModelConfig(config.fastModel),
		readDirs: config.readDirs,
		writeDirs: config.writeDirs,
		theme: config.theme,
		...(config.lastSessionId ? { lastSessionId: config.lastSessionId } : {}),
		memoryEnabled: config.memoryEnabled ?? true,
		shellEnabled: config.shellEnabled ?? false,
		codeExecutionEnabled: config.codeExecutionEnabled ?? false,
		hideHintShown: config.hideHintShown ?? false,
		mcpEnabled: sanitizeMcpEnabled(config.mcpEnabled),
		webEnabled: config.webEnabled === true,
		webAllowedDomains: sanitizeDomainList(config.webAllowedDomains),
		supportsVision: config.supportsVision === true,
	};
	const tmpPath = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
	fs.renameSync(tmpPath, filePath);
}

export function toConfigView(config: DesktopConfig, dbPath: string, error?: string): DesktopConfigView {
	const envVarPresent = Boolean(config.apiKeyEnv && process.env[config.apiKeyEnv]?.trim());
	const isLoopback = config.baseUrl ? isLoopbackBaseUrl(config.baseUrl) : false;
	const configured = validateDesktopConfigForConnection(config) === undefined;
	const fast = normalizeFastModelConfig(config.fastModel);
	const fastModelConfigured = isFastModelConfigured(fast);
	const fastModelEnvVarPresent = Boolean(fast.apiKeyEnv && process.env[fast.apiKeyEnv]?.trim());
	const fastModelIsLoopback = fast.baseUrl ? isLoopbackBaseUrl(fast.baseUrl) : false;
	return {
		...config,
		fastModel: fast,
		configured,
		envVarPresent,
		fastModelConfigured,
		fastModelEnvVarPresent,
		fastModelIsLoopback,
		dbPath,
		isLoopback,
		...(error ? { error } : {}),
	};
}
