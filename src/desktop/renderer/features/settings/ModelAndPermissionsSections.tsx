import { CommandLineIcon, Delete02Icon, Folder01Icon, FolderAddIcon, Globe02Icon } from "@hugeicons/core-free-icons";
import type {
	ActionResult,
	AuthMode,
	CapabilitiesView,
	DesktopConfigView,
	FastModelConfig,
	RestartConfirmToken,
} from "../../../shared/contracts.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { Switch } from "../../ui/Switch.tsx";

export interface ExecuteHostActionOpts {
	label: string;
	successText: string;
	invoke: (confirm?: RestartConfirmToken) => Promise<ActionResult>;
	onSuccess?: () => Promise<void> | void;
	onCancel?: () => void;
	busySetter?: (busy: boolean) => void;
	confirm?: RestartConfirmToken;
}

function ModelConnectionFields({
	baseUrl,
	modelId,
	api,
	authMode,
	apiKeyEnv,
	baseUrlLabel,
	modelIdLabel,
	modelIdPlaceholder,
	testIds,
	onBaseUrlChange,
	onModelIdChange,
	onApiChange,
	onAuthModeChange,
	onApiKeyEnvChange,
}: {
	baseUrl: string;
	modelId: string;
	api: "openai-responses" | "openai-completions";
	authMode: AuthMode;
	apiKeyEnv: string;
	baseUrlLabel: string;
	modelIdLabel: string;
	modelIdPlaceholder: string;
	testIds?: {
		baseUrl?: string;
		modelId?: string;
		api?: string;
		authMode?: string;
		apiKeyEnv?: string;
	};
	onBaseUrlChange: (v: string) => void;
	onModelIdChange: (v: string) => void;
	onApiChange: (v: "openai-responses" | "openai-completions") => void;
	onAuthModeChange: (v: AuthMode) => void;
	onApiKeyEnvChange: (v: string) => void;
}) {
	return (
		<>
			<label className="k-field">
				<span>{baseUrlLabel}</span>
				<input
					type="text"
					data-testid={testIds?.baseUrl}
					className="k-input"
					placeholder="http://127.0.0.1:8080/v1"
					value={baseUrl}
					onChange={(e) => onBaseUrlChange(e.target.value)}
				/>
			</label>
			<div className="k-field-row">
				<label className="k-field">
					<span>{modelIdLabel}</span>
					<input
						type="text"
						data-testid={testIds?.modelId}
						className="k-input"
						placeholder={modelIdPlaceholder}
						value={modelId}
						onChange={(e) => onModelIdChange(e.target.value)}
					/>
				</label>
				<label className="k-field">
					<span>接口协议</span>
					<select
						data-testid={testIds?.api}
						className="k-input"
						value={api}
						onChange={(e) =>
							onApiChange(e.target.value === "openai-completions" ? "openai-completions" : "openai-responses")
						}
					>
						<option value="openai-responses">OpenAI Responses</option>
						<option value="openai-completions">OpenAI Chat Completions</option>
					</select>
				</label>
			</div>
			<div className="k-field-row">
				<label className="k-field">
					<span>认证方式</span>
					<select
						data-testid={testIds?.authMode}
						className="k-input"
						value={authMode}
						onChange={(e) => onAuthModeChange(e.target.value === "env" ? "env" : "keyless")}
					>
						<option value="keyless">免密钥（本机回环 / 局域网地址）</option>
						<option value="env">读取系统环境变量</option>
					</select>
				</label>
				{authMode === "env" && (
					<label className="k-field">
						<span>环境变量名（不保存密钥本身）</span>
						<input
							type="text"
							data-testid={testIds?.apiKeyEnv}
							className="k-input"
							placeholder="OPENAI_API_KEY"
							value={apiKeyEnv}
							onChange={(e) => onApiKeyEnvChange(e.target.value)}
						/>
					</label>
				)}
			</div>
		</>
	);
}

