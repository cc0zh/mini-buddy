# mini-buddy

Minimal TypeScript foundation for **M1-A** (vendored Pi `1.12.0` execution kernel), **M1-B** (direct `@earendil-works/pi-ai` provider/model registry, real streaming transport, cancellation boundary fix, and minimal interactive dev entry), and **M1-C** (caller-assembled `file_read` and `calculate` tools).

## Current Scope

- **M1-A (`src/engine/`)**:
  - Vendors official `earendil-works/pi` `v1.12.0` (`packages/agent/src/`, excluding `proxy.ts`) under `src/engine/pi/`.
  - Public engine entry point at [src/engine/index.ts](src/engine/index.ts).
  - Ported upstream offline tests under `tests/upstream/` and owned engine E2E tests at `tests/engine-e2e.test.ts`.
  - See [src/engine/pi/UPSTREAM.md](src/engine/pi/UPSTREAM.md) and [src/engine/pi/LICENSE](src/engine/pi/LICENSE) for exact commit SHA, SHA-256 checksums, and modifications.
- **M1-B (`src/model/`, `src/dev/chat.ts`)**:
  - Directly reuses `@earendil-works/pi-ai` `1.12.0` (`builtinModels`, `createProvider`, `Models.streamSimple`, `openAICompletionsApi`, `openAIResponsesApi`). No second agent loop or extra framework.
  - Only reads API keys from local runtime environment variables (never probes ambient disk credentials such as `~/.config/gcloud` or stores secrets in git, logs, or CLI arguments).
  - Minimal interactive dev chat entry at [src/dev/chat.ts](src/dev/chat.ts) with incremental text streaming, same-process multi-turn history, error/stop-reason reporting, cancellation (`/cancel` and `Ctrl+C`), and injectable `streamFn` for offline mock streams.
  - Fixed Pi `agent-loop.ts` cancellation boundary so aborting during tool execution or before a request never enters `streamFn`, `prepareRequest`, `prepareNextTurn`, `transformContext`, `getApiKey`, `onPayload`, `fetch`, or issues a new HTTP request. Documented in [src/engine/pi/UPSTREAM.md](src/engine/pi/UPSTREAM.md).
- **M1-C (`src/tools/`, `src/dev/chat.ts`)**:
  - `file_read` ([src/tools/file-read.ts](src/tools/file-read.ts)): read-only plain UTF-8 text reader strictly bounded to caller-granted directories (`allowedRoots`), with optional 1-based `startLine`/`endLine`, exact truncation/continuation reporting (`max_lines`, `max_bytes`, `max_scan_bytes`, plus `partialLine`/`cannotContinueByLine` when line-based continuation cannot safely proceed), abort handling, binary/invalid-UTF-8 rejection, sensitive credential filename blocking, path/symlink/NTFS junction containment checks, and conservative rejection of multi-hard-link files (`nlink > 1`) via the opened file handle before reading content.
  - `calculate` ([src/tools/calculate.ts](src/tools/calculate.ts)): restricted recursive-descent arithmetic evaluator (`+ - * / % ^`, parentheses, IEEE 754 double precision) with length/token/depth/operation/exponent bounds (JSON schema `maxLength` generated directly from `limits.maxExpressionLength`), explicit division-by-zero and non-finite rejection, and zero `eval`/`Function`/`vm` execution.
  - Execution control in `createConversationAgent` ([src/model/index.ts](src/model/index.ts)) and `src/dev/chat.ts`: reuses Pi's native `steer()` queue for mid-run follow-up instructions (clearing unconsumed queues on cancel/error/limit so they never leak into the next task) and enforces default per-run finite budgets (`--max-turns`, default `8`; `--max-tool-calls`, default `16`) via Pi's native hooks (`prepareRequest`, `beforeToolCall`, `finishTurn`).
  - Tools are assembled by the caller (`src/dev/chat.ts`); `src/engine/` remains free of business/tool dependencies. Passing neither `--allow-dir` nor `--enable-calculate` keeps the original tool-less chat behavior unchanged.
