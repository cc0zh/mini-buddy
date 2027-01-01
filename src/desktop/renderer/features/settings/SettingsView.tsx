import { Brain02Icon, CpuIcon, Settings02Icon, Shield01Icon, Wrench01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useState } from "react";
import type {
	ActionResult,
	AuthMode,
	CapabilitiesView,
	DesktopConfig,
	DesktopConfigView,
	HostRestartImpact,
	MemoryListView,
	RestartConfirmToken,
	ThemeMode,
} from "../../../shared/contracts.ts";
import type { SettingsPageId, UiScaleId } from "../../app/useWorkbenchState.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { AboutSection, AppearanceSection, TraySection } from "./GeneralSections.tsx";
import { MemorySection, ToolsSection } from "./MemoryAndToolsSections.tsx";
import {
	type ExecuteHostActionOpts,
	ExecutionSection,
	FoldersSection,
	ModelSection,
	WebSection,
} from "./ModelAndPermissionsSections.tsx";

export type { SettingsPageId, UiScaleId };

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
	icon: typeof Settings02Icon;
	pages: Array<{ id: SettingsPageId; label: string }>;
}> = [
	{
		id: "general",
		label: "通用",
		icon: Settings02Icon,
		pages: [
			{ id: "appearance", label: "外观与界面" },
			{ id: "tray", label: "托盘与后台" },
		],
	},
	{
		id: "model",
		label: "模型",
		icon: CpuIcon,
		pages: [{ id: "model", label: "模型连接" }],
	},
	{
		id: "permissions",
		label: "权限与安全",
		icon: Shield01Icon,
		pages: [
			{ id: "folders", label: "文件目录权限" },
			{ id: "web", label: "联网与域名" },
			{ id: "execution", label: "命令与脚本" },
		],
	},
	{
		id: "memory",
		label: "记忆",
		icon: Brain02Icon,
		pages: [{ id: "memory", label: "个人记忆" }],
	},
	{
		id: "tools",
		label: "工具与技能",
		icon: Wrench01Icon,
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

	const [baseUrl, setBaseUrl] = useState(config.baseUrl);
	const [modelId, setModelId] = useState(config.modelId);
	const [api, setApi] = useState(config.api);
	const [authMode, setAuthMode] = useState<AuthMode>(config.authMode);
	const [apiKeyEnv, setApiKeyEnv] = useState(config.apiKeyEnv);
	const [supportsVision, setSupportsVision] = useState(config.supportsVision === true);
	const [readDirs, setReadDirs] = useState<string[]>(config.readDirs);
	const [writeDirs, setWriteDirs] = useState<string[]>(config.writeDirs);
	const [webEnabled, setWebEnabled] = useState(config.webEnabled === true);
	const [domainsText, setDomainsText] = useState((config.webAllowedDomains ?? []).join("\n"));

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

	const [caps, setCaps] = useState<CapabilitiesView | null>(null);
	const [capBusyId, setCapBusyId] = useState<string | null>(null);
	const [memoryView, setMemoryView] = useState<MemoryListView | null>(null);
	const [memQuery, setMemQuery] = useState("");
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

	const executeHostAction = useCallback(async (opts: ExecuteHostActionOpts) => {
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
	}, []);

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
		if (!pendingRestart) return;
		pendingRestart.onCancel?.();
		setPendingRestart(null);
		setFeedback({ kind: "ok", text: "已取消更改，原设置与进行中的任务未受影响。" });
	};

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
				{NAV_GROUPS.map((g) => (
					<div key={g.id} className="mb-settings-group">
						<div className="mb-settings-group-label">
							<AppIcon icon={g.icon} size={13} />
							<span>{g.label}</span>
						</div>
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
				))}
			</nav>

			<div className="mb-settings-content">
				<div className="mb-settings-inner">
					<div className="mb-breadcrumb">
						<span>{meta.group}</span>
						<span aria-hidden="true">/</span>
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
						<AppearanceSection
							theme={config.theme}
							uiScale={uiScale}
							onSetTheme={onSetTheme}
							onUiScaleChange={onUiScaleChange}
						/>
					)}

					{page === "tray" && <TraySection trayAvailable={trayAvailable} />}

					{page === "model" && (
						<ModelSection
							config={config}
							baseUrl={baseUrl}
							modelId={modelId}
							api={api}
							authMode={authMode}
							apiKeyEnv={apiKeyEnv}
							supportsVision={supportsVision}
							saving={saving}
							onBaseUrlChange={setBaseUrl}
							onModelIdChange={setModelId}
							onApiChange={setApi}
							onAuthModeChange={setAuthMode}
							onApiKeyEnvChange={setApiKeyEnv}
							onSupportsVisionChange={setSupportsVision}
							onSave={saveModel}
						/>
					)}

					{page === "folders" && (
						<FoldersSection
							configured={config.configured}
							readDirs={readDirs}
							writeDirs={writeDirs}
							onPickDir={pickDir}
							onRemoveReadDir={(dir) => {
								const next = readDirs.filter((d) => d !== dir);
								if (config.configured) void saveFolders(next, writeDirs);
								else setReadDirs(next);
							}}
							onRemoveWriteDir={(dir) => {
								const next = writeDirs.filter((d) => d !== dir);
								if (config.configured) void saveFolders(readDirs, next);
								else setWriteDirs(next);
							}}
						/>
					)}

					{page === "web" && (
						<WebSection
							webEnabled={webEnabled}
							domainsText={domainsText}
							caps={caps}
							saving={saving}
							onDomainsTextChange={setDomainsText}
							onSaveWeb={saveWeb}
						/>
					)}

					{page === "execution" && (
						<ExecutionSection
							config={config}
							caps={caps}
							capBusyId={capBusyId}
							onSetCapBusyId={setCapBusyId}
							onExecuteHostAction={executeHostAction}
							onReloadCaps={loadCaps}
						/>
					)}

					{page === "memory" && (
						<MemorySection
							config={config}
							memoryView={memoryView}
							memQuery={memQuery}
							saving={saving}
							onMemQueryChange={setMemQuery}
							onReloadMemories={loadMemories}
							onExecuteHostAction={executeHostAction}
						/>
					)}

					{page === "tools" && (
						<ToolsSection
							caps={caps}
							capBusyId={capBusyId}
							onSetCapBusyId={setCapBusyId}
							onReloadCaps={loadCaps}
							onExecuteHostAction={executeHostAction}
						/>
					)}

					{page === "about" && <AboutSection config={config} />}
				</div>
			</div>
		</div>
	);
}
