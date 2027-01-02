import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { listAuthorizedWorkspacePaths } from "../src/desktop/main/ghost-complete.ts";
import { resetDraftStore, setDraftSlotText } from "../src/desktop/renderer/app/draftStore.ts";
import {
	getStreamForSession,
	resetStreamingStore,
	setStreamForSession,
	subscribeStreaming,
} from "../src/desktop/renderer/app/streamingStore.ts";
import { sidePanelReducer } from "../src/desktop/renderer/app/useWorkbenchState.ts";
import { Composer, matchSlashCommands } from "../src/desktop/renderer/features/chat/Composer.tsx";
import { DecisionCard } from "../src/desktop/renderer/features/chat/DecisionCard.tsx";
import { ThreadView } from "../src/desktop/renderer/features/chat/ThreadView.tsx";
import { Sidebar } from "../src/desktop/renderer/features/shell/Sidebar.tsx";
import { WorkerPane } from "../src/desktop/renderer/features/side-panel/WorkerPane.tsx";
import { DiffView } from "../src/desktop/renderer/ui/DiffView.tsx";
import { SafeMarkdown } from "../src/desktop/renderer/ui/SafeMarkdown.tsx";
import { tokenizeCodeLine } from "../src/desktop/renderer/ui/syntaxHighlight.tsx";
import type {
	ConversationSummaryView,
	DesktopSnapshot,
	DiffLine,
	WorkerDetailView,
} from "../src/desktop/shared/contracts.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetStreamingStore();
	resetDraftStore();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		}
	}
});

describe("Wave 2B: Workspace indexing (git-aware + .gitignore BFS + deep traversal)", () => {
	it("uses git ls-files in a git repo, respects .gitignore, and traverses depth > 4", async () => {
		const dir = makeTempDir("mb-git-idx-");
		execFileSync("git", ["init", "-q"], { cwd: dir });
		fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.log\nsecret-dir/\n", "utf-8");
		const deepDir = path.join(dir, "a", "b", "c", "d", "e", "f");
		fs.mkdirSync(deepDir, { recursive: true });
		fs.writeFileSync(path.join(deepDir, "deep.ts"), "export const x = 1;\n", "utf-8");
		fs.writeFileSync(path.join(dir, "ignored.log"), "secret", "utf-8");
		fs.mkdirSync(path.join(dir, "secret-dir"), { recursive: true });
		fs.writeFileSync(path.join(dir, "secret-dir", "hidden.txt"), "secret", "utf-8");

		const paths = await listAuthorizedWorkspacePaths([], [dir], 1500);
		expect(paths).toContain("a/b/c/d/e/f/deep.ts");
		expect(paths).not.toContain("ignored.log");
		expect(paths).not.toContain("secret-dir/hidden.txt");
	});

	it("falls back to .gitignore-aware BFS in a non-git directory and respects depth > 4", async () => {
		const dir = makeTempDir("mb-bfs-idx-");
		fs.writeFileSync(path.join(dir, ".gitignore"), "*.tmp\ncustom-build/\n", "utf-8");
		const deepDir = path.join(dir, "src", "features", "ade", "sub", "nested", "leaf");
		fs.mkdirSync(deepDir, { recursive: true });
		fs.writeFileSync(path.join(deepDir, "index.ts"), "export {};\n", "utf-8");
		fs.writeFileSync(path.join(dir, "scratch.tmp"), "ignore me", "utf-8");
		fs.mkdirSync(path.join(dir, "custom-build"), { recursive: true });
		fs.writeFileSync(path.join(dir, "custom-build", "out.js"), "ignore me", "utf-8");

		const paths = await listAuthorizedWorkspacePaths([], [dir], 1500);
		expect(paths).toContain("src/features/ade/sub/nested/leaf/index.ts");
		expect(paths).not.toContain("scratch.tmp");
		expect(paths).not.toContain("custom-build/out.js");
	});
});

