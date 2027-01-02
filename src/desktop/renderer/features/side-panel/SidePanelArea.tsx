import {
	Calendar03Icon,
	Cancel01Icon,
	CodeIcon,
	CpuIcon,
	FolderSearchIcon,
	Globe02Icon,
} from "@hugeicons/core-free-icons";
import { type RefObject, useEffect, useRef, useState } from "react";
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
}

const OVERLAY_BREAKPOINT = 1060;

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
}: SidePanelAreaProps) {
	const panelRef = useRef<HTMLElement>(null);
	const activeTabElRef = useRef<HTMLDivElement>(null);
	const [dragging, setDragging] = useState(false);
	const [isOverlay, setIsOverlay] = useState(() =>
		typeof window !== "undefined" ? window.innerWidth < OVERLAY_BREAKPOINT : false,
	);

	useEffect(() => {
		const onResize = () => setIsOverlay(window.innerWidth < OVERLAY_BREAKPOINT);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null;

	useEffect(() => {
		if (!activeTab?.id) return;
		activeTabElRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [activeTab?.id]);

	useOverlayFocus({
		active: Boolean(activeTab),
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
			const next = Math.max(300, Math.min(760, startW + delta));
			onWidthChange(next);
		};
		const onUp = () => {
			setDragging(false);
			try {
				if (target.hasPointerCapture(pointerId)) {
					target.releasePointerCapture(pointerId);
				}
			} catch {
				// ignore
			}
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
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
		<aside
			ref={panelRef}
			tabIndex={-1}
			className={`k-side-panel-wrap${isOverlay ? " is-overlay" : ""}`}
			style={{ width: `${width}px` }}
			data-testid="side-panel"
			aria-label="侧边检查面板"
		>
			{!isOverlay && (
				<button
					type="button"
					className={`k-side-panel-resizer${dragging ? " is-dragging" : ""}`}
					aria-label="调整右侧面板宽度"
					onPointerDown={startResize}
				/>
			)}
			<div className="k-side-panel">
				<div className="k-side-tabs" role="tablist" aria-label="右侧面板标签页">
					{tabs.map((tab) => {
						const active = tab.id === activeTab.id;
						return (
							<div
								key={tab.id}
								ref={active ? activeTabElRef : undefined}
								className={`k-side-tab${active ? " is-active" : ""}`}
							>
								<button
									type="button"
									role="tab"
									aria-selected={active}
									style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}
									onClick={() => onSelectTab(tab.id)}
									title={tab.title}
								>
									<AppIcon icon={tabIcon(tab)} size={13} className="k-shrink-0" />
									<span className="k-side-tab-label">{tab.title}</span>
								</button>
								<button
									type="button"
									className="k-side-tab-close"
									aria-label={`关闭 ${tab.title}`}
									onClick={() => onCloseTab(tab.id)}
								>
									<AppIcon icon={Cancel01Icon} size={11.5} />
								</button>
							</div>
						);
					})}
					<div className="k-side-tabs-spacer" />
					<button
						type="button"
						className="k-icon-btn"
						title="关闭右侧面板"
						aria-label="关闭任务详情"
						onClick={onCloseAll}
					>
						<AppIcon icon={Cancel01Icon} size={14} />
					</button>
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
					<DiffPane title={activeTab.title} targetPath={activeTab.targetPath} diffLines={activeTab.diffLines} />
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
	);
}
