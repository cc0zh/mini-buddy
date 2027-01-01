import { CommandLineIcon, Delete02Icon, Folder01Icon, FolderAddIcon, Globe02Icon } from "@hugeicons/core-free-icons";
import type {
	ActionResult,
	AuthMode,
	CapabilitiesView,
	DesktopConfigView,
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

export function ModelSection({
	config,
	baseUrl,
	modelId,
	api,
	authMode,
	apiKeyEnv,
	supportsVision,
	saving,
	onBaseUrlChange,
	onModelIdChange,
	onApiChange,
	onAuthModeChange,
	onApiKeyEnvChange,
	onSupportsVisionChange,
	onSave,
}: {
	config: DesktopConfigView;
	baseUrl: string;
	modelId: string;
	api: "openai-responses" | "openai-completions";
	authMode: AuthMode;
	apiKeyEnv: string;
	supportsVision: boolean;
	saving: boolean;
	onBaseUrlChange: (v: string) => void;
	onModelIdChange: (v: string) => void;
	onApiChange: (v: "openai-responses" | "openai-completions") => void;
	onAuthModeChange: (v: AuthMode) => void;
	onApiKeyEnvChange: (v: string) => void;
	onSupportsVisionChange: (v: boolean) => void;
	onSave: () => Promise<void>;
}) {
	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label">当前连接状态</div>
						<div className="mb-setting-desc">
							{config.configured
								? `已配置 · ${config.modelId}（${config.isLoopback ? "本机回环" : "远程地址"}）`
								: (config.error ?? "尚未完成模型连接设置")}
						</div>
					</div>
					<span className={`mb-badge ${config.configured ? "is-ok" : "is-warn"}`}>
						{config.configured ? "已配置" : "待配置"}
					</span>
				</div>

				<div className="mb-form-stack">
					<label className="mb-field">
						<span>服务地址（Base URL）</span>
						<input
							type="text"
							data-testid="input-base-url"
							className="mb-input"
							placeholder="http://127.0.0.1:8080/v1"
							value={baseUrl}
							onChange={(e) => onBaseUrlChange(e.target.value)}
						/>
					</label>
					<div className="mb-field-row">
						<label className="mb-field">
							<span>模型名称</span>
							<input
								type="text"
								data-testid="input-model-id"
								className="mb-input"
								placeholder="gpt-4.1-mini"
								value={modelId}
								onChange={(e) => onModelIdChange(e.target.value)}
							/>
						</label>
						<label className="mb-field">
							<span>接口协议</span>
							<select
								className="mb-input"
								value={api}
								onChange={(e) =>
									onApiChange(
										e.target.value === "openai-completions" ? "openai-completions" : "openai-responses",
									)
								}
							>
								<option value="openai-responses">OpenAI Responses</option>
								<option value="openai-completions">OpenAI Chat Completions</option>
							</select>
						</label>
					</div>
					<div className="mb-field-row">
						<label className="mb-field">
							<span>认证方式</span>
							<select
								className="mb-input"
								value={authMode}
								onChange={(e) => onAuthModeChange(e.target.value === "env" ? "env" : "keyless")}
							>
								<option value="keyless">免密钥（仅本机回环地址）</option>
								<option value="env">读取系统环境变量</option>
							</select>
						</label>
						{authMode === "env" && (
							<label className="mb-field">
								<span>环境变量名（不保存密钥本身）</span>
								<input
									type="text"
									className="mb-input"
									placeholder="OPENAI_API_KEY"
									value={apiKeyEnv}
									onChange={(e) => onApiKeyEnvChange(e.target.value)}
								/>
							</label>
						)}
					</div>
					<div className="mb-divider" />
					<div className="mb-setting-row">
						<div>
							<div className="mb-setting-label">模型支持视觉输入</div>
							<div className="mb-setting-desc">开启后允许后台任务直接读取图片内容。</div>
						</div>
						<Switch checked={supportsVision} label="模型支持视觉输入" onChange={onSupportsVisionChange} />
					</div>
					<div className="mb-form-actions">
						<span className="mb-hint">保存后会重启并重连本地运行时。</span>
						<button
							type="button"
							data-testid="btn-save-model"
							className="mb-btn is-primary"
							disabled={saving}
							onClick={() => void onSave()}
						>
							{saving ? "连接中…" : "保存并连接"}
						</button>
					</div>
				</div>
			</section>
		</div>
	);
}

