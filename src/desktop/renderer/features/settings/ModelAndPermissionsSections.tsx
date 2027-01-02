import { CommandLineIcon, Delete02Icon, Folder01Icon, FolderAddIcon, Globe02Icon } from "@hugeicons/core-free-icons";
import { useId } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import type {
	ActionResult,
	AuthMode,
	CapabilitiesView,
	DesktopConfigView,
	FastModelConfig,
	RestartConfirmToken,
} from "../../../shared/contracts.ts";
import { AppIcon } from "../../ui/Icon.tsx";

export interface ExecuteHostActionOpts {
	label: string;
	successText: string;
	invoke: (confirm?: RestartConfirmToken) => Promise<ActionResult>;
	onSuccess?: () => Promise<void> | void;
	onCancel?: () => void;
	busySetter?: (busy: boolean) => void;
	confirm?: RestartConfirmToken;
}

const cardSectionClass =
	"k-card-section flex flex-col gap-[9px] rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card px-3.5 py-3 shadow-[var(--shadow-sheet)]";

const selectClass =
	"flex h-8 w-full min-w-0 rounded-sm border border-input bg-card px-2.5 py-1.5 text-[13px] text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50";

const fieldLabelClass = "text-[calc(var(--ui-px)-1px)] font-medium text-[var(--text-secondary)]";

export interface ModelProviderPreset {
	id: string;
	label: string;
	baseUrl: string;
	api: "openai-responses" | "openai-completions";
	modelId: string;
	authMode: AuthMode;
	apiKeyEnv: string;
}

export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = [
	{
		id: "openai",
		label: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		api: "openai-responses",
		modelId: "gpt-4.1",
		authMode: "stored",
		apiKeyEnv: "OPENAI_API_KEY",
	},
	{
		id: "anthropic",
		label: "Anthropic",
		baseUrl: "https://api.anthropic.com/v1",
		api: "openai-completions",
		modelId: "claude-sonnet-4-20250514",
		authMode: "stored",
		apiKeyEnv: "ANTHROPIC_API_KEY",
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		baseUrl: "https://api.deepseek.com/v1",
		api: "openai-completions",
		modelId: "deepseek-chat",
		authMode: "stored",
		apiKeyEnv: "DEEPSEEK_API_KEY",
	},
	{
		id: "openrouter",
		label: "OpenRouter",
		baseUrl: "https://openrouter.ai/api/v1",
		api: "openai-completions",
		modelId: "anthropic/claude-sonnet-4",
		authMode: "stored",
		apiKeyEnv: "OPENROUTER_API_KEY",
	},
	{
		id: "ollama",
		label: "Ollama",
		baseUrl: "http://127.0.0.1:11434/v1",
		api: "openai-completions",
		modelId: "qwen2.5-coder:14b",
		authMode: "keyless",
		apiKeyEnv: "OPENAI_API_KEY",
	},
	{
		id: "lmstudio",
		label: "LM Studio",
		baseUrl: "http://127.0.0.1:1234/v1",
		api: "openai-completions",
		modelId: "local-model",
		authMode: "keyless",
		apiKeyEnv: "OPENAI_API_KEY",
	},
];

