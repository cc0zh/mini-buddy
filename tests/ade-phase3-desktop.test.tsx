import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { resolveCertificateVerifyResult, shouldAllowSelfSignedCert } from "../src/desktop/main/embedded-browser.ts";
import { resetDraftStore, setDraftSlotText } from "../src/desktop/renderer/app/draftStore.ts";
import { sidePanelReducer } from "../src/desktop/renderer/app/useWorkbenchState.ts";
import {
	Composer,
	matchAtFileCandidates,
	matchSlashCommands,
	stepPromptHistory,
} from "../src/desktop/renderer/features/chat/Composer.tsx";
import { DecisionCard } from "../src/desktop/renderer/features/chat/DecisionCard.tsx";
import { cyclePaletteIndex } from "../src/desktop/renderer/features/shell/CommandPalette.tsx";
import { Sidebar } from "../src/desktop/renderer/features/shell/Sidebar.tsx";
import { WorkerPane } from "../src/desktop/renderer/features/side-panel/WorkerPane.tsx";
import { buildSplitDiffRows, DiffView } from "../src/desktop/renderer/ui/DiffView.tsx";
import { SafeMarkdown } from "../src/desktop/renderer/ui/SafeMarkdown.tsx";
import type { DiffLine, WorkerDetailView } from "../src/desktop/shared/contracts.ts";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop();
		if (dir) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		}
	}
});

describe("Phase 3: Embedded Browser TLS Certificate Policy", () => {
	it("allows self-signed certificates only for loopback and RFC1918 / .local private hosts", () => {
		const allowed = [
			"localhost",
			"LOCALHOST",
			"app.localhost",
			"127.0.0.1",
			"127.0.1.5",
			"::1",
			"[::1]",
			"::ffff:127.0.0.1",
			"10.0.0.1",
			"10.255.255.254",
			"172.16.0.1",
			"172.31.255.254",
			"192.168.1.42",
			"::ffff:192.168.1.10",
			"nas.local",
		];
		for (const host of allowed) {
			expect(shouldAllowSelfSignedCert(host), host).toBe(true);
			expect(resolveCertificateVerifyResult(host), host).toBe(0);
		}
	});

	it("defers to Chromium default TLS verification (-3) for public origins and non-private IPs", () => {
		const publicHosts = [
			"",
			"example.com",
			"github.com",
			"localhost.evil.com",
			"172.15.255.255",
			"172.32.0.1",
			"192.169.1.1",
			"8.8.8.8",
			"1.1.1.1",
			"2001:4860:4860::8888",
		];
		for (const host of publicHosts) {
			expect(shouldAllowSelfSignedCert(host), host).toBe(false);
			expect(resolveCertificateVerifyResult(host), host).toBe(-3);
		}
	});
});

describe("Phase 3: Serialized DesktopController.restartHost()", () => {
	it("serializes overlapping restartHost() calls and coalesces queued restarts without interleaving", async () => {
		const userDataDir = makeTmpDir("mb-phase3-ctrl-");
		const controller = new DesktopController({
			userDataDir,
			onPush: () => {},
		});

		const timeline: string[] = [];
		let activeCount = 0;
		let maxConcurrent = 0;
		let runSeq = 0;

		const ctrlAny = controller as unknown as {
			restartHost: () => Promise<void>;
			executeRestartHost: () => Promise<void>;
		};
		ctrlAny.executeRestartHost = async () => {
			const id = ++runSeq;
			activeCount += 1;
			maxConcurrent = Math.max(maxConcurrent, activeCount);
			timeline.push(`start-${id}`);
			await new Promise((resolve) => setTimeout(resolve, 25));
			timeline.push(`end-${id}`);
			activeCount -= 1;
		};

		try {
			const p1 = ctrlAny.restartHost();
			const p2 = ctrlAny.restartHost();
			const p3 = ctrlAny.restartHost();
			await Promise.all([p1, p2, p3]);

			// Never interleaved: maxConcurrent must stay 1
			expect(maxConcurrent).toBe(1);
			// p1 ran immediately; p2 and p3 coalesced into a single follow-up restart
			expect(timeline).toEqual(["start-1", "end-1", "start-2", "end-2"]);
		} finally {
			await controller.dispose();
		}
	});
});