- **M2 Runtime (`src/runtime/`, `src/dev/runtime-demo.ts`)**:
  - Single-owner SQLite runtime built on Node 24's built-in `node:sqlite` (`WAL` + `synchronous=FULL`) with an advisory lock file (`${dbPath}.lock`) and `{ readOnly: true }` safe inspection mode.
  - Reuses M1's real Pi single loop (`createConversationAgent`, `runToolCall`), model registry, and tools without modifying vendored Pi or M1's `dev:chat` entry.
  - Supports isolated sessions, FIFO queued runs (`queued`), 3-stage mid-run steering (`accepted` -> `consumed` -> `sent_to_model`), targeted cancellation by `(sessionId, runId)`, batch-preflight waiting (`waiting_input` / `waiting_approval` -> `ready` -> `running`), single-operation approval re-verification, persisted remaining `maxTurns`/`maxToolCalls` budgets, and durable tool intents/receipts (`SAFE` / `QUERY` / `NEVER` / `UNKNOWN`).
  - Run statuses: `queued`, `running`, `waiting_input`, `waiting_approval`, `ready`, `interrupted`, `completed`, `failed`, `cancelled`. Opening a database (`openRuntime`) never fires model requests, executes tools, or probes `QUERY` tools.
  - Minimal cross-process demo (**uses a local controllable `127.0.0.1` mock OpenAI Responses gateway, NOT a real external provider**):
    ```powershell
    $d = Join-Path ([IO.Path]::GetTempPath()) "mini-buddy-m2-demo"
    node src/dev/runtime-demo.ts start --dir $d
    node src/dev/runtime-demo.ts status --dir $d
    node src/dev/runtime-demo.ts ask --dir $d --prompt "换成三年呢"
    node src/dev/runtime-demo.ts wait-start --dir ($d + "-wait")
    node src/dev/runtime-demo.ts answer --dir ($d + "-wait") --ask <askId> --text Basic
    ```
  - **Known limits**: single-writer process only (no multi-process simultaneous DB writes), no automatic replay of `UNKNOWN` side effects (must call `resolveUnknown` + `resumeRun` or `stopRun`).
