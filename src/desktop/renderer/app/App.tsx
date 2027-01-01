import { useCallback, useEffect, useRef, useState } from "react";
import type {
	ActionResult,
	ArtifactRef,
	DesktopConfig,
	DesktopPushEvent,
	DesktopSnapshot,
	ReferenceFileItem,
	RestartConfirmToken,
	ThemeMode,
	WorkerDetailView,
} from "../../shared/contracts.ts";
import { ChatView, type ComposerQuote } from "../features/chat/ChatView.tsx";
import { SearchHistoryModal } from "../features/chat/SearchHistoryModal.tsx";
import { TaskDrawer } from "../features/chat/TaskDrawer.tsx";
import { ArtifactPreviewModal } from "../features/library/ArtifactPreviewModal.tsx";
import { LibraryView } from "../features/library/LibraryView.tsx";
import { SchedulesView } from "../features/schedules/SchedulesView.tsx";
import { type SettingsPageId, SettingsView, type UiScaleId } from "../features/settings/SettingsView.tsx";
import { type AppRoute, NavRail } from "../features/shell/NavRail.tsx";
import { TitleBar } from "../features/shell/TitleBar.tsx";

const UI_SCALE_STORAGE_KEY = "mb_ui_scale";

function readInitialScale(): UiScaleId {
	try {
		const v = window.localStorage.getItem(UI_SCALE_STORAGE_KEY);
		if (v === "small" || v === "default" || v === "large" || v === "xlarge") return v;
	} catch {
		// ignore
	}
	return "default";
}

function useAppliedTheme(theme: ThemeMode): void {
	useEffect(() => {
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const apply = () => {
			document.documentElement.dataset.theme = theme === "system" ? (mq.matches ? "dark" : "light") : theme;
		};
		apply();
		if (theme === "system") {
			mq.addEventListener("change", apply);
			return () => mq.removeEventListener("change", apply);
		}
		return undefined;
	}, [theme]);
}

