import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import type { ArtifactRef, ScheduleItemView } from "../../shared/contracts.ts";
import { ChatView } from "../features/chat/ChatView.tsx";
import { LibraryView } from "../features/library/LibraryView.tsx";
import { SchedulesView } from "../features/schedules/SchedulesView.tsx";
import { SettingsView } from "../features/settings/SettingsView.tsx";
import { CommandPalette } from "../features/shell/CommandPalette.tsx";
import { Sidebar } from "../features/shell/Sidebar.tsx";
import { TopBar } from "../features/shell/TopBar.tsx";
import { WorkbenchShell } from "../features/shell/WorkbenchShell.tsx";
import { SidePanelArea } from "../features/side-panel/SidePanelArea.tsx";
import { useHasBlockingModal } from "../ui/useOverlayFocus.tsx";
import { getDraftSlot } from "./draftStore.ts";
import { type ComposerQuote, makeDraftSlotKey, useDraftSlots } from "./useDraftSlots.ts";
import { useWorkbenchState } from "./useWorkbenchState.ts";

export function App() {
	const wb = useWorkbenchState();
	const drafts = useDraftSlots(wb.snapshot, wb.composerRef);
	const hasBlockingModal = useHasBlockingModal();

	const [sending, setSending] = useState(false);
	const [recoveryBusy, setRecoveryBusy] = useState(false);
	const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
	const [statusToast, setStatusToast] = useState<string | undefined>();
	const statusToastTimerRef = useRef<number | null>(null);

	const showStatusToast = useCallback((msg: string) => {
		if (statusToastTimerRef.current !== null) {
			window.clearTimeout(statusToastTimerRef.current);
		}
		setStatusToast(msg);
		statusToastTimerRef.current = window.setTimeout(() => {
			statusToastTimerRef.current = null;
			setStatusToast(undefined);
		}, 4000);
	}, []);

	useEffect(() => {
		return () => {
			if (statusToastTimerRef.current !== null) {
				window.clearTimeout(statusToastTimerRef.current);
			}
		};
	}, []);

	const activeSideTab = wb.sideTabs.find((t) => t.id === wb.activeSideTabId) ?? wb.sideTabs[0] ?? null;
	const isBrowserTabActive = activeSideTab?.kind === "browser";
	const browserHiddenByOverlay = wb.settingsOpen || wb.paletteState.open || hasBlockingModal || sidebarOverlayOpen;

	// Belt-and-suspenders guard: guarantee native WebContentsView is hidden whenever Browser tab is inactive or any modal is open.
	useEffect(() => {
		if (!isBrowserTabActive || browserHiddenByOverlay) {
			void window.miniBuddy.browserSetBounds?.({ x: 0, y: 0, width: 0, height: 0, visible: false });
		}
	}, [isBrowserTabActive, browserHiddenByOverlay]);

	const handleCloseBrowser = useCallback(() => {
		wb.closeSideTab("browser:inline");
		void window.miniBuddy.browserClose?.();
	}, [wb]);

	const handleNewConversation = useCallback(async () => {
		if (!wb.snapshot?.configured) {
			wb.openSettings("model");
			return;
		}
		const protectedIds = drafts.getProtectedSessionIds();
		const res = await window.miniBuddy.createConversation(protectedIds);
		if (res.ok) {
			wb.setRoute("chat");
			wb.closeAllSideTabs();
			wb.setBannerError(undefined);
			window.requestAnimationFrame(() => wb.composerRef.current?.focus());
		} else if (res.error) {
			wb.setBannerError(res.error);
		}
	}, [wb, drafts]);

	const handleRevealPath = useCallback((targetPath: string) => {
		void window.miniBuddy.revealArtifactInFolder(targetPath);
	}, []);

	const handleToggleSidePanel = useCallback(() => {
		if (wb.sideTabs.length > 0) {
			wb.closeAllSideTabs();
		} else if (wb.snapshot && wb.snapshot.workers.length > 0) {
			const first = wb.snapshot.workers[0];
			if (first) wb.openWorkerTab(first.sessionId, first.title);
		}
	}, [wb]);

	const handleQuickOpenProjectDir = useCallback(async () => {
		const picked = await window.miniBuddy.pickDirectory("write");
		if (!picked.ok || picked.paths.length === 0) return;
		const existing = wb.snapshot?.config.writeDirs ?? [];
		const merged = Array.from(new Set([...existing, ...picked.paths]));
		const res = await wb.handleSaveConfig({ writeDirs: merged });
		if (res.ok) {
			showStatusToast(`已授权项目目录：${picked.paths.join("、")}`);
		} else if (res.error) {
			wb.setBannerError(res.error);
		}
	}, [wb, showStatusToast]);

	const shortcutHandlersRef = useRef({
		wb,
		hasBlockingModal,
		handleNewConversation,
		handleToggleSidePanel,
		showStatusToast,
	});
	shortcutHandlersRef.current = {
		wb,
		hasBlockingModal,
		handleNewConversation,
		handleToggleSidePanel,
		showStatusToast,
	};

	// Global keyboard shortcuts (registered once; delegates via ref to avoid churn)
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			const {
				wb: currentWb,
				hasBlockingModal: modalOpen,
				handleNewConversation: createNew,
				handleToggleSidePanel: toggleSidePanel,
				showStatusToast: toast,
			} = shortcutHandlersRef.current;

			// Global Esc interrupt: stop active running secretary or worker when no modal/palette/popover is open
			if (
				e.key === "Escape" &&
				!e.defaultPrevented &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.altKey &&
				!e.shiftKey &&
				!modalOpen &&
				!currentWb.settingsOpen &&
				!currentWb.paletteState.open &&
				currentWb.sideTabs.length === 0
			) {
				const snap = currentWb.snapshot;
				if (!snap) return;
				if (snap.secretary.status === "running" && snap.secretary.activeRunId) {
					e.preventDefault();
					void window.miniBuddy.stopRun(snap.activeSessionId, snap.secretary.activeRunId).then((res) => {
						if (res.ok) toast("已停止当前秘书回复");
					});
					return;
				}
				const runningWorker = snap.workers.find((w) => w.status === "running" && w.latestRunId);
				if (runningWorker?.latestRunId) {
					e.preventDefault();
					void window.miniBuddy.stopRun(runningWorker.sessionId, runningWorker.latestRunId).then((res) => {
						if (res.ok) toast(`已停止后台任务：${runningWorker.title}`);
					});
					return;
				}
				return;
			}

			const mod = e.ctrlKey || e.metaKey;
			if (!mod) return;
			const key = e.key.toLowerCase();

			if (key === "k" && !e.shiftKey) {
				if (modalOpen && !currentWb.paletteState.open && !currentWb.settingsOpen) return;
				e.preventDefault();
				if (currentWb.settingsOpen) currentWb.setSettingsOpen(false);
				currentWb.setPaletteState((prev) => ({ open: !prev.open, mode: "sessions" }));
				return;
			}

			if (key === "f" && e.shiftKey) {
				if (modalOpen && !currentWb.paletteState.open && !currentWb.settingsOpen) return;
				e.preventDefault();
				if (currentWb.settingsOpen) currentWb.setSettingsOpen(false);
				currentWb.setPaletteState({ open: true, mode: "messages" });
				return;
			}

			if (modalOpen || currentWb.settingsOpen) return;

			if (key === "l") {
				e.preventDefault();
				currentWb.setRoute("chat");
				window.requestAnimationFrame(() => currentWb.composerRef.current?.focus());
			} else if (key === "n") {
				e.preventDefault();
				void createNew();
			} else if (key === "b") {
				e.preventDefault();
				currentWb.setSidebarCollapsed((prev) => !prev);
			} else if (e.key === "\\") {
				e.preventDefault();
				toggleSidePanel();
			} else if (e.shiftKey && key === "a") {
				e.preventDefault();
				currentWb.handleJumpPending();
			} else if (e.key === ",") {
				e.preventDefault();
				currentWb.openSettings("appearance");
			} else if (e.key === "1") {
				e.preventDefault();
				currentWb.setRoute("chat");
			} else if (e.key === "2") {
				e.preventDefault();
				currentWb.setRoute("schedules");
			} else if (e.key === "3") {
				e.preventDefault();
				currentWb.setRoute("library");
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const handleSend = async (explicitText?: string) => {
		if (!wb.snapshot?.configured) {
			wb.openSettings("model");
			return;
		}
		const targetSessionId = wb.snapshot.activeSessionId;
		const sendQuote = explicitText === undefined ? (drafts.quotesBySession[targetSessionId] ?? null) : null;
		const sendSlotKey = makeDraftSlotKey(targetSessionId, sendQuote);
		const sendSlot = getDraftSlot(sendSlotKey);
		const rawDraft = sendSlot.text;
		const baseText = (explicitText ?? rawDraft).trim();
		const activeAttachments = explicitText === undefined ? sendSlot.attachments : [];
		if (!baseText && activeAttachments.length === 0) return;
		if (sending) return;

		setSending(true);
		wb.setBannerError(undefined);
		try {
			if (sendQuote?.kind === "artifact" && sendQuote.workerSessionId) {
				const isSameConvWorker = wb.snapshot.workers.some((w) => w.sessionId === sendQuote.workerSessionId);
				if (isSameConvWorker) {
					const targetLabel =
						sendQuote.fullPath ??
						(sendQuote.rootLabel
							? `${sendQuote.rootLabel}/${sendQuote.targetPath ?? sendQuote.label}`
							: (sendQuote.targetPath ?? sendQuote.label));
					const attachmentNote =
						activeAttachments.length > 0
							? `\n\n参考文件（已授权目录）：\n${activeAttachments.map((f) => `- ${f.rootLabel}/${f.displayPath}`).join("\n")}`
							: "";
					const composed = `请继续修改文件「${targetLabel}」：\n${baseText}${attachmentNote}`;
					const res = await window.miniBuddy.sendWorkerFollowUp(sendQuote.workerSessionId, composed, "next_run");
					if (res.ok) {
						drafts.clearSentSlot(targetSessionId, sendSlotKey, rawDraft);
						return;
					}
					wb.setBannerError(res.error ?? "定向续改失败。");
					return;
				}
			}

			const parts: string[] = [];
			if (sendQuote) {
				parts.push(`> 引用（${sendQuote.label}）：${sendQuote.snippet}`);
			}
			if (activeAttachments.length > 0) {
				parts.push(
					`参考文件（已授权目录）：\n${activeAttachments.map((f) => `- ${f.rootLabel}/${f.displayPath}`).join("\n")}`,
				);
			}
			if (baseText) parts.push(baseText);
			const payload = parts.join("\n\n");

			const res = await window.miniBuddy.sendMessage(payload, targetSessionId);
			if (res.ok) {
				if (explicitText === undefined) {
					drafts.clearSentSlot(targetSessionId, sendSlotKey, rawDraft);
				}
				wb.stickToBottomRef.current = true;
			} else {
				wb.setBannerError(res.error ?? "发送失败。");
			}
		} finally {
			setSending(false);
			wb.composerRef.current?.focus();
		}
	};

	const handleContinueFromArtifact = useCallback(
		async (art: ArtifactRef & { ownerSessionId?: string }) => {
			if (art.ownerSessionId && art.ownerSessionId !== wb.snapshot?.activeSessionId) {
				await window.miniBuddy.selectConversation(art.ownerSessionId);
			}
			const targetSid = art.ownerSessionId ?? wb.snapshot?.activeSessionId;
			if (targetSid) {
				const nextQuote: ComposerQuote = {
					kind: "artifact",
					label: art.displayRoot || art.rootLabel ? `${art.displayRoot ?? art.rootLabel}/${art.label}` : art.label,
					snippet: `目标文件：${art.path}`,
					workerSessionId: art.workerSessionId,
					targetPath: art.path,
					rootLabel: art.rootLabel,
					rootPath: art.rootPath,
					fullPath: art.fullPath,
				};
				drafts.setQuoteForSession(targetSid, nextQuote);
			}
			wb.closeSideTab(`artifact:${art.fullPath ?? art.path}`);
			wb.setRoute("chat");
			window.requestAnimationFrame(() => wb.composerRef.current?.focus());
		},
		[wb, drafts],
	);

	const handleCancelScheduleFromPane = useCallback(
		async (schedule: ScheduleItemView) => {
			const res = await window.miniBuddy.cancelSchedule(schedule.ownerSessionId, schedule.id);
			if (!res.ok) {
				wb.setBannerError(res.error ?? "取消计划失败。");
				return;
			}
			wb.closeSideTab(`schedule:${schedule.id}`);
			wb.triggerScheduleRefresh();
		},
		[wb],
	);

	if (!wb.snapshot) {
		if (wb.initError) {
			return (
				<div
					className="flex h-full flex-col items-center justify-center gap-3 bg-background px-6 text-center text-[var(--ui-px)] text-foreground"
					data-testid="init-error-fallback"
				>
					<div className="font-semibold text-destructive">Mini Buddy 初始化失败</div>
					<div className="max-w-[420px] text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">{wb.initError}</div>
					<Button size="sm" data-testid="btn-retry-init" onClick={wb.retryInit}>
						重试连接
					</Button>
				</div>
			);
		}
		return (
			<div className="flex h-full items-center justify-center bg-background text-[var(--ui-px)] text-muted-foreground">
				<span>正在加载 Mini Buddy…</span>
			</div>
		);
	}

	const snapshot = wb.snapshot;
	const selectedScheduleId = activeSideTab?.kind === "schedule" ? activeSideTab.schedule.id : null;

	return (
		<>
			<WorkbenchShell
				topBar={
					<TopBar
						route={wb.route}
						snapshot={snapshot}
						maximized={wb.maximized}
						sidebarOpen={!wb.sidebarCollapsed}
						sidePanelOpen={wb.sideTabs.length > 0}
						sideTabCount={wb.sideTabs.length}
						onToggleSidebar={() => wb.setSidebarCollapsed((prev) => !prev)}
						onToggleSidePanel={handleToggleSidePanel}
						onNewChat={() => void handleNewConversation()}
						onOpenPalette={(mode) => wb.setPaletteState({ open: true, mode })}
						onOpenActivity={wb.openActivityTab}
						onOpenBrowser={() => wb.openBrowserTab(wb.browserState.title)}
						browserActive={isBrowserTabActive}
						onJumpPending={wb.handleJumpPending}
						onOpenSettings={() => wb.openSettings("model")}
					/>
				}
				sidebar={
					<Sidebar
						mode={wb.sidebarMode}
						explorerOpen={wb.explorerOpen}
						route={wb.route}
						settingsOpen={wb.settingsOpen}
						conversations={snapshot.conversations}
						activeSessionId={snapshot.activeSessionId}
						onNavigate={(next) => wb.setRoute(next)}
						onOpenSettings={() => wb.openSettings("appearance")}
						onSelectConversation={(sid) => void wb.handleSelectConversation(sid)}
						onRenameConversation={(sid, title) => wb.handleRenameConversation(sid, title)}
						onDeleteConversation={(sid) => wb.handleDeleteConversation(sid)}
						onNewChat={() => void handleNewConversation()}
						onToggleMode={() => wb.setSidebarMode((m) => (m === "classic" ? "activity" : "classic"))}
						onToggleExplorer={() => wb.setExplorerOpen((v) => !v)}
					/>
				}
				sidebarCollapsed={wb.sidebarCollapsed}
				onSetSidebarCollapsed={wb.setSidebarCollapsed}
				onSidebarOverlayChange={setSidebarOverlayOpen}
				sidePanel={
					wb.sideTabs.length > 0 ? (
						<SidePanelArea
							tabs={wb.sideTabs}
							activeTabId={wb.activeSideTabId}
							width={wb.sidePanelWidth}
							onWidthChange={wb.setSidePanelWidth}
							onSelectTab={wb.setActiveSideTabId}
							onCloseTab={wb.closeSideTab}
							onCloseAll={wb.closeAllSideTabs}
							workerDetailsById={wb.workerDetailsById}
							activeSessionId={drafts.activeSessionId}
							drawerDrafts={drafts.drawerDrafts}
							onDrawerDraftChange={(key, val) =>
								drafts.setDrawerDrafts((prev) => (prev[key] === val ? prev : { ...prev, [key]: val }))
							}
							fallbackFocusRef={wb.composerRef}
							onStopRun={async (sid, rid) => {
								const res = await window.miniBuddy.stopRun(sid, rid);
								if (!res.ok && res.error) wb.setBannerError(res.error);
							}}
							onJumpToDecision={(sid, askId) => {
								wb.closeWorkerTabs();
								wb.scrollTargetRef.current?.(sid, askId);
							}}
							onPreviewArtifact={wb.openArtifactTab}
							onRevealArtifact={(art) => void wb.handleRevealArtifact(art)}
							onRevealPath={handleRevealPath}
							onContinueEditArtifact={(art) => void handleContinueFromArtifact(art)}
							onRevertCheckpoint={wb.handleRevertCheckpoint}
							onFollowUpWorker={async (wid, text, mode, runId) => {
								const res = await window.miniBuddy.sendWorkerFollowUp(wid, text, mode, runId);
								if (!res.ok) {
									wb.setBannerError(res.error ?? "发送修改要求失败。");
									return false;
								}
								await wb.refreshWorkerDetail(wid);
								return true;
							}}
							onJumpToSession={(sid) => void wb.handleSelectConversation(sid)}
							onEditSchedule={(schedule) => {
								wb.setEditingScheduleRequest(schedule);
								wb.setRoute("schedules");
							}}
							onCancelSchedule={handleCancelScheduleFromPane}
							watcherStatus={snapshot.watcherStatus}
							recentFileChanges={snapshot.recentFileChanges}
							onClearWorkspaceChanges={wb.handleClearWorkspaceChanges}
							browserState={wb.browserState}
							browserHiddenByOverlay={browserHiddenByOverlay}
							onCloseBrowser={handleCloseBrowser}
						/>
					) : undefined
				}
			>
				{wb.route === "chat" && (
					<ChatView
						snapshot={snapshot}
						slotKey={drafts.activeSlotKey}
						onDraftChange={drafts.setDraft}
						quote={drafts.activeQuote}
						onSetQuote={drafts.setQuote}
						onAddAttachments={drafts.handleAddAttachments}
						onRemoveAttachment={drafts.handleRemoveAttachment}
						approvalNotes={drafts.approvalNotesByKey}
						locateTarget={wb.locateTarget}
						onApprovalNoteChange={drafts.setApprovalNote}
						sending={sending}
						recoveryBusy={recoveryBusy}
						bannerError={wb.bannerError}
						onDismissError={() => wb.setBannerError(undefined)}
						statusToast={statusToast}
						onDismissStatusToast={() => setStatusToast(undefined)}
						onQuickOpenProjectDir={() => void handleQuickOpenProjectDir()}
						onSend={handleSend}
						onStopSecretary={async (sid, rid) => {
							const res = await window.miniBuddy.stopRun(sid, rid);
							if (!res.ok && res.error) wb.setBannerError(res.error);
						}}
						onResumeBlocked={async (sid, rid) => {
							if (recoveryBusy) return;
							setRecoveryBusy(true);
							wb.setBannerError(undefined);
							try {
								const res = await window.miniBuddy.resumeInterruptedRun(sid, rid);
								if (!res.ok && res.error) wb.setBannerError(res.error);
							} finally {
								setRecoveryBusy(false);
							}
						}}
						onSkipBlocked={async (sid, rid) => {
							if (recoveryBusy) return;
							setRecoveryBusy(true);
							wb.setBannerError(undefined);
							try {
								const res = await window.miniBuddy.skipInterruptedRun(sid, rid);
								if (!res.ok && res.error) wb.setBannerError(res.error);
							} finally {
								setRecoveryBusy(false);
							}
						}}
						onAnswer={async (sid, askId, text) => {
							wb.setBannerError(undefined);
							const activeInside =
								document.activeElement instanceof HTMLElement &&
								Boolean(document.activeElement.closest(`[data-ask-id="${askId}"]`));
							const res = await window.miniBuddy.answerQuestion(sid, askId, text);
							if (!res.ok) wb.setBannerError(res.error ?? "提交回答失败。");
							else if (activeInside) {
								window.requestAnimationFrame(() => {
									if (document.activeElement === document.body) wb.composerRef.current?.focus();
								});
							}
						}}
						onDecide={async (sid, askId, approved, note, allowForSession) => {
							wb.setBannerError(undefined);
							const activeInside =
								document.activeElement instanceof HTMLElement &&
								Boolean(document.activeElement.closest(`[data-ask-id="${askId}"]`));
							const res = await window.miniBuddy.decideApproval(sid, askId, approved, note, allowForSession);
							if (res.ok) {
								drafts.clearApprovalNote(`${snapshot.activeSessionId}:${sid}:${askId}`);
								if (activeInside) {
									window.requestAnimationFrame(() => {
										if (document.activeElement === document.body) wb.composerRef.current?.focus();
									});
								}
								return { ok: true };
							}
							wb.setBannerError(res.error ?? "审批提交失败。");
							return { ok: false, error: res.error ?? "审批提交失败。" };
						}}
						onOpenWorker={(wid) => wb.openWorkerTab(wid)}
						onStopWorker={async (wid, rid) => {
							const res = await window.miniBuddy.stopRun(wid, rid);
							if (!res.ok && res.error) wb.setBannerError(res.error);
						}}
						onSetApprovalMode={wb.handleSetApprovalMode}
						onRevertCheckpoint={wb.handleRevertCheckpoint}
						onPreviewArtifact={wb.openArtifactTab}
						onRevealArtifact={(art) => void wb.handleRevealArtifact(art)}
						onRevealPath={handleRevealPath}
						onOpenDiff={wb.openDiffTab}
						onOpenSettings={(p) => wb.openSettings(p ?? "model")}
						onNewConversation={() => void handleNewConversation()}
						onOpenBrowser={() => wb.openBrowserTab(wb.browserState.title)}
						onLoadOlderChat={async () => {
							const res = await window.miniBuddy.loadOlderChat();
							if (!res.ok && res.error) wb.setBannerError(res.error);
						}}
						onCompactSession={async (sid) => {
							return window.miniBuddy.compactSession(sid);
						}}
						scrollRef={wb.scrollRef}
						composerRef={wb.composerRef}
						stickToBottomRef={wb.stickToBottomRef}
						onAttachError={(msg) => wb.setBannerError(msg)}
						onNavigateToScrollTargetRef={wb.scrollTargetRef}
					/>
				)}

				{wb.route === "schedules" && (
					<SchedulesView
						activeSessionId={snapshot.activeSessionId}
						conversations={snapshot.conversations}
						configured={snapshot.configured}
						selectedScheduleId={selectedScheduleId}
						refreshNonce={wb.scheduleRefreshNonce}
						editingRequest={wb.editingScheduleRequest}
						onClearEditingRequest={() => wb.setEditingScheduleRequest(null)}
						onSelectSchedule={wb.openScheduleTab}
						onUpdateScheduleTab={wb.updateScheduleTabItem}
						onOpenSettings={() => wb.openSettings("model")}
					/>
				)}

				{wb.route === "library" && (
					<LibraryView
						configured={snapshot.configured}
						onPreview={wb.openArtifactTab}
						onReveal={(art) => void wb.handleRevealArtifact(art)}
						onContinueEdit={(art) => void handleContinueFromArtifact(art)}
						onOpenSettings={() => wb.openSettings("model")}
					/>
				)}
			</WorkbenchShell>

			{wb.settingsOpen && (
				<SettingsView
					config={snapshot.config}
					telegramStatus={snapshot.telegramStatus}
					initialPage={wb.settingsPage}
					uiScale={wb.uiScale}
					restartImpact={snapshot.restartImpact}
					fallbackFocusRef={wb.composerRef}
					onClose={wb.closeSettings}
					onUiScaleChange={wb.setUiScale}
					onSaveConfig={wb.handleSaveConfig}
					onSetTheme={wb.handleSetTheme}
				/>
			)}

			{wb.paletteState.open && (
				<CommandPalette
					initialMode={wb.paletteState.mode}
					conversations={snapshot.conversations}
					activeSessionId={snapshot.activeSessionId}
					configured={snapshot.configured}
					theme={snapshot.config.theme}
					approvalMode={snapshot.config.approvalMode ?? "ask"}
					fallbackFocusRef={wb.composerRef}
					onClose={() => wb.setPaletteState((prev) => ({ ...prev, open: false }))}
					onSelectConversation={(sid) => void wb.handleSelectConversation(sid)}
					onLocateMessage={(sid, mid) => void wb.handleLocateMessage(sid, mid)}
					onNewConversation={() => void handleNewConversation()}
					onNavigate={(next) => wb.setRoute(next)}
					onOpenSettings={() => wb.openSettings("appearance")}
					onToggleSidebarMode={() => wb.setSidebarMode((m) => (m === "classic" ? "activity" : "classic"))}
					onSetTheme={(t) => void wb.handleSetTheme(t)}
					onToggleApprovalMode={() =>
						void wb.handleSetApprovalMode((snapshot.config.approvalMode ?? "ask") === "ask" ? "auto-edit" : "ask")
					}
					onUndoLastEdit={() =>
						void wb.handleRevertCheckpoint().then((res) => {
							if (res.ok) {
								const count = (res.restoredPaths?.length ?? 0) + (res.deletedPaths?.length ?? 0);
								showStatusToast(count > 0 ? `已撤销上次修改（处理 ${count} 个文件）` : "已撤销上次文件修改");
							} else if (res.error) {
								wb.setBannerError(res.error);
							}
						})
					}
					onCompactSession={() =>
						void window.miniBuddy.compactSession(snapshot.activeSessionId).then((res) => {
							if (res.ok) showStatusToast("已完成当前会话上下文压缩");
							else if (res.error) wb.setBannerError(res.error);
						})
					}
				/>
			)}
		</>
	);
}
