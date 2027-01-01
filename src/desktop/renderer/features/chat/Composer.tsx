import {
	ArrowUp02Icon,
	Attachment01Icon,
	Cancel01Icon,
	File02Icon,
	MailReply01Icon,
	StopIcon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useEffect } from "react";
import type { ReferenceFileItem } from "../../../shared/contracts.ts";
import type { ComposerQuote } from "../../app/useDraftSlots.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface ComposerProps {
	configured: boolean;
	modelId: string;
	draft: string;
	onDraftChange: (value: string, selStart?: number, selEnd?: number) => void;
	quote: ComposerQuote | null;
	onSetQuote: (q: ComposerQuote | null) => void;
	attachments: ReferenceFileItem[];
	onAttachClick: () => void;
	onRemoveAttachment: (fullPath: string) => void;
	sending: boolean;
	isSecRunning: boolean;
	activeSecRunId?: string;
	activeSessionId: string;
	onSend: () => Promise<void>;
	onStopSecretary: (sessionId: string, runId: string) => Promise<void>;
	composerRef: RefObject<HTMLTextAreaElement | null>;
}

export function Composer({
	configured,
	modelId,
	draft,
	onDraftChange,
	quote,
	onSetQuote,
	attachments,
	onAttachClick,
	onRemoveAttachment,
	sending,
	isSecRunning,
	activeSecRunId,
	activeSessionId,
	onSend,
	onStopSecretary,
	composerRef,
}: ComposerProps) {
	useEffect(() => {
		void draft;
		const el = composerRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
	}, [draft, composerRef]);

	const canSubmit = Boolean(draft.trim() || attachments.length > 0);
	const statusParts = [
		configured ? modelId || "本地模型" : "未配置模型",
		attachments.length > 0 ? `${attachments.length} 个参考文件` : "",
		isSecRunning ? "回复中" : "",
	].filter(Boolean);

	return (
		<div className="mb-composer-card">
			{(quote || attachments.length > 0) && (
				<div className="mb-composer-tray">
					{quote && (
						<div className="mb-chip is-quote">
							<AppIcon icon={quote.kind === "artifact" ? File02Icon : MailReply01Icon} size={12.5} />
							<span className="mb-chip-text" title={quote.snippet}>
								{quote.kind === "artifact" ? `续改 · ${quote.label}` : `引用 · ${quote.snippet}`}
							</span>
							<button
								type="button"
								className="mb-chip-close"
								aria-label="取消引用"
								onClick={() => onSetQuote(null)}
							>
								<AppIcon icon={Cancel01Icon} size={12} />
							</button>
						</div>
					)}
					{attachments.map((file) => (
						<div key={file.fullPath} className="mb-chip">
							<AppIcon icon={Attachment01Icon} size={12} />
							<span className="mb-chip-text" title={file.fullPath}>
								{file.rootLabel}/{file.displayPath}
							</span>
							<button
								type="button"
								className="mb-chip-close"
								aria-label={`移除附件 ${file.displayPath}`}
								onClick={() => onRemoveAttachment(file.fullPath)}
							>
								<AppIcon icon={Cancel01Icon} size={12} />
							</button>
						</div>
					))}
				</div>
			)}

			<textarea
				ref={composerRef}
				className="mb-composer-input"
				rows={1}
				data-testid="composer-input"
				placeholder={
					quote?.kind === "artifact"
						? `说明对 ${quote.label} 的修改要求…`
						: quote
							? "输入你的追问…"
							: configured
								? "和 Mini Buddy 说点什么…"
								: "先在设置中连接模型服务后即可开始对话…"
				}
				value={draft}
				onChange={(e) => onDraftChange(e.target.value, e.target.selectionStart, e.target.selectionEnd)}
				onKeyDown={(e) => {
					if (e.key === "Escape" && quote) {
						e.preventDefault();
						e.stopPropagation();
						onSetQuote(null);
						return;
					}
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
						e.preventDefault();
						void onSend();
					}
				}}
			/>

			<div className="mb-composer-footer">
				<div className="mb-composer-meta">
					<button
						type="button"
						className="mb-icon-btn"
						title="附加已授权目录中的文件引用"
						aria-label="附加文件引用"
						onClick={onAttachClick}
					>
						<AppIcon icon={Attachment01Icon} size={15} />
					</button>
					<span className="mb-composer-status">{statusParts.join(" · ")}</span>
				</div>

				{isSecRunning && activeSecRunId ? (
					<button
						type="button"
						data-testid="btn-stop-secretary"
						className="mb-send-btn is-stop"
						title="停止当前回复（不影响后台任务）"
						aria-label="停止当前回复"
						onClick={() => void onStopSecretary(activeSessionId, activeSecRunId)}
					>
						<AppIcon icon={StopIcon} size={13} />
					</button>
				) : (
					<button
						type="button"
						data-testid="btn-send"
						className="mb-send-btn"
						title="发送（Enter）"
						aria-label="发送"
						disabled={sending || (configured && !canSubmit)}
						onClick={() => void onSend()}
					>
						<AppIcon icon={ArrowUp02Icon} size={15.5} strokeWidth={2} />
					</button>
				)}
			</div>
		</div>
	);
}
