import { useSyncExternalStore } from "react";

export interface StreamPayload {
	runId: string;
	text: string;
}

const streamBySession = new Map<string, StreamPayload>();
const listeners = new Set<() => void>();

function notify(): void {
	for (const listener of listeners) {
		listener();
	}
}

export function subscribeStreaming(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getStreamForSession(sessionId: string): StreamPayload | null {
	return streamBySession.get(sessionId) ?? null;
}

export function setStreamForSession(sessionId: string, value: StreamPayload | null): void {
	const prev = streamBySession.get(sessionId);
	if (value === null) {
		if (!prev) return;
		streamBySession.delete(sessionId);
		notify();
		return;
	}
	if (prev && prev.runId === value.runId && prev.text === value.text) return;
	streamBySession.set(sessionId, value);
	notify();
}

export function clearStreamForRun(sessionId: string, runId: string): void {
	const prev = streamBySession.get(sessionId);
	if (!prev || prev.runId !== runId) return;
	streamBySession.delete(sessionId);
	notify();
}

export function syncStreamFromSnapshot(
	sessionId: string,
	streaming: StreamPayload | undefined,
	activeRunId: string | undefined,
): void {
	if (streaming) {
		setStreamForSession(sessionId, streaming);
		return;
	}
	const prev = streamBySession.get(sessionId);
	if (prev && prev.runId !== activeRunId) {
		streamBySession.delete(sessionId);
		notify();
	}
}

export function resetStreamingStore(): void {
	if (streamBySession.size === 0) return;
	streamBySession.clear();
	notify();
}

export function useSessionStreaming(sessionId: string): StreamPayload | null {
	return useSyncExternalStore(
		subscribeStreaming,
		() => streamBySession.get(sessionId) ?? null,
		() => null,
	);
}

export function useIsSessionStreaming(sessionId: string): boolean {
	return useSyncExternalStore(
		subscribeStreaming,
		() => streamBySession.has(sessionId),
		() => false,
	);
}
