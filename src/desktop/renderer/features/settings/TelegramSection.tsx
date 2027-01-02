import { TelegramIcon } from "@hugeicons/core-free-icons";
import type { DesktopConfigView, TelegramBridgeStatusView } from "../../../shared/contracts.ts";
import { AppIcon } from "../../ui/Icon.tsx";
import { Switch } from "../../ui/Switch.tsx";

function getStatusBadge(status?: TelegramBridgeStatusView): { label: string; tone: string } {
	switch (status?.state) {
		case "connected":
			return {
				label: status.botUsername ? `已连接 (@${status.botUsername})` : "已连接",
				tone: "is-ok",
			};
		case "connecting":
			return { label: "连接中…", tone: "is-warn" };
		case "error":
			return { label: "连接异常", tone: "is-warn" };
		case "disconnected":
			return { label: "未连接", tone: "is-neutral" };
		default:
			return { label: "未启用", tone: "is-neutral" };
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
		<div className="k-settings-sections">
			<section className="k-card-section" data-testid="telegram-settings-section">
				<div className="k-setting-row">
					<div>
						<div className="k-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
							<AppIcon icon={TelegramIcon} size={14.5} className="k-tone-muted" />
							<span>启用 Telegram 机器人</span>
							<span className={`k-badge ${badge.tone}`} data-testid="telegram-status-badge">
								{badge.label}
							</span>
						</div>
						<div className="k-setting-desc">
							通过 Telegram Bot API 长轮询接收消息并交由本机秘书处理，支持远程对话与状态查询。
						</div>
					</div>
					<div data-testid="toggle-telegram-btn">
						<Switch checked={enabled} disabled={saving} label="启用 Telegram 机器人" onChange={onEnabledChange} />
					</div>
				</div>

				{telegramStatus?.error && (
					<>
						<div className="k-divider" />
						<div className="k-hint" data-testid="telegram-status-error">
							当前状态说明：{telegramStatus.error}
						</div>
					</>
				)}

				<div className="k-divider" />

				<div className="k-form-stack">
					<label className="k-field">
						<span style={{ display: "flex", alignItems: "center", gap: 8 }}>
							<span>Bot Token 环境变量名（不保存密钥本身）</span>
							{envMatchesSaved && (
								<span
									className={`k-badge ${config.telegramTokenEnvPresent ? "is-ok" : "is-neutral"}`}
									data-testid="telegram-env-badge"
								>
									{config.telegramTokenEnvPresent ? "已检测到环境变量" : "当前环境未设置"}
								</span>
							)}
						</span>
						<input
							type="text"
							data-testid="input-telegram-token-env"
							className="k-input"
							placeholder="TELEGRAM_BOT_TOKEN"
							value={tokenEnv}
							onChange={(e) => onTokenEnvChange(e.target.value)}
						/>
						<span className="k-hint">
							仅填写系统环境变量名称（如 TELEGRAM_BOT_TOKEN），切勿直接粘贴 Bot Token
							密钥；启动应用前请在终端中设置该变量。
						</span>
					</label>

					<label className="k-field">
						<span>允许访问的 Chat ID 白名单（必填，每行一个或用逗号分隔）</span>
						<textarea
							rows={3}
							data-testid="input-telegram-allowed-chats"
							className="k-textarea"
							placeholder={"例如：\n123456789\n-1001234567890"}
							value={allowedChatIdsText}
							onChange={(e) => onAllowedChatIdsTextChange(e.target.value)}
						/>
						<span className="k-hint">
							安全边界：白名单为空时将拒绝所有消息，未在白名单内的 Telegram
							用户或群组会被静默忽略。文件写入和命令行审批仍需在本机桌面端确认。
						</span>
					</label>
				</div>

				{testFeedback && (
					<output
						className={`k-alert-strip${testFeedback.kind === "error" ? " is-danger" : " is-ok"}`}
						data-testid="telegram-test-feedback"
					>
						<span>{testFeedback.text}</span>
					</output>
				)}

				<div className="k-form-actions">
					<button
						type="button"
						data-testid="btn-test-telegram"
						className="k-btn is-sm"
						disabled={saving || testing}
						onClick={() => void onTestConnection()}
					>
						{testing ? "测试中…" : "测试连接"}
					</button>
					<button
						type="button"
						data-testid="btn-save-telegram"
						className="k-btn is-sm is-primary"
						disabled={saving}
						onClick={() => void onSave()}
					>
						{saving ? "保存中…" : "保存设置"}
					</button>
				</div>
			</section>
		</div>
	);
}