describe("Wave 2B: DesktopController concurrency, snapshotSeq, approvalMode, rename/delete", () => {
	it("produces monotonic snapshotSeq, defaults approvalMode to ask, and supports rename & delete conversation", async () => {
		const userDataDir = makeTempDir("mb-ctrl-");
		const ctrl = new DesktopController({ userDataDir, onPush: () => {} });
		try {
			await ctrl.init();
			const saveRes = await ctrl.saveConfig({
				baseUrl: "http://127.0.0.1:18080/v1",
				modelId: "mock-model",
				authMode: "keyless",
			});
			expect(saveRes.ok).toBe(true);
			const snap1 = await ctrl.getSnapshot();
			expect(snap1.config.approvalMode).toBe("ask");
			expect(snap1.snapshotSeq ?? 0).toBeGreaterThanOrEqual(1);

			// Toggle approvalMode to auto-edit
			const modeRes = await ctrl.setApprovalMode("auto-edit");
			expect(modeRes.ok).toBe(true);
			const snap2 = await ctrl.getSnapshot();
			expect(snap2.config.approvalMode).toBe("auto-edit");
			expect(snap2.snapshotSeq ?? 0).toBeGreaterThan(snap1.snapshotSeq ?? 0);

			// Create second conversation, rename it, then delete it
			const created = await ctrl.createConversation();
			expect(created.ok).toBe(true);
			const newSessionId = (await ctrl.getSnapshot()).activeSessionId;
			expect(newSessionId).toBeTruthy();

			const renamed = await ctrl.renameConversation(newSessionId, "Sprint Planning");
			expect(renamed.ok).toBe(true);
			const snap3 = await ctrl.getSnapshot();
			const found = snap3.conversations.find((c) => c.sessionId === newSessionId);
			expect(found?.title).toBe("Sprint Planning");

			const deleted = await ctrl.deleteConversation(newSessionId);
			expect(deleted.ok).toBe(true);
			const snap4 = await ctrl.getSnapshot();
			expect(snap4.conversations.some((c) => c.sessionId === newSessionId)).toBe(false);
			expect(snap4.conversations.length).toBeGreaterThanOrEqual(1);
			expect(snap4.snapshotSeq ?? 0).toBeGreaterThan(snap3.snapshotSeq ?? 0);
		} finally {
			await ctrl.dispose();
		}
	});
});

describe("Wave 2B: Streaming store isolation & sidePanelReducer restore", () => {
	it("notifies only subscribers on streaming updates and deduplicates identical payloads", () => {
		const listener = vi.fn();
		const unsub = subscribeStreaming(listener);
		expect(getStreamForSession("sec-1")).toBeNull();

		setStreamForSession("sec-1", { runId: "r-1", text: "Hello" });
		expect(getStreamForSession("sec-1")).toEqual({ runId: "r-1", text: "Hello" });
		expect(listener).toHaveBeenCalledTimes(1);

		// Identical value is a no-op
		setStreamForSession("sec-1", { runId: "r-1", text: "Hello" });
		expect(listener).toHaveBeenCalledTimes(1);

		setStreamForSession("sec-1", null);
		expect(getStreamForSession("sec-1")).toBeNull();
		expect(listener).toHaveBeenCalledTimes(2);
		unsub();
	});

	it("restores per-conversation side panel tabs via restore action", () => {
		const state1 = sidePanelReducer(
			{ tabs: [], activeTabId: null },
			{ type: "open", tab: { id: "worker:w1", kind: "worker", title: "Worker 1", workerSessionId: "w1" } },
		);
		const cleared = sidePanelReducer(state1, { type: "close_all" });
		expect(cleared.tabs).toHaveLength(0);

		const restored = sidePanelReducer(cleared, { type: "restore", state: state1 });
		expect(restored.tabs).toHaveLength(1);
		expect(restored.activeTabId).toBe("worker:w1");
	});
});

