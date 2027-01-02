import { contextBridge, ipcRenderer } from "electron";
import type {
	ApprovalMode,
	ComposerGhostCompleteRequest,
	DesktopPushEvent,
	EmbeddedBrowserBounds,
	MiniBuddyDesktopApi,
	ModelConnectionTestInput,
	RestartConfirmToken,
	SaveDesktopConfigInput,
	ScheduleFormInput,
	ThemeMode,
} from "../shared/contracts.ts";

const api: MiniBuddyDesktopApi = {
	getSnapshot: () => ipcRenderer.invoke("mb:getSnapshot"),
	loadOlderChat: () => ipcRenderer.invoke("mb:loadOlderChat"),
	getHostRestartImpact: () => ipcRenderer.invoke("mb:getHostRestartImpact"),
	saveConfig: (input: SaveDesktopConfigInput, restartConfirm?: RestartConfirmToken) =>
		ipcRenderer.invoke("mb:saveConfig", input, restartConfirm),
	testModelConnection: (input: ModelConnectionTestInput) => ipcRenderer.invoke("mb:testModelConnection", input),
	pickDirectory: (kind: "read" | "write") => ipcRenderer.invoke("mb:pickDirectory", kind),
	sendMessage: (text: string, targetSessionId?: string) => ipcRenderer.invoke("mb:sendMessage", text, targetSessionId),
	stopRun: (sessionId: string, runId: string) => ipcRenderer.invoke("mb:stopRun", sessionId, runId),
	resumeInterruptedRun: (sessionId: string, runId: string) =>
		ipcRenderer.invoke("mb:resumeInterruptedRun", sessionId, runId),
	skipInterruptedRun: (sessionId: string, runId: string) =>
		ipcRenderer.invoke("mb:skipInterruptedRun", sessionId, runId),
	answerQuestion: (sessionId: string, askId: string, text: string) =>
		ipcRenderer.invoke("mb:answerQuestion", sessionId, askId, text),
	decideApproval: (sessionId: string, askId: string, approved: boolean, note?: string, allowForSession?: boolean) =>
		ipcRenderer.invoke("mb:decideApproval", sessionId, askId, approved, note, allowForSession),
	sendWorkerFollowUp: (workerSessionId: string, text: string, mode?: "next_run" | "steer", runId?: string) =>
		ipcRenderer.invoke("mb:sendWorkerFollowUp", workerSessionId, text, mode, runId),
	getWorkerDetail: (workerSessionId: string) => ipcRenderer.invoke("mb:getWorkerDetail", workerSessionId),
	previewArtifact: (targetPath: string, diffText?: string, rootHint?: { rootLabel?: string; rootPath?: string }) =>
		ipcRenderer.invoke("mb:previewArtifact", targetPath, diffText, rootHint),
	revealArtifactInFolder: (targetPath: string, rootHint?: { rootLabel?: string; rootPath?: string }) =>
		ipcRenderer.invoke("mb:revealArtifactInFolder", targetPath, rootHint),
	listLibraryArtifacts: (query?: string) => ipcRenderer.invoke("mb:listLibraryArtifacts", query),
	listWorkspacePaths: (limit?: number) => ipcRenderer.invoke("mb:listWorkspacePaths", limit),
	completeComposerGhostText: (req: ComposerGhostCompleteRequest) =>
		ipcRenderer.invoke("mb:completeComposerGhostText", req),
	cancelComposerGhostText: (requestId?: string) => ipcRenderer.invoke("mb:cancelComposerGhostText", requestId),
	searchMessages: (query: string, opts?: { sessionId?: string; limit?: number }) =>
		ipcRenderer.invoke("mb:searchMessages", query, opts),
	pickReferenceFiles: () => ipcRenderer.invoke("mb:pickReferenceFiles"),
	windowControl: (action: "minimize" | "maximize" | "close" | "isMaximized") =>
		ipcRenderer.invoke("mb:windowControl", action),
	setTheme: (theme: ThemeMode) => ipcRenderer.invoke("mb:setTheme", theme),
	createConversation: (excludeSessionIds?: string[]) => ipcRenderer.invoke("mb:createConversation", excludeSessionIds),
	selectConversation: (sessionId: string) => ipcRenderer.invoke("mb:selectConversation", sessionId),
	renameConversation: (sessionId: string, title: string) =>
		ipcRenderer.invoke("mb:renameConversation", sessionId, title),
	deleteConversation: (sessionId: string) => ipcRenderer.invoke("mb:deleteConversation", sessionId),
	revertCheckpoint: (checkpointId?: string, force?: boolean) =>
		ipcRenderer.invoke("mb:revertCheckpoint", checkpointId, force),
	setApprovalMode: (mode: ApprovalMode) => ipcRenderer.invoke("mb:setApprovalMode", mode),
	compactSession: (sessionId?: string) => ipcRenderer.invoke("mb:compactSession", sessionId),
	listSchedules: () => ipcRenderer.invoke("mb:listSchedules"),
	createSchedule: (form: ScheduleFormInput, ownerSessionId?: string) =>
		ipcRenderer.invoke("mb:createSchedule", form, ownerSessionId),
	updateSchedule: (
		ownerSessionId: string,
		scheduleId: string,
		expectedRevision: number,
		patch: Partial<ScheduleFormInput> & { enabled?: boolean },
	) => ipcRenderer.invoke("mb:updateSchedule", ownerSessionId, scheduleId, expectedRevision, patch),
	cancelSchedule: (ownerSessionId: string, scheduleId: string) =>
		ipcRenderer.invoke("mb:cancelSchedule", ownerSessionId, scheduleId),
	listMemories: (query?: string) => ipcRenderer.invoke("mb:listMemories", query),
	deleteMemory: (key: string) => ipcRenderer.invoke("mb:deleteMemory", key),
	setMemoryEnabled: (enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ipcRenderer.invoke("mb:setMemoryEnabled", enabled, restartConfirm),
	setShellEnabled: (enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ipcRenderer.invoke("mb:setShellEnabled", enabled, restartConfirm),
	setCodeExecutionEnabled: (enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ipcRenderer.invoke("mb:setCodeExecutionEnabled", enabled, restartConfirm),
	setBrowserEnabled: (enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ipcRenderer.invoke("mb:setBrowserEnabled", enabled, restartConfirm),
	browserGetState: () => ipcRenderer.invoke("mb:browserGetState"),
	browserNavigate: (url: string) => ipcRenderer.invoke("mb:browserNavigate", url),
	browserGoBack: () => ipcRenderer.invoke("mb:browserGoBack"),
	browserGoForward: () => ipcRenderer.invoke("mb:browserGoForward"),
	browserReload: () => ipcRenderer.invoke("mb:browserReload"),
	browserOpenExternal: () => ipcRenderer.invoke("mb:browserOpenExternal"),
	openExternalUrl: (url: string) => ipcRenderer.invoke("mb:openExternalUrl", url),
	browserSetBounds: (bounds: EmbeddedBrowserBounds) => ipcRenderer.invoke("mb:browserSetBounds", bounds),
	browserClose: () => ipcRenderer.invoke("mb:browserClose"),
	setFileWatcherEnabled: (enabled: boolean) => ipcRenderer.invoke("mb:setFileWatcherEnabled", enabled),
	clearWorkspaceChanges: () => ipcRenderer.invoke("mb:clearWorkspaceChanges"),
	getCapabilities: () => ipcRenderer.invoke("mb:getCapabilities"),
	setMcpServerEnabled: (serverId: string, enabled: boolean, restartConfirm?: RestartConfirmToken) =>
		ipcRenderer.invoke("mb:setMcpServerEnabled", serverId, enabled, restartConfirm),
	restartMcpServer: (serverId: string) => ipcRenderer.invoke("mb:restartMcpServer", serverId),
	getTrayStatus: () => ipcRenderer.invoke("mb:getTrayStatus"),
	testTelegramConnection: (tokenEnv?: string) => ipcRenderer.invoke("mb:testTelegramConnection", tokenEnv),
	quitApp: () => ipcRenderer.invoke("mb:quitApp"),
	subscribe: (listener: (event: DesktopPushEvent) => void) => {
		const wrapped = (_event: unknown, payload: DesktopPushEvent) => {
			listener(payload);
		};
		ipcRenderer.on("mb:event", wrapped);
		return () => {
			ipcRenderer.removeListener("mb:event", wrapped);
		};
	},
};

contextBridge.exposeInMainWorld("miniBuddy", api);
