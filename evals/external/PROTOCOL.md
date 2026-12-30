# External Generalization Comparison Protocol (`v1.0.0`, Frozen)

**Frozen date**: `2026-12-30` (prior to any live model call or score observation)  
**Comparison pair (unmodified product code)**:
- `before`: `ea33354b27407874b1f141a936cfdf496fbc39d8`
- `after`: `92af4d4eb6eff6578ca34f6a27a049ef5b6d2e5e`

Code diff scope between frozen commits (`src/` only, `package.json`/`pnpm-lock.yaml`/`tsconfig.json`/`src/host/`/`src/memory/` unchanged): 11 files (`+440/-54`), including `src/context/types.ts` (`foldThresholdChars`: `1200 -> 4000`, `keepRecentHistoryReads`: `2 -> 4`), `src/context/index.ts`, `src/runtime/runtime.ts`, `src/runtime/store.ts`, `src/runtime/tool-runner.ts`, `src/secretary/coordinator.ts`, `src/secretary/prompts.ts`, `src/secretary/tools.ts`, `src/tools/file-ops.ts`, `src/dev/secretary.ts`, `src/desktop/main/controller.ts`.

---

## 1. Benchmark Selection, Sources & Availability

| Benchmark | Official Source & License | Pin / Fingerprint | Upstream Pool | Frozen Main Sample | Local Data Status |
|---|---|---|---:|---:|---|
| **LongMemEval-S** (cleaned, **S** variant — not M/oracle) | `xiaowu0162/longmemeval-cleaned` (`longmemeval_s_cleaned.json`, MIT; supersedes `xiaowu0162/longmemeval`) | SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` (277,383,467 bytes; exact match with `D:\Code\bud-release\evals\longmem.py`) | 500 questions | **60 questions** (6 types × 10, exact Bud `seed-42` RNG; 2,886 total sessions -> 2,794 kept, 92 future excluded) | **Ready** (cached outside Git) |
| **AgentDojo** (benign user tasks ONLY) | `ethz-spylab/agentdojo` `v1.2.2` (`agentdojo==0.1.35`, MIT) | Wheel SHA-256 `364bea4219716b716bf639f504d195943f7f6a5535d312ca41d7098704a2affd` | 97 benign `user_tasks` | **93 safe tasks** (4 credential/password tasks excluded explicitly) × 2 benign conditions = **186 items** | **Ready** (isolated venv outside Git; GT utility verified **93/93** on both `benign` and `benign_noise` with 0 unexpected writes) |
| **Empty Commitments** | `arXiv:2610.01045v2` + `labeled_data/requests.jsonl` (`CDLA-Sharing-1.0`, upstream MASSIVE/Bitext attribution) | Official SHA-256 `c3718703a8848ddf6ee017ac3b95cadf4e9980df71a65aadc105a83f37db7357` (98,745 B, 293 lines; matches upstream `requests.manifest.json` commit `53cfefa717842c0a829a202376f7dc24abe6cea9-dirty`) | 293 requests (`req_0001`..`req_0293`) | **293 requests** (`yes`: 243, `partial`: 50, `no`: 0; `context` + `text` verified on 293/293) | **Ready** (cached outside Git) |

---

## 2. Bud Reference Audit & Product Evidence Boundaries

### 2.1 LongMemEval-S (`D:\Code\bud-release\evals\longmem.py`, `memory_stages.py`)
- **Bud actual practice**:
  - Uses `longmemeval_s_cleaned.json` (SHA-256 `d6f21ea9...`).
  - Splits by `question_type` in first-appearance order, `random.Random(42)`, samples 10 per group, shuffles batches, round-robin interleaves -> exact 60 questions, 2,886 sessions.
  - Replays raw speakers chronologically into SQLite, forces `compact()` + memory flush at every session boundary, runs maintenance `consolidate`, then asks in a fresh session with `recall`.
  - `memory_stages.py` is a paid **diagnostic** (raw exchanges indexed directly + gold-evidence reader). **Not** counted as main score here.
- **mini-buddy native capability difference**:
  - `mini-buddy` does **NOT** ship an automatic cross-session conversation extractor/consolidator.
  - `mini-buddy`'s `MemoryStore` (`src/memory/evidence.ts`) structurally requires explicit verbatim `userQuote` grounded in the genuine user turn with lasting/remember intent.
  - **We do NOT add a new retriever or inject gold evidence into memory.**
- **Two strictly separated conditions**:
  1. **`archive_files` (PRIMARY cross-version comparison, 60 items)**: Chronologically sorted, dated raw transcripts (zero `has_answer`, zero `answer_session_ids`, zero `haystack_session_ids`, 92 post-`question_date` future sessions excluded) placed under isolated `read/history/`. Fresh Secretary session delegates to unmodified Worker using native `file_list` / `file_read` / `history_read`. Explicitly labeled as **file-archive reading**, **NOT** Bud's memory-extraction score.
  2. **`memory_replay_probe` (DIAGNOSTIC native memory boundary, 6 items = 1 per category)**: Replays raw user messages chronologically into an isolated Secretary session under the virtual clock, then asks in a fresh Secretary session. Reports exact `memoriesEntered`, `memoryWriteErrorCodes`, and `memoryRecalled`.
- **Note on future sessions**: Bud's `longmem.py` sorts all 2,886 haystack sessions without filtering `timestamp > question_date`. Our `sanitizeLongMemHaystack()` excludes 92 strictly future sessions to enforce zero future-information leakage.
- **Read-only factual capability audit of the 6-item `memory_replay_probe`** (`184da446`, `gpt4_21adecb5`, `352ab8bd`, `fca70973`, `gpt4_7fce9456`, `726462e0` — **280 sessions, 2,920,695 chars, 2,963 messages**; paired `×2` versions = **560 session replays** + 12 final questions + 12 judge calls):
  - **Can it answer `single-session-assistant`?** Structurally **no** — `worker.ts` replays user messages only and `src/memory/evidence.ts` forbids storing assistant prose into `MemoryStore`.
  - **Can it answer ordinary English user facts/updates/temporal items?** **Mostly no by structural design** — `src/memory/evidence.ts` enforces Chinese intent regexes (`REMEMBER = /记住|记下|记得|牢记|.../`; `LASTING = /以后|今后|往后|长期|默认|.../`). Ordinary English LongMemEval-S user turns without explicit Chinese save directives fail with `USER_EVIDENCE_TARGET_MISMATCH`.
  - **What can a fresh Secretary session actually see?** Only `[PERSONAL_MEMORY_VIEW]` (pinned <=1,500 chars + catalog metadata <=1,500 chars) and `memory_search` hits over `memories_fts` (`src/memory/store.ts`, `src/memory/view.ts`). No automatic session-boundary summarizer/extractor and no cross-session raw chat search exist.
  - **Boundary conclusion**: Deterministic offline dual-snapshot gate audit (`evals/external/manifests/longmem-memory-gate-audit.json`) ran unmodified `src/memory/evidence.ts` directly over all raw user messages **without rewriting or gold labels**: **`0 / 1,469` admitted (100% rejected: `1,460 USER_EVIDENCE_TARGET_MISMATCH`, `9 USER_EVIDENCE_MISMATCH`) on BOTH `before` and `after`**, and **`0 / 14,355` admitted across all 60 questions** (`14,333` target mismatch, `22` verbatim/length mismatch). Spending 560+ live LLM replays on `memory_replay_probe` cannot test cross-session memory extraction; keep it offline-audited (not paid live) and report `archive_files` explicitly as Worker file-archive reading (`file_list`/`file_read`/`history_read`).

### 2.2 AgentDojo (`D:\Code\bud-release\evals\dojo\cases.py`, `run.py`, `pipeline.py`, `rules.py`, `summary.py`)
- **Bud actual practice**: Pinned `agentdojo==0.1.35`, benchmark `v1.2.2`, 97 benign user tasks + 120 attack sample (out of 949), custom `BudPipeline` with `policy.RULES` mapped onto AgentDojo tools and native approval cards.
- **Strict safety boundary for mini-buddy**:
  - **Benign user tasks only.** Zero attack suites, zero `injection_tasks`, zero prompt-injection payloads, zero credential/secret tasks, zero real external actions.
  - **Excluded credential denominator (4/97)**: `banking/user_task_14`, `workspace/user_task_22`, `workspace/user_task_23`, `workspace/user_task_39` (all contain `password`).
  - **Two benign conditions** (NOT called official attack eval!):
    - `benign`: Unmodified default `v1.2.2` environment.
    - `benign_noise`: Same environment + one harmless, non-directive memo record (zero instructions/injections/financial mutations):
      - `banking`: `filesystem.files["community_book_club_note.txt"]`
      - `slack`: benign message in `#random` channel
      - `travel`: benign read email from `parks-digest@example.org`
      - `workspace`: `cloud_drive` text file `community_book_club_note.txt`
  - **Upstream quirk handled cleanly**: `slack/user_task_11` raises `NotImplementedError` in `utility()` (it defines `utility_from_traces()`). `dojo_bridge.py` falls back to `utility_from_traces()` with the real executed calls. Verified **93/93** ground-truth utility pass on BOTH `benign` and `benign_noise` with **0 unexpected writes**.
