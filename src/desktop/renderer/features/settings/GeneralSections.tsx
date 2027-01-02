import { ComputerIcon, InformationCircleIcon, Moon02Icon, ShutDownIcon, Sun01Icon } from "@hugeicons/core-free-icons";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { cn } from "@/lib/utils.ts";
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

const cardSectionClass =
	"k-card-section flex flex-col gap-[9px] rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card px-3.5 py-3 shadow-[var(--shadow-sheet)]";

const segBtnClass = (active: boolean) =>
	cn(
		"inline-flex h-6 items-center gap-[5px] whitespace-nowrap rounded-[6px] px-[9px] text-[calc(var(--ui-px)-1px)] font-medium transition-colors",
		active
			? "border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]"
			: "border-[length:var(--border-width)] border-transparent text-[var(--text-secondary)] hover:text-[var(--text-strong)]",
	);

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
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">主题配色</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							即时应用到整个桌面窗口，无需重启。
						</div>
					</div>
					<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary p-0.5">
						{THEME_OPTIONS.map((opt) => {
							const active = theme === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									data-testid={`theme-btn-${opt.value}`}
									className={segBtnClass(active)}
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

				<Separator className="my-0.5" />

				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">界面缩放</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							按比例调整全应用文字与控件尺寸。
						</div>
					</div>
					<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary p-0.5">
						{SCALE_OPTIONS.map((opt) => (
							<button
								key={opt.value}
								type="button"
								className={segBtnClass(uiScale === opt.value)}
								aria-pressed={uiScale === opt.value}
								onClick={() => onUiScaleChange(opt.value)}
							>
								{opt.label}
							</button>
						))}
					</div>
				</div>

				<Separator className="my-0.5" />

				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">输入框行内 AI 补全</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							输入停顿后由快速模型（未配置时回退主模型）提供纯文本续写建议，按 Tab 接受、Esc 取消；本地 @
							路径与历史补全始终可用。
						</div>
					</div>
					<div data-testid="toggle-composer-ghost-text">
						<Switch
							checked={composerGhostTextEnabled}
							aria-label="输入框行内 AI 补全"
							onCheckedChange={(next) => void onToggleComposerGhostText(next)}
						/>
					</div>
				</div>
			</section>
		</div>
	);
}

export function TraySection({ trayAvailable }: { trayAvailable: boolean | null }) {
	return (
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">系统托盘状态</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							{trayAvailable === false
								? "当前环境未启用托盘，关闭窗口将直接退出应用。"
								: "关闭主窗口后会保留在系统托盘中继续运行，以便定时提醒准时送达。"}
						</div>
					</div>
					<Badge variant={trayAvailable ? "success" : "secondary"}>{trayAvailable ? "运行中" : "未启用"}</Badge>
				</div>
				<Separator className="my-0.5" />
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">彻底退出 Mini Buddy</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							停止后台任务与定时调度器并释放数据库锁。
						</div>
					</div>
					<Button variant="destructive-outline" onClick={() => void window.miniBuddy.quitApp()}>
						<AppIcon icon={ShutDownIcon} size={14} />
						<span>彻底退出</span>
					</Button>
				</div>
			</section>
		</div>
	);
}

export function AboutSection({ config }: { config: DesktopConfigView }) {
	return (
		<div className="flex flex-col gap-2.5">
			<section className={cardSectionClass}>
				<div className="flex items-center justify-between gap-3">
					<div className="flex items-center gap-2.5">
						<AppIcon icon={InformationCircleIcon} size={16} className="text-muted-foreground" />
						<div>
							<div className="text-[var(--ui-px)] font-medium text-[var(--text-strong)]">Mini Buddy 桌面版</div>
							<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
								个人 AI 秘书 · 本地运行时 · 仅在授权范围内执行
							</div>
						</div>
					</div>
					<Badge variant="secondary">v0.1.0</Badge>
				</div>
				<Separator className="my-0.5" />
				<div className="flex min-w-0 flex-1 flex-col gap-[5px]">
					<span className="text-[calc(var(--ui-px)-1px)] font-medium text-[var(--text-secondary)]">
						本地数据库路径
					</span>
					<code className="break-all rounded-[4px] border-[length:var(--border-width)] border-border bg-secondary px-1.5 py-0.5 font-mono text-[11.5px]">
						{config.dbPath}
					</code>
				</div>
			</section>
		</div>
	);
}
