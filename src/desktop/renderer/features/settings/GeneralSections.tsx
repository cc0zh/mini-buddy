import { ComputerIcon, InformationCircleIcon, Moon02Icon, ShutDownIcon, Sun01Icon } from "@hugeicons/core-free-icons";
import type { DesktopConfigView, ThemeMode } from "../../../shared/contracts.ts";
import type { UiScaleId } from "../../app/useWorkbenchState.ts";
import { AppIcon } from "../../ui/Icon.tsx";

const THEME_OPTIONS: ReadonlyArray<{ value: ThemeMode; label: string; icon: typeof Sun01Icon }> = [
	{ value: "system", label: "跟随系统", icon: ComputerIcon },
	{ value: "light", label: "浅色", icon: Sun01Icon },
	{ value: "dark", label: "深色", icon: Moon02Icon },
];

const SCALE_OPTIONS: ReadonlyArray<{ value: UiScaleId; label: string }> = [
	{ value: "small", label: "小" },
	{ value: "default", label: "默认" },
	{ value: "large", label: "大" },
	{ value: "xlarge", label: "超大" },
];

export function AppearanceSection({
	theme,
	uiScale,
	onSetTheme,
	onUiScaleChange,
}: {
	theme: ThemeMode;
	uiScale: UiScaleId;
	onSetTheme: (theme: ThemeMode) => Promise<void>;
	onUiScaleChange: (scale: UiScaleId) => void;
}) {
	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label">主题配色</div>
						<div className="mb-setting-desc">即时应用到整个桌面窗口，无需重启。</div>
					</div>
					<div className="mb-segmented">
						{THEME_OPTIONS.map((opt) => {
							const active = theme === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									data-testid={`theme-btn-${opt.value}`}
									className={`mb-seg-btn${active ? " is-active" : ""}`}
									aria-pressed={active}
									onClick={() => void onSetTheme(opt.value)}
								>
									<AppIcon icon={opt.icon} size={13} />
									<span>{opt.label}</span>
								</button>
							);
						})}
					</div>
				</div>

				<div className="mb-divider" />

				<div className="mb-setting-row">
					<div>
						<div className="mb-setting-label">界面缩放</div>
						<div className="mb-setting-desc">按比例调整全应用文字与控件尺寸。</div>
					</div>
					<div className="mb-segmented">
						{SCALE_OPTIONS.map((opt) => (
							<button
								key={opt.value}
								type="button"
								className={`mb-seg-btn${uiScale === opt.value ? " is-active" : ""}`}
								aria-pressed={uiScale === opt.value}
								onClick={() => onUiScaleChange(opt.value)}
							>
								{opt.label}
							</button>
						))}
					</div>
				</div>
			</section>
		</div>
	);
}

export function TraySection({ trayAvailable }: { trayAvailable: boolean | null }) {
	return (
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
					<span className={`mb-badge ${trayAvailable ? "is-ok" : "is-neutral"}`}>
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
						<AppIcon icon={ShutDownIcon} size={14} />
						<span>彻底退出</span>
					</button>
				</div>
			</section>
		</div>
	);
}

export function AboutSection({ config }: { config: DesktopConfigView }) {
	return (
		<div className="mb-settings-sections">
			<section className="mb-card-section">
				<div className="mb-setting-row">
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<AppIcon icon={InformationCircleIcon} size={16} className="mb-tone-muted" />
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
	);
}