function ModelConnectionFields({
	baseUrl,
	modelId,
	api,
	authMode,
	apiKeyEnv,
	apiKeyInput,
	hasStoredApiKey,
	safeStorageAvailable,
	baseUrlLabel,
	modelIdLabel,
	modelIdPlaceholder,
	testIds,
	onBaseUrlChange,
	onModelIdChange,
	onApiChange,
	onAuthModeChange,
	onApiKeyEnvChange,
	onApiKeyInputChange,
	onClearStoredApiKey,
}: {
	baseUrl: string;
	modelId: string;
	api: "openai-responses" | "openai-completions";
	authMode: AuthMode;
	apiKeyEnv: string;
	apiKeyInput: string;
	hasStoredApiKey: boolean;
	safeStorageAvailable: boolean;
	baseUrlLabel: string;
	modelIdLabel: string;
	modelIdPlaceholder: string;
	testIds?: {
		baseUrl?: string;
		modelId?: string;
		api?: string;
		authMode?: string;
		apiKeyEnv?: string;
		apiKeyInput?: string;
	};
	onBaseUrlChange: (v: string) => void;
	onModelIdChange: (v: string) => void;
	onApiChange: (v: "openai-responses" | "openai-completions") => void;
	onAuthModeChange: (v: AuthMode) => void;
	onApiKeyEnvChange: (v: string) => void;
	onApiKeyInputChange: (v: string) => void;
	onClearStoredApiKey: () => void;
}) {
	const idPrefix = useId();
	const baseUrlId = `${idPrefix}-base-url`;
	const modelIdInputId = `${idPrefix}-model-id`;
	const apiKeyEnvId = `${idPrefix}-api-key-env`;
	const apiKeyStoredId = `${idPrefix}-api-key-stored`;
	return (
		<>
			<label htmlFor={baseUrlId} className="flex min-w-0 flex-1 flex-col gap-[5px]">
				<span className={fieldLabelClass}>{baseUrlLabel}</span>
				<Input
					id={baseUrlId}
					type="text"
					data-testid={testIds?.baseUrl}
					placeholder="http://127.0.0.1:8080/v1"
					value={baseUrl}
					onChange={(e) => onBaseUrlChange(e.target.value)}
				/>
			</label>
			<div className="grid grid-cols-2 gap-2.5">
				<label htmlFor={modelIdInputId} className="flex min-w-0 flex-1 flex-col gap-[5px]">
					<span className={fieldLabelClass}>{modelIdLabel}</span>
					<Input
						id={modelIdInputId}
						type="text"
						data-testid={testIds?.modelId}
						placeholder={modelIdPlaceholder}
						value={modelId}
						onChange={(e) => onModelIdChange(e.target.value)}
					/>
				</label>
				<label className="flex min-w-0 flex-1 flex-col gap-[5px]">
					<span className={fieldLabelClass}>接口协议</span>
					<select
						data-testid={testIds?.api}
						className={selectClass}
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
			<div className="grid grid-cols-2 gap-2.5">
				<label className="flex min-w-0 flex-1 flex-col gap-[5px]">
					<span className={fieldLabelClass}>认证方式</span>
					<select
						data-testid={testIds?.authMode}
						className={selectClass}
						value={authMode}
						onChange={(e) => {
							const v = e.target.value;
							onAuthModeChange(v === "env" || v === "stored" ? v : "keyless");
						}}
					>
						<option value="keyless">免密钥（本机回环 / 局域网地址）</option>
						<option value="stored">应用内加密存储（OS 密钥环）</option>
						<option value="env">读取系统环境变量</option>
					</select>
				</label>
				{authMode === "env" && (
					<label htmlFor={apiKeyEnvId} className="flex min-w-0 flex-1 flex-col gap-[5px]">
						<span className={fieldLabelClass}>环境变量名（不保存密钥本身）</span>
						<Input
							id={apiKeyEnvId}
							type="text"
							data-testid={testIds?.apiKeyEnv}
							placeholder="OPENAI_API_KEY"
							value={apiKeyEnv}
							onChange={(e) => onApiKeyEnvChange(e.target.value)}
						/>
					</label>
				)}
				{authMode === "stored" && (
					<label htmlFor={apiKeyStoredId} className="flex min-w-0 flex-1 flex-col gap-[5px]">
						<div className="flex items-center justify-between gap-1">
							<span className={fieldLabelClass}>API Key（仅密文落盘）</span>
							{hasStoredApiKey && (
								<button
									type="button"
									className="text-[11px] text-destructive hover:underline"
									onClick={onClearStoredApiKey}
								>
									清除已存密钥
								</button>
							)}
						</div>
						<Input
							id={apiKeyStoredId}
							type="password"
							autoComplete="off"
							data-testid={testIds?.apiKeyInput}
							placeholder={hasStoredApiKey ? "已加密保存（输入新密钥可覆盖）" : "sk-..."}
							value={apiKeyInput}
							onChange={(e) => onApiKeyInputChange(e.target.value)}
						/>
						{!safeStorageAvailable && (
							<span className="text-[11px] text-warning">
								当前系统不支持 OS 加密存储，建议改用「读取系统环境变量」。
							</span>
						)}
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
	apiKeyInput,
	hasStoredApiKey,
	supportsVision,
	fastModel,
	fastApiKeyInput,
	fastHasStoredApiKey,
	saving,
	testing,
	testFeedback,
	onBaseUrlChange,
	onModelIdChange,
	onApiChange,
	onAuthModeChange,
	onApiKeyEnvChange,
	onApiKeyInputChange,
	onClearStoredApiKey,
	onSupportsVisionChange,
	onFastModelChange,
	onFastApiKeyInputChange,
	onClearFastStoredApiKey,
	onTestConnection,
	onSave,
}: {
	config: DesktopConfigView;
	baseUrl: string;
	modelId: string;
	api: "openai-responses" | "openai-completions";
	authMode: AuthMode;
	apiKeyEnv: string;
	apiKeyInput: string;
	hasStoredApiKey: boolean;
	supportsVision: boolean;
	fastModel: FastModelConfig;
	fastApiKeyInput: string;
	fastHasStoredApiKey: boolean;
	saving: boolean;
	testing: boolean;
	testFeedback: { kind: "ok" | "error"; text: string } | null;
	onBaseUrlChange: (v: string) => void;
	onModelIdChange: (v: string) => void;
	onApiChange: (v: "openai-responses" | "openai-completions") => void;
	onAuthModeChange: (v: AuthMode) => void;
	onApiKeyEnvChange: (v: string) => void;
	onApiKeyInputChange: (v: string) => void;
	onClearStoredApiKey: () => void;
	onSupportsVisionChange: (v: boolean) => void;
	onFastModelChange: (patch: Partial<FastModelConfig>) => void;
	onFastApiKeyInputChange: (v: string) => void;
	onClearFastStoredApiKey: () => void;
	onTestConnection: () => Promise<void>;
	onSave: () => Promise<void>;
}) {
	const safeStorageAvailable = config.safeStorageAvailable === true;
	const applyPreset = (preset: ModelProviderPreset) => {
		onBaseUrlChange(preset.baseUrl);
		onApiChange(preset.api);
		onModelIdChange(preset.modelId);
		onApiKeyEnvChange(preset.apiKeyEnv);
		if (preset.authMode === "stored") {
			onAuthModeChange(safeStorageAvailable ? "stored" : "env");
		} else {
			onAuthModeChange(preset.authMode);
		}
	};

	return (
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">主模型连接状态</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							{config.configured
								? `已配置 · ${config.modelId}（${config.isLoopback ? "本机回环" : "远程地址"}）`
								: (config.error ?? "尚未完成模型连接设置")}
						</div>
					</div>
					<Badge variant={config.configured ? "success" : "warning"}>
						{config.configured ? "已配置" : "待配置"}
					</Badge>
				</div>

				<div className="flex flex-col gap-1.5" data-testid="model-provider-presets">
					<span className={fieldLabelClass}>快速填充服务商预设</span>
					<div className="flex flex-wrap gap-1.5">
						{MODEL_PROVIDER_PRESETS.map((preset) => (
							<Button
								key={preset.id}
								variant="outline"
								size="xs"
								data-testid={`preset-${preset.id}`}
								onClick={() => applyPreset(preset)}
							>
								{preset.label}
							</Button>
						))}
					</div>
				</div>

				<div className="flex flex-col gap-3">
					<ModelConnectionFields
						baseUrl={baseUrl}
						modelId={modelId}
						api={api}
						authMode={authMode}
						apiKeyEnv={apiKeyEnv}
						apiKeyInput={apiKeyInput}
						hasStoredApiKey={hasStoredApiKey}
						safeStorageAvailable={safeStorageAvailable}
						baseUrlLabel="服务地址（Base URL）"
						modelIdLabel="模型名称"
						modelIdPlaceholder="gpt-4.1-mini"
						testIds={{
							baseUrl: "input-base-url",
							modelId: "input-model-id",
							authMode: "select-auth-mode",
							apiKeyEnv: "input-api-key-env",
							apiKeyInput: "input-stored-api-key",
						}}
						onBaseUrlChange={onBaseUrlChange}
						onModelIdChange={onModelIdChange}
						onApiChange={onApiChange}
						onAuthModeChange={onAuthModeChange}
						onApiKeyEnvChange={onApiKeyEnvChange}
						onApiKeyInputChange={onApiKeyInputChange}
						onClearStoredApiKey={onClearStoredApiKey}
					/>
					{testFeedback && (
						<div
							data-testid="model-test-feedback"
							className={`rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-[calc(var(--ui-px)-1px)] ${
								testFeedback.kind === "ok"
									? "border-success/25 bg-success-soft text-success"
									: "border-destructive/25 bg-danger-soft text-destructive"
							}`}
						>
							{testFeedback.text}
						</div>
					)}
					<Separator className="my-0.5" />
					<div className="flex items-center justify-between gap-3">
						<div>
							<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">模型支持视觉输入</div>
							<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
								开启后允许后台任务直接读取图片内容。
							</div>
						</div>
						<Switch
							checked={supportsVision}
							aria-label="模型支持视觉输入"
							onCheckedChange={onSupportsVisionChange}
						/>
					</div>
				</div>
			</section>

			<section className={cardSectionClass} data-testid="fast-model-section">
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							<span>轻量 / 快速模型（可选）</span>
							<Badge variant={config.fastModelConfigured ? "success" : "secondary"}>
								{config.fastModelConfigured ? "已启用分层" : "自动回退主模型"}
							</Badge>
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							用于秘书路由、轻量直答、结果汇总与后台记忆提炼；复杂执行任务仍由主模型完成。不开启或留空时全部自动使用主模型。
						</div>
					</div>
					<div data-testid="toggle-fast-model">
						<Switch
							checked={fastModel.enabled}
							aria-label="启用轻量 / 快速模型"
							onCheckedChange={(next) => onFastModelChange({ enabled: next })}
						/>
					</div>
				</div>

				{fastModel.enabled && (
					<div className="flex flex-col gap-3">
						<Separator className="my-0.5" />
						<ModelConnectionFields
							baseUrl={fastModel.baseUrl}
							modelId={fastModel.modelId}
							api={fastModel.api}
							authMode={fastModel.authMode}
							apiKeyEnv={fastModel.apiKeyEnv}
							apiKeyInput={fastApiKeyInput}
							hasStoredApiKey={fastHasStoredApiKey}
							safeStorageAvailable={safeStorageAvailable}
							baseUrlLabel="快速模型服务地址（Base URL）"
							modelIdLabel="快速模型名称"
							modelIdPlaceholder="gpt-4.1-nano"
							testIds={{
								baseUrl: "input-fast-base-url",
								modelId: "input-fast-model-id",
								api: "select-fast-api",
								authMode: "select-fast-auth-mode",
								apiKeyEnv: "input-fast-api-key-env",
								apiKeyInput: "input-fast-stored-api-key",
							}}
							onBaseUrlChange={(v) => onFastModelChange({ baseUrl: v })}
							onModelIdChange={(v) => onFastModelChange({ modelId: v })}
							onApiChange={(v) => onFastModelChange({ api: v })}
							onAuthModeChange={(v) => onFastModelChange({ authMode: v })}
							onApiKeyEnvChange={(v) => onFastModelChange({ apiKeyEnv: v })}
							onApiKeyInputChange={onFastApiKeyInputChange}
							onClearStoredApiKey={onClearFastStoredApiKey}
						/>
					</div>
				)}

				<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
					<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						保存后会重启并重连本地运行时。
					</span>
					<div className="inline-flex items-center gap-2">
						<Button
							variant="outline"
							data-testid="btn-test-model-connection"
							disabled={testing || saving}
							onClick={() => void onTestConnection()}
						>
							{testing ? "测试中…" : "测试连接"}
						</Button>
						<Button
							variant="default"
							data-testid="btn-save-model"
							disabled={saving}
							onClick={() => void onSave()}
						>
							{saving ? "连接中…" : "保存并连接"}
						</Button>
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
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">只读资料目录</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							允许读取与检索，不允许新建或修改文件。
						</div>
					</div>
					<Button variant="outline" size="sm" onClick={() => void onPickDir("read")}>
						<AppIcon icon={FolderAddIcon} size={14} />
						<span>添加目录</span>
					</Button>
				</div>
				{readDirs.length === 0 ? (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">尚未添加只读目录。</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{readDirs.map((dir) => (
							<div
								key={dir}
								className="k-dir-row flex items-center gap-2 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-2.5 py-2"
							>
								<AppIcon icon={Folder01Icon} size={14} className="shrink-0 text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={dir}>
									{dir}
								</span>
								<Button
									variant="ghost"
									size="icon-sm"
									className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
									aria-label={`移除目录 ${dir}`}
									onClick={() => onRemoveReadDir(dir)}
								>
									<AppIcon icon={Delete02Icon} size={13.5} />
								</Button>
							</div>
						))}
					</div>
				)}
			</section>

			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">可写工作目录</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							允许新建和修订文件；「逐次确认」模式下会先弹出差异对比，「自动编辑」模式下自动应用并保留可撤销快照。
						</div>
					</div>
					<Button variant="outline" size="sm" onClick={() => void onPickDir("write")}>
						<AppIcon icon={FolderAddIcon} size={14} />
						<span>添加目录</span>
					</Button>
				</div>
				{writeDirs.length === 0 ? (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">尚未添加可写目录。</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{writeDirs.map((dir) => (
							<div
								key={dir}
								className="k-dir-row flex items-center gap-2 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-2.5 py-2"
							>
								<AppIcon icon={Folder01Icon} size={14} className="shrink-0 text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={dir}>
									{dir}
								</span>
								<Button
									variant="ghost"
									size="icon-sm"
									className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
									aria-label={`移除目录 ${dir}`}
									onClick={() => onRemoveWriteDir(dir)}
								>
									<AppIcon icon={Delete02Icon} size={13.5} />
								</Button>
							</div>
						))}
					</div>
				)}
				{!configured && (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						授权目录已实时保存，前往「模型连接」完成模型配置后即可开始使用。
					</div>
				)}
			</section>

			<section className={cardSectionClass} data-testid="watcher-settings-section">
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							<span>实时监听目录文件变更</span>
							<Badge variant={fileWatcherEnabled ? "success" : "secondary"}>
								{fileWatcherEnabled ? "已开启" : "已关闭"}
							</Badge>
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							自动防抖汇总已授权目录中的文件新增、修改与删除事件，默认忽略
							.git、node_modules、构建产物、临时文件与私钥文件。
						</div>
					</div>
					<div data-testid="toggle-watcher-btn">
						<Switch
							checked={fileWatcherEnabled}
							disabled={watcherBusy}
							aria-label="实时监听目录文件变更"
							onCheckedChange={(next) => void onToggleFileWatcher(next)}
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
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass} data-testid="web-settings-section">
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							<AppIcon icon={Globe02Icon} size={14} className="text-muted-foreground" />
							<span>启用联网检索与网页读取</span>
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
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
							aria-label="启用联网检索与网页读取"
							onCheckedChange={(next) => void onSaveWeb(next)}
						/>
					</div>
				</div>
				<Separator className="my-0.5" />
				<label htmlFor="k-web-domains" className="flex min-w-0 flex-1 flex-col gap-[5px]">
					<span className={fieldLabelClass}>允许访问的域名白名单（可选，每行一个）</span>
					<Textarea
						id="k-web-domains"
						rows={3}
						placeholder={"留空表示不限制任何域名（含 localhost / 局域网）\n例如：\ndocs.example.com"}
						value={domainsText}
						onChange={(e) => onDomainsTextChange(e.target.value)}
					/>
					<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						留空则不做域名限制；填写后仅放行列表内域名。修改后请保存。
					</span>
				</label>
				<div className="flex items-center justify-between gap-3 pt-1">
					<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">关闭后立即撤销后台联网权限。</span>
					<Button variant="default" size="sm" disabled={saving} onClick={() => void onSaveWeb(webEnabled)}>
						保存域名设置
					</Button>
				</div>
			</section>

			<section className={cardSectionClass} data-testid="browser-settings-section">
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							<AppIcon icon={Globe02Icon} size={14} className="text-muted-foreground" />
							<span>浏览器自动化（Playwright · 仅 Worker）</span>
							<Badge
								variant={browserInfo?.available ? (browserEnabled ? "success" : "secondary") : "warning"}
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
							</Badge>
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							默认开启并在右侧面板使用内置持久化浏览器（保留 Cookie、登录态与 SSO），与 Worker
							共享同一页面，方便你随时观察或接管验证码与登录；支持 localhost、局域网与自签名证书。
						</div>
						{browserInfo && !browserInfo.available && browserInfo.reason && (
							<div className="mt-1 text-[calc(var(--ui-px)-1px)] text-muted-foreground">
								{browserInfo.reason}
							</div>
						)}
					</div>
					<div data-testid="toggle-browser-btn">
						<Switch
							checked={browserEnabled}
							disabled={saving || browserBusy}
							aria-label="启用浏览器自动化"
							onCheckedChange={(next) => void onToggleBrowser(next)}
						/>
					</div>
				</div>

				<Separator className="my-0.5" />

				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							无头模式（后台静默运行）
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							默认关闭以显示真实浏览器窗口；开启后将在后台静默运行，不弹出浏览器界面。
						</div>
					</div>
					<div data-testid="toggle-browser-headless-btn">
						<Switch
							checked={browserHeadless}
							disabled={saving || browserBusy || Boolean(browserCdpUrl.trim())}
							aria-label="无头模式"
							onCheckedChange={(next) => void onSaveBrowserSettings(next, browserCdpUrl)}
						/>
					</div>
				</div>

				<Separator className="my-0.5" />

				<label htmlFor="k-browser-cdp-url" className="flex min-w-0 flex-1 flex-col gap-[5px]">
					<span className={fieldLabelClass}>接入已有浏览器 CDP 地址（可选）</span>
					<Input
						id="k-browser-cdp-url"
						type="text"
						data-testid="input-browser-cdp-url"
						placeholder="http://127.0.0.1:9222"
						value={browserCdpUrl}
						onChange={(e) => onBrowserCdpUrlChange(e.target.value)}
					/>
					<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						留空时自动启动本机持久化浏览器；填写后直接复用你已打开的 Chrome/Chromium（断开时不会关闭你的浏览器）。
					</span>
				</label>
				<div className="flex items-center justify-between gap-3 pt-1">
					<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						修改 CDP 地址后请点击保存以应用。
					</span>
					<Button
						variant="default"
						size="sm"
						data-testid="btn-save-browser"
						disabled={saving || browserBusy}
						onClick={() => void onSaveBrowserSettings(browserHeadless, browserCdpUrl)}
					>
						保存浏览器设置
					</Button>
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
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3" data-testid="cap-shell-card">
					<div>
						<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							<AppIcon icon={CommandLineIcon} size={14} className="text-warning" />
							<span>允许调用本机命令行（Shell）</span>
							<Badge variant={shellOn ? "warning" : "secondary"}>{shellOn ? "需逐次审批" : "未启用"}</Badge>
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							{caps?.shellDialectLabel ? `当前环境：${caps.shellDialectLabel}。` : ""}
							以当前系统用户权限运行，并非文件沙箱；每次执行前都必须由你确认。
						</div>
					</div>
					<div data-testid="toggle-shell-btn">
						<Switch
							checked={shellOn}
							disabled={capBusyId === "shell"}
							aria-label="允许调用本机命令行"
							onCheckedChange={(next) =>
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
				<Separator className="my-0.5" />
				<div className="flex items-center justify-between gap-3" data-testid="cap-run-code-card">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							允许运行隔离脚本（QuickJS）
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							在独立沙箱解释器中运行只读数据聚合脚本，无直接文件系统或网络访问权限。
						</div>
					</div>
					<div data-testid="toggle-run-code-btn">
						<Switch
							checked={codeOn}
							disabled={capBusyId === "code"}
							aria-label="允许运行隔离脚本"
							onCheckedChange={(next) =>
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
