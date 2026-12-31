import fs from "node:fs";
import path from "node:path";
import { isLoopbackBaseUrl } from "../../host/secretary-host.ts";
import type { SupportedCustomApi } from "../../model/index.ts";
import type { WebSearchProviderKind } from "../../tools/index.ts";
import type { AuthMode, DesktopConfig, DesktopConfigView, ThemeMode } from "../shared/contracts.ts";

const CONFIG_FILENAME = "desktop-config.json";
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,63}$/i;
const SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SEARCH_PROVIDERS = new Set<WebSearchProviderKind>(["auto", "bing-rss", "brave", "tavily", "none"]);

function sanitizeSearchProvider(input: unknown, fallback: WebSearchProviderKind): WebSearchProviderKind {
	return typeof input === "string" && SEARCH_PROVIDERS.has(input as WebSearchProviderKind)
		? (input as WebSearchProviderKind)
		: fallback;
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
	if (
		domain === "localhost" ||
		domain.endsWith(".localhost") ||
		domain.endsWith(".local") ||
		domain.endsWith(".internal")
	) {
		return `不允许将本机/内网域名加入联网白名单：${domain}`;
	}
	return undefined;
}

export function validateWebConfig(
	config: Pick<DesktopConfig, "webAllowedDomains" | "webSearchProvider" | "webSearchApiKeyEnv">,
): string | undefined {
	for (const domain of config.webAllowedDomains ?? []) {
		const err = validateWebDomainEntry(domain);
		if (err) return err;
	}
	const keyEnv = (config.webSearchApiKeyEnv ?? "").trim();
	if (keyEnv && !ENV_VAR_RE.test(keyEnv)) {
		return "搜索 API 密钥环境变量名格式无效（仅允许填写变量名如 BRAVE_API_KEY，切勿粘贴密钥原文）。";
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
	webSearchProvider: "auto",
	webSearchApiKeyEnv: "",
	supportsVision: false,
};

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
	const webSearchProvider = sanitizeSearchProvider(raw?.webSearchProvider, fallback.webSearchProvider ?? "auto");
	const rawWebKeyEnv =
		typeof raw?.webSearchApiKeyEnv === "string" ? raw.webSearchApiKeyEnv.trim() : (fallback.webSearchApiKeyEnv ?? "");
	// Keep raw invalid value only when passed explicitly so validateWebConfig can surface a clear error
	// instead of silently discarding a pasted key or typo. On load from disk, sanitize safely.
	const webSearchApiKeyEnv = rawWebKeyEnv;

	const supportsVision =
		typeof raw?.supportsVision === "boolean" ? raw.supportsVision : (fallback.supportsVision ?? false);

	return {
		baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl.trim() : fallback.baseUrl,
		modelId: typeof raw?.modelId === "string" ? raw.modelId.trim() : fallback.modelId,
		api,
		authMode,
		apiKeyEnv,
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
		webSearchProvider,
		webSearchApiKeyEnv,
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
		const parsed = JSON.parse(raw) as Partial<DesktopConfig>;
		const normalized = normalizeDesktopConfig(parsed);
		// Never load a malformed webSearchApiKeyEnv value from disk.
		if (normalized.webSearchApiKeyEnv && !ENV_VAR_RE.test(normalized.webSearchApiKeyEnv)) {
			normalized.webSearchApiKeyEnv = "";
		}
		return normalized;
	} catch {
		return { ...DEFAULT_DESKTOP_CONFIG };
	}
}

export function saveDesktopConfig(userDataDir: string, config: DesktopConfig): void {
	fs.mkdirSync(userDataDir, { recursive: true });
	const filePath = getConfigPath(userDataDir);
	// Never persist any API key value — only protocol, URL, model id, authMode, and env var name.
	const payload: DesktopConfig = {
		baseUrl: config.baseUrl,
		modelId: config.modelId,
		api: config.api,
		authMode: config.authMode,
		apiKeyEnv: config.apiKeyEnv,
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
		webSearchProvider: sanitizeSearchProvider(config.webSearchProvider, "auto"),
		webSearchApiKeyEnv:
			config.webSearchApiKeyEnv && ENV_VAR_RE.test(config.webSearchApiKeyEnv.trim())
				? config.webSearchApiKeyEnv.trim()
				: "",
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
	return {
		...config,
		configured,
		envVarPresent,
		dbPath,
		isLoopback,
		...(error ? { error } : {}),
	};
}
