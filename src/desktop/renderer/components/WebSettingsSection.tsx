import { Globe, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { WebSearchProviderKind } from "../../../tools/index.ts";
import type { CapabilitiesView, DesktopConfig, DesktopConfigView } from "../../shared/contracts.ts";

interface WebSettingsSectionProps {
	config: DesktopConfigView;
	webCaps?: CapabilitiesView["web"];
	onSaveWeb: (patch: Partial<DesktopConfig>) => Promise<{ ok: boolean; error?: string }>;
}

const PROVIDER_OPTIONS: Array<{ value: WebSearchProviderKind; label: string; defaultEnv?: string }> = [
	{ value: "auto", label: "自动（免密钥公开检索 bing-rss）" },
	{ value: "bing-rss", label: "Bing RSS（免密钥公开检索）" },
	{ value: "brave", label: "Brave Search（需环境变量密钥）", defaultEnv: "BRAVE_API_KEY" },
	{ value: "tavily", label: "Tavily Search（需环境变量密钥）", defaultEnv: "TAVILY_API_KEY" },
	{ value: "none", label: "仅网页抓取（关闭 web_search）" },
];

export function WebSettingsSection({ config, webCaps, onSaveWeb }: WebSettingsSectionProps) {
	const [enabled, setEnabled] = useState(config.webEnabled === true);
	const [domainsText, setDomainsText] = useState((config.webAllowedDomains ?? []).join("\n"));
	const [provider, setProvider] = useState<WebSearchProviderKind>(config.webSearchProvider ?? "auto");
	const [apiKeyEnv, setApiKeyEnv] = useState(config.webSearchApiKeyEnv ?? "");
	const [busy, setBusy] = useState(false);
	const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

	useEffect(() => {
		setEnabled(config.webEnabled === true);
		setDomainsText((config.webAllowedDomains ?? []).join("\n"));
		setProvider(config.webSearchProvider ?? "auto");
		setApiKeyEnv(config.webSearchApiKeyEnv ?? "");
	}, [config.webEnabled, config.webAllowedDomains, config.webSearchProvider, config.webSearchApiKeyEnv]);

	const needsKeyEnv = provider === "brave" || provider === "tavily";
	const defaultEnvName = provider === "brave" ? "BRAVE_API_KEY" : provider === "tavily" ? "TAVILY_API_KEY" : "";

	const parseDomains = (raw: string): string[] =>
		raw
			.split(/[\n,;]+/)
			.map((s) => s.trim())
			.filter(Boolean);

	const apply = async (nextEnabled = enabled) => {
		setBusy(true);
		setFeedback(null);
		try {
			const res = await onSaveWeb({
				webEnabled: nextEnabled,
				webAllowedDomains: parseDomains(domainsText),
				webSearchProvider: provider,
				webSearchApiKeyEnv: needsKeyEnv ? apiKeyEnv.trim() : "",
			});
			if (res.ok) {
				setFeedback({
					kind: "ok",
					text: nextEnabled ? "已保存联网设置并应用到 Worker。" : "已关闭联网访问，撤销立即生效。",
				});
			} else {
				setFeedback({ kind: "error", text: res.error ?? "保存联网设置失败。" });
			}
		} finally {
			setBusy(false);
		}
	};

	const statusPillClass = webCaps?.enabled ? "pill green" : "pill";
	const statusPillLabel = webCaps?.enabled ? "已开启" : "默认关闭";

	return (
		<div className="cap-section" data-testid="web-settings-section">
			<div className="cap-section-title">
				<Globe size={13} />
				<span>公开联网检索与网页读取</span>
			</div>
			<div className="cap-card">
				<div className="cap-card-head">
					<div className="cap-badges">
						<strong>Worker 联网访问</strong>
						<span className={statusPillClass}>{statusPillLabel}</span>
						{webCaps?.enabled && webCaps.searchAvailable && (
							<span className="pill blue">{webCaps.searchProviderLabel}</span>
						)}
					</div>
					<button
						type="button"
						className={`btn btn-sm${enabled ? "" : " btn-primary"}`}
						disabled={busy}
						onClick={() => {
							const next = !enabled;
							setEnabled(next);
							void apply(next);
						}}
					>
						{enabled ? "关闭联网" : "启用联网"}
					</button>
				</div>

				<div className="field-hint">
					默认关闭。启用后仅 Worker 可使用只读 <code>web_fetch</code> 与按需 <code>web_search</code>
					；秘书仍无联网执行权限。仅允许公开
					HTTP(S)，自动阻止本机/内网/保留地址并逐跳复核重定向；网页正文一律标记为不可信外部数据。
				</div>

				{webCaps?.warning && (
					<div className="error-banner" style={{ margin: "6px 0 0" }}>
						<span>{webCaps.warning}</span>
					</div>
				)}

				<div className="field" style={{ marginTop: 8 }}>
					<label htmlFor="mb-web-provider">搜索后端</label>
					<select
						id="mb-web-provider"
						value={provider}
						onChange={(e) => setProvider(e.target.value as WebSearchProviderKind)}
					>
						{PROVIDER_OPTIONS.map((opt) => (
							<option key={opt.value} value={opt.value}>
								{opt.label}
							</option>
						))}
					</select>
					<span className="field-hint">
						「自动」模式固定使用免密钥公开检索，绝不会静默读取或消耗本机其他应用的付费搜索 API 密钥。
					</span>
				</div>

				{needsKeyEnv && (
					<div className="field" style={{ marginTop: 8 }}>
						<label htmlFor="mb-web-key-env">搜索密钥环境变量名（只填变量名，切勿粘贴密钥原文）</label>
						<input
							id="mb-web-key-env"
							type="text"
							placeholder={defaultEnvName}
							value={apiKeyEnv}
							onChange={(e) => setApiKeyEnv(e.target.value)}
						/>
						<span className="field-hint">
							留空时将使用默认变量名 <code>{defaultEnvName}</code>
							。程序不会把密钥写入配置文件；未设置对应环境变量时 <code>web_search</code> 将明确报错。
						</span>
					</div>
				)}

				<div className="field" style={{ marginTop: 8 }}>
					<label htmlFor="mb-web-domains">域名白名单（可选，每行或逗号分隔）</label>
					<textarea
						id="mb-web-domains"
						rows={2}
						placeholder={"例如：\ndocs.example.com\nexample.org"}
						value={domainsText}
						onChange={(e) => setDomainsText(e.target.value)}
					/>
					<span className="field-hint">
						留空表示允许任意公开 HTTP(S) 域名；填写后仅允许列表内域名及其子域名，跳转或搜索结果都会被严格过滤。
					</span>
				</div>

				<div
					style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8, gap: 8 }}
				>
					<span className="field-hint" style={{ display: "flex", alignItems: "center", gap: 4 }}>
						<ShieldCheck size={12} />
						关闭或变更后将立即生效，请勿通过搜索发送本地私密资料。
					</span>
					<button type="button" className="btn btn-sm" disabled={busy} onClick={() => void apply(enabled)}>
						{busy ? "应用中…" : "保存联网设置"}
					</button>
				</div>

				{feedback && (
					<div
						className="field-hint"
						style={{
							marginTop: 6,
							color: feedback.kind === "error" ? "var(--accent-red)" : "var(--accent-green)",
						}}
					>
						{feedback.text}
					</div>
				)}
			</div>
		</div>
	);
}
