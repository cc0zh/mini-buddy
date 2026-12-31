import { Globe, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { CapabilitiesView, DesktopConfig, DesktopConfigView } from "../../shared/contracts.ts";

interface WebSettingsSectionProps {
	config: DesktopConfigView;
	webCaps?: CapabilitiesView["web"];
	onSaveWeb: (patch: Partial<DesktopConfig>) => Promise<{ ok: boolean; error?: string }>;
}

export function WebSettingsSection({ config, webCaps, onSaveWeb }: WebSettingsSectionProps) {
	const [enabled, setEnabled] = useState(config.webEnabled === true);
	const [domainsText, setDomainsText] = useState((config.webAllowedDomains ?? []).join("\n"));
	const [busy, setBusy] = useState(false);
	const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

	useEffect(() => {
		setEnabled(config.webEnabled === true);
		setDomainsText((config.webAllowedDomains ?? []).join("\n"));
	}, [config.webEnabled, config.webAllowedDomains]);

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
	const statusPillLabel = webCaps?.enabled ? "已开启" : "已关闭";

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
						{webCaps?.enabled && <span className="pill blue">{webCaps.searchModeLabel}</span>}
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
					默认关闭。启用后仅 Worker 可调用与 EnsoCode 协议一致的只读 <code>web_search</code> 与{" "}
					<code>web_fetch</code>；秘书仍无联网执行权限。
				</div>
				<div className="field-hint" style={{ marginTop: 4 }}>
					<strong>外发范围与回退说明：</strong>
					<code>web_search</code> 仅接受 <code>query</code> 参数，优先复用当前会话模型自带的原生搜索（仅限 OpenAI
					Responses、Anthropic Messages、Google Generative AI 或精确 <code>api.x.ai</code> 的 Completions
					端点，普通兼容网关不假定支持）；不可用或失败时回退至第三方免密钥 <strong>Exa MCP</strong>（
					<code>{webCaps?.fallbackEndpoint ?? "https://mcp.exa.ai/mcp?tools=web_search_exa"}</code>
					）。回退请求<strong>仅发送检索词 query</strong>，绝不附带模型密钥、本地文件、其他会话消息或私有配置。
				</div>
				<div className="field-hint" style={{ marginTop: 4 }}>
					<code>web_fetch</code> 抓取公开 HTTP(S) 网页为 Markdown/文本并支持 <code>offset</code> 字符分页（50,000
					字符/页，5 MB / 30 s / 5
					跳上限），自动阻止本机/内网/保留地址并逐跳复核重定向；网页正文统一标记为不可信外部数据。
				</div>

				<div className="field" style={{ marginTop: 8 }}>
					<label htmlFor="mb-web-domains">宿主域名白名单（可选，每行或逗号分隔）</label>
					<textarea
						id="mb-web-domains"
						rows={2}
						placeholder={"例如：\ndocs.example.com\nexample.org"}
						value={domainsText}
						onChange={(e) => setDomainsText(e.target.value)}
					/>
					<span className="field-hint">
						作为独立宿主权限层生效：留空允许任意公开 HTTP(S) 域名；填写后仅允许列表内域名及其子域名，
						<code>web_fetch</code> 跳转与 <code>web_search</code> 来源结果都会被严格过滤。拒绝本机/内网/保留地址。
					</span>
				</div>

				<div
					style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8, gap: 8 }}
				>
					<span className="field-hint" style={{ display: "flex", alignItems: "center", gap: 4 }}>
						<ShieldCheck size={12} />
						关闭或变更后立即生效，请勿在检索词中包含私密资料。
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
