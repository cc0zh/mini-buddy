import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildHostModelBundle, openSecretaryHost, type SecretaryHostHandle } from "../../host/secretary-host.ts";
import {
	readRegularFileForHashOrPatch,
	resolveAllowedRoots,
	resolveAndAuthorizePath,
} from "../../tools/path-security.ts";
import type {
	ActionResult,
	ArtifactPreviewResult,
	DesktopConfig,
	DesktopPushEvent,
	DesktopSnapshot,
	NotificationChatItem,
	ThemeMode,
	WorkerDetailView,
} from "../shared/contracts.ts";
import {
	loadDesktopConfig,
	normalizeDesktopConfig,
	saveDesktopConfig,
	toConfigView,
	validateDesktopConfigForConnection,
} from "./config.ts";
import { parseUnifiedDiffLines } from "./diff.ts";
import { buildDesktopSnapshot, buildWorkerDetail } from "./projection.ts";

const DEFAULT_SECRETARY_SESSION_ID = "secretary-main";
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_PREVIEW_CHARS = 32_000;
const SNAPSHOT_PUSH_COALESCE_MS = 40;

export interface DesktopControllerOptions {
	userDataDir: string;
	dbPath?: string;
	sessionId?: string;
	onPush: (event: DesktopPushEvent) => void;
}

export class DesktopController {
	private readonly userDataDir: string;
	private readonly dbPath: string;
	private activeSessionId: string;
	private readonly onPush: (event: DesktopPushEvent) => void;

	private config: DesktopConfig;
	private host?: SecretaryHostHandle;
	private unsubEvents?: () => void;
	private unsubStream?: () => void;
	private lastError?: string;
	private notificationsBySession = new Map<string, NotificationChatItem[]>();
	private streamingState?: { runId: string; text: string };
	private pushTimer?: NodeJS.Timeout;
	private disposed = false;

	constructor(opts: DesktopControllerOptions) {
		this.userDataDir = path.resolve(opts.userDataDir);
		this.dbPath = opts.dbPath ? path.resolve(opts.dbPath) : path.join(this.userDataDir, "mini-buddy.sqlite");
		this.onPush = opts.onPush;
		this.config = loadDesktopConfig(this.userDataDir);
		this.activeSessionId = opts.sessionId ?? this.config.lastSessionId ?? DEFAULT_SECRETARY_SESSION_ID;
	}

	async init(): Promise<void> {
		const err = validateDesktopConfigForConnection(this.config);
		if (err) {
			this.lastError = undefined;
			return;
		}
		await this.restartHost();
	}

	private async teardownHost(): Promise<void> {
		if (this.pushTimer) {
			clearTimeout(this.pushTimer);
			this.pushTimer = undefined;
		}
		this.unsubEvents?.();
		this.unsubEvents = undefined;
		this.unsubStream?.();
		this.unsubStream = undefined;
		this.streamingState = undefined;
		const old = this.host;
		this.host = undefined;
		if (old) {
			await old.close();
		}
	}