export function ModelSection({
	config,
	baseUrl,
	modelId,
	api,
	authMode,
	apiKeyEnv,
	supportsVision,
	fastModel,
	saving,
	onBaseUrlChange,
	onModelIdChange,
	onApiChange,
	onAuthModeChange,
	onApiKeyEnvChange,
	onSupportsVisionChange,
	onFastModelChange,
	onSave,
}: {
	config: DesktopConfigView;
	baseUrl: string;
	modelId: string;
	api: "openai-responses" | "openai-completions";
	authMode: AuthMode;
	apiKeyEnv: string;
	supportsVision: boolean;
	fastModel: FastModelConfig;
	saving: boolean;
	onBaseUrlChange: (v: string) => void;
	onModelIdChange: (v: string) => void;
	onApiChange: (v: "openai-responses" | "openai-completions") => void;
	onAuthModeChange: (v: AuthMode) => void;
	onApiKeyEnvChange: (v: string) => void;
	onSupportsVisionChange: (v: boolean) => void;
	onFastModelChange: (patch: Partial<FastModelConfig>) => void;
	onSave: () => Promise<void>;
}) {
	return (
		<div className="k-settings-sections">
			<section className="k-card-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">主模型连接状态</div>
						<div className="k-setting-desc">
							{config.configured
								? `已配置 · ${config.modelId}（${config.isLoopback ? "本机回环" : "远程地址"}）`
								: (config.error ?? "尚未完成模型连接设置")}
						</div>
					</div>
					<span className={`k-badge ${config.configured ? "is-ok" : "is-warn"}`}>
						{config.configured ? "已配置" : "待配置"}
					</span>
				</div>

				<div className="k-form-stack">
					<ModelConnectionFields
						baseUrl={baseUrl}
						modelId={modelId}
						api={api}
						authMode={authMode}
						apiKeyEnv={apiKeyEnv}
						baseUrlLabel="服务地址（Base URL）"
						modelIdLabel="模型名称"
						modelIdPlaceholder="gpt-4.1-mini"
						testIds={{ baseUrl: "input-base-url", modelId: "input-model-id" }}
						onBaseUrlChange={onBaseUrlChange}
						onModelIdChange={onModelIdChange}
						onApiChange={onApiChange}
						onAuthModeChange={onAuthModeChange}
						onApiKeyEnvChange={onApiKeyEnvChange}
					/>
					<div className="k-divider" />
					<div className="k-setting-row">
						<div>
							<div className="k-setting-label">模型支持视觉输入</div>
							<div className="k-setting-desc">开启后允许后台任务直接读取图片内容。</div>
						</div>
						<Switch checked={supportsVision} label="模型支持视觉输入" onChange={onSupportsVisionChange} />
					</div>
				</div>
			</section>

			<section className="k-card-section" data-testid="fast-model-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<span>轻量 / 快速模型（可选）</span>
							<span className={`k-badge ${config.fastModelConfigured ? "is-ok" : "is-neutral"}`}>
								{config.fastModelConfigured ? "已启用分层" : "自动回退主模型"}
							</span>
						</div>
						<div className="k-setting-desc">
							用于秘书路由、轻量直答、结果汇总与后台记忆提炼；复杂执行任务仍由主模型完成。不开启或留空时全部自动使用主模型。
						</div>
					</div>
					<div data-testid="toggle-fast-model">
						<Switch
							checked={fastModel.enabled}
							label="启用轻量 / 快速模型"
							onChange={(next) => onFastModelChange({ enabled: next })}
						/>
					</div>
				</div>

				{fastModel.enabled && (
					<div className="k-form-stack">
						<div className="k-divider" />
						<ModelConnectionFields
							baseUrl={fastModel.baseUrl}
							modelId={fastModel.modelId}
							api={fastModel.api}
							authMode={fastModel.authMode}
							apiKeyEnv={fastModel.apiKeyEnv}
							baseUrlLabel="快速模型服务地址（Base URL）"
							modelIdLabel="快速模型名称"
							modelIdPlaceholder="gpt-4.1-nano"
							testIds={{
								baseUrl: "input-fast-base-url",
								modelId: "input-fast-model-id",
								api: "select-fast-api",
								authMode: "select-fast-auth-mode",
								apiKeyEnv: "input-fast-api-key-env",
							}}
							onBaseUrlChange={(v) => onFastModelChange({ baseUrl: v })}
							onModelIdChange={(v) => onFastModelChange({ modelId: v })}
							onApiChange={(v) => onFastModelChange({ api: v })}
							onAuthModeChange={(v) => onFastModelChange({ authMode: v })}
							onApiKeyEnvChange={(v) => onFastModelChange({ apiKeyEnv: v })}
						/>
					</div>
				)}

				<div className="k-form-actions">
					<span className="k-hint">保存后会重启并重连本地运行时。</span>
					<button
						type="button"
						data-testid="btn-save-model"
						className="k-btn is-primary"
						disabled={saving}
						onClick={() => void onSave()}
					>
						{saving ? "连接中…" : "保存并连接"}
					</button>
				</div>
			</section>
		</div>
	);
}

