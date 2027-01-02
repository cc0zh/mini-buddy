import { ComputerIcon, InformationCircleIcon, Moon02Icon, ShutDownIcon, Sun01Icon } from "@hugeicons/core-free-icons";
import type { DesktopConfigView, ThemeMode } from "../../../shared/contracts.ts";
import type { UiScaleId } from "../../app/useWorkbenchState.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { Switch } from "../../ui/Switch.tsx";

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
	composerGhostTextEnabled,
	onSetTheme,
	onUiScaleChange,
	onToggleComposerGhostText,
}: {
	theme: ThemeMode;
	uiScale: UiScaleId;
	composerGhostTextEnabled: boolean;
	onSetTheme: (theme: ThemeMode) => Promise<void>;
	onUiScaleChange: (scale: UiScaleId) => void;
	onToggleComposerGhostText: (enabled: boolean) => Promise<void>;
}) {
	return (
		<div className="k-settings-sections">
			<section className="k-card-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">主题配色</div>
						<div className="k-setting-desc">即时应用到整个桌面窗口，无需重启。</div>
					</div>
					<div className="k-segmented">
						{THEME_OPTIONS.map((opt) => {
							const active = theme === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									data-testid={`theme-btn-${opt.value}`}
									className={`k-seg-btn${active ? " is-active" : ""}`}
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

				<div className="k-divider" />

				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">界面缩放</div>
						<div className="k-setting-desc">按比例调整全应用文字与控件尺寸。</div>
					</div>
					<div className="k-segmented">
						{SCALE_OPTIONS.map((opt) => (
							<button
								key={opt.value}
								type="button"
								className={`k-seg-btn${uiScale === opt.value ? " is-active" : ""}`}
								aria-pressed={uiScale === opt.value}
								onClick={() => onUiScaleChange(opt.value)}
							>
								{opt.label}
							</button>
						))}
					</div>
				</div>

				<div className="k-divider" />

				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">输入框行内 AI 补全</div>
						<div className="k-setting-desc">
							输入停顿后由快速模型（未配置时回退主模型）提供纯文本续写建议，按 Tab 接受、Esc 取消；本地 @
							路径与历史补全始终可用。
						</div>
					</div>
					<div data-testid="toggle-composer-ghost-text">
						<Switch
							checked={composerGhostTextEnabled}
							label="输入框行内 AI 补全"
							onChange={(next) => void onToggleComposerGhostText(next)}
						/>
					</div>
				</div>
			</section>
		</div>
	);
}

export function TraySection({ trayAvailable }: { trayAvailable: boolean | null }) {
	return (
		<div className="k-settings-sections">
			<section className="k-card-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">系统托盘状态</div>
						<div className="k-setting-desc">
							{trayAvailable === false
								? "当前环境未启用托盘，关闭窗口将直接退出应用。"
								: "关闭主窗口后会保留在系统托盘中继续运行，以便定时提醒准时送达。"}
						</div>
					</div>
					<span className={`k-badge ${trayAvailable ? "is-ok" : "is-neutral"}`}>
						{trayAvailable ? "运行中" : "未启用"}
					</span>
				</div>
				<div className="k-divider" />
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label">彻底退出 Mini Buddy</div>
						<div className="k-setting-desc">停止后台任务与定时调度器并释放数据库锁。</div>
					</div>
					<button
						type="button"
						className="k-btn is-danger-outline"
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
		<div className="k-settings-sections">
			<section className="k-card-section">
				<div className="k-setting-row">
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<AppIcon icon={InformationCircleIcon} size={16} className="k-tone-muted" />
						<div>
							<div className="k-setting-label">Mini Buddy 桌面版</div>
							<div className="k-setting-desc">个人 AI 秘书 · 本地运行时 · 仅在授权范围内执行</div>
						</div>
					</div>
					<span className="k-badge is-neutral">v0.1.0</span>
				</div>
				<div className="k-divider" />
				<div className="k-field">
					<span>本地数据库路径</span>
					<code className="k-path-code">{config.dbPath}</code>
				</div>
			</section>
		</div>
	);
}