describe("Phase 3: Pure sidePanelReducer state transitions", () => {
	it("opens, activates, closes, and falls back deterministically without nested setState", () => {
		const initial = { tabs: [], activeTabId: null };
		const s1 = sidePanelReducer(initial, {
			type: "open",
			tab: { id: "worker:w1", kind: "worker", title: "Worker 1", workerSessionId: "w1" },
		});
		expect(s1.tabs).toHaveLength(1);
		expect(s1.activeTabId).toBe("worker:w1");

		const s2 = sidePanelReducer(s1, {
			type: "open",
			tab: { id: "activity:workspace", kind: "activity", title: "文件动态" },
		});
		expect(s2.tabs).toHaveLength(2);
		expect(s2.activeTabId).toBe("activity:workspace");

		const s3 = sidePanelReducer(s2, { type: "close", tabId: "activity:workspace" });
		expect(s3.tabs).toHaveLength(1);
		expect(s3.activeTabId).toBe("worker:w1");

		const s4 = sidePanelReducer(s3, { type: "close_workers" });
		expect(s4.tabs).toHaveLength(0);
		expect(s4.activeTabId).toBeNull();
	});

	it("closes worker tabs and updates browser/schedule tab titles cleanly", () => {
		const start = {
			tabs: [
				{ id: "browser:inline", kind: "browser" as const, title: "Old Title" },
				{ id: "worker:w1", kind: "worker" as const, title: "Worker 1", workerSessionId: "w1" },
			],
			activeTabId: "worker:w1",
		};
		const s1 = sidePanelReducer(start, {
			type: "update_browser_title",
			title: "New Title",
		});
		expect(s1.tabs[0]?.title).toBe("New Title");

		const s2 = sidePanelReducer(s1, { type: "close_workers" });
		expect(s2.tabs).toHaveLength(1);
		expect(s2.activeTabId).toBe("browser:inline");
	});
});

describe("Phase 3: CommandPalette keyboard index cycling", () => {
	it("cycles forward and backward with wrap-around and handles empty lists", () => {
		expect(cyclePaletteIndex(0, 1, 0)).toBe(-1);
		expect(cyclePaletteIndex(0, 1, 3)).toBe(1);
		expect(cyclePaletteIndex(2, 1, 3)).toBe(0);
		expect(cyclePaletteIndex(0, -1, 3)).toBe(2);
		expect(cyclePaletteIndex(-1, 1, 3)).toBe(0);
		expect(cyclePaletteIndex(-1, -1, 3)).toBe(2);
	});
});