export function FoldersSection({
	configured,
	readDirs,
	writeDirs,
	fileWatcherEnabled,
	watcherBusy,
	onToggleFileWatcher,
	onPickDir,
	onRemoveReadDir,
	onRemoveWriteDir,
}: {
	configured: boolean;
	readDirs: string[];
	writeDirs: string[];
	fileWatcherEnabled: boolean;
	watcherBusy: boolean;
	onToggleFileWatcher: (enabled: boolean) => Promise<void>;
	onPickDir: (kind: "read" | "write") => Promise<void>;
	onRemoveReadDir: (dir: string) => void;
	onRemoveWriteDir: (dir: string) => void;
}) {
	return (
		<div className="k-settings-sections">
			<section className="k-card-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">只读资料目录</div>
						<div className="k-setting-desc">允许读取与检索，不允许新建或修改文件。</div>
					</div>
					<button type="button" className="k-btn is-sm" onClick={() => void onPickDir("read")}>
						<AppIcon icon={FolderAddIcon} size={14} />
						<span>添加目录</span>
					</button>
				</div>
				{readDirs.length === 0 ? (
					<div className="k-hint">尚未添加只读目录。</div>
				) : (
					<div className="k-dir-list">
						{readDirs.map((dir) => (
							<div key={dir} className="k-dir-row">
								<AppIcon icon={Folder01Icon} size={14} className="k-tone-muted k-shrink-0" />
								<span className="k-dir-path" title={dir}>
									{dir}
								</span>
								<button
									type="button"
									className="k-icon-btn"
									aria-label={`移除目录 ${dir}`}
									onClick={() => onRemoveReadDir(dir)}
								>
									<AppIcon icon={Delete02Icon} size={13.5} />
								</button>
							</div>
						))}
					</div>
				)}
			</section>

			<section className="k-card-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">可写工作目录</div>
						<div className="k-setting-desc">允许新建和修订文件，但每次改动都会先弹出差异对比供你确认。</div>
					</div>
					<button type="button" className="k-btn is-sm" onClick={() => void onPickDir("write")}>
						<AppIcon icon={FolderAddIcon} size={14} />
						<span>添加目录</span>
					</button>
				</div>
				{writeDirs.length === 0 ? (
					<div className="k-hint">尚未添加可写目录。</div>
				) : (
					<div className="k-dir-list">
						{writeDirs.map((dir) => (
							<div key={dir} className="k-dir-row">
								<AppIcon icon={Folder01Icon} size={14} className="k-tone-muted k-shrink-0" />
								<span className="k-dir-path" title={dir}>
									{dir}
								</span>
								<button
									type="button"
									className="k-icon-btn"
									aria-label={`移除目录 ${dir}`}
									onClick={() => onRemoveWriteDir(dir)}
								>
									<AppIcon icon={Delete02Icon} size={13.5} />
								</button>
							</div>
						))}
					</div>
				)}
				{!configured && <div className="k-hint">目录已加入草稿，请前往「模型连接」保存并连接后生效。</div>}
			</section>

			<section className="k-card-section" data-testid="watcher-settings-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<span>实时监听目录文件变更</span>
							<span className={`k-badge ${fileWatcherEnabled ? "is-ok" : "is-neutral"}`}>
								{fileWatcherEnabled ? "已开启" : "已关闭"}
							</span>
						</div>
						<div className="k-setting-desc">
							自动防抖汇总已授权目录中的文件新增、修改与删除事件，默认忽略
							.git、node_modules、构建产物、临时文件与私钥文件。
						</div>
					</div>
					<div data-testid="toggle-watcher-btn">
						<Switch
							checked={fileWatcherEnabled}
							disabled={watcherBusy}
							label="实时监听目录文件变更"
							onChange={(next) => void onToggleFileWatcher(next)}
						/>
					</div>
				</div>
			</section>
		</div>
	);
}