	private async restartHost(): Promise<ActionResult> {
		await this.teardownHost();
		const validationError = validateDesktopConfigForConnection(this.config);
		if (validationError) {
			this.lastError = validationError;
			this.pushSnapshotNow();
			return { ok: false, error: validationError };
		}
		try {
			const modelBundle = await buildHostModelBundle({
				baseUrl: this.config.baseUrl,
				modelId: this.config.modelId,
				api: this.config.api,
				apiKeyEnv: this.config.apiKeyEnv,
				noApiKey: this.config.authMode === "keyless",
			});
			const handle = await openSecretaryHost({
				dbPath: this.dbPath,
				sessionId: this.activeSessionId,
				modelBundle,
				allowDirs: this.config.readDirs,
				allowWriteDirs: this.config.writeDirs,
				startScheduler: true,
				onNotify: (event) => {
					const sev =
						event.severity === "error"
							? "error"
							: event.severity === "report" || event.action === "run"
								? "report"
								: "reminder";
					const safeName = handle.runtime.getRedactor().text(event.name, 120);
					const safeMsg = handle.runtime.getRedactor().text(event.message, 2_000);
					const bucket = this.notificationsBySession.get(event.ownerSessionId) ?? [];
					bucket.push({
						kind: "notification",
						id: `note_${event.runRecordId}`,
						severity: sev,
						title: `${safeName} · ${event.scheduledForLocal}`,
						text: safeMsg,
						createdAt: Date.now(),
					});
					this.notificationsBySession.set(event.ownerSessionId, bucket.slice(-50));
					this.scheduleSnapshotPush();
					return true;
				},
			});
			// Bind all other persisted secretary sessions so switching conversations never duplicates Runtime or loses pending work.
			for (const sec of handle.runtime.listSessions({ role: "secretary" })) {
				if (sec.parentSessionId !== undefined || sec.id === handle.secretary.id) continue;
				handle.coordinator.ensureSecretarySession({ id: sec.id });
			}
			this.host = handle;
			this.activeSessionId = handle.secretary.id;
			this.lastError = undefined;
			this.unsubEvents = handle.runtime.subscribe(() => {
				this.scheduleSnapshotPush();
			});
			this.unsubStream = handle.runtime.subscribeStream((ev) => {
				if (ev.sessionId !== this.activeSessionId) return;
				if (ev.phase === "clear") {
					if (this.streamingState?.runId === ev.runId) {
						this.streamingState = undefined;
					}
				} else {
					this.streamingState = { runId: ev.runId, text: ev.text };
				}
				this.onPush({
					type: "stream",
					sessionId: ev.sessionId,
					runId: ev.runId,
					phase: ev.phase,
					text: ev.text,
				});
			});
			this.pushSnapshotNow();
			return { ok: true };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.lastError = msg;
			this.pushSnapshotNow();
			return { ok: false, error: msg };
		}
	}

	private scheduleSnapshotPush(): void {
		if (this.disposed || this.pushTimer) return;
		this.pushTimer = setTimeout(() => {
			this.pushTimer = undefined;
			this.pushSnapshotNow();
		}, SNAPSHOT_PUSH_COALESCE_MS);
	}

	private pushSnapshotNow(): void {
		if (this.disposed) return;
		this.onPush({ type: "snapshot", snapshot: this.getSnapshot() });
	}

	getTheme(): ThemeMode {
		return this.config.theme;
	}

	getSnapshot(): DesktopSnapshot {
		const configView = toConfigView(this.config, this.dbPath, this.lastError);
		const notes = this.notificationsBySession.get(this.activeSessionId) ?? [];
		if (!this.host) {
			return {
				ready: true,
				configured: false,
				config: configView,
				activeSessionId: this.activeSessionId,
				conversations: [],
				secretary: {
					sessionId: this.activeSessionId,
					status: "idle",
					...(this.lastError ? { errorSummary: this.lastError } : {}),
				},
				pendingDecisionCount: 0,
				chat: [...notes],
				workers: [],
			};
		}
		return buildDesktopSnapshot({
			runtime: this.host.runtime,
			secretarySessionId: this.activeSessionId,
			config: configView,
			notifications: notes,
			streaming: this.streamingState,
		});
	}

	createConversation(): ActionResult & { sessionId?: string } {
		if (!this.host) return { ok: false, error: "请先完成模型连接设置。" };
		// Reuse empty current conversation instead of piling up blank rows.
		const curRuns = this.host.runtime.listRuns(this.activeSessionId);
		if (curRuns.length === 0) {
			return { ok: true, sessionId: this.activeSessionId };
		}
		const id = `sec-${randomUUID().slice(0, 8)}`;
		this.host.coordinator.ensureSecretarySession({ id });
		this.activeSessionId = id;
		this.streamingState = undefined;
		this.config = { ...this.config, lastSessionId: id };
		saveDesktopConfig(this.userDataDir, this.config);
		this.pushSnapshotNow();
		return { ok: true, sessionId: id };
	}