describe("Wave 2B: Sidebar dual-active fix, filter, rename, delete", () => {
	const conversations: ConversationSummaryView[] = [
		{ sessionId: "s-1", title: "Alpha Refactor", status: "idle", pendingCount: 0, updatedAt: 1000 },
		{ sessionId: "s-2", title: "Beta Docs", status: "idle", pendingCount: 0, updatedAt: 900 },
	];

	it("does not highlight conversation item when settingsOpen is true", () => {
		const htmlSettingsOpen = renderToStaticMarkup(
			<Sidebar
				mode="classic"
				explorerOpen={false}
				route="chat"
				settingsOpen={true}
				conversations={conversations}
				activeSessionId="s-1"
				onNavigate={vi.fn()}
				onSelectConversation={vi.fn()}
				onNewChat={vi.fn()}
				onOpenSettings={vi.fn()}
				onToggleMode={vi.fn()}
				onToggleExplorer={vi.fn()}
			/>,
		);
		expect(htmlSettingsOpen).not.toContain('aria-current="page"');

		const htmlChat = renderToStaticMarkup(
			<Sidebar
				mode="classic"
				explorerOpen={false}
				route="chat"
				settingsOpen={false}
				conversations={conversations}
				activeSessionId="s-1"
				onNavigate={vi.fn()}
				onSelectConversation={vi.fn()}
				onNewChat={vi.fn()}
				onRenameConversation={vi.fn()}
				onDeleteConversation={vi.fn()}
				onOpenSettings={vi.fn()}
				onToggleMode={vi.fn()}
				onToggleExplorer={vi.fn()}
			/>,
		);
		expect(htmlChat).toContain('aria-current="page"');
		expect(htmlChat).toContain('data-testid="sidebar-filter-input"');
		expect(htmlChat).toContain('data-testid="btn-rename-conv-s-1"');
		expect(htmlChat).toContain('data-testid="btn-delete-conv-s-1"');
	});
});