export function App() {
	const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
	const [streaming, setStreaming] = useState<{ runId: string; text: string } | null>(null);
	const [route, setRoute] = useState<AppRoute>("chat");
	const [settingsPage, setSettingsPage] = useState<SettingsPageId>("appearance");
	const [uiScale, setUiScale] = useState<UiScaleId>(readInitialScale);
	const [maximized, setMaximized] = useState(false);

	// Per-session in-memory state to prevent cross-session leakage during async updates.
	const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
	const [quotesBySession, setQuotesBySession] = useState<Record<string, ComposerQuote | null>>({});
	const [attachmentsBySession, setAttachmentsBySession] = useState<Record<string, ReferenceFileItem[]>>({});
	const [approvalNotesByKey, setApprovalNotesByKey] = useState<Record<string, string>>({});

	const [sending, setSending] = useState(false);
	const [recoveryBusy, setRecoveryBusy] = useState(false);
	const [bannerError, setBannerError] = useState<string | undefined>();

	const [searchModal, setSearchModal] = useState<{ open: boolean; mode: "sessions" | "messages" }>({
		open: false,
		mode: "sessions",
	});
	const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
	const [workerDetail, setWorkerDetail] = useState<WorkerDetailView | null>(null);
	const [previewArtifact, setPreviewArtifact] = useState<ArtifactRef | null>(null);

	const scrollRef = useRef<HTMLDivElement>(null);
	const composerRef = useRef<HTMLTextAreaElement>(null);
	const stickToBottomRef = useRef(true);
	const scrollTargetRef = useRef<((sessionId: string, askId: string) => void) | null>(null);
	const pendingNavRef = useRef<{ sessionId?: string; workerSessionId?: string } | null>(null);
	const [navNonce, setNavNonce] = useState(0);

	const activeSessionId = snapshot?.activeSessionId ?? "";
	const theme = snapshot?.config.theme ?? "system";
	useAppliedTheme(theme);

	useEffect(() => {
		document.documentElement.dataset.scale = uiScale;
		try {
			window.localStorage.setItem(UI_SCALE_STORAGE_KEY, uiScale);
		} catch {
			// ignore
		}
	}, [uiScale]);

	useEffect(() => {
		let mounted = true;
		void window.miniBuddy.getSnapshot().then((snap) => {
			if (!mounted) return;
			setSnapshot(snap);
			setStreaming(snap.streaming ?? null);
		});
		void window.miniBuddy.windowControl("isMaximized").then((st) => {
			if (mounted) setMaximized(Boolean(st?.maximized));
		});
		const unsub = window.miniBuddy.subscribe((ev: DesktopPushEvent) => {
			if (ev.type === "snapshot") {
				setSnapshot((prev) => {
					if (prev && prev.activeSessionId !== ev.snapshot.activeSessionId) {
						setSelectedWorkerId(null);
						setWorkerDetail(null);
					}
					return ev.snapshot;
				});
				if (!ev.snapshot.streaming) {
					setStreaming((cur) => (cur && ev.snapshot.secretary.activeRunId === cur.runId ? cur : null));
				} else {
					setStreaming(ev.snapshot.streaming);
				}
			} else if (ev.type === "stream") {
				if (ev.phase === "clear") {
					setStreaming((cur) => (cur?.runId === ev.runId ? null : cur));
				} else {
					setStreaming({ runId: ev.runId, text: ev.text });
				}
			} else if (ev.type === "navigate") {
				pendingNavRef.current = { sessionId: ev.sessionId, workerSessionId: ev.workerSessionId };
				setRoute("chat");
				setNavNonce((n) => n + 1);
			} else if (ev.type === "window_state") {
				setMaximized(ev.maximized);
			}
		});
		return () => {
			mounted = false;
			unsub();
		};
	}, []);

	// Resolve cross-session or notification navigation cleanly after matching snapshot mounts.
	useEffect(() => {
		void navNonce;
		const target = pendingNavRef.current;
		if (!target || !snapshot) return;
		if (target.sessionId && snapshot.activeSessionId !== target.sessionId) return;
		if (route !== "chat") {
			setRoute("chat");
			return;
		}
		pendingNavRef.current = null;
		if (!target.workerSessionId) return;
		const worker = snapshot.workers.find((w) => w.sessionId === target.workerSessionId);
		if (!worker) return;
		if (worker.pendingCount > 0) {
			const pending = snapshot.chat.find((c) => c.kind === "decision" && c.sessionId === worker.sessionId);
			if (pending && pending.kind === "decision") {
				setSelectedWorkerId(null);
				scrollTargetRef.current?.(pending.sessionId, pending.askId);
			}
		} else {
			setSelectedWorkerId(worker.sessionId);
		}
	}, [navNonce, snapshot, route]);

	const refreshWorkerDetail = useCallback(async (workerId: string | null) => {
		if (!workerId) {
			setWorkerDetail(null);
			return;
		}
		const detail = await window.miniBuddy.getWorkerDetail(workerId);
		setWorkerDetail(detail);
	}, []);

	const workerRefreshKey = snapshot?.workers.map((w) => `${w.sessionId}:${w.updatedAt}:${w.status}`).join("|");
	useEffect(() => {
		if (selectedWorkerId && workerRefreshKey !== undefined) {
			void refreshWorkerDetail(selectedWorkerId);
		}
	}, [selectedWorkerId, workerRefreshKey, refreshWorkerDetail]);

	// Prune resolved approval note drafts only for active session or zero-pending sessions.
	useEffect(() => {
		if (!snapshot) return;
		const rootId = snapshot.activeSessionId;
		const liveKeys = new Set<string>();
		for (const item of snapshot.chat) {
			if (item.kind === "decision" && item.decisionKind === "approval") {
				liveKeys.add(`${rootId}:${item.sessionId}:${item.askId}`);
			}
		}
		const convPending = new Map(snapshot.conversations.map((c) => [c.sessionId, c.pendingCount]));
		setApprovalNotesByKey((prev) => {
			let changed = false;
			const next: Record<string, string> = {};
			for (const [k, v] of Object.entries(prev)) {
				const sep = k.indexOf(":");
				const keyRoot = sep >= 0 ? k.slice(0, sep) : "";
				if (keyRoot === rootId) {
					if (liveKeys.has(k)) next[k] = v;
					else changed = true;
				} else if (!convPending.has(keyRoot) || (convPending.get(keyRoot) ?? 0) === 0) {
					changed = true;
				} else {
					next[k] = v;
				}
			}
			return changed ? next : prev;
		});
	}, [snapshot]);

	const openSettings = useCallback((page: SettingsPageId = "appearance") => {
		setSettingsPage(page);
		setRoute("settings");
	}, []);

	const handleNewConversation = useCallback(async () => {
		if (!snapshot?.configured) {
			openSettings("model");
			return;
		}
		const protectedIds = Object.entries(draftsBySession)
			.filter(([, v]) => v.trim().length > 0)
			.map(([k]) => k);
		const res = await window.miniBuddy.createConversation(protectedIds);
		if (res.ok) {
			setRoute("chat");
			setSelectedWorkerId(null);
			setWorkerDetail(null);
			setBannerError(undefined);
			window.requestAnimationFrame(() => composerRef.current?.focus());
		} else if (res.error) {
			setBannerError(res.error);
		}
	}, [snapshot?.configured, draftsBySession, openSettings]);

	const handleSelectConversation = useCallback(
		async (sessionId: string) => {
			setRoute("chat");
			if (sessionId === snapshot?.activeSessionId) return;
			const res = await window.miniBuddy.selectConversation(sessionId);
			if (res.ok) {
				setSelectedWorkerId(null);
				setWorkerDetail(null);
				setBannerError(undefined);
			} else if (res.error) {
				setBannerError(res.error);
			}
		},
		[snapshot?.activeSessionId],
	);

	// Keyboard shortcuts
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			const mod = e.ctrlKey || e.metaKey;
			if (mod && e.key.toLowerCase() === "k") {
				e.preventDefault();
				setSearchModal((prev) => ({ open: !prev.open, mode: "messages" }));
			} else if (mod && e.key.toLowerCase() === "l") {
				e.preventDefault();
				setRoute("chat");
				window.requestAnimationFrame(() => composerRef.current?.focus());
			} else if (mod && e.key.toLowerCase() === "n") {
				e.preventDefault();
				void handleNewConversation();
			} else if (mod && e.key === ",") {
				e.preventDefault();
				openSettings("appearance");
			} else if (mod && e.key === "1") {
				e.preventDefault();
				setRoute("chat");
			} else if (mod && e.key === "2") {
				e.preventDefault();
				setRoute("schedules");
			} else if (mod && e.key === "3") {
				e.preventDefault();
				setRoute("library");
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [handleNewConversation, openSettings]);

	const setDraft = useCallback(
		(value: string) => {
			if (!activeSessionId) return;
			setDraftsBySession((prev) => {
				if (!value) {
					if (!(activeSessionId in prev)) return prev;
					const next = { ...prev };
					delete next[activeSessionId];
					return next;
				}
				return prev[activeSessionId] === value ? prev : { ...prev, [activeSessionId]: value };
			});
		},
		[activeSessionId],
	);

	const setQuote = useCallback(
		(q: ComposerQuote | null) => {
			if (!activeSessionId) return;
			setQuotesBySession((prev) => ({ ...prev, [activeSessionId]: q }));
		},
		[activeSessionId],
	);

	const handleAddAttachments = useCallback(
		(files: ReferenceFileItem[]) => {
			if (!activeSessionId) return;
			setAttachmentsBySession((prev) => {
				const cur = prev[activeSessionId] ?? [];
				const byPath = new Map(cur.map((f) => [f.fullPath, f]));
				for (const f of files) byPath.set(f.fullPath, f);
				return { ...prev, [activeSessionId]: [...byPath.values()] };
			});
		},
		[activeSessionId],
	);

	const handleRemoveAttachment = useCallback(
		(fullPath: string) => {
			if (!activeSessionId) return;
			setAttachmentsBySession((prev) => ({
				...prev,
				[activeSessionId]: (prev[activeSessionId] ?? []).filter((f) => f.fullPath !== fullPath),
			}));
		},
		[activeSessionId],
	);

	const handleSend = async (explicitText?: string) => {
		if (!snapshot?.configured) {
			openSettings("model");
			return;
		}
		const targetSessionId = snapshot.activeSessionId;
		const rawDraft = draftsBySession[targetSessionId] ?? "";
		const baseText = (explicitText ?? rawDraft).trim();
		const activeQuote = explicitText === undefined ? (quotesBySession[targetSessionId] ?? null) : null;
		const activeAttachments = explicitText === undefined ? (attachmentsBySession[targetSessionId] ?? []) : [];
		if (!baseText && activeAttachments.length === 0) return;
		if (sending) return;

		setSending(true);
		setBannerError(undefined);
		try {
			// If quoting an artifact directly owned by a worker in this conversation, route cleanly as follow-up!
			if (activeQuote?.kind === "artifact" && activeQuote.workerSessionId) {
				const isSameConvWorker = snapshot.workers.some((w) => w.sessionId === activeQuote.workerSessionId);
				if (isSameConvWorker) {
					const targetLabel =
						activeQuote.fullPath ??
						(activeQuote.rootLabel
							? `${activeQuote.rootLabel}/${activeQuote.targetPath ?? activeQuote.label}`
							: (activeQuote.targetPath ?? activeQuote.label));
					const composed = `请继续修改文件「${targetLabel}」：\n${baseText}`;
					const res = await window.miniBuddy.sendWorkerFollowUp(activeQuote.workerSessionId, composed, "next_run");
					if (res.ok) {
						setDraftsBySession((prev) => {
							if ((prev[targetSessionId] ?? "") !== rawDraft) return prev;
							const next = { ...prev };
							delete next[targetSessionId];
							return next;
						});
						setQuotesBySession((prev) => ({ ...prev, [targetSessionId]: null }));
						setAttachmentsBySession((prev) => ({ ...prev, [targetSessionId]: [] }));
						return;
					}
					setBannerError(res.error ?? "定向续改失败。");
					return;
				}
			}

			const parts: string[] = [];
			if (activeQuote) {
				parts.push(`> 引用（${activeQuote.label}）：${activeQuote.snippet}`);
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
					setDraftsBySession((prev) => {
						if ((prev[targetSessionId] ?? "") !== rawDraft) return prev;
						const next = { ...prev };
						delete next[targetSessionId];
						return next;
					});
					setQuotesBySession((prev) => ({ ...prev, [targetSessionId]: null }));
					setAttachmentsBySession((prev) => ({ ...prev, [targetSessionId]: [] }));
				}
				stickToBottomRef.current = true;
			} else {
				setBannerError(res.error ?? "发送失败。");
			}
		} finally {
			setSending(false);
			composerRef.current?.focus();
		}
	};

	const handleRevealArtifact = useCallback(async (art: ArtifactRef) => {
		const target = art.fullPath ?? art.path;
		const res = await window.miniBuddy.revealArtifactInFolder(target, {
			rootLabel: art.rootLabel,
			rootPath: art.rootPath,
		});
		if (!res.ok && res.error) {
			setBannerError(res.error);
		}
	}, []);

	const handleContinueFromLibrary = useCallback(
		async (art: ArtifactRef & { ownerSessionId?: string }) => {
			if (art.ownerSessionId && art.ownerSessionId !== snapshot?.activeSessionId) {
				await window.miniBuddy.selectConversation(art.ownerSessionId);
			}
			const targetSid = art.ownerSessionId ?? snapshot?.activeSessionId;
			if (targetSid) {
				setQuotesBySession((prev) => ({
					...prev,
					[targetSid]: {
						kind: "artifact",
						label:
							art.displayRoot || art.rootLabel ? `${art.displayRoot ?? art.rootLabel}/${art.label}` : art.label,
						snippet: `目标文件：${art.path}`,
						workerSessionId: art.workerSessionId,
						targetPath: art.path,
						rootLabel: art.rootLabel,
						rootPath: art.rootPath,
						fullPath: art.fullPath,
					},
				}));
			}
			setRoute("chat");
			window.requestAnimationFrame(() => composerRef.current?.focus());
		},
		[snapshot?.activeSessionId],
	);

	const handleSaveConfig = useCallback(
		async (patch: Partial<DesktopConfig>, restartConfirm?: RestartConfirmToken): Promise<ActionResult> => {
			const res = await window.miniBuddy.saveConfig(patch, restartConfirm);
			if (res.snapshot) setSnapshot(res.snapshot);
			return {
				ok: res.ok,
				error: res.error,
				needsRestartConfirm: res.needsRestartConfirm,
				impact: res.impact,
			};
		},
		[],
	);

	const handleSetTheme = useCallback(async (nextTheme: ThemeMode) => {
		const res = await window.miniBuddy.setTheme(nextTheme);
		if (res.ok) {
			setSnapshot((prev) => (prev ? { ...prev, config: { ...prev.config, theme: nextTheme } } : prev));
		}
	}, []);

	const handleJumpPending = useCallback(() => {
		if (!snapshot) return;
		const first = snapshot.chat.find((c) => c.kind === "decision");
		if (first && first.kind === "decision") {
			setRoute("chat");
			setSelectedWorkerId(null);
			scrollTargetRef.current?.(first.sessionId, first.askId);
		}
	}, [snapshot]);

	if (!snapshot) {
		return (
			<div className="mb-boot-screen">
				<span>正在加载 Mini Buddy…</span>
			</div>
		);
	}

	const totalPendingCount =
		snapshot.conversations.reduce((acc, c) => acc + c.pendingCount, 0) || snapshot.pendingDecisionCount;
	const hasRunningTask =
		snapshot.secretary.status === "running" ||
		snapshot.workers.some((w) => w.status === "running" || w.status === "queued");
	const activeWorkCount = snapshot.conversations.filter((c) => c.status !== "idle").length + totalPendingCount;

	return (
		<div className="mb-app-shell">
			<NavRail
				route={route}
				totalPendingCount={totalPendingCount}
				hasRunningTask={hasRunningTask}
				onNavigate={(next) => setRoute(next)}
			/>

			<main className="mb-main-col">
				<TitleBar
					floating={route !== "chat"}
					snapshot={snapshot}
					maximized={maximized}
					onNewChat={() => void handleNewConversation()}
					onOpenSearch={(mode) => setSearchModal({ open: true, mode })}
					onSelectConversation={(sid) => void handleSelectConversation(sid)}
					onOpenWorker={(wid) => {
						setRoute("chat");
						setSelectedWorkerId(wid);
					}}
					onJumpPending={handleJumpPending}
				/>

				<div className="mb-route-stage">
					{route === "chat" && (
						<div className="mb-chat-shell">
							<ChatView
								snapshot={snapshot}
								streaming={streaming}
								draft={draftsBySession[activeSessionId] ?? ""}
								onDraftChange={setDraft}
								quote={quotesBySession[activeSessionId] ?? null}
								onSetQuote={setQuote}
								attachments={attachmentsBySession[activeSessionId] ?? []}
								onAddAttachments={handleAddAttachments}
								onRemoveAttachment={handleRemoveAttachment}
								approvalNotes={approvalNotesByKey}
								onApprovalNoteChange={(k, v) => setApprovalNotesByKey((prev) => ({ ...prev, [k]: v }))}
								sending={sending}
								recoveryBusy={recoveryBusy}
								bannerError={bannerError}
								onDismissError={() => setBannerError(undefined)}
								onSend={handleSend}
								onStopSecretary={async (sid, rid) => {
									const res = await window.miniBuddy.stopRun(sid, rid);
									if (!res.ok && res.error) setBannerError(res.error);
								}}
								onResumeBlocked={async (sid, rid) => {
									if (recoveryBusy) return;
									setRecoveryBusy(true);
									setBannerError(undefined);
									try {
										const res = await window.miniBuddy.resumeInterruptedRun(sid, rid);
										if (!res.ok && res.error) setBannerError(res.error);
									} finally {
										setRecoveryBusy(false);
									}
								}}
								onSkipBlocked={async (sid, rid) => {
									if (recoveryBusy) return;
									setRecoveryBusy(true);
									setBannerError(undefined);
									try {
										const res = await window.miniBuddy.skipInterruptedRun(sid, rid);
										if (!res.ok && res.error) setBannerError(res.error);
									} finally {
										setRecoveryBusy(false);
									}
								}}
								onAnswer={async (sid, askId, text) => {
									setBannerError(undefined);
									const res = await window.miniBuddy.answerQuestion(sid, askId, text);
									if (!res.ok) setBannerError(res.error ?? "提交回答失败。");
								}}
								onDecide={async (sid, askId, approved, note) => {
									setBannerError(undefined);
									const res = await window.miniBuddy.decideApproval(sid, askId, approved, note);
									if (res.ok) {
										const key = `${snapshot.activeSessionId}:${sid}:${askId}`;
										setApprovalNotesByKey((prev) => {
											if (!(key in prev)) return prev;
											const next = { ...prev };
											delete next[key];
											return next;
										});
										return { ok: true };
									} else {
										setBannerError(res.error ?? "审批提交失败。");
										return { ok: false, error: res.error ?? "审批提交失败。" };
									}
								}}
								onOpenWorker={(wid) => setSelectedWorkerId(wid)}
								onPreviewArtifact={(art) => setPreviewArtifact(art)}
								onRevealArtifact={(art) => void handleRevealArtifact(art)}
								onOpenSettings={(p) => openSettings(p ?? "model")}
								onLoadOlderChat={async () => {
									const res = await window.miniBuddy.loadOlderChat();
									if (!res.ok && res.error) setBannerError(res.error);
								}}
								scrollRef={scrollRef}
								composerRef={composerRef}
								stickToBottomRef={stickToBottomRef}
								onAttachError={(msg) => setBannerError(msg)}
								onNavigateToScrollTargetRef={scrollTargetRef}
							/>

							{selectedWorkerId && workerDetail && (
								<TaskDrawer
									detail={workerDetail}
									onClose={() => {
										setSelectedWorkerId(null);
										setWorkerDetail(null);
									}}
									onStopRun={async (sid, rid) => {
										const res = await window.miniBuddy.stopRun(sid, rid);
										if (!res.ok && res.error) setBannerError(res.error);
									}}
									onJumpToDecision={(sid, askId) => {
										setSelectedWorkerId(null);
										scrollTargetRef.current?.(sid, askId);
									}}
									onPreviewArtifact={(art) => setPreviewArtifact(art)}
									onRevealArtifact={(art) => void handleRevealArtifact(art)}
									onFollowUp={async (wid, text, mode, runId) => {
										const res = await window.miniBuddy.sendWorkerFollowUp(wid, text, mode, runId);
										if (!res.ok) {
											setBannerError(res.error ?? "发送修改要求失败。");
											return false;
										}
										await refreshWorkerDetail(wid);
										return true;
									}}
								/>
							)}
						</div>
					)}

					{route === "schedules" && (
						<SchedulesView
							activeSessionId={snapshot.activeSessionId}
							conversations={snapshot.conversations}
							configured={snapshot.configured}
							onJumpToSession={(sid) => void handleSelectConversation(sid)}
							onOpenSettings={() => openSettings("model")}
						/>
					)}

					{route === "library" && (
						<LibraryView
							configured={snapshot.configured}
							onPreview={(art) => setPreviewArtifact(art)}
							onReveal={(art) => void handleRevealArtifact(art)}
							onContinueEdit={(art) => void handleContinueFromLibrary(art)}
							onOpenSettings={() => openSettings("model")}
						/>
					)}

					{route === "settings" && (
						<SettingsView
							config={snapshot.config}
							initialPage={settingsPage}
							uiScale={uiScale}
							activeWorkCount={activeWorkCount}
							onUiScaleChange={setUiScale}
							onSaveConfig={handleSaveConfig}
							onSetTheme={handleSetTheme}
						/>
					)}
				</div>
			</main>

			{searchModal.open && (
				<SearchHistoryModal
					initialMode={searchModal.mode}
					conversations={snapshot.conversations}
					activeSessionId={snapshot.activeSessionId}
					configured={snapshot.configured}
					onClose={() => setSearchModal((prev) => ({ ...prev, open: false }))}
					onSelectConversation={(sid) => void handleSelectConversation(sid)}
					onNewConversation={() => void handleNewConversation()}
				/>
			)}

			{previewArtifact && (
				<ArtifactPreviewModal
					artifact={previewArtifact}
					onClose={() => setPreviewArtifact(null)}
					onReveal={(art) => void handleRevealArtifact(art)}
					onContinueEdit={(art) => void handleContinueFromLibrary(art)}
				/>
			)}
		</div>
	);
}