export function FoldersSection({
	configured,
	readDirs,
	writeDirs,
	onPickDir,
	onRemoveReadDir,
	onRemoveWriteDir,
}: {
	configured: boolean;
	readDirs: string[];
	writeDirs: string[];
	onPickDir: (kind: "read" | "write") => Promise<void>;
	onRemoveReadDir: (dir: string) => void;
	onRemoveWriteDir: (dir: string) => void;
}) {
	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label">只读资料目录</div>
						<div className="mb-setting-desc">允许读取与检索，不允许新建或修改文件。</div>
					</div>
					<button type="button" className="mb-btn is-sm" onClick={() => void onPickDir("read")}>
						<AppIcon icon={FolderAddIcon} size={14} />
						<span>添加目录</span>
					</button>
				</div>
				{readDirs.length === 0 ? (
					<div className="mb-hint">尚未添加只读目录。</div>
				) : (
					<div className="mb-dir-list">
						{readDirs.map((dir) => (
							<div key={dir} className="mb-dir-row">
								<AppIcon icon={Folder01Icon} size={14} className="mb-tone-muted mb-shrink-0" />
								<span className="mb-dir-path" title={dir}>
									{dir}
								</span>
								<button
									type="button"
									className="mb-icon-btn"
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

			<section className="mb-card-section">
				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label">可写工作目录</div>
						<div className="mb-setting-desc">允许新建和修订文件，但每次改动都会先弹出差异对比供你确认。</div>
					</div>
					<button type="button" className="mb-btn is-sm" onClick={() => void onPickDir("write")}>
						<AppIcon icon={FolderAddIcon} size={14} />
						<span>添加目录</span>
					</button>
				</div>
				{writeDirs.length === 0 ? (
					<div className="mb-hint">尚未添加可写目录。</div>
				) : (
					<div className="mb-dir-list">
						{writeDirs.map((dir) => (
							<div key={dir} className="mb-dir-row">
								<AppIcon icon={Folder01Icon} size={14} className="mb-tone-muted mb-shrink-0" />
								<span className="mb-dir-path" title={dir}>
									{dir}
								</span>
								<button
									type="button"
									className="mb-icon-btn"
									aria-label={`移除目录 ${dir}`}
									onClick={() => onRemoveWriteDir(dir)}
								>
									<AppIcon icon={Delete02Icon} size={13.5} />
								</button>
							</div>
						))}
					</div>
				)}
				{!configured && <div className="mb-hint">目录已加入草稿，请前往「模型连接」保存并连接后生效。</div>}
			</section>
		</div>
	);
}

export function WebSection({
	webEnabled,
	domainsText,
	caps,
	saving,
	onDomainsTextChange,
	onSaveWeb,
}: {
	webEnabled: boolean;
	domainsText: string;
	caps: CapabilitiesView | null;
	saving: boolean;
	onDomainsTextChange: (v: string) => void;
	onSaveWeb: (nextEnabled?: boolean) => Promise<void>;
}) {
	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section" data-testid="web-settings-section">
				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<AppIcon icon={Globe02Icon} size={14} className="mb-tone-muted" />
							<span>启用公开联网检索与读取</span>
						</div>
						<div className="mb-setting-desc">
							默认关闭。
							{caps?.web.searchModeLabel
								? `${caps.web.searchModeLabel}（仅发送检索词）。`
								: "优先模型原生搜索，失败时回退至免密钥 Exa MCP（仅发送检索词）。"}
						</div>
					</div>
					<div data-testid="toggle-web-btn">
						<Switch
							checked={webEnabled}
							disabled={saving}
							label="启用公开联网检索"
							onChange={(next) => void onSaveWeb(next)}
						/>
					</div>
				</div>
				<div className="mb-divider" />
				<label className="mb-field">
					<span>允许访问的域名白名单（可选，每行一个）</span>
					<textarea
						id="mb-web-domains"
						rows={3}
						className="mb-textarea"
						placeholder={"留空表示允许所有公开域名\n例如：\ndocs.example.com"}
						value={domainsText}
						onChange={(e) => onDomainsTextChange(e.target.value)}
					/>
					<span className="mb-hint">拒绝本机、内网与保留地址；修改后请保存。</span>
				</label>
				<div className="mb-form-actions">
					<span className="mb-hint">关闭后立即撤销后台联网权限。</span>
					<button
						type="button"
						className="mb-btn is-sm is-primary"
						disabled={saving}
						onClick={() => void onSaveWeb(webEnabled)}
					>
						保存域名设置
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
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-setting-row" data-testid="cap-shell-card">
					<div>
						<div className="mb-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<AppIcon icon={CommandLineIcon} size={14} className="mb-tone-warn" />
							<span>允许调用本机命令行（Shell）</span>
							<span className={`mb-badge ${shellOn ? "is-warn" : "is-neutral"}`}>
								{shellOn ? "需逐次审批" : "未启用"}
							</span>
						</div>
						<div className="mb-setting-desc">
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
				<div className="mb-divider" />
				<div className="mb-setting-row" data-testid="cap-run-code-card">
					<div>
						<div className="mb-setting-label">允许运行隔离脚本（QuickJS）</div>
						<div className="mb-setting-desc">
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