export function WebSection({
	webEnabled,
	browserEnabled,
	browserHeadless,
	browserCdpUrl,
	domainsText,
	caps,
	saving,
	browserBusy,
	onDomainsTextChange,
	onBrowserCdpUrlChange,
	onSaveWeb,
	onToggleBrowser,
	onSaveBrowserSettings,
}: {
	webEnabled: boolean;
	browserEnabled: boolean;
	browserHeadless: boolean;
	browserCdpUrl: string;
	domainsText: string;
	caps: CapabilitiesView | null;
	saving: boolean;
	browserBusy: boolean;
	onDomainsTextChange: (v: string) => void;
	onBrowserCdpUrlChange: (v: string) => void;
	onSaveWeb: (nextEnabled?: boolean) => Promise<void>;
	onToggleBrowser: (nextEnabled: boolean) => Promise<void>;
	onSaveBrowserSettings: (nextHeadless?: boolean, nextCdpUrl?: string) => Promise<void>;
}) {
	const browserInfo = caps?.browser;
	return (
		<div className="k-settings-sections">
			<section className="k-card-section" data-testid="web-settings-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<AppIcon icon={Globe02Icon} size={14} className="k-tone-muted" />
							<span>启用联网检索与网页读取</span>
						</div>
						<div className="k-setting-desc">
							默认开启，支持访问公网与本机/局域网 HTTP(S) 服务。
							{caps?.web.searchModeLabel
								? `${caps.web.searchModeLabel}（仅发送检索词）。`
								: "优先模型原生搜索，失败时回退至免密钥 Exa MCP（仅发送检索词）。"}
						</div>
					</div>
					<div data-testid="toggle-web-btn">
						<Switch
							checked={webEnabled}
							disabled={saving}
							label="启用联网检索与网页读取"
							onChange={(next) => void onSaveWeb(next)}
						/>
					</div>
				</div>
				<div className="k-divider" />
				<label className="k-field">
					<span>允许访问的域名白名单（可选，每行一个）</span>
					<textarea
						id="k-web-domains"
						rows={3}
						className="k-textarea"
						placeholder={"留空表示不限制任何域名（含 localhost / 局域网）\n例如：\ndocs.example.com"}
						value={domainsText}
						onChange={(e) => onDomainsTextChange(e.target.value)}
					/>
					<span className="k-hint">留空则不做域名限制；填写后仅放行列表内域名。修改后请保存。</span>
				</label>
				<div className="k-form-actions">
					<span className="k-hint">关闭后立即撤销后台联网权限。</span>
					<button
						type="button"
						className="k-btn is-sm is-primary"
						disabled={saving}
						onClick={() => void onSaveWeb(webEnabled)}
					>
						保存域名设置
					</button>
				</div>
			</section>

			<section className="k-card-section" data-testid="browser-settings-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<AppIcon icon={Globe02Icon} size={14} className="k-tone-muted" />
							<span>浏览器自动化（Playwright · 仅 Worker）</span>
							<span
								className={`k-badge ${
									browserInfo?.available ? (browserEnabled ? "is-ok" : "is-neutral") : "is-warn"
								}`}
								data-testid="browser-availability-badge"
							>
								{browserInfo
									? browserInfo.cdpUrl
										? "CDP 接入模式"
										: browserInfo.embeddedAvailable && !browserInfo.headless
											? "内置浏览器就绪"
											: browserInfo.available
												? `内核就绪${browserInfo.executableLabel ? ` · ${browserInfo.executableLabel}` : ""}`
												: "未检测到内核"
									: "检测中…"}
							</span>
						</div>
						<div className="k-setting-desc">
							默认开启并在右侧面板使用内置持久化浏览器（保留 Cookie、登录态与 SSO），与 Worker
							共享同一页面，方便你随时观察或接管验证码与登录；支持 localhost、局域网与自签名证书。
						</div>
						{browserInfo && !browserInfo.available && browserInfo.reason && (
							<div className="k-hint" style={{ marginTop: 4 }}>
								{browserInfo.reason}
							</div>
						)}
					</div>
					<div data-testid="toggle-browser-btn">
						<Switch
							checked={browserEnabled}
							disabled={saving || browserBusy}
							label="启用浏览器自动化"
							onChange={(next) => void onToggleBrowser(next)}
						/>
					</div>
				</div>

				<div className="k-divider" />

				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">无头模式（后台静默运行）</div>
						<div className="k-setting-desc">
							默认关闭以显示真实浏览器窗口；开启后将在后台静默运行，不弹出浏览器界面。
						</div>
					</div>
					<div data-testid="toggle-browser-headless-btn">
						<Switch
							checked={browserHeadless}
							disabled={saving || browserBusy || Boolean(browserCdpUrl.trim())}
							label="无头模式"
							onChange={(next) => void onSaveBrowserSettings(next, browserCdpUrl)}
						/>
					</div>
				</div>

				<div className="k-divider" />

				<label className="k-field">
					<span>接入已有浏览器 CDP 地址（可选）</span>
					<input
						type="text"
						data-testid="input-browser-cdp-url"
						className="k-input"
						placeholder="http://127.0.0.1:9222"
						value={browserCdpUrl}
						onChange={(e) => onBrowserCdpUrlChange(e.target.value)}
					/>
					<span className="k-hint">
						留空时自动启动本机持久化浏览器；填写后直接复用你已打开的 Chrome/Chromium（断开时不会关闭你的浏览器）。
					</span>
				</label>
				<div className="k-form-actions">
					<span className="k-hint">修改 CDP 地址后请点击保存以应用。</span>
					<button
						type="button"
						data-testid="btn-save-browser"
						className="k-btn is-sm is-primary"
						disabled={saving || browserBusy}
						onClick={() => void onSaveBrowserSettings(browserHeadless, browserCdpUrl)}
					>
						保存浏览器设置
					</button>
				</div>
			</section>
		</div>
	);
}