	selectConversation(sessionId: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const target = this.host.runtime.getSession(sessionId);
		if (!target || target.role !== "secretary" || target.parentSessionId !== undefined) {
			return { ok: false, error: "目标对话不存在。" };
		}
		this.host.coordinator.ensureSecretarySession({ id: target.id });
		this.activeSessionId = target.id;
		this.streamingState = undefined;
		this.config = { ...this.config, lastSessionId: target.id };
		saveDesktopConfig(this.userDataDir, this.config);
		this.pushSnapshotNow();
		return { ok: true };
	}

	async saveConfig(input: Partial<DesktopConfig>): Promise<ActionResult & { snapshot?: DesktopSnapshot }> {
		const next = normalizeDesktopConfig(input, this.config);
		const validationError = validateDesktopConfigForConnection(next);
		if (validationError) {
			return { ok: false, error: validationError, snapshot: this.getSnapshot() };
		}
		this.config = next;
		saveDesktopConfig(this.userDataDir, this.config);
		const res = await this.restartHost();
		return { ...res, snapshot: this.getSnapshot() };
	}

	setTheme(theme: ThemeMode): ActionResult {
		if (theme !== "system" && theme !== "light" && theme !== "dark") {
			return { ok: false, error: "Invalid theme value." };
		}
		this.config = { ...this.config, theme };
		saveDesktopConfig(this.userDataDir, this.config);
		this.pushSnapshotNow();
		return { ok: true };
	}

	sendMessage(text: string): ActionResult {
		if (!this.host) {
			return { ok: false, error: this.lastError ?? "请先完成模型服务连接设置。" };
		}
		const trimmed = text.trim();
		if (!trimmed) {
			return { ok: false, error: "请输入内容后再发送。" };
		}
		const secPending = this.host.runtime.getPendingRequests(this.activeSessionId, false);
		if (secPending.length > 0) {
			return {
				ok: false,
				error: "秘书正在等待你回答或确认上方卡片，请先处理后再发起新对话。",
			};
		}
		try {
			const res = this.host.coordinator.sendUserMessage(this.activeSessionId, trimmed);
			this.pushSnapshotNow();
			return { ok: true, runId: res.runId, status: res.status };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	private isOwnedSession(targetSessionId: string): boolean {
		if (!this.host) return false;
		const session = this.host.runtime.getSession(targetSessionId);
		if (!session) return false;
		if (session.role === "secretary" && session.parentSessionId === undefined) {
			return session.id === this.activeSessionId;
		}
		return session.role === "worker" && session.parentSessionId === this.activeSessionId;
	}

	stopRun(sessionId: string, runId: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权停止该会话。" };
		}
		const res = this.host.runtime.stopRun(sessionId, runId);
		this.pushSnapshotNow();
		return { ok: res.cancelled, ...(res.cancelled ? {} : { error: res.reason ?? "当前运行无法停止。" }) };
	}

	answerQuestion(sessionId: string, askId: string, text: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权答复该会话。" };
		}
		const trimmed = text.trim();
		if (!trimmed) return { ok: false, error: "回答内容不能为空。" };
		const pending = this.host.runtime.getPendingRequests(sessionId, false).find((p) => p.id === askId);
		if (!pending) {
			return { ok: false, error: "该问题已过期或已处理。" };
		}
		if (pending.kind !== "question") {
			return { ok: false, error: "这是操作审批请求，不能作为提问答复。" };
		}
		const res = this.host.runtime.answer(sessionId, askId, trimmed);
		this.pushSnapshotNow();
		return { ok: res.ok, ...(res.ok ? { status: res.runStatus } : { error: res.reason ?? "答复失败。" }) };
	}

