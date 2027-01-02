export {
	DEFAULT_IGNORED_SEGMENTS,
	DEFAULT_WATCH_DEBOUNCE_MS,
	DEFAULT_WATCH_MAX_BATCH_SIZE,
	DEFAULT_WATCH_MAX_RECENT_EVENTS,
	type FileWatchBatch,
	type FileWatchEvent,
	type FileWatchEventKind,
	shouldIgnoreWatchPath,
	type WatchedRootInput,
	WorkspaceFileWatcher,
	type WorkspaceFileWatcherOptions,
	type WorkspaceFileWatcherStatus,
} from "./file-watcher.ts";
