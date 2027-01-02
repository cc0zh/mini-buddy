import fs from "node:fs";
import path from "node:path";
import { compareKey, toDisplayRelativePath } from "../tools/path-security.ts";

export const DEFAULT_WATCH_DEBOUNCE_MS = 400;
export const DEFAULT_WATCH_MAX_BATCH_SIZE = 50;
export const DEFAULT_WATCH_MAX_RECENT_EVENTS = 60;
const MAX_KNOWN_FILES = 10_000;

export const DEFAULT_IGNORED_SEGMENTS: ReadonlySet<string> = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	".next",
	".nuxt",
	".vite",
	".turbo",
	".cache",
	".parcel-cache",
	"coverage",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".venv",
	"venv",
	".idea",
	".vscode",
	"target",
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
]);

const DEFAULT_IGNORED_BASENAME_EXACT: ReadonlySet<string> = new Set([
	".ds_store",
	"thumbs.db",
	"desktop.ini",
	".netrc",
	".pgpass",
	".dockercfg",
	"authorized_keys",
	"known_hosts",
	"master.key",
	"secret_key_base",
]);

const DEFAULT_IGNORED_BASENAME_PATTERNS: readonly RegExp[] = [
	/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
	/\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
	/\.(tmp|temp|swp|swo|bak|orig|log|sqlite|sqlite-wal|sqlite-shm|db-wal|db-shm)$/i,
	/~$/,
	/^#.*#$/,
	/^\.#/,
];

export type FileWatchEventKind = "created" | "modified" | "deleted";

export interface FileWatchEvent {
	id: string;
	rootPath: string;
	rootLabel: string;
	relativePath: string;
	fullPath: string;
	kind: FileWatchEventKind;
	coalescedCount: number;
	timestamp: number;
}

export interface FileWatchBatch {
	events: FileWatchEvent[];
	timestamp: number;
}

export interface WatchedRootInput {
	path: string;
	label?: string;
}

export interface WorkspaceFileWatcherStatus {
	enabled: boolean;
	state: "disabled" | "idle" | "watching" | "error";
	watchedDirs: string[];
	error?: string;
	lastEventAt?: number;
}

export interface WorkspaceFileWatcherOptions {
	debounceMs?: number;
	maxBatchSize?: number;
	maxRecentEvents?: number;
	extraIgnoreSegments?: readonly string[];
	redactText?: (text: string, maxChars?: number) => string;
	onBatch?: (batch: FileWatchBatch) => void;
	onStatusChange?: (status: WorkspaceFileWatcherStatus) => void;
}

export function shouldIgnoreWatchPath(relativePath: string, extraIgnoreSegments?: ReadonlySet<string>): boolean {
	if (!relativePath) return true;
	const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
	if (!normalized || normalized === ".") return true;
	const segments = normalized.split("/").filter(Boolean);
	if (segments.length === 0) return true;

	for (const seg of segments) {
		const lower = seg.toLowerCase();
		if (DEFAULT_IGNORED_SEGMENTS.has(lower) || DEFAULT_IGNORED_SEGMENTS.has(seg)) {
			return true;
		}
		if (extraIgnoreSegments && (extraIgnoreSegments.has(lower) || extraIgnoreSegments.has(seg))) {
			return true;
		}
	}

	const base = segments[segments.length - 1]!;
	const baseLower = base.toLowerCase();
	if (DEFAULT_IGNORED_BASENAME_EXACT.has(baseLower)) {
		return true;
	}
	for (const pattern of DEFAULT_IGNORED_BASENAME_PATTERNS) {
		if (pattern.test(base)) {
			return true;
		}
	}
	return false;
}

interface PendingEntry {
	rootPath: string;
	rootLabel: string;
	relativePath: string;
	fullPath: string;
	kind: FileWatchEventKind;
	coalescedCount: number;
	timestamp: number;
}

interface ActiveRootWatcher {
	rootPath: string;
	rootLabel: string;
	watcher: fs.FSWatcher;
}

export class WorkspaceFileWatcher {
	private readonly debounceMs: number;
	private readonly maxBatchSize: number;
	private readonly maxRecentEvents: number;
	private readonly extraIgnoreSegments?: ReadonlySet<string>;
	private readonly redactText: (text: string, maxChars?: number) => string;
	private readonly onBatch?: (batch: FileWatchBatch) => void;
	private readonly onStatusChange?: (status: WorkspaceFileWatcherStatus) => void;