describe("Phase 3: Composer slash commands, @file fuzzy picker, and prompt history", () => {
	it("matches slash commands when draft starts with / without spaces", () => {
		expect(matchSlashCommands("/")).toHaveLength(9);
		expect(matchSlashCommands("/comp").map((c) => c.id)).toEqual(["compact"]);
		expect(matchSlashCommands("/new")).toHaveLength(1);
		expect(matchSlashCommands("/new extra")).toEqual([]);
		expect(matchSlashCommands("hello /new")).toEqual([]);
	});

	it("fuzzy-matches @file candidates with recent paths prioritized and hides when exact single match", () => {
		const res = matchAtFileCandidates(
			"请查看 @qrev",
			"请查看 @qrev".length,
			["docs/quarterly-review.md"],
			["docs/quarterly-review.md", "src/app.ts"],
		);
		expect(res).not.toBeNull();
		expect(res?.items).toEqual(["docs/quarterly-review.md"]);

		const exact = matchAtFileCandidates(
			"请查看 @docs/quarterly-review.md",
			"请查看 @docs/quarterly-review.md".length,
			["docs/quarterly-review.md"],
			["docs/quarterly-review.md", "src/app.ts"],
		);
		expect(exact).toBeNull();
	});

	it("steps through prompt history with ArrowUp/ArrowDown and restores unsent draft", () => {
		const history = ["latest prompt", "older prompt"];
		const up1 = stepPromptHistory({ index: -1, savedDraft: "" }, "up", history, "unsent");
		expect(up1).toEqual({ nextDraft: "latest prompt", nextIndex: 0, nextSavedDraft: "unsent" });

		const up2 = stepPromptHistory(
			{ index: up1!.nextIndex, savedDraft: up1!.nextSavedDraft },
			"up",
			history,
			up1!.nextDraft,
		);
		expect(up2).toEqual({ nextDraft: "older prompt", nextIndex: 1, nextSavedDraft: "unsent" });

		const down1 = stepPromptHistory(
			{ index: up2!.nextIndex, savedDraft: up2!.nextSavedDraft },
			"down",
			history,
			up2!.nextDraft,
		);
		expect(down1).toEqual({ nextDraft: "latest prompt", nextIndex: 0, nextSavedDraft: "unsent" });

		const down2 = stepPromptHistory(
			{ index: down1!.nextIndex, savedDraft: down1!.nextSavedDraft },
			"down",
			history,
			down1!.nextDraft,
		);
		expect(down2).toEqual({ nextDraft: "unsent", nextIndex: -1, nextSavedDraft: "" });
	});

	it("renders interactive slash menu when Composer draft starts with /", () => {
		setDraftSlotText("s1|main", "/c");
		try {
			const html = renderToStaticMarkup(
				<Composer
					configured
					modelId="test-model"
					authorizedDirCount={1}
					activeWorkerCount={0}
					pendingCount={0}
					slotKey="s1|main"
					onDraftChange={() => {}}
					quote={null}
					onSetQuote={() => {}}
					onAttachClick={() => {}}
					onRemoveAttachment={() => {}}
					onOpenSettings={() => {}}
					sending={false}
					isSecRunning={false}
					activeSessionId="s1"
					onSend={async () => {}}
					onStopSecretary={async () => {}}
					composerRef={createRef<HTMLTextAreaElement>()}
				/>,
			);
			expect(html).toContain('data-testid="composer-slash-menu"');
			expect(html).toContain('data-testid="slash-cmd-compact"');
			expect(html).toContain('data-testid="slash-cmd-clear"');
		} finally {
			resetDraftStore();
		}
	});
});

describe("Phase 3: DiffView dual gutters, Split mode, and fillHeight", () => {
	const sampleDiff: DiffLine[] = [
		{ type: "hunk", text: "@@ -1,3 +1,3 @@" },
		{ type: "context", text: "const a = 1;", oldLine: 1, newLine: 1 },
		{ type: "del", text: "const b = 2;", oldLine: 2 },
		{ type: "add", text: "const b = 3;", newLine: 2 },
		{ type: "add", text: "const c = 4;", newLine: 3 },
	];

	it("pairs del/add blocks side-by-side in buildSplitDiffRows", () => {
		const rows = buildSplitDiffRows(sampleDiff);
		expect(rows).toHaveLength(4);
		expect(rows[0]?.kind).toBe("meta");
		expect(rows[1]?.left?.type).toBe("context");
		expect(rows[1]?.right?.type).toBe("context");
		expect(rows[2]?.left?.type).toBe("del");
		expect(rows[2]?.right?.type).toBe("add");
		expect(rows[3]?.left).toBeUndefined();
		expect(rows[3]?.right?.text).toBe("const c = 4;");
	});

	it("renders dual old/new gutters, Unified/Split toggle, and fillHeight layout", () => {
		const unifiedHtml = renderToStaticMarkup(<DiffView lines={sampleDiff} fillHeight />);
		expect(unifiedHtml).toContain('data-gutter="old"');
		expect(unifiedHtml).toContain('data-gutter="new"');
		expect(unifiedHtml).toContain('data-testid="diff-mode-unified"');
		expect(unifiedHtml).toContain('data-testid="diff-mode-split"');
		expect(unifiedHtml).not.toContain("max-h-[280px]");

		const splitHtml = renderToStaticMarkup(<DiffView lines={sampleDiff} defaultViewMode="split" />);
		expect(splitHtml).toContain('data-diff-mode="split"');
		expect(splitHtml).toContain("grid-cols-2");
	});
});