- **M8 Desktop Application (`src/host/secretary-host.ts`, `src/desktop/`, `src/mcp/`)**:
  - Electron + React + TypeScript desktop workspace reusing the single `Runtime`, single SQLite, and shared Secretary/Worker assembly (`src/host/secretary-host.ts`). Main process holds all authority and projects bounded redacted view models (`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP, no generic IPC or arbitrary file reads).
  - Supports minimal connection setup (loopback OpenAI-compatible URL with keyless mode, or env var name — never writes/echoes raw API keys), authorized read-only/read-write directories, multi-conversation switching (`新对话` / recent list), redacted ephemeral streaming preview, distinct Question & Approval cards (with Diff preview & external-edit version conflict blocking), balanced document-first right preview panel (expandable, Markdown/tables/checklists/Diff), follow-up edits to the same task, light/dark/system themes, system tray notifications (`tray-notify.ts`), built-in trusted MCP management (`src/mcp/manager.ts`), Memory & Schedules views, interrupted-run recovery controls (`b110c51`: explicit resume or skip of a blocking `interrupted` run), and local unsigned Windows packaging (`package:win`).
  - **Build, test & package locally on Windows**:
    ```powershell
    pnpm install
    pnpm run desktop:build
    pnpm run desktop:dev
    # Run desktop unit tests & real Electron GUI E2E:
    pnpm exec vitest run tests/desktop-core.test.ts tests/desktop-recovery.test.ts
    pnpm run test:desktop
    node tests/desktop/run-recovery-e2e.mjs
    # Local unsigned Windows artifacts (NSIS installer, ZIP, win-unpacked):
    pnpm run package:win
    ```
    *Note*: Local Windows builds are unsigned candidates (no auto-updater or external publishing). Closing the window may keep the app running in the tray; exiting cleanly releases `${dbPath}.lock`. Pure CLI (`dev:secretary`) remains tray-less and does not register OS scheduled tasks.
- **M3 Secretary & Single Worker (`src/secretary/`, `src/tools/`, `src/dev/secretary.ts`)**:
  - Two-layer independent Sessions reusing the same Runtime, Pi loop, and SQLite (`SCHEMA_VERSION = 4`, safe upgrade from v3 without auto-promoting plain sessions).
  - Secretary holds coordination tools only (`session_create`, `session_list`, `session_read`, `session_send`, `session_stop`, `session_answer`); Workers hold only host-granted execution tools and cannot delegate or expand scope.
  - Non-blocking delegation with `sourceEventId` idempotent event delivery, stale-run filtering, `inputKind: "notice"` separation, and `maxAutoRounds` bound.
  - Worker tools (all opt-in, disabled by default unless granted outside the model):
    - `--allow-dir <dir>`: read-only `file_list` + `file_read` (returns SHA-256 `version`) + `calculate`.
    - `--allow-write-dir <dir>`: separate writable root for create-only `file_write` and single-file Codex `*** Update File:` `file_patch` (adapted from MIT `J3n5en/EnsoCode` `v0.3.11`; see `src/tools/apply-patch/UPSTREAM.md`). Both require explicit user approval (`--approve`/`--deny`) and use `replay: "never"`.
    - `--enable-web` (optional `--allow-domain <host>`, `--search-provider auto|bing-rss|brave|tavily|none`, `--search-api-key-env <ENV>`): read-only `web_fetch` (strict SSRF checks on every hop, redirect/timeout/byte caps, untrusted framing) + pluggable `web_search`. Default `auto` **always uses keyless `bing-rss`** (never silently consumes ambient `BRAVE_API_KEY` / `TAVILY_API_KEY` belonging to other apps); pass `--search-provider brave` or `--search-provider tavily` explicitly to use a keyed API. `bing-rss` is a region-dependent public RSS endpoint whose availability or rate-limit may change. Requests never attach cookies, secrets, local paths, or session history.
    - `--skill-dir <dir>`: explicit host-trusted skill directory for `skill_read` (exposes only `name`/`description` by default; never executes scripts, never registers skills from data/write dirs, never expands permissions). Example skill: `examples/skills/source-verification/SKILL.md`.
    - Default execution budgets in `dev:secretary`: `--max-turns 12`, `--max-tool-calls 24`, `--max-concurrent 1`, `--max-auto-rounds 6` (M1/M2 `src/model` defaults remain `8/16`).
  - **User consent vs. dev examples**:
    - Default state: **all** directory, write, web, and skill capabilities are OFF unless explicitly granted via CLI flags. Every `file_write`/`file_patch` requires user approval (`--approve <askId>` or REPL `/approve <askId>`); `--deny <askId>` refuses cleanly without modifying disk. Ordinary `session_answer` or web/file content cannot authorize writes. Missing data/ambiguity triggers `waiting_input` (`--ask <askId> --text <answer>`).
    - Dev example (synthetic temp dir only):
      ```powershell
      $d = Join-Path ([IO.Path]::GetTempPath()) "mini-buddy-m3-demo"
      New-Item -ItemType Directory -Path "$d\out" -Force | Out-Null
      $env:OPENAI_API_KEY = "<your-key>"
      pnpm run dev:secretary --db "$d\rt.sqlite" --allow-write-dir "$d\out" --enable-web --skill-dir examples/skills --provider openai --prompt "比较两个 TypeScript Agent 框架，基于官方资料给出区别、适用条件和可核查出处，生成 Markdown 报告"
      # Inspect printed diff/askId, then approve or deny explicitly:
      pnpm run dev:secretary --db "$d\rt.sqlite" --allow-write-dir "$d\out" --enable-web --skill-dir examples/skills --provider openai --approve <askId>
      # Reopen same SQLite later to patch the existing report via the same Worker:
      pnpm run dev:secretary --db "$d\rt.sqlite" --allow-write-dir "$d\out" --enable-web --skill-dir examples/skills --provider openai --prompt "在原报告中增加一节上下文工程比较，保留原分析"
      ```
    - Read-only inspection (0 model/tool calls): `pnpm run dev:secretary --db "$d\rt.sqlite" --status`.
- **M7 Scheduler (`src/scheduler/`, `src/dev/secretary.ts`)**:
  - Personal reminders (`action: "notify"`, zero model calls) and scheduled background execution (`action: "run"`, delegates to real Workers via the same Secretary/Worker Runtime and settles explicitly with `schedule_report`).
  - Uses exact MIT dependency `croner@9.1.0` strictly for pure 5-field Vixie cron next-run math (no library timers), paired with `Intl.DateTimeFormat` IANA timezone checks (DST spring-forward nonexistent times skipped for cron / rejected for once; DST fall-back repeated wall clocks deduplicated to fire once).
  - Self-managed tables (`schedules`, `schedule_runs`, `schedule_mutations`) inside the single SQLite DB, isolated by `owner_session_id` and `revision` CAS. Automated `run` chains carry a structured `trigger_chain_id` on `runs` so each trigger occurrence and its delegated Worker follow-ups share an independent `maxAutoRounds` quota without starving normal chat or subsequent cycles, while staying `inputKind: "notice"` (no memory writes, no schedule mutations, no approval bypass).
  - Quiet scheduled checks (`schedule_report(outcome="quiet")`) are rejected if any child Worker in the chain is failed/interrupted/cancelled/waiting, suppressed from user-visible stdout/stderr and excluded from normal user-turn model history; forgetting `schedule_report` settles as `uncertain` (never silently `quiet`) with a visible `[SCHEDULE_FAILED]` alert.
  - **Lifecycle, missed, overlap & cancel semantics**:
    - Only interactive `dev:secretary` enables live timers (`scheduler.start()`); `--status`, `--schedules`, opening the DB, and `--schedule-add/pause/resume/cancel` never start timers, and read-only commands create no `.lock` and run 0 model calls. Exiting the pure CLI or sleeping the host does not promise on-time delivery; the CLI itself registers no OS scheduled tasks or system tray (tray notifications live in the desktop app `src/desktop/main/tray-notify.ts`).
    - **Once `notify`** missed while offline catches up once with `[REMINDER · 延迟补发]` showing the original planned time and timezone. **Once `run`** missed past the grace window (60s) is skipped visibly (`skipped_missed`, never blindly replayed).
    - **Cron `notify` / `run`** skips missed backlogs (recording bounded `skipped_missed` count) and advances to the next strictly future slot; normal slight timer lateness (`<= 60s`) fires normally.
    - **Overlap**: if a prior `run` occurrence or any child Worker in its chain is still active/waiting, the overlapping cron slot records `skipped_busy` and advances without piling up queued runs.
    - **Pause / Update / Cancel**: bumps `revision` so stale timer callbacks cannot fire, stops unstarted `queued` Runtime runs (without falsely claiming already-started side effects were undone), and clears `last_state_json` (bumping `state_epoch`) whenever `message` or `action` changes.
  - **Runnable Windows PowerShell examples (synthetic temp dir)**:
    ```powershell
    $d = Join-Path ([IO.Path]::GetTempPath()) "mini-buddy-m7-demo"
    New-Item -ItemType Directory -Path "$d\data" -Force | Out-Null
    Set-Content -Path "$d\data\status.txt" -Value "v1" -Encoding utf8

    # 1) Create a direct reminder first (initializes DB; zero model calls on delivery)
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --schedule-add `
      --schedule-name "break" --schedule-message "stand up and stretch" --schedule-after-ms 10000

    # 2) Read-only inspection (0 model calls, no .lock; never creates a DB file — fails if DB does not exist yet)
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --schedules

    # 3) Periodic Worker check (Cron x Run, notifies only via schedule_report)
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --schedule-add `
      --schedule-action run --schedule-name "watch-status" `
      --schedule-cron "*/15 * * * *" --schedule-tz "Asia/Shanghai" `
      --schedule-message "Check status.txt via Worker; notify on baseline or change, otherwise quiet."

    # Pause / resume / cancel without starting timers
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --schedule-pause <scheduleId>
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --schedule-resume <scheduleId>
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --schedule-cancel <scheduleId>

    # Start interactive CLI (only mode that runs live timers; also supports /schedules [all], /schedule-pause|resume|cancel)
    $env:OPENAI_API_KEY = "<your-key>"
    node src/dev/secretary.ts --db "$d\rt.sqlite" --session-id secretary-main --allow-dir "$d\data" --provider openai
    ```
- **M4 Context Engineering (`src/context/`, `src/runtime/context-hook.ts`, `src/runtime/history-read.ts`)**:
  - Single SQLite `SCHEMA_VERSION = 5` (safe in-place upgrade from v3/v4; original `messages` table is never mutated or deleted).
  - **Bounded `session_read`**: metadata-default overview (`maxResponseChars=16,000`, hard cap `32,000` with structural priority trimming and `omissions`), preserving M3 approval vs. execution outcome distinctions (`approved` + `blocked_before_execution`, `denied`, `revoked`, `expired`, `unknown`) and stable `resultRef: "msg:<id>"`. Recall mode shrinks page size on heavy JSON escaping so persisted JSON stays valid.
  - **Self-scoped `history_read(ref, offset, maxChars)`**: available to both Workers and Secretaries strictly scoped to their own `sessionId` (`user`/`assistant`/`toolResult` text only; never exposes `system` messages, `thinking` blocks, or cross-session data). Paginates safely by Unicode code points (emoji-safe).
  - **Replaceable read-only folding (`src/context/`)**: hooks Pi's `transformContext` with request-level budget tiers (`normal` -> `pressure` -> `tight` -> `over_budget_irreducible`), distinguishing `usage_anchored` vs `local_estimate` and `model` vs `fallback` window. Protects system prefix, user messages/corrections, tool pairs, errors, approvals, writes, and recent `history_read` results.
  - **Pre-redaction overflow detection + single controlled retry + incremental compaction**: detects `isContextOverflow` before redaction (allowlisted local `SAFE_CONTEXT_OVERFLOW_ERRORS` only; prevents provider prefix spoofing), retries once without restarting the Run or replaying tools, and triggers bounded no-tool incremental summaries persisted in `session_summaries` only when folding alone cannot fit. `--status` shows non-secret `summary: { revision, coveredUpToMessageId, sourceModel }`.
- **M5 Multi-Worker Coordination (`src/runtime/`, `src/secretary/`, `src/dev/secretary.ts`)**:
  - `RuntimeOptions.maxChildConcurrentRuns`: optional generic cap on concurrent active runs across child sessions (`parentSessionId !== undefined`), always bounded by `maxConcurrentRuns` across `submit`, `resumeRun`, `answer`, `decideApproval`, `revokeApproval`, and `pumpQueues` (root sessions dispatch first).
  - `dev:secretary` defaults to `--max-concurrent 3` (at most 2 concurrent Workers, 1 slot reserved for the main Secretary chat; explicit `N > 1` reserves 1 main slot and caps Workers at `N - 1`; `N = 1` stays serial with queueing and no deadlock).
  - `session_list` surfaces `activeRun` (when distinct from `latestRun`) and `pendingApprovals`; `session_send` requires explicit `runId` when `mode="steer"` (rejects unbound or switched/cancelled targets with `not_accepted`, never silently falling back to `next_run`) and warns when `next_run` queues behind an active run.
  - Child update notices drop static `isLatest: true` (`snapshotOnly: true`), keep live `waiting_input`/`waiting_approval` notices (with `queuedFollowUpRunId` when a follow-up is queued), keep independent `originMessageId` terminal events, and paginate past `LIMIT 100` stale events without adding timers/debounce or extra tables.
  - REPL `/workers` displays `secretaryPending`, Worker `originMessageId`, `activeRun`/`latestRun`, and each pending request's `askId`/`kind`/`runId`/`toolName`; `/stop [sessionId] <runId>` supports targeted Worker cancellation.
- **M6 Personal Memory (`src/memory/`, `src/runtime/`, `src/secretary/`, `src/dev/secretary.ts`)**:
  - Single-SQLite module (`memory_schema_meta`, `memories`, `memories_fts` using `unicode61` + pure-JS CJK 2-gram / ASCII identifier pre-tokenization). Zero vector DBs, external tokenizers, or background consolidation agents.
  - Tools mounted strictly on `role="secretary"` sessions only: `memory_search` (`replay: "safe"`, AND-first with strict >=60% coverage partial fallback and safe quoted FTS5 queries), `memory_write` (`replay: "never"`), and `memory_delete` (`replay: "never"`). Workers never receive memory tools or implicit memory views; secretaries pass only task-relevant background/constraints when delegating.
  - Ephemeral, non-persisted view injected right after `messages[0]` (`system`) via generic `SessionExecutionBinding.getContextViewMessages` (works independently even when M4 `contextStrategy: false`, counted inside M4 request budget, never summarized into `session_summaries`, never double-injected on overflow retry, and omitted when the store is empty).
  - Historical `memory_search` tool results are projected on outbound views and M4 compaction inputs via `projectMessageForView`: stale/deleted hits are masked without breaking tool pairing, newly generated summaries keep only metadata-only markers instead of copying mutable memory bodies, and `--no-memory` conservatively withholds **all** historical `memory_search` hit bodies (in normal requests, `contextStrategy: false`, and new summaries) so disabling memory never resurrects forgotten facts.
  - Call `memory_write` with `key` and `userQuote` (optional `kind`, `pinned`, `expectedVersion`). Cite the smallest complete phrase for each item. The original user text becomes the body. Legacy title, content and keywords are ignored. One-off instructions take precedence for the task only. For `memory_delete`, cite an explicit request to forget that preference, scoped to the same clause. Preserve the current value and ask for clarification when intent or target is ambiguous.
  - Only genuine user runs of the owning secretary can mutate memory. Each quote is bound to its own acceptance event (initial submission even when queued, a delivered steer's submission, or the answer to a question). A newer unrelated input cannot renew an old quote. Writes and deletes check version and event order, falling back to comparable message IDs for legacy records. Memory never grants file, directory, or approval permissions.
  - Deletion clears readable fields (`title`, `content`, `keywords`) and removes the FTS row while keeping only minimal version/order metadata so stale/replayed writes cannot resurrect it; explicit newer user writes may restore the topic. Memory deletion does not rewrite raw chat history, pre-existing persisted summaries, `history_read` raw recalls, or already-delivered files.
  - Dev CLI flags (reproducible across sessions with `--session-id` on the same `--db`):
    ```powershell
    pnpm run dev:secretary --db "$d\rt.sqlite" --session-id sec-A ...
    pnpm run dev:secretary --db "$d\rt.sqlite" --session-id sec-B ...
    pnpm run dev:secretary --db "$d\rt.sqlite" --no-memory ...          # Reversible disable (keeps data)
    pnpm run dev:secretary --db "$d\rt.sqlite" --memory-list          # Read-only view (0 model calls)
    pnpm run dev:secretary --db "$d\rt.sqlite" --memory-delete <key>  # Direct delete (0 model calls)
    ```
  - REPL commands: `/memory`, `/memory-delete <key>`.
  - **Known limits**: distinguishing a one-off exception from a lasting preference inside a genuine user turn remains a semantic judgment for the model; an old session's raw history/summary may still contain previously discussed text after `memory_delete`.
- **M9 Portfolio & Offline Evaluation**: see [docs/portfolio-m9.md](docs/portfolio-m9.md) (resume summary, 5-min demo plan, 30-min deep-dive Q&A) and [eval/m9/README.md](eval/m9/README.md) (reproducible offline single-factor controls & fault matrix; default `node eval/m9/run.ts` stays offline and stdout-only).
- **Remaining / deferred checks**:
  - Broader multi-task real-model benchmarks (current live Magpie probe is `n=1`/condition only), out-of-order notice stress, signed installer/release distribution, and post-mainline M6 memory redesign.

## Requirements

- Node.js `>=22.19.0` (Node 24 LTS recommended; runs `.ts` directly)
- pnpm `10.4.1`

## Install & Verify

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm run test:upstream
pnpm run test:e2e
```

Or run typecheck, lint, and all tests together:

```bash
pnpm run check
```

## Minimal Interactive Dev Entry

Under pnpm 10, pass flags directly (do not insert an extra `--`).

List built-in providers and non-secret local auth status (only checks environment variables):

```bash
pnpm run dev:chat --list-providers
```

List tool-capable chat models for a provider:

```bash
pnpm run dev:chat --list-models --provider openai
```

### Safe Credential Configuration (Real Models)

Set an API key **only in your local shell environment** before starting `dev:chat`. Never commit keys to the repository, pass keys as CLI arguments, or paste them into logs:

```powershell
# PowerShell example (session-only; pick the provider you already have a key for)
$env:OPENAI_API_KEY = "<your-key>"
pnpm run dev:chat --provider openai --model gpt-4o-mini
```

Common provider environment variables supported by `@earendil-works/pi-ai`:

- OpenAI: `OPENAI_API_KEY`
- Anthropic: `ANTHROPIC_API_KEY`
- DeepSeek: `DEEPSEEK_API_KEY`
- Google Gemini: `GEMINI_API_KEY`
- OpenRouter: `OPENROUTER_API_KEY`

Custom OpenAI-compatible endpoint (local gateway / vLLM / Ollama / compatible proxy):

```powershell
$env:MY_GATEWAY_KEY = "<your-key>"
pnpm run dev:chat --base-url http://127.0.0.1:8000/v1 --model my-model --api-key-env MY_GATEWAY_KEY
```

### M1-C Tool-Enabled File Analysis Examples

Grant **only** an isolated directory containing plain text files via `--allow-dir` (repeatable). This enables `file_read` (scoped strictly to the granted directories) and `calculate`, and prints non-secret `[tool] start/end` trace lines to stderr while keeping model output on stdout:

```powershell
# Analyze a synthetic file inside an isolated directory (do NOT grant secrets or whole user folders)
$sandbox = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "mini-buddy-demo") -Force
Set-Content -Path (Join-Path $sandbox "order.txt") -Value "unit_price=19.5`nqty=4`nshipping=7" -Encoding utf8

# Replace env var and endpoint with your configured provider or local gateway
$env:MY_GATEWAY_KEY = "<your-key>"
pnpm run dev:chat --base-url http://127.0.0.1:3425/v1 --api openai-responses --model deepseek/deepseek-flash --api-key-env MY_GATEWAY_KEY --allow-dir $sandbox --prompt "Read order.txt and calculate unit_price * qty + shipping."
```

Enable `calculate` without granting any file access:

```powershell
pnpm run dev:chat --base-url http://127.0.0.1:3425/v1 --api openai-responses --model deepseek/deepseek-flash --api-key-env MY_GATEWAY_KEY --enable-calculate --prompt "Compute (125 * 4) + 37."
```

### Interactive Commands

- `<text>` — send a message; if typed while a run is active, queues as a steering message via Pi's native `steer()` for the next step (unconsumed steering messages are cleared on cancel, error, or limit hit)
- `/models` — list tool-capable chat models for the active provider
- `/cancel` — abort the active streaming response (or press `Ctrl+C` while streaming)
- `/reset` — clear conversation history for the current process
- `/history` — show message count and role breakdown
- `/exit` (or `/quit`, or `Ctrl+C` when idle) — exit

## Offline vs. Real Model Verification

- **Offline (included in `pnpm run test`)**:
  - Upstream Pi unit tests (`tests/upstream/`).
  - Engine offline E2E (`tests/engine-e2e.test.ts`).
  - Real `@earendil-works/pi-ai` HTTP/SSE transport against a local controllable `127.0.0.1` gateway (`tests/model-sse-e2e.test.ts`), covering incremental streaming, multi-turn Unicode history, `openai-completions` and `openai-responses`, HTTP 500 error recovery, tool-execution cancellation regression, in-flight SSE abort, pre-aborted/mid-hook abort regression, and chunked 32KB Unicode payloads.
  - Dev entry E2E (`tests/dev-chat-e2e.test.ts`), covering CLI parsing, direct Node 24 execution, secret non-leakage, missing-credential guidance, REPL multi-turn commands, `/cancel`, and mock stream injection.
  - Tool unit tests (`tests/tools.test.ts`) and M1-C controlled-gateway E2E (`tests/tools-e2e.test.ts`), covering `file_read` authorization/Windows variants/NTFS junction escape/sensitive files/truncation/UTF-8 safety, `calculate` precedence/resource bounds/injection rejection, real Pi `file_read -> calculate` call ID pairing over `openai-responses` and `openai-completions`, abort during tool execution, and tool-less mode compatibility.
- **Real provider API**: requires a valid provider key configured in your local process environment. Offline local-SSE tests do **not** count as live provider verification.
