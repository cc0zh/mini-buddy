# AGENTS.md

Contributor & coding-agent guide for **mini-buddy** — a cross-platform desktop Agentic Development Environment (ADE) and personal AI workbench built with Electron, React 19, TypeScript, and SQLite.

## 1. Architecture Overview & Hard Invariants

mini-buddy uses a strict two-tier agent architecture backed by an event-sourced SQLite runtime:

1. **Secretary (`role="secretary"`)**: User-facing coordinator. Manages conversation, memory, schedules, and delegates concrete coding/file/execution work to Workers.
2. **Worker (`role="worker"`)**: Isolated execution agent with workspace file tools (`file_read`, `file_write`, `file_patch`, `glob`, `grep`), git/checkpoint tools, and optional `shell` / QuickJS `run_code`.
3. **Read-only Subagent (`role="subagent"`)**: Strictly 1-layer deep, spawned only by a Worker for bounded read-only exploration (`explore`) or independent verification (`verifier`).

### Strict Invariants (DO NOT VIOLATE)
- **Secretary/Worker Role Isolation**: Never grant `shell`, `run_code`, `subagent`, or file-mutation tools to the Secretary session. Only `role="worker"` runs may invoke execution or write tools, and only `role="worker"` may spawn a `subagent` (`SUBAGENT_NESTING_FORBIDDEN` enforces depth = 1).
- **Non-Vector 5-Category Markdown + BM25F Memory**: Personal memory lives in `src/memory/` as human-readable Markdown files across 5 fixed categories (`profile`, `preferences`, `projects`, `people`, `notes`) indexed with BM25F. Do **not** replace this with an opaque vector database or embedding pipeline.
- **Zero Backward-Compatibility Shims**: Keep contracts and code clean. Do not leave dead compatibility layers, unused exports, or legacy fallbacks.
- **No Plaintext Secrets on Disk**: Stored desktop API keys (`authMode === "stored"`) are encrypted with Electron `safeStorage` (`src/desktop/main/config.ts`) and injected into private provider env maps in `src/host/secretary-host.ts` without mutating `process.env` or writing plaintext keys to `desktop-config.json`.
- **Single-Writer SQLite Persistence**: All sessions, runs, messages, tool executions, approvals, and checkpoints are persisted in SQLite (`src/runtime/store.ts`) so restarts recover deterministically without replaying non-idempotent tools (`replay: "never"`).

## 2. Module Layout

```text
src/
  runtime/        # Event-sourced agent runtime, SQLite store, tool runner, approvals, checkpoints, recovery
  secretary/      # SecretaryCoordinator, delegation, prompts, Worker binding factory
  memory/         # 5-category Markdown personal memory store + BM25F search
  tools/          # Built-in Worker tools, central registry (src/tools/registry.ts), shell, QuickJS run_code, subagent, git
  host/           # SecretaryHost composition root (wires models, memory, tools, skills, workspace)
  desktop/
    shared/       # Typed IPC contracts & view models (contracts.ts)
    main/         # Electron main process: config.ts, controller.ts, diff.ts, index.ts
    preload/      # Context-isolated preload bridge (window.miniBuddy)
    renderer/     # React 19 + Tailwind CSS workbench
      app/        # draftStore.ts (useSyncExternalStore), useWorkbenchState.ts, hooks
      features/
        chat/     # ChatView, ThreadView, Composer, slashCommands.ts, DecisionCard
        settings/ # SettingsView, ModelAndPermissionsSections
        side-panel/ # SidePanelArea, WorkerPane, Artifacts/Files/Skills panes
        shell/    # Sidebar, CommandPalette
      ui/         # SafeMarkdown, DiffView, syntaxHighlight.tsx, modal registry
evals/            # Specialist prompt/tool evals (37/37) & runtime self-tests (27/27)
tests/            # Vitest unit/integration suites & Electron E2E scripts (tests/desktop/)
```

## 3. Step-by-Step Checklists

### Adding a Built-in Worker Tool
1. **Implement the tool** under `src/tools/<name>.ts` returning an `AgentTool` (with `replay` — `"safe"` for pure read-only, `"never"` for side-effecting — and `requiresApproval` attached on `RuntimeToolSpec` in `src/runtime/types.ts`).
2. **Export, register, and bind**: Re-export the tool from `src/tools/index.ts`, register its metadata entry in `src/tools/registry.ts`, and bind it in `createWorkerBindingFactory()` (`src/host/secretary-host.ts`).
3. **Check subagent & `run_code` boundaries**:
   - If the tool mutates state or requires approval, ensure it is **excluded** from `SUBAGENT_ALLOWED_READONLY_TOOLS` (`src/tools/subagent.ts`) and `RUN_CODE_ALLOWED_READONLY_TOOLS` (`src/tools/run-code/`).
   - If it is a safe read-only tool intended for subagent or QuickJS PTC bridging, verify `replay === "safe"` and `requiresApproval === false`.
4. **Wire host & desktop config (if toggleable)**: Expose any new config toggle in `src/desktop/shared/contracts.ts`, `src/desktop/main/config.ts`, `src/host/secretary-host.ts`, and `src/desktop/renderer/features/settings/`.
5. **Update prompts & tests**: Document usage in `src/secretary/prompts.ts` if needed, add unit tests under `tests/`, and run `pnpm run check` + evals.

### Adding a Desktop Slash Command
1. **Define the command** in `src/desktop/renderer/features/chat/slashCommands.ts` (add the id to `SlashCommandId` and an entry `{ id, command, label, description }` to `SLASH_COMMANDS`).
2. **Handle execution in `Composer.tsx`**: Wire selection/Enter handling in `src/desktop/renderer/features/chat/Composer.tsx` (either local prompt insertion like `/git`, local UI action, or IPC call via `window.miniBuddy` / `ChatView.tsx`).
3. **Provide inline feedback**: For commands with side effects (e.g. `/undo`, `/compact`), surface concise inline confirmation or error feedback (`data-testid="composer-status-feedback"`) rather than silent no-ops.
4. **Add unit tests**: Cover command matching, autocomplete ordering, and behavior in `tests/ade-iter3-desktop-ux.test.tsx`.

## 4. Verification Commands

Run all checks locally before pushing:

```bash
# Build Electron main, preload, renderer & QuickJS worker resources
pnpm run desktop:build

# Typecheck, Biome lint/format check, and full Vitest suite
pnpm run check

# Eval typecheck, specialist evals (37/37), and self-test suite (27/27)
pnpm exec tsc -p evals/tsconfig.json --noEmit
node evals/specialists/run-all.ts
node evals/tests/self-test.ts

# Real Electron E2E suites (13/13; use xvfb-run -a on headless Linux)
xvfb-run -a pnpm run test:desktop
```

## 5. Conventions
- Use `pnpm` for all scripts and package operations.
- Keep Electron renderer typing latency low: draft text/attachments live in `src/desktop/renderer/app/draftStore.ts` (`useSyncExternalStore`) so typing in `Composer` does not re-render `ThreadView` or `App`.
- Register any floating popover/menu/modal with `useRegisterBlockingModal` so global keyboard shortcuts (`Esc`, `Cmd/Ctrl+K`, etc.) do not fire through overlays.
- Preserve existing `data-testid`, `aria-label`, and `.k-*` selector contracts used by `tests/desktop/*-e2e.mjs`.