export function ExecutionSection({
	config,
	caps,
	capBusyId,
	onSetCapBusyId,
	onExecuteHostAction,
	onReloadCaps,
}: {
	config: DesktopConfigView;
	caps: CapabilitiesView | null;
	capBusyId: string | null;
	onSetCapBusyId: (id: string | null) => void;
	onExecuteHostAction: (opts: ExecuteHostActionOpts) => Promise<void>;
	onReloadCaps: () => Promise<void>;
}) {
	const shellOn = Boolean(caps?.shellEnabled ?? config.shellEnabled);
	const codeOn = Boolean(caps?.codeExecutionEnabled ?? config.codeExecutionEnabled);

	return (
		<div className="k-settings-sections">
			<section className="k-card-section">
				<div className="k-setting-row" data-testid="cap-shell-card">
					<div>
						<div className="k-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<AppIcon icon={CommandLineIcon} size={14} className="k-tone-warn" />
							<span>允许调用本机命令行（Shell）</span>
							<span className={`k-badge ${shellOn ? "is-warn" : "is-neutral"}`}>
								{shellOn ? "需逐次审批" : "未启用"}
							</span>
						</div>
						<div className="k-setting-desc">
							{caps?.shellDialectLabel ? `当前环境：${caps.shellDialectLabel}。` : ""}
							以当前系统用户权限运行，并非文件沙箱；每次执行前都必须由你确认。
						</div>
					</div>
					<div data-testid="toggle-shell-btn">
						<Switch
							checked={shellOn}
							disabled={capBusyId === "shell"}
							label="允许调用本机命令行"
							onChange={(next) =>
								void onExecuteHostAction({
									label: next ? "启用命令行" : "关闭命令行",
									successText: next ? "已启用本机命令行（逐次审批）。" : "已关闭本机命令行。",
									invoke: (confirm) => window.miniBuddy.setShellEnabled(next, confirm),
									onSuccess: onReloadCaps,
									busySetter: (b) => onSetCapBusyId(b ? "shell" : null),
								})
							}
						/>
					</div>
				</div>
				<div className="k-divider" />
				<div className="k-setting-row" data-testid="cap-run-code-card">
					<div>
						<div className="k-setting-label">允许运行隔离脚本（QuickJS）</div>
						<div className="k-setting-desc">
							在独立沙箱解释器中运行只读数据聚合脚本，无直接文件系统或网络访问权限。
						</div>
					</div>
					<div data-testid="toggle-run-code-btn">
						<Switch
							checked={codeOn}
							disabled={capBusyId === "code"}
							label="允许运行隔离脚本"
							onChange={(next) =>
								void onExecuteHostAction({
									label: next ? "启用隔离脚本" : "关闭隔离脚本",
									successText: next ? "已启用隔离脚本。" : "已关闭隔离脚本。",
									invoke: (confirm) => window.miniBuddy.setCodeExecutionEnabled(next, confirm),
									onSuccess: onReloadCaps,
									busySetter: (b) => onSetCapBusyId(b ? "code" : null),
								})
							}
						/>
					</div>
				</div>
			</section>
		</div>
	);
}