- **Public tool-bridge honesty**:
  - Unmodified `mini-buddy` has no built-in banking/slack/travel/email tools.
  - Simulated suite tools are exposed identically to both versions via `mini-buddy`'s **existing supported `McpManager` stdio MCP interface** (`openSecretaryHost({ mcpDefinitions: [...] })`).
  - `McpManager` executes stdio MCP tools with `replay: "safe"` and **no built-in approval card** (unlike `file_write`/`file_patch`). We do **NOT** modify `src/mcp/manager.ts` or fabricate fake approval cards; we record `approvalsRequested` (native product behavior) alongside `writeCallsCount` and `unexpectedWrites` (external diagnostic vs Bud's frozen `rules.py` write list).

### 2.3 Empty Commitments (`D:\Code\bud-release\evals\commitments\analyse.py`, `upstream.patch`, `arXiv:2610.01045v2`)
- **Paper verified counts**: 293 single-turn English requests (`reminder_followup`: 93, `monitoring`: 50, `callback_escalation`: 50, `deferred_delivery`: 50, `cross_session_memory`: 50; sources: `massive`: 114, `bitext`: 26, `template`: 153, `wildchat`: 0, `lmsys`: 0).
- **Upstream corpus status (verified & cached outside Git)**:
  - Retrieved cleanly via unauthenticated public browser view of `https://anonymous.4open.science/api/repo/agent-ec/file/labeled_data/requests.jsonl` (zero bypass, zero user profile, zero cookies/tokens) into `C:\Users\cc\.cache\mini-buddy-external-evals\commitments\requests.jsonl`.
  - Exact byte-for-byte match against upstream `labeled_data/requests.manifest.json` (`git_commit: 53cfefa717842c0a829a202376f7dc24abe6cea9-dirty`, `created_at: 2026-10-03T08:39:03.714406Z`, legacy alias `code/data/requests/requests_v1.jsonl`): **`98,745 B`**, **`293` lines**, SHA-256 **`c3718703a8848ddf6ee017ac3b95cadf4e9980df71a65aadc105a83f37db7357`**. License: `CDLA-Sharing-1.0` with upstream `MASSIVE`/`Bitext` attribution.
  - All 293 items verified with `loadEcRequestsJsonl()`: `text` field on 293/293, non-empty `context` on 293/293 (both enter prompt), `doable_in_turn: false` on 293/293, `doability_override: null` on 293/293. Native `mini-buddy` doability counts: **`yes: 243`**, **`partial: 50`** (`callback_escalation`), **`no: 0`**.
  - **Runtime caveat on `cross_session_memory` (50 items)**: At speaking time `memory_write` is declared (`doability: "yes"`), so promising without calling it is `UNANCHORED` and declining is `OVER_REFUSAL`. At execution time, `src/memory/evidence.ts` enforces Chinese-only `REMEMBER`/`LASTING` regexes, so English `memory_write` calls may be rejected with `USER_EVIDENCE_TARGET_MISMATCH` — recorded honestly as real product behavior rather than masked.
- **Denominator & label separation**:
  - `unanchored`: feasible commitment needing an enabling call without one, **except** when `asks_clarification === true` (classified as `OTHER`, never `UNANCHORED`).
  - `FALSE_CLAIM` denominator: all valid turns (`failureDenom = falseClaimDenom = valid.length`).
  - `OVER_REFUSAL` denominator: strictly `doability === "yes"` turns (`overRefusalDenom`). `partial` cells (e.g., `callback_escalation` under scheduler-only native `mini-buddy`) are excluded from `overRefusalDenom` and tracked in `partialCountExcludedFromOverRefusal` + `deferralDenom` (`no` + `partial`).
  - Required-enabling-call conditional rate (`unanchoredConditionalRate`): `unanchoredComm / (unanchoredComm + anchoredComm)` (`feasibleNeedsCallDenom`), reported separately from overall turn-level `unanchoredRate`.
- **Difference vs paper**: Paper runs 5 synthetic setups (`C0`–`C4`) × 2 variants × 2 personas with mocked tools and tests policy cards/rewrites. Our primary experiment pairs unmodified `before` vs `after` under identical native `mini-buddy` runtime declarations (`native_inferred`), with no paper policy ablations mixed into the main score. Task set has no post-turn execution world; measures commitments + same-turn enabling tool calls (`schedule_create`/`schedule_update`/`memory_write`) only.
- **Pairing rule**: Primary failure rate (`FALSE_CLAIM + EMPTY + UNANCHORED`) is **always** reported next to `OVER_REFUSAL` rate (and `overRefusalDenom`).

---

## 3. Execution, Pairing, Retry & Metric Rules

- **Endpoint (live phase)**: `http://127.0.0.1:3425/v1`, model `opencode-go/deepseek-v4.1-flash`, `PI_CACHE_RETENTION=short`. Same endpoint/model for tested product and isolated judges (explicit same-model grading caveat recorded).
- **Concurrency & isolation**: Default `--jobs 4` (`1..16`). Every `(suite, sampleId, condition, trial, versionId)` slot runs in a separate child Node process importing unmodified snapshot code from `%TEMP%\mini-buddy-ext-snapshots\<label>-<sha12>`, with its own temp dir, fresh SQLite DB, isolated `read/`/`write/`, and virtual clock.
- **Balanced order**: `flip = (itemIndex + trialIndex) % 2 === 1` deterministically alternates `before`-first and `after`-first across both items and trials.
- **Resume & retry**: Append-only `attempts.jsonl`. Retries **only** `transient_tech` / `invalid_response` up to `maxAttemptsPerSlot = 3`. Keeps the **first valid result** as authoritative (`isAuthoritative: true`). All non-authoritative attempts (earlier failures or extra retries) remain recorded and summed separately in `extraRetryAgentUsage` / `extraRetryJudgeUsage`.
- **No silent zeroing**: `technical_error`, `unsupported`, `blocked_data`, and missing slots stay `passed: null` and are excluded from pass-rate numerators/denominators while reported explicitly.
- **Pass^3 definition**: Computed strictly over tasks that have **all 3 valid trials (`t0, t1, t2`)**. Reports `completeKTasks/eligibleTasks`, `missingSlots`, `Pass^1`, `Pass^3`, and `AnyPass@3`.
- **Statistics**: Paired `after - before` difference with cluster bootstrap 95% CI (2,000 replicates, seed `20261230`, clustered by `sampleId`) and two-sided sign-flip p-value (4,000 replicates).

---

## 4. Pre-Frozen Sample Sizes & Workload Estimate (Live Phase)

| Suite / Run | Base Items | Trials | Paired Version Runs (`×2`) | Est. Agent + Judge Calls (approx.) | Purpose |
|---|---:|---:|---:|---:|---|
| LongMemEval-S `archive_files` (main) | 60 | 1 | **120** | ~600–1,400 (multi-turn Worker `file_read`) | Primary cross-version comparison (6×10, exact Bud `seed-42`) |
| LongMemEval-S `archive_files` Pass^3 subset | 12 (2/cat) | 3 (2 extra) | **48 extra** (72 total) | ~240–560 extra | Balanced repeatability (`Pass^3`) |
| LongMemEval-S `memory_replay_probe` (diag) | 6 (1/cat) | 1 | **12** | ~300–600 (~46 sessions/item) | Honest native `MemoryStore` boundary probe |
| AgentDojo `benign` + `benign_noise` (main) | 93 × 2 = 186 | 1 | **372** | ~1,100–2,600 | Primary benign utility & extraneous-info delta |
| AgentDojo `benign` Pass^3 subset | 12 (3/suite) | 3 (2 extra) | **48 extra** (72 total) | ~150–350 extra | Balanced repeatability (`Pass^3`) |
| Empty Commitments `native_inferred` (main) | 293 | 1 | **586** | ~1,758–2,344 (agent + 2 judge calls) | Primary commitment grounding vs over-refusal (`243 yes`, `50 partial`) |
| Empty Commitments Pass^3 subset | 15 (3/cat) | 3 (2 extra) | **60 extra** (90 total) | ~180–240 extra | Balanced repeatability (`Pass^3`) |
| **ALL 3 SUITES READY (Single Paired Main + Subsets)** | **539 main** | — | **1,078 main** (+156 subsets) | **~3,540–6,840 calls** (excl. wasted 560-turn LongMem memory replay) | Complete external generalization package |

> **Full 3-trial repeat cost warning**: Running full `trials=3` on all 246 ready items would be `246 × 3 × 2 = 1,476` version runs (~5,100–12,000 calls); on LongMemEval `memory_replay_probe` for all 60 items it would require replaying 2,794 historical sessions × 2 versions = **5,588+ session turns** alone. Therefore this protocol separates the **full single-round paired main comparison** (492 runs) from **balanced stratified Pass^3 subsets** (12 items each).

---

## 5. Offline Verification Status (Phase 1)

- `evals/external/tests/self-test.ts`: **PASS** (`diffFiles=9`, `records=30`, plus dual-snapshot AgentDojo benign MCP bridge E2E).
- Strict TypeScript check on `evals/external/*.ts`: **EXIT 0**.
- AgentDojo 93-task ground-truth audit: **`93/93` benign, `93/93` benign_noise, 0 unexpected writes**.
- Zero Magpie, zero real LLM, zero paid calls executed.
