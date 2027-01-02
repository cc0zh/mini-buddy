import { TelegramIcon } from "@hugeicons/core-free-icons";
import { Badge, type BadgeProps } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { cn } from "@/lib/utils.ts";
import type { DesktopConfigView, TelegramBridgeStatusView } from "../../../shared/contracts.ts";
import { AppIcon } from "../../ui/Icon.tsx";

function getStatusBadge(status?: TelegramBridgeStatusView): { label: string; variant: BadgeProps["variant"] } {
	switch (status?.state) {
		case "connected":
			return {
				label: status.botUsername ? `已连接 (@${status.botUsername})` : "已连接",
				variant: "success",
			};
		case "connecting":
			return { label: "连接中…", variant: "warning" };
		case "error":
			return { label: "连接异常", variant: "warning" };
		case "disconnected":
			return { label: "未连接", variant: "secondary" };
		default:
			return { label: "未启用", variant: "secondary" };
	}
}

export function TelegramSection({
	config,
	telegramStatus,
	enabled,
	tokenEnv,
	allowedChatIdsText,
	saving,
	testing,
	testFeedback,
	onEnabledChange,
	onTokenEnvChange,
	onAllowedChatIdsTextChange,
	onTestConnection,
	onSave,
}: {
	config: DesktopConfigView;
	telegramStatus?: TelegramBridgeStatusView;
	enabled: boolean;
	tokenEnv: string;
	allowedChatIdsText: string;
	saving: boolean;
	testing: boolean;
	testFeedback: { kind: "ok" | "error"; text: string } | null;
	onEnabledChange: (next: boolean) => void;
	onTokenEnvChange: (next: string) => void;
	onAllowedChatIdsTextChange: (next: string) => void;
	onTestConnection: () => Promise<void>;
	onSave: () => Promise<void>;
}) {
	const badge = getStatusBadge(telegramStatus);
	const savedTokenEnv = config.telegram?.tokenEnv ?? "TELEGRAM_BOT_TOKEN";
	const envMatchesSaved = tokenEnv.trim() === savedTokenEnv;

	return (
		<div className="flex flex-col gap-2.5">
			<section
				className="k-card-section flex flex-col gap-[9px] rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card px-3.5 py-3 shadow-[var(--shadow-sheet)]"
				data-testid="telegram-settings-section"
			>
				<div className="flex items-center justify-between gap-3">
					<div>
						<div className="flex items-center gap-1.5 text-[var(--ui-px)] font-medium text-[var(--text-strong)]">
							<AppIcon icon={TelegramIcon} size={14.5} className="text-muted-foreground" />
							<span>启用 Telegram 机器人</span>
							<Badge variant={badge.variant} data-testid="telegram-status-badge">
								{badge.label}
							</Badge>
						</div>
						<div className="mt-0.5 text-[calc(var(--ui-px)-1.5px)] leading-[1.4] text-muted-foreground">
							通过 Telegram Bot API 长轮询接收消息并交由本机秘书处理，支持远程对话与状态查询。
						</div>
					</div>
					<div data-testid="toggle-telegram-btn">
						<Switch
							checked={enabled}
							disabled={saving}
							aria-label="启用 Telegram 机器人"
							onCheckedChange={onEnabledChange}
						/>
					</div>
				</div>

				{telegramStatus?.error && (
					<>
						<Separator className="my-0.5" />
						<div
							className="text-[calc(var(--ui-px)-1px)] text-muted-foreground"
							data-testid="telegram-status-error"
						>
							当前状态说明：{telegramStatus.error}
						</div>
					</>
				)}

				<Separator className="my-0.5" />

				<div className="flex flex-col gap-3">
					<label htmlFor="k-telegram-token-env" className="flex min-w-0 flex-1 flex-col gap-[5px]">
						<span className="flex items-center gap-2 text-[calc(var(--ui-px)-1px)] font-medium text-[var(--text-secondary)]">
							<span>Bot Token 环境变量名（不保存密钥本身）</span>
							{envMatchesSaved && (
								<Badge
									variant={config.telegramTokenEnvPresent ? "success" : "secondary"}
									data-testid="telegram-env-badge"
								>
									{config.telegramTokenEnvPresent ? "已检测到环境变量" : "当前环境未设置"}
								</Badge>
							)}
						</span>
						<Input
							id="k-telegram-token-env"
							type="text"
							data-testid="input-telegram-token-env"
							placeholder="TELEGRAM_BOT_TOKEN"
							value={tokenEnv}
							onChange={(e) => onTokenEnvChange(e.target.value)}
						/>
						<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
							仅填写系统环境变量名称（如 TELEGRAM_BOT_TOKEN），切勿直接粘贴 Bot Token
							密钥；启动应用前请在终端中设置该变量。
						</span>
					</label>

					<label htmlFor="k-telegram-allowed-chats" className="flex min-w-0 flex-1 flex-col gap-[5px]">
						<span className="text-[calc(var(--ui-px)-1px)] font-medium text-[var(--text-secondary)]">
							允许访问的 Chat ID 白名单（必填，每行一个或用逗号分隔）
						</span>
						<Textarea
							id="k-telegram-allowed-chats"
							rows={3}
							data-testid="input-telegram-allowed-chats"
							placeholder={"例如：\n123456789\n-1001234567890"}
							value={allowedChatIdsText}
							onChange={(e) => onAllowedChatIdsTextChange(e.target.value)}
						/>
						<span className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
							安全边界：白名单为空时将拒绝所有消息，未在白名单内的 Telegram
							用户或群组会被静默忽略。文件写入和命令行审批仍需在本机桌面端确认。
						</span>
					</label>
				</div>

				{testFeedback && (
					<output
						className={cn(
							"flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45]",
							testFeedback.kind === "error"
								? "border-destructive/25 bg-danger-soft text-destructive"
								: "border-success/25 bg-success-soft text-success",
						)}
						data-testid="telegram-test-feedback"
					>
						<span>{testFeedback.text}</span>
					</output>
				)}

				<div className="flex items-center justify-between gap-3 pt-1">
					<Button
						variant="outline"
						size="sm"
						data-testid="btn-test-telegram"
						disabled={saving || testing}
						onClick={() => void onTestConnection()}
					>
						{testing ? "测试中…" : "测试连接"}
					</Button>
					<Button
						variant="default"
						size="sm"
						data-testid="btn-save-telegram"
						disabled={saving}
						onClick={() => void onSave()}
					>
						{saving ? "保存中…" : "保存设置"}
					</Button>
				</div>
			</section>
		</div>
	);
}
