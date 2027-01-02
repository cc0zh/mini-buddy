import {
	Calendar03Icon,
	Cancel01Icon,
	CodeIcon,
	CpuIcon,
	FolderSearchIcon,
	Globe02Icon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type {
	ArtifactRef,
	EmbeddedBrowserStateView,
	ScheduleItemView,
	WorkerDetailView,
	WorkspaceWatchEvent,
	WorkspaceWatcherStatusView,
} from "../../../shared/contracts.ts";
import type { SidePanelTab } from "../../app/useWorkbenchState.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";
import { useOverlayFocus } from "../../ui/useOverlayFocus.tsx";
import { ArtifactPreviewPane } from "./ArtifactPreviewPane.tsx";
import { BrowserPane } from "./BrowserPane.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { ScheduleDetailPane } from "./ScheduleDetailPane.tsx";
import { WorkerPane } from "./WorkerPane.tsx";
import { WorkspaceActivityPane } from "./WorkspaceActivityPane.tsx";

interface SidePanelAreaProps {
	tabs: SidePanelTab[];
	activeTabId: string | null;
	width: number;
	onWidthChange: (width: number) => void;
	onSelectTab: (tabId: string) => void;
	onCloseTab: (tabId: string) => void;
	onCloseAll: () => void;
	workerDetailsById: Record<string, WorkerDetailView>;
	activeSessionId: string;
	drawerDrafts: Record<string, string>;
	onDrawerDraftChange: (key: string, val: string) => void;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onStopRun: (sessionId: string, runId: string) => Promise<void>;
	onJumpToDecision: (sessionId: string, askId: string) => void;
	onPreviewArtifact: (art: ArtifactRef) => void;
	onRevealArtifact: (art: ArtifactRef) => void;
	onRevealPath?: (targetPath: string) => void;
	onContinueEditArtifact: (art: ArtifactRef) => void;
	onFollowUpWorker: (
		workerSessionId: string,
		text: string,
		mode: "next_run" | "steer",
		runId?: string,
	) => Promise<boolean>;
	onJumpToSession: (sessionId: string) => void;
	onEditSchedule: (schedule: ScheduleItemView) => void;
	onCancelSchedule: (schedule: ScheduleItemView) => Promise<void>;
	watcherStatus?: WorkspaceWatcherStatusView;
	recentFileChanges?: WorkspaceWatchEvent[];
	onClearWorkspaceChanges: () => Promise<void>;
	browserState: EmbeddedBrowserStateView;
	browserHiddenByOverlay: boolean;
	onCloseBrowser: () => void;
	onRevertCheckpoint?: (
		checkpointId: string,
		force?: boolean,
	) => Promise<{ ok: boolean; error?: string; text?: string }>;
}

const OVERLAY_BREAKPOINT = 1060;

function computeMaxSidePanelWidth(): number {
	if (typeof window === "undefined") return 760;
	const estimatedSidebarWidth = 240;
	const minChatWidth = 420;
	return Math.max(300, Math.min(760, window.innerWidth - estimatedSidebarWidth - minChatWidth));
}

export function SidePanelArea({
	tabs,
	activeTabId,
	width,
	onWidthChange,
	onSelectTab,
	onCloseTab,
	onCloseAll,
	workerDetailsById,
	activeSessionId,
	drawerDrafts,
	onDrawerDraftChange,
	fallbackFocusRef,
	onStopRun,
	onJumpToDecision,
	onPreviewArtifact,
	onRevealArtifact,
	onRevealPath,
	onContinueEditArtifact,
	onFollowUpWorker,
	onJumpToSession,
	onEditSchedule,
	onCancelSchedule,
	watcherStatus,
	recentFileChanges,
	onClearWorkspaceChanges,
	browserState,
	browserHiddenByOverlay,
	onCloseBrowser,
	onRevertCheckpoint,
}: SidePanelAreaProps) {
	const panelRef = useRef<HTMLElement>(null);
	const activeTabElRef = useRef<HTMLDivElement>(null);
	const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
	const resizeCleanupRef = useRef<(() => void) | null>(null);
	const [dragging, setDragging] = useState(false);
	const [isOverlay, setIsOverlay] = useState(() =>
		typeof window !== "undefined" ? window.innerWidth < OVERLAY_BREAKPOINT : false,
	);

	useEffect(() => {
		const onResize = () => {
			const overlay = window.innerWidth < OVERLAY_BREAKPOINT;
			setIsOverlay(overlay);
			if (!overlay) {
				const maxW = computeMaxSidePanelWidth();
				if (width > maxW) onWidthChange(maxW);
			}
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [width, onWidthChange]);

	useEffect(() => {
		return () => {
			resizeCleanupRef.current?.();
			resizeCleanupRef.current = null;
		};
	}, []);

	const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null;
	const activeTabIdForFocus = activeTab?.id ?? null;

	useEffect(() => {
		if (!activeTabIdForFocus) return;
		activeTabElRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
		if (!isOverlay) {
			const panel = panelRef.current;
			if (panel && !panel.contains(document.activeElement)) {
				panel.focus({ preventScroll: true });
			}
		}
	}, [activeTabIdForFocus, isOverlay]);

	useOverlayFocus({
		active: isOverlay && Boolean(activeTab),
		containerRef: panelRef,
		onClose: () => {
			if (activeTab) onCloseTab(activeTab.id);
		},
		trapFocus: false,
		fallbackFocusRef,
	});

	if (!activeTab) return null;

	const startResize = (e: React.PointerEvent<HTMLButtonElement>) => {
		e.preventDefault();
		resizeCleanupRef.current?.();
		const target = e.currentTarget;
		const pointerId = e.pointerId;
		try {
			target.setPointerCapture(pointerId);
		} catch {
			// ignore
		}
		const startX = e.clientX;
		const startW = width;
		setDragging(true);
		const onMove = (ev: PointerEvent) => {
			const delta = startX - ev.clientX;
			const maxW = computeMaxSidePanelWidth();
			const next = Math.max(300, Math.min(maxW, startW + delta));
			onWidthChange(next);
		};
		const cleanup = () => {
			setDragging(false);
			try {
				if (target.hasPointerCapture(pointerId)) {
					target.releasePointerCapture(pointerId);
				}
			} catch {
				// ignore
			}
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", cleanup);
			window.removeEventListener("pointercancel", cleanup);
			if (resizeCleanupRef.current === cleanup) {
				resizeCleanupRef.current = null;
			}
		};
		resizeCleanupRef.current = cleanup;
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", cleanup);
		window.addEventListener("pointercancel", cleanup);
	};

	const tabIcon = (tab: SidePanelTab) => {
		if (tab.kind === "worker") return CpuIcon;
		if (tab.kind === "artifact") return fileIconForName(tab.artifact.label);
		if (tab.kind === "diff") return CodeIcon;
		if (tab.kind === "activity") return FolderSearchIcon;
		if (tab.kind === "browser") return Globe02Icon;
		return Calendar03Icon;
	};

	return (
		<>
			{isOverlay && (
				<button
					type="button"
					className="fixed inset-0 top-[var(--topbar-h)] z-[31] bg-[var(--overlay-scrim)]"
					aria-label="关闭右侧面板"
					data-testid="side-panel-backdrop"
					onClick={() => onCloseTab(activeTab.id)}
				/>
			)}
			<aside
				ref={panelRef}
				tabIndex={-1}
				className={cn(
					"relative flex h-full min-w-0 shrink-0",
					isOverlay && "absolute top-0 right-[var(--desk-gap)] bottom-[var(--desk-gap)] z-[32]",
				)}
				style={{ width: isOverlay ? `min(${width}px, calc(100% - 48px))` : `${width}px` }}
				data-testid="side-panel"
				aria-label="侧边检查面板"
				onKeyDown={(e) => {
					if (!isOverlay && e.key === "Escape" && !e.defaultPrevented) {
						e.preventDefault();
						e.stopPropagation();
						onCloseTab(activeTab.id);
					}
				}}
			>
				{!isOverlay && (
					<button
						type="button"
						className={cn(
							"group/resizer absolute top-0 bottom-0 -left-1 z-[15] w-2 cursor-col-resize after:absolute after:top-3 after:bottom-3 after:left-[3px] after:w-[2px] after:rounded-[2px] after:bg-transparent after:transition-colors after:content-[''] hover:after:bg-control",
							dragging && "after:bg-control",
						)}
						aria-label="调整右侧面板宽度"
						onPointerDown={startResize}
					/>
				)}
				<div
					className={cn(
						"flex h-full w-full min-w-0 flex-col overflow-hidden rounded-[var(--sheet-radius)] border-[length:var(--border-width)] border-border bg-card shadow-[var(--shadow-sheet)]",
						isOverlay && "shadow-[var(--shadow-popover)]",
					)}
				>
					<div
						className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b-[length:var(--border-width)] border-border bg-secondary px-1.5 py-1"
						role="tablist"
						aria-label="右侧面板标签页"
						onKeyDown={(e) => {
							if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
							if (tabs.length < 2) return;
							const curIdx = tabs.findIndex((t) => t.id === activeTab.id);
							if (curIdx < 0) return;
							e.preventDefault();
							const nextIdx = (curIdx + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
							const nextTab = tabs[nextIdx];
							if (nextTab) {
								onSelectTab(nextTab.id);
								tabButtonRefs.current.get(nextTab.id)?.focus();
							}
						}}
					>
						{tabs.map((tab) => {
							const active = tab.id === activeTab.id;
							return (
								<div
									key={tab.id}
									ref={active ? activeTabElRef : undefined}
									className={cn(
										"inline-flex h-[26px] max-w-[160px] shrink-0 items-center gap-[5px] rounded-[var(--radius-sm)] px-[7px] text-[calc(var(--ui-px)-1px)] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]",
										active &&
											"border-[length:var(--border-width)] border-border bg-card font-medium text-[var(--text-strong)] shadow-[var(--shadow-sheet)] hover:bg-card",
									)}
								>
									<button
										ref={(el) => {
											if (el) tabButtonRefs.current.set(tab.id, el);
											else tabButtonRefs.current.delete(tab.id);
										}}
										type="button"
										role="tab"
										tabIndex={active ? 0 : -1}
										aria-selected={active}
										className="inline-flex min-w-0 items-center gap-[5px]"
										onClick={() => onSelectTab(tab.id)}
										title={tab.title}
									>
										<AppIcon icon={tabIcon(tab)} size={13} className="shrink-0" />
										<span className="truncate">{tab.title}</span>
									</button>
									<button
										type="button"
										className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] text-muted-foreground transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
										aria-label={`关闭 ${tab.title}`}
										onClick={() => onCloseTab(tab.id)}
									>
										<AppIcon icon={Cancel01Icon} size={11.5} />
									</button>
								</div>
							);
						})}
						<div className="flex-1" />
						<Button
							variant="ghost"
							size="icon-sm"
							className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
							title={activeTab.kind === "worker" ? "关闭任务详情" : "关闭右侧面板"}
							aria-label={activeTab.kind === "worker" ? "关闭任务详情" : "关闭右侧面板"}
							onClick={onCloseAll}
						>
							<AppIcon icon={Cancel01Icon} size={14} />
						</Button>
					</div>

					{activeTab.kind === "worker" && (
						<WorkerPane
							detail={workerDetailsById[activeTab.workerSessionId] ?? null}
							followText={drawerDrafts[`${activeSessionId}:${activeTab.workerSessionId}`] ?? ""}
							onFollowTextChange={(val) =>
								onDrawerDraftChange(`${activeSessionId}:${activeTab.workerSessionId}`, val)
							}
							onStopRun={onStopRun}
							onJumpToDecision={onJumpToDecision}
							onPreviewArtifact={onPreviewArtifact}
							onRevealArtifact={onRevealArtifact}
							onFollowUp={onFollowUpWorker}
							onRevertCheckpoint={onRevertCheckpoint}
						/>
					)}

					{activeTab.kind === "artifact" && (
						<ArtifactPreviewPane
							artifact={activeTab.artifact}
							onReveal={onRevealArtifact}
							onContinueEdit={onContinueEditArtifact}
						/>
					)}

					{activeTab.kind === "diff" && (
						<DiffPane
							title={activeTab.title}
							targetPath={activeTab.targetPath}
							diffLines={activeTab.diffLines}
							onRevealPath={onRevealPath}
						/>
					)}

					{activeTab.kind === "schedule" && (
						<ScheduleDetailPane
							schedule={activeTab.schedule}
							onJumpToSession={onJumpToSession}
							onEdit={onEditSchedule}
							onCancel={onCancelSchedule}
						/>
					)}

					{activeTab.kind === "activity" && (
						<WorkspaceActivityPane
							status={watcherStatus}
							changes={recentFileChanges ?? []}
							onPreviewFile={onPreviewArtifact}
							onClear={onClearWorkspaceChanges}
						/>
					)}

					{activeTab.kind === "browser" && (
						<BrowserPane state={browserState} hiddenByOverlay={browserHiddenByOverlay} onClose={onCloseBrowser} />
					)}
				</div>
			</aside>
		</>
	);
}