describe("Phase 3: SafeMarkdown links, Sidebar streaming indicator, WorkerPane retry, and DecisionCard reveal", () => {
	it("renders clickable external https links and keeps non-http links inert in SafeMarkdown", () => {
		const html = renderToStaticMarkup(
			<SafeMarkdown text="Visit [Docs](https://example.com/docs) and [Bad](javascript:alert(1))." />,
		);
		expect(html).toContain('<a href="https://example.com/docs"');
		expect(html).toContain('aria-label="复制链接"');
		expect(html).toContain('class="k-md-link-inert"');
		expect(html).not.toContain("javascript:alert(1)");
	});

	it("renders pulsing streaming indicator in Sidebar when a conversation is streaming", () => {
		const html = renderToStaticMarkup(
			<Sidebar
				mode="classic"
				explorerOpen={false}
				route="chat"
				settingsOpen={false}
				conversations={[
					{
						sessionId: "s1",
						title: "Active Stream",
						updatedAt: Date.now(),
						status: "running",
						pendingCount: 0,
						streaming: true,
					},
				]}
				activeSessionId="s1"
				onNavigate={() => {}}
				onOpenSettings={() => {}}
				onSelectConversation={() => {}}
				onNewChat={() => {}}
				onToggleMode={() => {}}
				onToggleExplorer={() => {}}
			/>,
		);
		expect(html).toContain('data-testid="sidebar-streaming-dot"');
		expect(html).toContain("animate-pulse");
	});

	it("renders Retry button on failed WorkerPane and reveal button on DecisionCard", () => {
		const failedWorker: WorkerDetailView = {
			sessionId: "w1",
			title: "Failed Task",
			status: "failed",
			runs: [
				{
					runId: "r1",
					status: "failed",
					promptPreview: "Run test suite",
					turnsUsed: 1,
					toolCallsUsed: 1,
					createdAt: Date.now(),
				},
			],
			tools: [
				{
					runId: "r1",
					toolCallId: "tc1",
					toolName: "shell",
					status: "completed",
					isError: true,
					inputSummary: '{"command":"npm test"}',
					outputSnippet: "exit status 1",
					exitCode: 1,
					durationMs: 420,
				},
			],
			artifacts: [],
			pendingDecisions: [],
			resolvedDecisions: [],
		};
		const workerHtml = renderToStaticMarkup(
			<WorkerPane
				detail={failedWorker}
				followText=""
				onFollowTextChange={() => {}}
				onStopRun={async () => {}}
				onJumpToDecision={() => {}}
				onPreviewArtifact={() => {}}
				onRevealArtifact={() => {}}
				onFollowUp={vi.fn(async () => true)}
			/>,
		);
		expect(workerHtml).toContain('data-testid="btn-retry-worker"');

		const cardHtml = renderToStaticMarkup(
			<DecisionCard
				card={{
					kind: "decision",
					id: "d1",
					runId: "r1",
					createdAt: Date.now(),
					askId: "a1",
					sessionId: "s1",
					ownerKind: "secretary",
					decisionKind: "approval",
					prompt: "Write file",
					toolName: "write_file",
					targetPath: "/tmp/demo.md",
				}}
				noteValue=""
				onNoteChange={() => {}}
				onAnswer={async () => {}}
				onDecide={async () => ({ ok: true })}
				onRevealPath={() => {}}
			/>,
		);
		expect(cardHtml).toContain("在文件夹中显示");
	});
});
