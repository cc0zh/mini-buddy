import {
	Brain02Icon,
	Cancel01Icon,
	CommandLineIcon,
	ComputerIcon,
	CpuIcon,
	Folder01Icon,
	Globe02Icon,
	InformationCircleIcon,
	PaintBoardIcon,
	Search01Icon,
	TelegramIcon,
	Wrench01Icon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.tsx";
import { cn } from "@/lib/utils.ts";
import {
	type ActionResult,
	type AuthMode,
	type CapabilitiesView,
	DEFAULT_FAST_MODEL_CONFIG,
	DEFAULT_TELEGRAM_BOT_CONFIG,
	type DesktopConfigView,
	type FastModelConfig,
	type HostRestartImpact,
	type MemoryListView,
	type RestartConfirmToken,
	type SaveDesktopConfigInput,
	type TelegramBridgeStatusView,
	type ThemeMode,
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
import { TelegramSection } from "./TelegramSection.tsx";

export type { SettingsPageId, UiScaleId };

interface SettingsViewProps {
	config: DesktopConfigView;
	telegramStatus?: TelegramBridgeStatusView;
	initialPage?: SettingsPageId;
	uiScale: UiScaleId;
	restartImpact?: HostRestartImpact;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onUiScaleChange: (scale: UiScaleId) => void;
	onSaveConfig: (patch: SaveDesktopConfigInput, restartConfirm?: RestartConfirmToken) => Promise<ActionResult>;
	onSetTheme: (theme: ThemeMode) => Promise<void>;
}

const NAV_GROUPS: Array<{
	id: string;
	label: string;
	pages: Array<{ id: SettingsPageId; label: string; icon: typeof PaintBoardIcon; keywords: string }>;
}> = [
	{
		id: "general",
		label: "通用",
		pages: [
			{
				id: "appearance",
				label: "外观与界面",
				icon: PaintBoardIcon,
				keywords: "主题 浅色 深色 缩放 补全 自动补全 theme scale ghost autocomplete tab",
			},
			{ id: "tray", label: "托盘与后台", icon: ComputerIcon, keywords: "系统托盘 退出 后台 tray quit" },
		],
	},
	{
		id: "model",
		label: "模型",
		pages: [{ id: "model", label: "模型连接", icon: CpuIcon, keywords: "base url api key 视觉 网关 openai" }],
	},
	{
		id: "permissions",
		label: "权限与安全",
		pages: [
			{ id: "folders", label: "文件目录权限", icon: Folder01Icon, keywords: "只读 可写 授权 目录 folders" },
			{ id: "web", label: "联网与域名", icon: Globe02Icon, keywords: "搜索 抓取 白名单 web exa" },
			{ id: "execution", label: "命令与脚本", icon: CommandLineIcon, keywords: "shell quickjs 命令行 沙箱" },
		],
	},
	{
		id: "memory",
		label: "记忆",
		pages: [{ id: "memory", label: "个人记忆", icon: Brain02Icon, keywords: "偏好 记忆 背景 memory" }],
	},
	{
		id: "tools",
		label: "工具与技能",
		pages: [
			{ id: "tools", label: "技能与扩展", icon: Wrench01Icon, keywords: "mcp skills 扩展 服务" },
			{
				id: "telegram",
				label: "Telegram 机器人",
				icon: TelegramIcon,
				keywords: "telegram bot 机器人 远程 聊天 token chat",
			},
			{ id: "about", label: "关于", icon: InformationCircleIcon, keywords: "版本 数据库 路径 about" },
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
		subtitle:
			"所有文件访问仅限以下授权目录；「逐次确认」模式下修改前弹出差异对比，「自动编辑」模式下自动应用并保留撤销快照。",
	},
	web: {
		group: "权限与安全",
		title: "联网与域名",
		subtitle: "默认开启，支持访问公网及本机/局域网服务；可按需配置可选域名白名单与浏览器自动化。",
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
	telegram: {
		group: "工具与技能",
		title: "Telegram 机器人",
		subtitle: "通过环境变量读取 Bot Token 并按 Chat ID 白名单限制访问，随时在 Telegram 与秘书对话。",
	},
	about: {
		group: "工具与技能",
		title: "关于 Mini Buddy",
		subtitle: "本地优先的跨平台桌面智能体开发环境（ADE），对话、代码任务与记录全部保存在本机。",
	},
};

export function SettingsView({
	config,
	telegramStatus,
	initialPage = "appearance",
	uiScale,
	restartImpact,
	fallbackFocusRef,
	onClose,
	onUiScaleChange,
	onSaveConfig,
	onSetTheme,
}: SettingsViewProps) {
	const [page, setPage] = useState<SettingsPageId>(initialPage);
	const [navQuery, setNavQuery] = useState("");

	useEffect(() => {
		setPage(initialPage);
	}, [initialPage]);

	const [baseUrl, setBaseUrl] = useState(config.baseUrl);
	const [modelId, setModelId] = useState(config.modelId);
	const [api, setApi] = useState(config.api);
	const [authMode, setAuthMode] = useState<AuthMode>(config.authMode);
	const [apiKeyEnv, setApiKeyEnv] = useState(config.apiKeyEnv);
	const [apiKeyInput, setApiKeyInput] = useState("");
	const [clearStoredApiKey, setClearStoredApiKey] = useState(false);
	const [supportsVision, setSupportsVision] = useState(config.supportsVision === true);
	const [fastModel, setFastModel] = useState<FastModelConfig>(config.fastModel ?? DEFAULT_FAST_MODEL_CONFIG);
	const [fastApiKeyInput, setFastApiKeyInput] = useState("");
	const [clearFastStoredApiKey, setClearFastStoredApiKey] = useState(false);
	const [testingModel, setTestingModel] = useState(false);
	const [modelTestFeedback, setModelTestFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
	const [readDirs, setReadDirs] = useState<string[]>(config.readDirs);
	const [writeDirs, setWriteDirs] = useState<string[]>(config.writeDirs);
	const [webEnabled, setWebEnabled] = useState(config.webEnabled !== false);
	const [browserEnabled, setBrowserEnabled] = useState(config.browserEnabled !== false);
	const [browserHeadless, setBrowserHeadless] = useState(config.browserHeadless === true);
	const [browserCdpUrl, setBrowserCdpUrl] = useState(config.browserCdpUrl ?? "");
	const [fileWatcherEnabled, setFileWatcherEnabled] = useState(config.fileWatcherEnabled !== false);
	const [domainsText, setDomainsText] = useState((config.webAllowedDomains ?? []).join("\n"));
	const [telegramEnabled, setTelegramEnabled] = useState(config.telegram?.enabled === true);
	const [telegramTokenEnv, setTelegramTokenEnv] = useState(
		config.telegram?.tokenEnv ?? DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv,
	);
	const [telegramChatIdsText, setTelegramChatIdsText] = useState((config.telegram?.allowedChatIds ?? []).join("\n"));
	const [telegramTesting, setTelegramTesting] = useState(false);
	const [telegramTestFeedback, setTelegramTestFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(
		null,
	);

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

	const prevConfigRef = useRef(config);
	useEffect(() => {
		const prev = prevConfigRef.current;
		prevConfigRef.current = config;
		if (prev === config) return;
		if (prev.baseUrl !== config.baseUrl) setBaseUrl(config.baseUrl);
		if (prev.modelId !== config.modelId) setModelId(config.modelId);
		if (prev.api !== config.api) setApi(config.api);
		if (prev.authMode !== config.authMode) setAuthMode(config.authMode);
		if (prev.apiKeyEnv !== config.apiKeyEnv) setApiKeyEnv(config.apiKeyEnv);
		if (prev.supportsVision !== config.supportsVision) setSupportsVision(config.supportsVision === true);
		if (JSON.stringify(prev.fastModel) !== JSON.stringify(config.fastModel)) {
			setFastModel(config.fastModel ?? DEFAULT_FAST_MODEL_CONFIG);
		}
		if (JSON.stringify(prev.readDirs) !== JSON.stringify(config.readDirs)) setReadDirs(config.readDirs);
		if (JSON.stringify(prev.writeDirs) !== JSON.stringify(config.writeDirs)) setWriteDirs(config.writeDirs);
		if (prev.webEnabled !== config.webEnabled) setWebEnabled(config.webEnabled !== false);
		if (prev.browserEnabled !== config.browserEnabled) setBrowserEnabled(config.browserEnabled !== false);
		if (prev.browserHeadless !== config.browserHeadless) setBrowserHeadless(config.browserHeadless === true);
		if (prev.browserCdpUrl !== config.browserCdpUrl) setBrowserCdpUrl(config.browserCdpUrl ?? "");
		if (prev.fileWatcherEnabled !== config.fileWatcherEnabled) {
			setFileWatcherEnabled(config.fileWatcherEnabled !== false);
		}
		if (JSON.stringify(prev.webAllowedDomains) !== JSON.stringify(config.webAllowedDomains)) {
			setDomainsText((config.webAllowedDomains ?? []).join("\n"));
		}
		if (prev.telegram?.enabled !== config.telegram?.enabled) setTelegramEnabled(config.telegram?.enabled === true);
		if (prev.telegram?.tokenEnv !== config.telegram?.tokenEnv) {
			setTelegramTokenEnv(config.telegram?.tokenEnv ?? DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv);
		}
		if (JSON.stringify(prev.telegram?.allowedChatIds) !== JSON.stringify(config.telegram?.allowedChatIds)) {
			setTelegramChatIdsText((config.telegram?.allowedChatIds ?? []).join("\n"));
		}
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
		setTelegramTestFeedback(null);
		setModelTestFeedback(null);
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

	const testModel = async () => {
		setTestingModel(true);
		setModelTestFeedback(null);
		try {
			const res = await window.miniBuddy.testModelConnection({
				baseUrl,
				modelId,
				api,
				authMode,
				apiKeyEnv,
				...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
				target: "main",
			});
			if (res.ok) {
				const ms = typeof res.latencyMs === "number" ? `（${res.latencyMs}ms）` : "";
				setModelTestFeedback({ kind: "ok", text: `连接测试成功：服务地址可达且认证通过${ms}。` });
			} else {
				setModelTestFeedback({ kind: "error", text: res.error ?? "模型连接测试失败。" });
			}
		} catch (err) {
			setModelTestFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "模型连接测试失败。",
			});
		} finally {
			setTestingModel(false);
		}
	};

	const saveModel = async () => {
		await executeHostAction({
			label: "保存模型连接",
			successText: "已保存模型设置并重新连接运行时。",
			invoke: (confirm) =>
				onSaveConfig(
					{
						baseUrl,
						modelId,
						api,
						authMode,
						apiKeyEnv,
						...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
						...(clearStoredApiKey ? { clearStoredApiKey: true } : {}),
						supportsVision,
						readDirs,
						writeDirs,
						fastModel: {
							...fastModel,
							...(fastApiKeyInput.trim() ? { apiKey: fastApiKeyInput.trim() } : {}),
							...(clearFastStoredApiKey ? { clearStoredApiKey: true } : {}),
						},
					},
					confirm,
				),
			onSuccess: () => {
				setApiKeyInput("");
				setClearStoredApiKey(false);
				setFastApiKeyInput("");
				setClearFastStoredApiKey(false);
			},
		});
	};

	const saveFolders = async (nextRead = readDirs, nextWrite = writeDirs) => {
		await executeHostAction({
			label: "更新授权目录",
			successText: config.configured ? "已更新授权目录并立即生效。" : "已保存授权目录，配置模型连接后即可使用。",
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
			await saveFolders(next, writeDirs);
		} else {
			const next = Array.from(new Set([...writeDirs, ...res.paths]));
			await saveFolders(readDirs, next);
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
				setWebEnabled(config.webEnabled !== false);
				setDomainsText((config.webAllowedDomains ?? []).join("\n"));
			},
		});
	};

	const toggleBrowser = async (nextEnabled: boolean) => {
		await executeHostAction({
			label: nextEnabled ? "启用浏览器自动化" : "关闭浏览器自动化",
			successText: nextEnabled ? "已启用 Worker 浏览器自动化。" : "已关闭浏览器自动化并释放会话。",
			invoke: (confirm) => window.miniBuddy.setBrowserEnabled(nextEnabled, confirm),
			onSuccess: async () => {
				setBrowserEnabled(nextEnabled);
				await loadCaps();
			},
			onCancel: () => {
				setBrowserEnabled(config.browserEnabled !== false);
			},
			busySetter: (b) => setCapBusyId(b ? "browser" : null),
		});
	};

	const saveBrowserSettings = async (nextHeadless = browserHeadless, nextCdpUrl = browserCdpUrl) => {
		const trimmedCdp = nextCdpUrl.trim();
		await executeHostAction({
			label: "保存浏览器设置",
			successText: trimmedCdp
				? "已保存浏览器设置（将通过 CDP 接入已有浏览器）。"
				: nextHeadless
					? "已切换为无头（后台静默）模式。"
					: "已切换为可见窗口模式（支持直接接管登录与操作）。",
			invoke: (confirm) =>
				onSaveConfig(
					{
						browserEnabled,
						browserHeadless: nextHeadless,
						browserCdpUrl: trimmedCdp,
					},
					confirm,
				),
			onSuccess: async () => {
				setBrowserHeadless(nextHeadless);
				setBrowserCdpUrl(trimmedCdp);
				await loadCaps();
			},
			onCancel: () => {
				setBrowserHeadless(config.browserHeadless === true);
				setBrowserCdpUrl(config.browserCdpUrl ?? "");
			},
			busySetter: (b) => setCapBusyId(b ? "browser" : null),
		});
	};

	const toggleFileWatcher = async (nextEnabled: boolean) => {
		setCapBusyId("watcher");
		setFeedback(null);
		try {
			const res = await window.miniBuddy.setFileWatcherEnabled(nextEnabled);
			if (res.ok) {
				setFileWatcherEnabled(nextEnabled);
				setFeedback({
					kind: "ok",
					text: nextEnabled ? "已开启授权目录实时文件监听。" : "已停用目录实时文件监听。",
				});
			} else {
				setFeedback({ kind: "error", text: res.error ?? "切换文件监听状态失败。" });
			}
		} finally {
			setCapBusyId(null);
		}
	};

	const testTelegram = async () => {
		setTelegramTesting(true);
		setTelegramTestFeedback(null);
		try {
			const res = await window.miniBuddy.testTelegramConnection(telegramTokenEnv);
			if (res.ok) {
				const handle = res.botUsername ? `@${res.botUsername}` : `ID ${res.botId ?? ""}`;
				setTelegramTestFeedback({ kind: "ok", text: `连接测试成功：已识别机器人 ${handle}。` });
			} else {
				setTelegramTestFeedback({ kind: "error", text: res.error ?? "Telegram 连接测试失败。" });
			}
		} catch (err) {
			setTelegramTestFeedback({
				kind: "error",
				text: err instanceof Error ? err.message : "Telegram 连接测试失败。",
			});
		} finally {
			setTelegramTesting(false);
		}
	};

	const saveTelegram = async () => {
		const allowedChatIds = telegramChatIdsText
			.split(/[\n,;]+/)
			.map((s) => s.trim())
			.filter(Boolean);
		await executeHostAction({
			label: "保存 Telegram 机器人设置",
			successText: telegramEnabled ? "已保存 Telegram 设置并热重载机器人桥接。" : "已保存并停用 Telegram 机器人。",
			invoke: (confirm) =>
				onSaveConfig(
					{
						telegram: {
							enabled: telegramEnabled,
							tokenEnv: telegramTokenEnv.trim() || DEFAULT_TELEGRAM_BOT_CONFIG.tokenEnv,
							allowedChatIds,
						},
					},
					confirm,
				),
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

	const filteredGroups = useMemo(() => {
		const q = navQuery.trim().toLowerCase();
		if (!q) return NAV_GROUPS;
		return NAV_GROUPS.map((g) => ({
			...g,
			pages: g.pages.filter((p) => {
				const meta = PAGE_META[p.id];
				return `${g.label} ${p.label} ${p.keywords} ${meta.subtitle}`.toLowerCase().includes(q);
			}),
		})).filter((g) => g.pages.length > 0);
	}, [navQuery]);

	const meta = PAGE_META[page];

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !saving) onClose();
			}}
		>
			<DialogContent
				showCloseButton={false}
				finalFocus={fallbackFocusRef}
				data-testid="settings-view"
				className="flex h-[min(620px,calc(100vh-56px))] w-[min(860px,calc(100vw-40px))] max-w-none flex-row gap-0 overflow-hidden rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border-strong bg-card p-0 shadow-[var(--shadow-popover)] sm:max-w-none"
			>
				<nav
					className="k-settings-nav flex w-[172px] min-w-[172px] flex-col overflow-hidden border-r-[length:var(--border-width)] border-border bg-background min-[721px]:w-[220px] min-[721px]:min-w-[220px]"
					aria-label="设置分组"
				>
					<div className="mx-2.5 mt-2.5 mb-2 flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card px-2 focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/40">
						<AppIcon icon={Search01Icon} size={13.5} className="shrink-0 text-muted-foreground" />
						<input
							type="text"
							placeholder="搜索设置…"
							aria-label="搜索设置"
							className="min-w-0 flex-1 border-none bg-transparent text-[calc(var(--ui-px)-1px)] text-[var(--text-strong)] outline-none placeholder:text-muted-foreground"
							value={navQuery}
							onChange={(e) => setNavQuery(e.target.value)}
						/>
						{navQuery && (
							<button
								type="button"
								className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
								aria-label="清空搜索"
								onClick={() => setNavQuery("")}
							>
								<AppIcon icon={Cancel01Icon} size={11.5} />
							</button>
						)}
					</div>

					<div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pt-0.5 pb-3">
						{filteredGroups.length === 0 ? (
							<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
								无匹配设置项
							</div>
						) : (
							filteredGroups.map((g, idx) => (
								<div
									key={g.id}
									className={cn(
										"flex flex-col gap-0.5 py-1.5",
										idx > 0 && "mt-0.5 border-t-[length:var(--border-width)] border-border",
									)}
								>
									<div className="px-2 pt-0.5 pb-1 text-[11px] font-semibold tracking-[0.01em] text-muted-foreground">
										{g.label}
									</div>
									{g.pages.map((p) => {
										const active = page === p.id;
										return (
											<button
												key={p.id}
												type="button"
												data-testid={`settings-nav-${p.id}`}
												className={cn(
													"flex h-[29px] w-full items-center gap-2 rounded-[var(--radius-sm)] border-[length:var(--border-width)] px-2 text-left text-[calc(var(--ui-px)-0.5px)] font-medium transition-colors",
													active
														? "border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
														: "border-transparent text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]",
												)}
												onClick={() => setPage(p.id)}
											>
												<AppIcon icon={p.icon} size={14.5} className="shrink-0" />
												<span>{p.label}</span>
											</button>
										);
									})}
								</div>
							))
						)}
					</div>
				</nav>

				<div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-secondary">
					<div className="flex shrink-0 items-center justify-between gap-3 border-b-[length:var(--border-width)] border-border bg-card py-3 pr-4 pl-5">
						<div className="min-w-0 flex-1">
							<DialogTitle className="m-0 text-[calc(var(--ui-px)+2px)] leading-[1.3] font-semibold tracking-[-0.01em] text-[var(--text-strong)]">
								{meta.title}
							</DialogTitle>
							<DialogDescription className="mt-0.5 text-[calc(var(--ui-px)-1px)] leading-[1.4] text-muted-foreground">
								{meta.subtitle}
							</DialogDescription>
						</div>
						<Button
							variant="ghost"
							size="icon-sm"
							className="size-[26px] rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
							data-testid="settings-close-btn"
							title="关闭设置 (Esc)"
							aria-label="关闭设置"
							onClick={onClose}
						>
							<AppIcon icon={Cancel01Icon} size={15} />
						</Button>
					</div>

					<div className="min-h-0 flex-1 overflow-y-auto px-6 pt-[18px] pb-7">
						<div className="mx-auto flex w-full max-w-[560px] flex-col gap-3">
							{feedback && (
								<div
									className={cn(
										"flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45]",
										feedback.kind === "error"
											? "border-destructive/25 bg-danger-soft text-destructive"
											: "border-success/25 bg-success-soft text-success",
									)}
									role="alert"
								>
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
									<output className="k-alert-strip flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-warning/25 bg-warning-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-[var(--text-strong)]">
										<span>当前有未完成工作（{impactParts}），修改需重启共享运行时的设置前会先请你确认。</span>
									</output>
								)}

							{pendingRestart && (
								<div
									className="flex flex-wrap items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-warning/25 bg-warning-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-[var(--text-strong)]"
									role="alertdialog"
									aria-label="确认重启运行时"
									data-testid="restart-confirm-dialog"
								>
									<span className="min-w-[200px] flex-1">{pendingRestart.message}</span>
									<Button variant="outline" size="sm" disabled={saving} onClick={cancelPendingRestart}>
										取消
									</Button>
									<Button
										variant="default"
										size="sm"
										disabled={saving}
										data-testid="restart-confirm-btn"
										onClick={() => void confirmPendingRestart()}
									>
										确认重启并应用
									</Button>
								</div>
							)}

							{page === "appearance" && (
								<AppearanceSection
									theme={config.theme}
									uiScale={uiScale}
									composerGhostTextEnabled={config.composerGhostTextEnabled !== false}
									onSetTheme={onSetTheme}
									onUiScaleChange={onUiScaleChange}
									onToggleComposerGhostText={async (next) => {
										const res = await onSaveConfig({ composerGhostTextEnabled: next });
										if (res.ok) {
											setFeedback({
												kind: "ok",
												text: next ? "已开启输入框行内 AI 补全。" : "已关闭输入框行内 AI 补全。",
											});
										} else {
											setFeedback({ kind: "error", text: res.error ?? "保存行内补全设置失败。" });
										}
									}}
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
									apiKeyInput={apiKeyInput}
									hasStoredApiKey={Boolean(config.hasStoredApiKey && !clearStoredApiKey)}
									supportsVision={supportsVision}
									fastModel={fastModel}
									fastApiKeyInput={fastApiKeyInput}
									fastHasStoredApiKey={Boolean(config.fastModelHasStoredApiKey && !clearFastStoredApiKey)}
									saving={saving}
									testing={testingModel}
									testFeedback={modelTestFeedback}
									onBaseUrlChange={setBaseUrl}
									onModelIdChange={setModelId}
									onApiChange={setApi}
									onAuthModeChange={setAuthMode}
									onApiKeyEnvChange={setApiKeyEnv}
									onApiKeyInputChange={(v) => {
										setApiKeyInput(v);
										if (v.trim()) setClearStoredApiKey(false);
									}}
									onClearStoredApiKey={() => {
										setApiKeyInput("");
										setClearStoredApiKey(true);
									}}
									onSupportsVisionChange={setSupportsVision}
									onFastModelChange={(patch) => setFastModel((prev) => ({ ...prev, ...patch }))}
									onFastApiKeyInputChange={(v) => {
										setFastApiKeyInput(v);
										if (v.trim()) setClearFastStoredApiKey(false);
									}}
									onClearFastStoredApiKey={() => {
										setFastApiKeyInput("");
										setClearFastStoredApiKey(true);
									}}
									onTestConnection={testModel}
									onSave={saveModel}
								/>
							)}

							{page === "folders" && (
								<FoldersSection
									configured={config.configured}
									readDirs={readDirs}
									writeDirs={writeDirs}
									fileWatcherEnabled={fileWatcherEnabled}
									watcherBusy={capBusyId === "watcher"}
									onToggleFileWatcher={toggleFileWatcher}
									onPickDir={pickDir}
									onRemoveReadDir={(dir) => {
										const next = readDirs.filter((d) => d !== dir);
										void saveFolders(next, writeDirs);
									}}
									onRemoveWriteDir={(dir) => {
										const next = writeDirs.filter((d) => d !== dir);
										void saveFolders(readDirs, next);
									}}
								/>
							)}

							{page === "web" && (
								<WebSection
									webEnabled={webEnabled}
									browserEnabled={browserEnabled}
									browserHeadless={browserHeadless}
									browserCdpUrl={browserCdpUrl}
									domainsText={domainsText}
									caps={caps}
									saving={saving}
									browserBusy={capBusyId === "browser"}
									onDomainsTextChange={setDomainsText}
									onBrowserCdpUrlChange={setBrowserCdpUrl}
									onSaveWeb={saveWeb}
									onToggleBrowser={toggleBrowser}
									onSaveBrowserSettings={saveBrowserSettings}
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

							{page === "telegram" && (
								<TelegramSection
									config={config}
									telegramStatus={telegramStatus}
									enabled={telegramEnabled}
									tokenEnv={telegramTokenEnv}
									allowedChatIdsText={telegramChatIdsText}
									saving={saving}
									testing={telegramTesting}
									testFeedback={telegramTestFeedback}
									onEnabledChange={setTelegramEnabled}
									onTokenEnvChange={setTelegramTokenEnv}
									onAllowedChatIdsTextChange={setTelegramChatIdsText}
									onTestConnection={testTelegram}
									onSave={saveTelegram}
								/>
							)}

							{page === "about" && <AboutSection config={config} />}
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
