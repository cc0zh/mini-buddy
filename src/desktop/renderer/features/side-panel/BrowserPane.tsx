import {
	ArrowLeft01Icon,
	ArrowRight01Icon,
	Cancel01Icon,
	Globe02Icon,
	LinkSquare02Icon,
	RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import type { EmbeddedBrowserStateView } from "../../../shared/contracts.ts";
import { AppIcon } from "../../ui/Icon.tsx";

interface BrowserPaneProps {
	state: EmbeddedBrowserStateView;
	hiddenByOverlay: boolean;
	onClose: () => void;
}

export function BrowserPane({ state, hiddenByOverlay, onClose }: BrowserPaneProps) {
	const viewportRef = useRef<HTMLDivElement>(null);
	const [addressInput, setAddressInput] = useState(state.url || "");
	const [isEditingUrl, setIsEditingUrl] = useState(false);
	const [navError, setNavError] = useState<string | undefined>();

	useEffect(() => {
		if (!isEditingUrl) {
			setAddressInput(state.url || "");
		}
	}, [state.url, isEditingUrl]);

	const hasActiveUrl = Boolean(state.url && state.url !== "about:blank");
	const shouldShowNativeView = state.available && !hiddenByOverlay && (hasActiveUrl || state.loading);

	const syncBounds = useCallback(() => {
		const el = viewportRef.current;
		if (!el || !shouldShowNativeView) {
			void window.miniBuddy.browserSetBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
			return;
		}
		const rect = el.getBoundingClientRect();
		const width = Math.max(0, Math.round(rect.width));
		const height = Math.max(0, Math.round(rect.height));
		if (width <= 0 || height <= 0) {
			void window.miniBuddy.browserSetBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
			return;
		}
		void window.miniBuddy.browserSetBounds({
			x: Math.max(0, Math.round(rect.left)),
			y: Math.max(0, Math.round(rect.top)),
			width,
			height,
			visible: true,
		});
	}, [shouldShowNativeView]);

	useEffect(() => {
		let rafId = window.requestAnimationFrame(syncBounds);
		const scheduleSync = () => {
			window.cancelAnimationFrame(rafId);
			rafId = window.requestAnimationFrame(syncBounds);
		};

		const el = viewportRef.current;
		const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
		if (el && observer) {
			observer.observe(el);
		}
		window.addEventListener("resize", scheduleSync);
		return () => {
			window.cancelAnimationFrame(rafId);
			observer?.disconnect();
			window.removeEventListener("resize", scheduleSync);
			void window.miniBuddy.browserSetBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
		};
	}, [syncBounds]);

	const handleSubmitUrl = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmed = addressInput.trim();
		if (!trimmed) return;
		setNavError(undefined);
		setIsEditingUrl(false);
		const res = await window.miniBuddy.browserNavigate(trimmed);
		if (!res.ok && res.error) {
			setNavError(res.error);
		}
	};

	const errorText = navError || state.lastError;

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-card" data-testid="browser-pane">
			<form
				className="flex shrink-0 items-center gap-1.5 border-b-[length:var(--border-width)] border-border bg-secondary px-2 py-1.5"
				onSubmit={(e) => void handleSubmitUrl(e)}
			>
				<div className="inline-flex shrink-0 items-center gap-0.5">
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						data-testid="browser-btn-back"
						title="后退"
						aria-label="后退"
						disabled={!state.canGoBack}
						onClick={() => void window.miniBuddy.browserGoBack()}
					>
						<AppIcon icon={ArrowLeft01Icon} size={13.5} />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						data-testid="browser-btn-forward"
						title="前进"
						aria-label="前进"
						disabled={!state.canGoForward}
						onClick={() => void window.miniBuddy.browserGoForward()}
					>
						<AppIcon icon={ArrowRight01Icon} size={13.5} />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						data-testid="browser-btn-reload"
						title="刷新"
						aria-label="刷新"
						disabled={!hasActiveUrl}
						onClick={() => void window.miniBuddy.browserReload()}
					>
						<AppIcon icon={RefreshIcon} size={13.5} />
					</Button>
				</div>

				<Input
					type="text"
					className="h-[26px] min-w-0 flex-1 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card px-2 py-0 font-mono text-[11.5px] focus-visible:border-control focus-visible:ring-0"
					data-testid="browser-url-input"
					aria-label="浏览器地址栏"
					placeholder="输入网址并按 Enter（如 http://localhost:3000）"
					value={addressInput}
					onFocus={() => setIsEditingUrl(true)}
					onBlur={() => setIsEditingUrl(false)}
					onChange={(e) => setAddressInput(e.target.value)}
				/>

				<div className="inline-flex shrink-0 items-center gap-0.5">
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						data-testid="browser-btn-external"
						title="在外部浏览器中打开"
						aria-label="在外部浏览器中打开"
						disabled={!hasActiveUrl}
						onClick={() => void window.miniBuddy.browserOpenExternal()}
					>
						<AppIcon icon={LinkSquare02Icon} size={13.5} />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						data-testid="browser-btn-close"
						title="关闭内置浏览器"
						aria-label="关闭内置浏览器"
						onClick={onClose}
					>
						<AppIcon icon={Cancel01Icon} size={13.5} />
					</Button>
				</div>
			</form>

			{errorText && (
				<div
					className="shrink-0 border-b-[length:var(--border-width)] border-border bg-secondary px-2.5 py-[5px] text-[11.5px] break-words text-destructive"
					data-testid="browser-error"
				>
					{errorText}
				</div>
			)}

			<div
				ref={viewportRef}
				className="relative flex min-h-0 flex-1 items-center justify-center bg-card"
				data-testid="browser-viewport"
			>
				{!shouldShowNativeView && (
					<div
						className="flex max-w-[290px] flex-col items-center justify-center gap-1.5 px-5 py-6 text-center"
						data-testid="browser-placeholder"
					>
						<AppIcon icon={Globe02Icon} size={22} className="text-muted-foreground" />
						<div className="text-[calc(var(--ui-px)-0.5px)] font-semibold text-[var(--text-strong)]">
							{!state.available
								? "内置浏览器当前不可用"
								: hiddenByOverlay
									? "浏览器视图已暂时隐藏"
									: "内置浏览器就绪"}
						</div>
						<div className="text-xs leading-normal text-muted-foreground">
							{!state.available
								? "未检测到本地 CDP 调试通道。"
								: hiddenByOverlay
									? "关闭当前弹窗后将自动恢复实时页面。"
									: "在上方地址栏输入网址，或等待 Worker 启动浏览器任务。支持持久化 Cookie、登录态与随时手动接管。"}
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