	private enabled = false;
	private activeWatchers = new Map<string, ActiveRootWatcher>();
	private knownFiles = new Set<string>();
	private pendingByKey = new Map<string, PendingEntry>();
	private recentEvents: FileWatchEvent[] = [];
	private debounceTimer?: NodeJS.Timeout;
	private eventSeq = 0;
	private lastError?: string;
	private lastEventAt?: number;
	private disposed = false;

	constructor(opts: WorkspaceFileWatcherOptions = {}) {
		this.debounceMs = Math.max(20, opts.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS);
		this.maxBatchSize = Math.max(1, opts.maxBatchSize ?? DEFAULT_WATCH_MAX_BATCH_SIZE);
		this.maxRecentEvents = Math.max(1, opts.maxRecentEvents ?? DEFAULT_WATCH_MAX_RECENT_EVENTS);
		if (opts.extraIgnoreSegments && opts.extraIgnoreSegments.length > 0) {
			this.extraIgnoreSegments = new Set(
				opts.extraIgnoreSegments.map((s) => s.trim().toLowerCase()).filter(Boolean),
			);
		}
		this.redactText = opts.redactText ?? ((t, max) => (max !== undefined ? t.slice(0, max) : t));
		this.onBatch = opts.onBatch;
		this.onStatusChange = opts.onStatusChange;
	}