	decideApproval(sessionId: string, askId: string, approved: boolean, note?: string): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		if (!this.isOwnedSession(sessionId)) {
			return { ok: false, error: "无权审批该会话。" };
		}
		const pending = this.host.runtime.getPendingRequests(sessionId, false).find((p) => p.id === askId);
		if (!pending) {
			return { ok: false, error: "该审批请求已过期或已处理。" };
		}
		if (pending.kind !== "approval") {
			return { ok: false, error: "这是普通提问，不能作为操作审批处理。" };
		}
		const safeNote = note?.trim() ? note.trim().slice(0, 500) : undefined;
		const res = this.host.runtime.decideApproval(sessionId, askId, { approved, note: safeNote });
		this.pushSnapshotNow();
		return { ok: res.ok, ...(res.ok ? { status: res.runStatus } : { error: res.reason ?? "审批提交失败。" }) };
	}

	sendWorkerFollowUp(
		workerSessionId: string,
		text: string,
		mode: "next_run" | "steer" = "next_run",
		runId?: string,
	): ActionResult {
		if (!this.host) return { ok: false, error: "尚未连接运行时。" };
		const session = this.host.runtime.getSession(workerSessionId);
		if (!session || session.role !== "worker" || session.parentSessionId !== this.activeSessionId) {
			return { ok: false, error: "目标任务不存在或不属于当前对话。" };
		}
		const trimmed = text.trim();
		if (!trimmed) return { ok: false, error: "请输入修改要求后再发送。" };
		if (mode === "steer") {
			if (!runId) return { ok: false, error: "运行中插话需要指定目标 runId。" };
			const res = this.host.runtime.steer(workerSessionId, trimmed, runId);
			this.pushSnapshotNow();
			return {
				ok: res.accepted,
				...(res.accepted ? { runId: res.runId } : { error: res.reason ?? "插话未被受理。" }),
			};
		}
		const res = this.host.runtime.submit(workerSessionId, trimmed, { inputKind: "user" });
		this.pushSnapshotNow();
		return { ok: true, runId: res.runId, status: res.status };
	}

	getWorkerDetail(workerSessionId: string): WorkerDetailView | null {
		if (!this.host) return null;
		return buildWorkerDetail(this.host.runtime, this.activeSessionId, workerSessionId);
	}

	async previewArtifact(targetPath: string, diffText?: string): Promise<ArtifactPreviewResult> {
		if (diffText && diffText.trim().length > 0) {
			const safeDiff = this.host
				? this.host.runtime.getRedactor().text(diffText, MAX_PREVIEW_CHARS)
				: diffText.slice(0, MAX_PREVIEW_CHARS);
			return {
				ok: true,
				path: targetPath,
				displayPath: targetPath,
				rootLabel: "变更对比",
				contentKind: "diff",
				content: safeDiff,
				diffLines: parseUnifiedDiffLines(safeDiff),
				bytes: Buffer.byteLength(safeDiff, "utf8"),
				truncated: diffText.length > MAX_PREVIEW_CHARS,
			};
		}

		const rawRoots = [...this.config.writeDirs, ...this.config.readDirs];
		let allowedRoots: string[];
		try {
			allowedRoots = resolveAllowedRoots(rawRoots);
		} catch {
			return { ok: false, error: "授权目录不可用，请检查设置。" };
		}
		if (allowedRoots.length === 0) {
			return { ok: false, error: "尚未授权任何工作目录，无法预览文件。" };
		}
		const auth = await resolveAndAuthorizePath(targetPath, allowedRoots);
		if (!auth.ok) {
			return { ok: false, error: `无法预览：${auth.message}` };
		}
		try {
			const st = fs.statSync(auth.target.realPath);
			if (!st.isFile()) return { ok: false, error: "目标路径不是普通文件。" };
		} catch {
			return { ok: false, error: "文件不存在或无权读取。" };
		}
		const loaded = await readRegularFileForHashOrPatch(auth.target.realPath, MAX_PREVIEW_BYTES);
		if (!loaded.ok) {
			return { ok: false, error: loaded.message };
		}
		const rawText = loaded.raw.toString("utf8");
		const safeText = this.host
			? this.host.runtime.getRedactor().text(rawText, MAX_PREVIEW_CHARS)
			: rawText.slice(0, MAX_PREVIEW_CHARS);
		const isMarkdown = /\.(md|mdx|markdown)$/i.test(auth.target.displayPath);
		return {
			ok: true,
			path: auth.target.realPath,
			displayPath: auth.target.displayPath,
			rootLabel: path.basename(auth.target.root),
			contentKind: isMarkdown ? "markdown" : "text",
			content: safeText,
			bytes: loaded.raw.length,
			truncated: rawText.length > MAX_PREVIEW_CHARS,
		};
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.teardownHost();
	}
}