describe("Wave 2B: Composer, DecisionCard, and WorkerPane ADE upgrades", () => {
	it("includes /mode, /stop, and /undo in matchSlashCommands", () => {
		const ids = matchSlashCommands("/").map((c) => c.id);
		expect(ids).toContain("mode");
		expect(ids).toContain("stop");
		expect(ids).toContain("undo");
	});

	it("renders approval mode pill defaulting to Ask and empty state row for unmatched slash query", () => {
		setDraftSlotText("sec-1|main", "");
		const htmlPill = renderToStaticMarkup(
			<Composer
				activeSessionId="sec-1"
				slotKey="sec-1|main"
				configured={true}
				modelId="mock-model"
				authorizedDirCount={0}
				activeWorkerCount={0}
				pendingCount={0}
				sending={false}
				isSecRunning={false}
				quote={null}
				onSetQuote={vi.fn()}
				composerRef={createRef<HTMLTextAreaElement>()}
				approvalMode="ask"
				onSetApprovalMode={vi.fn()}
				onDraftChange={vi.fn()}
				onAttachClick={vi.fn()}
				onRemoveAttachment={vi.fn()}
				onSend={vi.fn().mockResolvedValue(undefined)}
				onStopSecretary={vi.fn().mockResolvedValue(undefined)}
				onOpenSettings={vi.fn()}
			/>,
		);
		expect(htmlPill).toContain('data-testid="btn-approval-mode"');
		expect(htmlPill).toContain("Ask");

		setDraftSlotText("sec-1|main", "/zzzznotfound");
		const htmlEmpty = renderToStaticMarkup(
			<Composer
				activeSessionId="sec-1"
				slotKey="sec-1|main"
				configured={true}
				modelId="mock-model"
				authorizedDirCount={0}
				activeWorkerCount={0}
				pendingCount={0}
				sending={false}
				isSecRunning={false}
				quote={null}
				onSetQuote={vi.fn()}
				composerRef={createRef<HTMLTextAreaElement>()}
				onDraftChange={vi.fn()}
				onAttachClick={vi.fn()}
				onRemoveAttachment={vi.fn()}
				onSend={vi.fn().mockResolvedValue(undefined)}
				onStopSecretary={vi.fn().mockResolvedValue(undefined)}
				onOpenSettings={vi.fn()}
			/>,
		);
		expect(htmlEmpty).toContain('data-testid="composer-slash-menu"');
		expect(htmlEmpty).toContain('data-testid="composer-menu-empty"');
	});

	it("DecisionCard renders session-scoped approval button alongside approve/deny", () => {
		const html = renderToStaticMarkup(
			<DecisionCard
				card={{
					kind: "decision",
					id: "d-1",
					askId: "ask-42",
					ownerKind: "worker",
					sessionId: "w-1",
					workerTitle: "Builder",
					runId: "r-1",
					decisionKind: "approval",
					toolName: "file_patch",
					prompt: "Patch src/app.ts",
					targetPath: "src/app.ts",
					createdAt: Date.now(),
				}}
				noteValue=""
				onNoteChange={vi.fn()}
				onAnswer={vi.fn()}
				onDecide={vi.fn().mockResolvedValue({ ok: true })}
			/>,
		);
		expect(html).toContain('data-testid="btn-approve-session-ask-42"');
		expect(html).toContain("允许本会话");
		expect(html).toContain("允许本次");
		expect(html).toContain("拒绝");
	});

	it("WorkerPane renders checkpoint undo button when tool step has checkpointId", () => {
		const detail: WorkerDetailView = {
			sessionId: "w-1",
			title: "Refactor Worker",
			status: "running",
			runs: [
				{
					runId: "r-1",
					status: "completed",
					promptPreview: "Patch app.ts",
					turnsUsed: 1,
					toolCallsUsed: 1,
					createdAt: Date.now(),
				},
			],
			tools: [
				{
					toolCallId: "tc-1",
					runId: "r-1",
					toolName: "file_patch",
					status: "completed",
					isError: false,
					durationMs: 120,
					checkpointId: "cp-99",
					inputSummary: '{"path":"src/app.ts"}',
					outputSnippet: "patched src/app.ts",
				},
			],
			artifacts: [],
			pendingDecisions: [],
			resolvedDecisions: [],
		};
		const html = renderToStaticMarkup(
			<WorkerPane
				detail={detail}
				followText=""
				onFollowTextChange={vi.fn()}
				onStopRun={vi.fn()}
				onJumpToDecision={vi.fn()}
				onPreviewArtifact={vi.fn()}
				onRevealArtifact={vi.fn()}
				onFollowUp={vi.fn(async () => true)}
				onRevertCheckpoint={vi.fn(async () => ({ ok: true }))}
				defaultShowSteps={true}
			/>,
		);
		expect(html).toContain('data-testid="btn-revert-checkpoint-cp-99"');
		expect(html).toContain("撤销此修改");
	});
});