	getStatus(): WorkspaceFileWatcherStatus {
		const watchedDirs = Array.from(this.activeWatchers.values()).map((w) => w.rootPath);
		if (!this.enabled) {
			return { enabled: false, state: "disabled", watchedDirs: [] };
		}
		if (this.lastError && watchedDirs.length === 0) {
			return {
				enabled: true,
				state: "error",
				watchedDirs,
				error: this.lastError,
				...(this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}),
			};
		}
		return {
			enabled: true,
			state: watchedDirs.length > 0 ? "watching" : "idle",
			watchedDirs,
			...(this.lastError ? { error: this.lastError } : {}),
			...(this.lastEventAt ? { lastEventAt: this.lastEventAt } : {}),
		};
	}

	getRecentEvents(): FileWatchEvent[] {
		return [...this.recentEvents];
	}

	clearRecentEvents(): void {
		this.recentEvents = [];
	}

	getActiveWatcherCount(): number {
		return this.activeWatchers.size;
	}

	hasPendingTimer(): boolean {
		return this.debounceTimer !== undefined;
	}

	configure(enabled: boolean, roots: readonly WatchedRootInput[]): WorkspaceFileWatcherStatus {
		if (this.disposed) return this.getStatus();
		this.enabled = enabled;
		this.lastError = undefined;
		this.stopAllWatchers();

		if (!enabled) {
			const status = this.getStatus();
			this.onStatusChange?.(status);
			return status;
		}

		const seen = new Set<string>();
		const errors: string[] = [];
		for (const item of roots) {
			const resolved = path.resolve(item.path);
			const key = compareKey(resolved);
			if (seen.has(key)) continue;
			seen.add(key);

			let realRoot = resolved;
			try {
				realRoot = fs.realpathSync(resolved);
				const st = fs.statSync(realRoot);
				if (!st.isDirectory()) continue;
			} catch {
				continue;
			}

			const rootLabel = item.label?.trim() || path.basename(realRoot) || realRoot;
			try {
				const watcher = fs.watch(realRoot, { recursive: true, persistent: false }, (eventType, filename) => {
					if (this.disposed || !this.enabled) return;
					if (!filename) return;
					const rawRel = typeof filename === "string" ? filename : String(filename);
					void this.handleRawEvent(realRoot, rootLabel, eventType, rawRel);
				});
				watcher.on("error", (err) => {
					const msg = err instanceof Error ? err.message : String(err);
					this.lastError = this.redactText(`目录监听异常（${rootLabel}）：${msg}`, 240);
					const active = this.activeWatchers.get(key);
					if (active && active.watcher === watcher) {
						try {
							watcher.close();
						} catch {
							// ignore
						}
						this.activeWatchers.delete(key);
						this.onStatusChange?.(this.getStatus());
					}
				});
				this.activeWatchers.set(key, { rootPath: realRoot, rootLabel, watcher });
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				errors.push(`${rootLabel}: ${msg}`);
			}
		}

		if (errors.length > 0) {
			this.lastError = this.redactText(errors.join("; "), 240);
		}
		const status = this.getStatus();
		this.onStatusChange?.(status);
		return status;
	}

	private async handleRawEvent(
		rootPath: string,
		rootLabel: string,
		eventType: string,
		rawFilename: string,
	): Promise<void> {
		const relNormalized = rawFilename.replace(/\\/g, "/").replace(/^\/+/, "");
		if (shouldIgnoreWatchPath(relNormalized, this.extraIgnoreSegments)) {
			return;
		}
		const fullPath = path.resolve(rootPath, rawFilename);
		const displayRel = toDisplayRelativePath(fullPath, rootPath);
		if (!displayRel || displayRel.startsWith("..") || shouldIgnoreWatchPath(displayRel, this.extraIgnoreSegments)) {
			return;
		}

		const fileKey = compareKey(fullPath);
		let kind: FileWatchEventKind;
		try {
			const st = await fs.promises.lstat(fullPath);
			if (this.disposed || !this.enabled) return;
			if (st.isDirectory() || st.isSymbolicLink()) {
				return;
			}
			const existed = this.knownFiles.has(fileKey);
			if (!existed && this.knownFiles.size >= MAX_KNOWN_FILES) {
				const oldest = this.knownFiles.values().next().value;
				if (oldest !== undefined) this.knownFiles.delete(oldest);
			}
			this.knownFiles.add(fileKey);
			kind = eventType === "rename" && !existed ? "created" : "modified";
		} catch {
			if (this.disposed || !this.enabled) return;
			this.knownFiles.delete(fileKey);
			kind = "deleted";
		}

		const now = Date.now();
		const existing = this.pendingByKey.get(fileKey);
		if (existing) {
			existing.kind = kind === "deleted" ? "deleted" : existing.kind === "created" ? "created" : kind;
			existing.coalescedCount += 1;
			existing.timestamp = now;
		} else {
			this.pendingByKey.set(fileKey, {
				rootPath,
				rootLabel,
				relativePath: this.redactText(displayRel, 260),
				fullPath,
				kind,
				coalescedCount: 1,
				timestamp: now,
			});
		}

		this.scheduleFlush();
	}

	private scheduleFlush(): void {
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = undefined;
			this.flushPending();
		}, this.debounceMs);
		this.debounceTimer.unref?.();
	}

	flushPending(): void {
		if (this.disposed || this.pendingByKey.size === 0) return;
		const entries = Array.from(this.pendingByKey.values())
			.sort((a, b) => b.timestamp - a.timestamp)
			.slice(0, this.maxBatchSize);
		this.pendingByKey.clear();

		const now = Date.now();
		const events: FileWatchEvent[] = entries.map((entry) => ({
			id: `fw_${now}_${++this.eventSeq}`,
			rootPath: entry.rootPath,
			rootLabel: entry.rootLabel,
			relativePath: entry.relativePath,
			fullPath: entry.fullPath,
			kind: entry.kind,
			coalescedCount: entry.coalescedCount,
			timestamp: entry.timestamp,
		}));

		this.lastEventAt = now;
		// Merge into bounded recent list, deduplicating consecutive updates to the same file path.
		const merged = [...events];
		const seenPaths = new Set(events.map((e) => compareKey(e.fullPath)));
		for (const old of this.recentEvents) {
			if (merged.length >= this.maxRecentEvents) break;
			if (!seenPaths.has(compareKey(old.fullPath))) {
				merged.push(old);
				seenPaths.add(compareKey(old.fullPath));
			}
		}
		this.recentEvents = merged.slice(0, this.maxRecentEvents);
		this.onBatch?.({ events, timestamp: now });
	}

	private stopAllWatchers(): void {
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		this.pendingByKey.clear();
		for (const active of this.activeWatchers.values()) {
			try {
				active.watcher.close();
			} catch {
				// ignore close errors
			}
		}
		this.activeWatchers.clear();
		this.knownFiles.clear();
	}

	close(): void {
		this.disposed = true;
		this.enabled = false;
		this.stopAllWatchers();
	}
}
