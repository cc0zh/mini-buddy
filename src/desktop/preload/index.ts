import { contextBridge, ipcRenderer } from "electron";
import type { DesktopConfig, DesktopPushEvent, MiniBuddyDesktopApi, ThemeMode } from "../shared/contracts.ts";

const api: MiniBuddyDesktopApi = {
	getSnapshot: () => ipcRenderer.invoke("mb:getSnapshot"),
	saveConfig: (input: Partial<DesktopConfig>) => ipcRenderer.invoke("mb:saveConfig", input),
	pickDirectory: (kind: "read" | "write") => ipcRenderer.invoke("mb:pickDirectory", kind),
	sendMessage: (text: string) => ipcRenderer.invoke("mb:sendMessage", text),
	stopRun: (sessionId: string, runId: string) => ipcRenderer.invoke("mb:stopRun", sessionId, runId),
	answerQuestion: (sessionId: string, askId: string, text: string) =>
		ipcRenderer.invoke("mb:answerQuestion", sessionId, askId, text),
	decideApproval: (sessionId: string, askId: string, approved: boolean, note?: string) =>
		ipcRenderer.invoke("mb:decideApproval", sessionId, askId, approved, note),
	sendWorkerFollowUp: (workerSessionId: string, text: string, mode?: "next_run" | "steer", runId?: string) =>
		ipcRenderer.invoke("mb:sendWorkerFollowUp", workerSessionId, text, mode, runId),
	getWorkerDetail: (workerSessionId: string) => ipcRenderer.invoke("mb:getWorkerDetail", workerSessionId),
	previewArtifact: (targetPath: string, diffText?: string) =>
		ipcRenderer.invoke("mb:previewArtifact", targetPath, diffText),
	setTheme: (theme: ThemeMode) => ipcRenderer.invoke("mb:setTheme", theme),
	createConversation: () => ipcRenderer.invoke("mb:createConversation"),
	selectConversation: (sessionId: string) => ipcRenderer.invoke("mb:selectConversation", sessionId),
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
