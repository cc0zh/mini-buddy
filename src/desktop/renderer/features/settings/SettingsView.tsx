import {
	BookOpen,
	Brain,
	Check,
	Cpu,
	Folder,
	FolderPlus,
	Globe,
	Info,
	Power,
	RefreshCw,
	Search,
	Settings2,
	ShieldCheck,
	Terminal,
	Trash2,
	Wrench,
	X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
	ActionResult,
	AuthMode,
	CapabilitiesView,
	DesktopConfig,
	DesktopConfigView,
	HostRestartImpact,
	McpServerView,
	MemoryListView,
	RestartConfirmToken,
	ThemeMode,
} from "../../../shared/contracts.ts";
import { SKILL_LABEL } from "../../lib/format.ts";
import { Switch } from "../../ui/Switch.tsx";

export type SettingsPageId =
	| "appearance"
	| "tray"
	| "model"
	| "folders"
	| "web"
	| "execution"
	| "memory"
	| "tools"
	| "about";

export type UiScaleId = "small" | "default" | "large" | "xlarge";

interface SettingsViewProps {
	config: DesktopConfigView;
	initialPage?: SettingsPageId;
	uiScale: UiScaleId;
	restartImpact?: HostRestartImpact;
	onUiScaleChange: (scale: UiScaleId) => void;
	onSaveConfig: (patch: Partial<DesktopConfig>, restartConfirm?: RestartConfirmToken) => Promise<ActionResult>;
	onSetTheme: (theme: ThemeMode) => Promise<void>;
}

const NAV_GROUPS: Array<{
	id: string;
	label: string;
	color: string;
	icon: typeof Settings2;
	pages: Array<{ id: SettingsPageId; label: string }>;
}> = [
	{
		id: "general",
		label: "通用",
		color: "#8E8E93",
		icon: Settings2,
		pages: [
			{ id: "appearance", label: "外观与界面" },
			{ id: "tray", label: "托盘与后台" },
		],
	},
	{
		id: "model",
		label: "模型",
		color: "#7A4CE0",
		icon: Cpu,
		pages: [{ id: "model", label: "模型连接" }],
	},
	{
		id: "permissions",
		label: "权限与安全",
		color: "#22B560",
		icon: ShieldCheck,
		pages: [
			{ id: "folders", label: "文件目录权限" },
			{ id: "web", label: "联网与域名" },
			{ id: "execution", label: "命令与脚本" },
		],
	},
	{
		id: "memory",
		label: "记忆",
		color: "#FF375F",
		icon: Brain,
		pages: [{ id: "memory", label: "个人记忆" }],
	},
	{
		id: "tools",
		label: "工具与技能",
		color: "#0A84FF",
		icon: Wrench,
		pages: [
			{ id: "tools", label: "技能与扩展" },
			{ id: "about", label: "关于" },
		],
	},
];

const PAGE_META: Record<SettingsPageId, { group: string; title: string; subtitle: string }> = {
	appearance: {
		group: "通用",
		title: "外观与界面",
		subtitle: "选择主题配色与界面缩放，偏好保存在本机。",
	},
	tray: {
		group: "通用",
		title: "托盘与后台",
		subtitle: "了解关闭窗口后的后台运行方式，或在此彻底退出应用。",
	},
	model: {
		group: "模型",
		title: "模型连接",
		subtitle: "配置本地回环或兼容网关。保存后会重新加载运行时。",
	},
	folders: {
		group: "权限与安全",
		title: "文件目录权限",
		subtitle: "所有文件访问仅限以下授权目录；新建与修改文件始终需要你逐次确认。",
	},
	web: {
		group: "权限与安全",
		title: "联网与域名",
		subtitle: "默认关闭。启用后仅后台任务可只读检索网页或抓取公开页面。",
	},
	execution: {
		group: "权限与安全",
		title: "命令与脚本",
		subtitle: "控制本机命令与隔离脚本能力。本机命令非文件沙箱，每次运行仍需逐次审批。",
	},
	memory: {
		group: "记忆",
		title: "个人记忆",
		subtitle: "查看、搜索或删除 Mini Buddy 记住的偏好与背景信息。",
	},
	tools: {
		group: "工具与技能",
		title: "技能与扩展",
		subtitle: "查看内置参考技能与受信本地扩展服务状态。",
	},
	about: {
		group: "工具与技能",
		title: "关于 Mini Buddy",
		subtitle: "个人桌面 AI 秘书，对话与记录保存在本机。",
	},
};