describe("Wave 2B: DiffView, SafeMarkdown, Syntax Highlighting, and Recovery Banner", () => {
	const sampleLines: DiffLine[] = [
		{ type: "meta", text: "--- a/src/demo.ts" },
		{ type: "meta", text: "+++ b/src/demo.ts" },
		{ type: "hunk", text: "@@ -1,2 +1,2 @@" },
		{ type: "del", oldLine: 1, text: 'const greeting = "hello world";' },
		{ type: "add", newLine: 1, text: 'const greeting = "hello world with a very long line that should never clip";' },
	];

	it("DiffView defaults wrap OFF in Unified (with min-w-full w-max) and ON in Split (without clipping)", () => {
		const unifiedHtml = renderToStaticMarkup(<DiffView lines={sampleLines} defaultExpanded />);
		expect(unifiedHtml).toContain('data-diff-mode="unified"');
		expect(unifiedHtml).toContain('data-diff-wrap="false"');
		expect(unifiedHtml).toContain('data-testid="diff-btn-wrap"');
		expect(unifiedHtml).toContain("min-w-full w-max");
		expect(unifiedHtml).toContain('data-syn="keyword"');
		expect(unifiedHtml).toContain('data-syn="string"');

		const splitHtml = renderToStaticMarkup(<DiffView lines={sampleLines} defaultExpanded defaultViewMode="split" />);
		expect(splitHtml).toContain('data-diff-mode="split"');
		expect(splitHtml).toContain('data-diff-wrap="true"');
		expect(splitHtml).not.toContain("text-ellipsis");
		expect(splitHtml).not.toContain("overflow-x-hidden");
	});

	it("SafeMarkdown defers Mermaid rendering while streaming and wraps table cells", () => {
		const md =
			"```mermaid\ngraph TD\n  A --> B\n```\n\n| Col | Desc |\n| --- | --- |\n| 1 | Long description cell |\n";
		const html = renderToStaticMarkup(<SafeMarkdown text={md} streaming={true} />);
		expect(html).toContain('data-testid="mermaid-streaming-placeholder"');
		expect(html).toContain("[&amp;_td]:whitespace-normal");
		expect(html).toContain("[&amp;_td]:break-words");
		expect(html).not.toContain("[&amp;_td]:truncate");
	});

	it("tokenizeCodeLine highlights TypeScript keywords, strings, numbers, and comments", () => {
		const tokens = tokenizeCodeLine('const count = 42; // answer "ok"', "ts");
		expect(tokens.some((t) => t.kind === "keyword" && t.text === "const")).toBe(true);
		expect(tokens.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
		expect(tokens.some((t) => t.kind === "comment")).toBe(true);
	});

	it("ThreadView recovery banner omits queuedAfterCount text when it is 0", () => {
		const mockSnapshot = {
			snapshotSeq: 1,
			activeSessionId: "sec-1",
			conversations: [],
			config: {
				configured: true,
				approvalMode: "ask",
			},
			capabilities: {
				hasReadDirs: false,
				hasWriteDirs: false,
				hasShell: false,
				hasWebSearch: false,
				hasBrowser: false,
				hasTelegram: false,
				hasMemory: true,
			},
			secretary: {
				sessionId: "sec-1",
				status: "interrupted",
				blockingRun: {
					runId: "r-1",
					status: "interrupted",
					canResume: true,
					unresolvedToolCount: 0,
					promptPreview: "Continue refactoring",
					queuedAfterCount: 0,
				},
			},
			chat: [],
			workers: [],
			pendingCount: 0,
			schedulesCount: 0,
			libraryCount: 0,
		} as unknown as DesktopSnapshot;

		const html = renderToStaticMarkup(
			<ThreadView
				snapshot={mockSnapshot}
				expandedRecords={{}}
				onToggleRecord={vi.fn()}
				approvalNotes={{}}
				onApprovalNoteChange={vi.fn()}
				recoveryBusy={false}
				loadingOlder={false}
				onLoadOlder={vi.fn()}
				onStarterPick={vi.fn()}
				onOpenSettings={vi.fn()}
				onSetQuote={vi.fn()}
				onFocusComposer={vi.fn()}
				onAnswer={vi.fn().mockResolvedValue(undefined)}
				onDecide={vi.fn().mockResolvedValue({ ok: true })}
				onOpenWorker={vi.fn()}
				onStopWorker={vi.fn().mockResolvedValue(undefined)}
				onPreviewArtifact={vi.fn()}
				onRevealArtifact={vi.fn()}
				onRevealPath={vi.fn()}
				onContinueEditArtifact={vi.fn()}
				onOpenDiff={vi.fn()}
				onResumeBlocked={vi.fn()}
				onSkipBlocked={vi.fn()}
			/>,
		);
		expect(html).toContain('data-testid="interrupted-banner"');
		expect(html).not.toContain("后续排队 0 条");
	});
});