const MCP_STATUS_LABEL: Record<McpServerView["status"], string> = {
	connected: "已连接",
	disabled: "已停用",
	error: "连接失败",
	connecting: "待连接",
};

function ThemeMiniPreview({ mode }: { mode: ThemeMode }) {
	const pane = (dark: boolean) => (
		<div className={`mb-theme-pane${dark ? " is-dark" : ""}`}>
			<div className="mb-theme-pane-rail" />
			<div className="mb-theme-pane-body">
				<span className="mb-theme-line w-3-4" />
				<span className="mb-theme-line w-1-2" />
				<span className="mb-theme-line is-accent w-2-5" />
			</div>
		</div>
	);
	return (
		<div className="mb-theme-preview" aria-hidden="true">
			{mode === "system" ? (
				<>
					{pane(false)}
					{pane(true)}
				</>
			) : (
				pane(mode === "dark")
			)}
		</div>
	);
}

export function SettingsView({
	config,
	initialPage = "appearance",
	uiScale,
	restartImpact,
	onUiScaleChange,
	onSaveConfig,
	onSetTheme,
}: SettingsViewProps) {
	const [page, setPage] = useState<SettingsPageId>(initialPage);

	useEffect(() => {
		setPage(initialPage);
	}, [initialPage]);

	// Model draft
	const [baseUrl, setBaseUrl] = useState(config.baseUrl);
	const [modelId, setModelId] = useState(config.modelId);
	const [api, setApi] = useState(config.api);
	const [authMode, setAuthMode] = useState<AuthMode>(config.authMode);
	const [apiKeyEnv, setApiKeyEnv] = useState(config.apiKeyEnv);
	const [supportsVision, setSupportsVision] = useState(config.supportsVision === true);
	const [readDirs, setReadDirs] = useState<string[]>(config.readDirs);
	const [writeDirs, setWriteDirs] = useState<string[]>(config.writeDirs);
	const [saving, setSaving] = useState(false);
	const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
	const [pendingRestart, setPendingRestart] = useState<{
		label: string;
		impact: HostRestartImpact;
		message: string;
		retry: (token?: RestartConfirmToken) => Promise<ActionResult>;
		onSuccess?: () => Promise<void> | void;
		onCancel?: () => void;
		successText: string;
	} | null>(null);

	const executeHostAction = useCallback(
		async (opts: {
			label: string;
			successText: string;
			invoke: (confirm?: RestartConfirmToken) => Promise<ActionResult>;
			onSuccess?: () => Promise<void> | void;
			onCancel?: () => void;
			busySetter?: (busy: boolean) => void;
			confirm?: RestartConfirmToken;
		}) => {
			opts.busySetter?.(true);
			setSaving(true);
			setFeedback(null);
			try {
				const res = await opts.invoke(opts.confirm);
				if (res.needsRestartConfirm && res.impact) {
					setPendingRestart({
						label: opts.label,
						impact: res.impact,
						message: res.error ?? `「${opts.label}」需要重启共享运行时，请确认后再继续。`,
						retry: opts.invoke,
						onSuccess: opts.onSuccess,
						onCancel: opts.onCancel,
						successText: opts.successText,
					});
					return;
				}
				setPendingRestart(null);
				if (res.ok) {
					await opts.onSuccess?.();
					setFeedback({ kind: "ok", text: opts.successText });
				} else {
					opts.onCancel?.();
					setFeedback({ kind: "error", text: res.error ?? `${opts.label}失败。` });
				}
			} catch (err) {
				setPendingRestart(null);
				opts.onCancel?.();
				setFeedback({ kind: "error", text: err instanceof Error ? err.message : `${opts.label}失败。` });
			} finally {
				setSaving(false);
				opts.busySetter?.(false);
			}
		},
		[],
	);

	const confirmPendingRestart = async () => {
		if (!pendingRestart) return;
		const cur = pendingRestart;
		await executeHostAction({
			label: cur.label,
			successText: cur.successText,
			invoke: cur.retry,
			onSuccess: cur.onSuccess,
			onCancel: cur.onCancel,
			confirm: { forceRestart: true, expectedSignature: cur.impact.signature },
		});
	};

	const cancelPendingRestart = () => {
		if (pendingRestart) {
			pendingRestart.onCancel?.();
			setPendingRestart(null);
			setFeedback({ kind: "ok", text: "已取消更改，原设置与进行中的任务未受影响。" });
		}
	};

	// Web draft
	const [webEnabled, setWebEnabled] = useState(config.webEnabled === true);
	const [domainsText, setDomainsText] = useState((config.webAllowedDomains ?? []).join("\n"));

	// Capabilities
	const [caps, setCaps] = useState<CapabilitiesView | null>(null);
	const [capBusyId, setCapBusyId] = useState<string | null>(null);

	// Memory
	const [memoryView, setMemoryView] = useState<MemoryListView | null>(null);
	const [memQuery, setMemQuery] = useState("");
	const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

	// Tray
	const [trayAvailable, setTrayAvailable] = useState<boolean | null>(null);

	useEffect(() => {
		setBaseUrl(config.baseUrl);
		setModelId(config.modelId);
		setApi(config.api);
		setAuthMode(config.authMode);
		setApiKeyEnv(config.apiKeyEnv);
		setSupportsVision(config.supportsVision === true);
		setReadDirs(config.readDirs);
		setWriteDirs(config.writeDirs);
		setWebEnabled(config.webEnabled === true);
		setDomainsText((config.webAllowedDomains ?? []).join("\n"));
	}, [config]);

	const loadCaps = useCallback(async () => {
		const res = await window.miniBuddy.getCapabilities();
		setCaps(res);
	}, []);

	const loadMemories = useCallback(async (q?: string) => {
		const res = await window.miniBuddy.listMemories(q);
		setMemoryView(res);
	}, []);

	useEffect(() => {
		setFeedback(null);
		if (page === "tools" || page === "execution" || page === "web") {
			void loadCaps();
		}
		if (page === "memory") {
			void loadMemories("");
		}
		if (page === "tray") {
			void window.miniBuddy.getTrayStatus().then((st) => setTrayAvailable(st.trayAvailable));
		}
	}, [page, loadCaps, loadMemories]);

	const saveModel = async () => {
		await executeHostAction({
			label: "保存模型连接",
			successText: "已保存模型设置并重新连接运行时。",
			invoke: (confirm) => onSaveConfig({ baseUrl, modelId, api, authMode, apiKeyEnv, supportsVision }, confirm),
		});
	};

	const saveFolders = async (nextRead = readDirs, nextWrite = writeDirs) => {
		await executeHostAction({
			label: "更新授权目录",
			successText: "已更新授权目录并立即生效。",
			invoke: (confirm) => onSaveConfig({ readDirs: nextRead, writeDirs: nextWrite }, confirm),
			onSuccess: () => {
				setReadDirs(nextRead);
				setWriteDirs(nextWrite);
			},
			onCancel: () => {
				setReadDirs(config.readDirs);
				setWriteDirs(config.writeDirs);
			},
		});
	};

	const pickDir = async (kind: "read" | "write") => {
		const res = await window.miniBuddy.pickDirectory(kind);
		if (!res.ok || res.paths.length === 0) return;
		if (kind === "read") {
			const next = Array.from(new Set([...readDirs, ...res.paths]));
			if (config.configured) await saveFolders(next, writeDirs);
			else setReadDirs(next);
		} else {
			const next = Array.from(new Set([...writeDirs, ...res.paths]));
			if (config.configured) await saveFolders(readDirs, next);
			else setWriteDirs(next);
		}
	};

	const saveWeb = async (nextEnabled = webEnabled) => {
		const domains = domainsText
			.split(/[\n,;]+/)
			.map((s) => s.trim())
			.filter(Boolean);
		await executeHostAction({
			label: nextEnabled ? "启用联网并应用白名单" : "关闭联网访问",
			successText: nextEnabled ? "已开启联网并应用到后台任务。" : "已关闭联网访问，撤销立即生效。",
			invoke: (confirm) => onSaveConfig({ webEnabled: nextEnabled, webAllowedDomains: domains }, confirm),
			onSuccess: async () => {
				setWebEnabled(nextEnabled);
				await loadCaps();
			},
			onCancel: () => {
				setWebEnabled(config.webEnabled === true);
				setDomainsText((config.webAllowedDomains ?? []).join("\n"));
			},
		});
	};

	const impactParts = restartImpact
		? [
				restartImpact.runningCount > 0 ? `运行中 ${restartImpact.runningCount}` : "",
				restartImpact.queuedCount > 0 ? `排队 ${restartImpact.queuedCount}` : "",
				restartImpact.pendingCount > 0 ? `待确认 ${restartImpact.pendingCount}` : "",
				restartImpact.interruptedCount > 0 ? `已中断 ${restartImpact.interruptedCount}` : "",
			]
				.filter(Boolean)
				.join("、")
		: "";

	const meta = PAGE_META[page];

	return (
		<div className="mb-settings-shell" data-testid="settings-view">
			<nav className="mb-settings-nav" aria-label="设置分组">
				<div className="mb-settings-nav-header">
					<div className="mb-settings-nav-title">设置</div>
					<div className="mb-settings-nav-sub">外观、模型、权限与记忆</div>
				</div>
				<div className="mb-settings-groups">
					{NAV_GROUPS.map((g) => {
						const Icon = g.icon;
						const inGroup = g.pages.some((p) => p.id === page);
						return (
							<div key={g.id} className="mb-settings-group">
								<div className={`mb-settings-group-label${inGroup ? " is-active-group" : ""}`}>
									<span className="mb-settings-group-icon" style={{ background: g.color }} aria-hidden="true">
										<Icon size={12} strokeWidth={2.2} />
									</span>
									<span className="mb-settings-group-name">{g.label}</span>
									{g.pages.length > 1 && (
										<span className="mb-settings-group-chevron" aria-hidden="true">
											›
										</span>
									)}
								</div>
								<div className="mb-settings-group-pages">
									{g.pages.map((p) => (
										<button
											key={p.id}
											type="button"
											data-testid={`settings-nav-${p.id}`}
											className={`mb-settings-page-btn${page === p.id ? " is-active" : ""}`}
											onClick={() => setPage(p.id)}
										>
											{p.label}
										</button>
									))}
								</div>
							</div>
						);
					})}
				</div>
			</nav>

			<div className="mb-settings-content">
				<div className="mb-settings-inner">
					<div className="mb-breadcrumb">
						<span>{meta.group}</span>
						<span className="mb-breadcrumb-sep" aria-hidden="true">
							›
						</span>
						<span>{meta.title}</span>
					</div>
					<h1 className="mb-settings-title">{meta.title}</h1>
					<p className="mb-settings-subtitle">{meta.subtitle}</p>

					{feedback && (
						<div className={`mb-alert-strip${feedback.kind === "error" ? " is-danger" : " is-ok"}`} role="alert">
							<span>{feedback.text}</span>
						</div>
					)}
					{!pendingRestart &&
						(restartImpact?.totalAffected ?? 0) > 0 &&
						(page === "model" ||
							page === "folders" ||
							page === "web" ||
							page === "execution" ||
							page === "tools" ||
							page === "memory") && (
							<output className="mb-alert-strip is-warn">
								<span>当前有未完成工作（{impactParts}），修改需重启共享运行时的设置前会先请你确认。</span>
							</output>
						)}
					{pendingRestart && (
						<div
							className="mb-alert-strip is-warn"
							role="alertdialog"
							aria-label="确认重启运行时"
							data-testid="restart-confirm-dialog"
						>
							<span style={{ flex: 1 }}>{pendingRestart.message}</span>
							<button type="button" className="mb-btn is-sm" disabled={saving} onClick={cancelPendingRestart}>
								取消
							</button>
							<button
								type="button"
								className="mb-btn is-sm is-primary"
								disabled={saving}
								data-testid="restart-confirm-btn"
								onClick={() => void confirmPendingRestart()}
							>
								确认重启并应用
							</button>
						</div>
					)}

					{page === "appearance" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section is-opc-section">
								<div className="mb-section-head">
									<div className="mb-card-section-title">外观</div>
									<div className="mb-card-section-desc">即时应用到整个桌面窗口，无需重启。</div>
								</div>
								<div className="mb-section-block">
									<div className="mb-theme-grid">
										{(
											[
												["system", "跟随系统"],
												["light", "浅色"],
												["dark", "深色"],
											] as const
										).map(([val, label]) => {
											const active = config.theme === val;
											return (
												<button
													key={val}
													type="button"
													data-testid={`theme-btn-${val}`}
													className={`mb-theme-card${active ? " is-active" : ""}`}
													aria-pressed={active}
													onClick={() => void onSetTheme(val)}
												>
													<div className="mb-theme-ring">
														<ThemeMiniPreview mode={val} />
													</div>
													<div className="mb-theme-card-foot">
														{active ? (
															<span className="mb-theme-check" aria-hidden="true">
																<Check size={9.5} strokeWidth={3} />
															</span>
														) : (
															<span className="mb-theme-radio" aria-hidden="true" />
														)}
														<span>{label}</span>
													</div>
												</button>
											);
										})}
									</div>
								</div>
								<div className="mb-section-row">
									<div>
										<div className="mb-setting-label">界面缩放</div>
										<div className="mb-setting-desc">按比例调整全应用文字与控件尺寸。</div>
									</div>
									<div className="mb-segmented">
										{(
											[
												["small", "小"],
												["default", "默认"],
												["large", "大"],
												["xlarge", "超大"],
											] as const
										).map(([val, label]) => (
											<button
												key={val}
												type="button"
												className={`mb-seg-btn${uiScale === val ? " is-active" : ""}`}
												onClick={() => onUiScaleChange(val)}
											>
												{label}
											</button>
										))}
									</div>
								</div>
							</section>
						</div>
					)}

					{page === "tray" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div className="mb-setting-row">
									<div>
										<div className="mb-setting-label">系统托盘状态</div>
										<div className="mb-setting-desc">
											{trayAvailable === false
												? "当前环境未启用托盘，关闭窗口将直接退出应用。"
												: "关闭主窗口后会保留在系统托盘中继续运行，以便定时提醒准时送达。"}
										</div>
									</div>
									<span className={`mb-badge ${trayAvailable ? "is-accent" : "is-neutral"}`}>
										{trayAvailable ? "运行中" : "未启用"}
									</span>
								</div>
								<div className="mb-divider" />
								<div className="mb-setting-row">
									<div>
										<div className="mb-setting-label">彻底退出 Mini Buddy</div>
										<div className="mb-setting-desc">停止后台任务与定时调度器并释放数据库锁。</div>
									</div>
									<button
										type="button"
										className="mb-btn is-danger-outline"
										onClick={() => void window.miniBuddy.quitApp()}
									>
										<Power size={14} />
										<span>彻底退出</span>
									</button>
								</div>
							</section>
						</div>
					)}

					{page === "model" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div className="mb-setting-row" style={{ marginBottom: 12 }}>
									<div>
										<div className="mb-setting-label">当前连接状态</div>
										<div className="mb-setting-desc">
											{config.configured
												? `已配置 · ${config.modelId}（${config.isLoopback ? "本机回环" : "远程地址"}）`
												: (config.error ?? "尚未完成模型连接设置")}
										</div>
									</div>
									<span className={`mb-badge ${config.configured ? "is-accent" : "is-warn"}`}>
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
											onChange={(e) => setBaseUrl(e.target.value)}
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
												onChange={(e) => setModelId(e.target.value)}
											/>
										</label>
										<label className="mb-field">
											<span>接口协议</span>
											<select
												className="mb-input"
												value={api}
												onChange={(e) =>
													setApi(
														e.target.value === "openai-completions"
															? "openai-completions"
															: "openai-responses",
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
												onChange={(e) => setAuthMode(e.target.value === "env" ? "env" : "keyless")}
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
													onChange={(e) => setApiKeyEnv(e.target.value)}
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
										<Switch checked={supportsVision} label="模型支持视觉输入" onChange={setSupportsVision} />
									</div>
									<div className="mb-form-actions">
										<span className="mb-hint">保存后会重启并重连本地运行时。</span>
										<button
											type="button"
											data-testid="btn-save-model"
											className="mb-btn is-accent"
											disabled={saving}
											onClick={() => void saveModel()}
										>
											{saving ? "连接中…" : "保存并连接"}
										</button>
									</div>
								</div>
							</section>
						</div>
					)}

					{page === "folders" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div className="mb-setting-row" style={{ marginBottom: 10 }}>
									<div>
										<div className="mb-setting-label">只读资料目录</div>
										<div className="mb-setting-desc">允许读取与检索，不允许新建或修改文件。</div>
									</div>
									<button type="button" className="mb-btn is-sm" onClick={() => void pickDir("read")}>
										<FolderPlus size={14} />
										<span>添加目录</span>
									</button>
								</div>
								{readDirs.length === 0 ? (
									<div className="mb-hint">尚未添加只读目录。</div>
								) : (
									<div className="mb-dir-list">
										{readDirs.map((dir) => (
											<div key={dir} className="mb-dir-row">
												<Folder size={14} className="mb-tone-muted mb-shrink-0" />
												<span className="mb-dir-path" title={dir}>
													{dir}
												</span>
												<button
													type="button"
													className="mb-icon-btn"
													aria-label={`移除目录 ${dir}`}
													onClick={() => {
														const next = readDirs.filter((d) => d !== dir);
														if (config.configured) void saveFolders(next, writeDirs);
														else setReadDirs(next);
													}}
												>
													<Trash2 size={13.5} />
												</button>
											</div>
										))}
									</div>
								)}
							</section>

							<section className="mb-card-section">
								<div className="mb-setting-row" style={{ marginBottom: 10 }}>
									<div>
										<div className="mb-setting-label">可写工作目录</div>
										<div className="mb-setting-desc">
											允许新建和修订文件，但每次改动都会先弹出差异对比供你确认。
										</div>
									</div>
									<button type="button" className="mb-btn is-sm" onClick={() => void pickDir("write")}>
										<FolderPlus size={14} />
										<span>添加目录</span>
									</button>
								</div>
								{writeDirs.length === 0 ? (
									<div className="mb-hint">尚未添加可写目录。</div>
								) : (
									<div className="mb-dir-list">
										{writeDirs.map((dir) => (
											<div key={dir} className="mb-dir-row">
												<Folder size={14} className="mb-tone-accent mb-shrink-0" />
												<span className="mb-dir-path" title={dir}>
													{dir}
												</span>
												<button
													type="button"
													className="mb-icon-btn"
													aria-label={`移除目录 ${dir}`}
													onClick={() => {
														const next = writeDirs.filter((d) => d !== dir);
														if (config.configured) void saveFolders(readDirs, next);
														else setWriteDirs(next);
													}}
												>
													<Trash2 size={13.5} />
												</button>
											</div>
										))}
									</div>
								)}
								{!config.configured && (
									<div className="mb-hint" style={{ marginTop: 10 }}>
										目录已加入草稿，请前往「模型连接」保存并连接后生效。
									</div>
								)}
							</section>
						</div>
					)}

					{page === "web" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section" data-testid="web-settings-section">
								<div className="mb-setting-row">
									<div>
										<div
											className="mb-setting-label"
											style={{ display: "flex", alignItems: "center", gap: 6 }}
										>
											<Globe size={14} className="mb-tone-accent" />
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
											onChange={(next) => void saveWeb(next)}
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
										onChange={(e) => setDomainsText(e.target.value)}
									/>
									<span className="mb-hint">拒绝本机、内网与保留地址；修改后请保存。</span>
								</label>
								<div className="mb-form-actions">
									<span className="mb-hint">关闭后立即撤销后台联网权限。</span>
									<button
										type="button"
										className="mb-btn is-sm is-accent"
										disabled={saving}
										onClick={() => void saveWeb(webEnabled)}
									>
										保存域名设置
									</button>
								</div>
							</section>
						</div>
					)}

					{page === "execution" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div className="mb-setting-row" data-testid="cap-shell-card">
									<div>
										<div
											className="mb-setting-label"
											style={{ display: "flex", alignItems: "center", gap: 6 }}
										>
											<Terminal size={14} className="mb-tone-warn" />
											<span>允许调用本机命令行（Shell）</span>
											<span
												className={`mb-badge ${(caps?.shellEnabled ?? config.shellEnabled) ? "is-accent" : "is-neutral"}`}
											>
												{(caps?.shellEnabled ?? config.shellEnabled) ? "需逐次审批" : "未启用"}
											</span>
										</div>
										<div className="mb-setting-desc">
											{caps?.shellDialectLabel ? `当前环境：${caps.shellDialectLabel}。` : ""}
											以当前系统用户权限运行，并非文件沙箱；每次执行前都必须由你确认。
										</div>
									</div>
									<div data-testid="toggle-shell-btn">
										<Switch
											checked={Boolean(caps?.shellEnabled ?? config.shellEnabled)}
											disabled={capBusyId === "shell"}
											label="允许调用本机命令行"
											onChange={(next) =>
												void executeHostAction({
													label: next ? "启用命令行" : "关闭命令行",
													successText: next ? "已启用本机命令行（逐次审批）。" : "已关闭本机命令行。",
													invoke: (confirm) => window.miniBuddy.setShellEnabled(next, confirm),
													onSuccess: () => loadCaps(),
													busySetter: (b) => setCapBusyId(b ? "shell" : null),
												})
											}
										/>
									</div>
								</div>
								<div className="mb-divider" />
								<div className="mb-setting-row" data-testid="cap-run-code-card">
									<div>
										<div
											className="mb-setting-label"
											style={{ display: "flex", alignItems: "center", gap: 6 }}
										>
											<span>允许运行隔离脚本（QuickJS）</span>
										</div>
										<div className="mb-setting-desc">
											在独立沙箱解释器中运行只读数据聚合脚本，无直接文件系统或网络访问权限。
										</div>
									</div>
									<div data-testid="toggle-run-code-btn">
										<Switch
											checked={Boolean(caps?.codeExecutionEnabled ?? config.codeExecutionEnabled)}
											disabled={capBusyId === "code"}
											label="允许运行隔离脚本"
											onChange={(next) =>
												void executeHostAction({
													label: next ? "启用隔离脚本" : "关闭隔离脚本",
													successText: next ? "已启用隔离脚本。" : "已关闭隔离脚本。",
													invoke: (confirm) => window.miniBuddy.setCodeExecutionEnabled(next, confirm),
													onSuccess: () => loadCaps(),
													busySetter: (b) => setCapBusyId(b ? "code" : null),
												})
											}
										/>
									</div>
								</div>
							</section>
						</div>
					)}

					{page === "memory" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div className="mb-setting-row">
									<div>
										<div className="mb-setting-label">启用个人记忆</div>
										<div className="mb-setting-desc">
											允许 Mini Buddy 记住你的长期偏好与背景，以便跨对话沿用。
										</div>
									</div>
									<Switch
										checked={Boolean(memoryView?.enabled ?? config.memoryEnabled ?? true)}
										disabled={saving}
										label="启用个人记忆"
										onChange={(next) => {
											void executeHostAction({
												label: next ? "启用个人记忆" : "停用个人记忆",
												successText: next ? "已启用个人记忆。" : "已停用个人记忆。",
												invoke: (confirm) => window.miniBuddy.setMemoryEnabled(next, confirm),
												onSuccess: () => loadMemories(memQuery),
											});
										}}
									/>
								</div>
							</section>

							<section className="mb-card-section">
								<div className="mb-inline-search" style={{ marginBottom: 12 }}>
									<Search size={14} className="mb-tone-muted" />
									<input
										type="text"
										placeholder="搜索已记住的偏好或背景…"
										value={memQuery}
										onChange={(e) => {
											const next = e.target.value;
											setMemQuery(next);
											void loadMemories(next);
										}}
									/>
									{memQuery && (
										<button
											type="button"
											className="mb-icon-btn"
											aria-label="清空搜索"
											onClick={() => {
												setMemQuery("");
												void loadMemories("");
											}}
										>
											<X size={13} />
										</button>
									)}
								</div>

								{!memoryView || memoryView.items.length === 0 ? (
									<div className="mb-hint">
										{memQuery
											? "没有匹配的记忆条目。"
											: "暂时还没有记住的个人偏好。你可以在对话里直接告诉我你的习惯。"}
									</div>
								) : (
									<div className="mb-memory-list">
										{memoryView.items.map((m) => (
											<div key={m.key} className="mb-memory-card" data-testid={`memory-card-${m.key}`}>
												<div className="mb-memory-head">
													<strong>{m.title}</strong>
													<span className="mb-badge is-neutral">
														{m.kind === "preference" ? "偏好" : "事实"}
													</span>
													{m.pinned && <span className="mb-badge is-accent">置顶</span>}
													<div style={{ flex: 1 }} />
													{confirmDeleteKey === m.key ? (
														<div className="mb-confirm-inline">
															<button
																type="button"
																className="mb-btn is-sm is-danger"
																onClick={() => {
																	void window.miniBuddy.deleteMemory(m.key).then(() => {
																		setConfirmDeleteKey(null);
																		return loadMemories(memQuery);
																	});
																}}
															>
																确认删除
															</button>
															<button
																type="button"
																className="mb-btn is-sm"
																onClick={() => setConfirmDeleteKey(null)}
															>
																取消
															</button>
														</div>
													) : (
														<button
															type="button"
															className="mb-icon-btn"
															aria-label={`删除记忆 ${m.title}`}
															onClick={() => setConfirmDeleteKey(m.key)}
														>
															<Trash2 size={13.5} />
														</button>
													)}
												</div>
												<p className="mb-memory-content">{m.content}</p>
												<details className="mb-memory-tech">
													<summary>技术标识</summary>
													<code>
														{m.key} · v{m.version}
													</code>
												</details>
											</div>
										))}
									</div>
								)}
							</section>
						</div>
					)}

					{page === "tools" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div
									className="mb-card-section-title"
									style={{ display: "flex", alignItems: "center", gap: 6 }}
								>
									<BookOpen size={14} className="mb-tone-accent" />
									<span>内置参考技能</span>
								</div>
								{!caps || caps.skills.length === 0 ? (
									<div className="mb-hint">暂无可用内置技能。</div>
								) : (
									<div className="mb-tool-rows">
										{caps.skills.map((s) => (
											<div key={s.name} className="mb-tool-row" data-testid={`skill-item-${s.name}`}>
												<div>
													<div className="mb-setting-label">{SKILL_LABEL[s.name] ?? s.name}</div>
													<div className="mb-setting-desc">{s.description}</div>
												</div>
												<span className="mb-badge is-accent">只读可用</span>
											</div>
										))}
									</div>
								)}
							</section>

							<section className="mb-card-section">
								<div className="mb-card-section-title">扩展服务（MCP）</div>
								{!caps || caps.mcpServers.length === 0 ? (
									<div className="mb-hint">当前未注册扩展服务。</div>
								) : (
									<div className="mb-tool-rows">
										{caps.mcpServers.map((srv) => (
											<div key={srv.id} className="mb-mcp-card" data-testid={`mcp-server-${srv.id}`}>
												<div className="mb-setting-row">
													<div>
														<div
															className="mb-setting-label"
															style={{ display: "flex", alignItems: "center", gap: 6 }}
														>
															<span>{srv.label}</span>
															<span
																className={`mb-badge ${
																	srv.status === "connected"
																		? "is-accent"
																		: srv.status === "error"
																			? "is-danger"
																			: "is-neutral"
																}`}
															>
																{MCP_STATUS_LABEL[srv.status]}
															</span>
														</div>
														<div className="mb-setting-desc">{srv.description}</div>
													</div>
													<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
														{srv.enabled && (
															<button
																type="button"
																className="mb-icon-btn"
																title="重新连接"
																aria-label={`重启 ${srv.label}`}
																onClick={() => {
																	setCapBusyId(srv.id);
																	void window.miniBuddy
																		.restartMcpServer(srv.id)
																		.then(() => loadCaps())
																		.finally(() => setCapBusyId(null));
																}}
															>
																<RefreshCw size={13.5} />
															</button>
														)}
														<Switch
															checked={srv.enabled}
															disabled={capBusyId === srv.id}
															label={`启用 ${srv.label}`}
															onChange={(next) =>
																void executeHostAction({
																	label: next ? `启用 ${srv.label}` : `停用 ${srv.label}`,
																	successText: next
																		? `已启用 ${srv.label}。`
																		: `已停用 ${srv.label}。`,
																	invoke: (confirm) =>
																		window.miniBuddy.setMcpServerEnabled(srv.id, next, confirm),
																	onSuccess: () => loadCaps(),
																	busySetter: (b) => setCapBusyId(b ? srv.id : null),
																})
															}
														/>
													</div>
												</div>
												{srv.error && <div className="mb-hint mb-tone-danger">{srv.error}</div>}
											</div>
										))}
									</div>
								)}
							</section>
						</div>
					)}

					{page === "about" && (
						<div className="mb-settings-sections">
							<section className="mb-card-section">
								<div className="mb-setting-row">
									<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
										<Info size={16} className="mb-tone-accent" />
										<div>
											<div className="mb-setting-label">Mini Buddy 桌面版</div>
											<div className="mb-setting-desc">个人 AI 秘书 · 本地运行时 · 仅在授权范围内执行</div>
										</div>
									</div>
									<span className="mb-badge is-neutral">v0.1.0</span>
								</div>
								<div className="mb-divider" />
								<div className="mb-field">
									<span>本地数据库路径</span>
									<code className="mb-path-code">{config.dbPath}</code>
								</div>
							</section>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
