# External Generalization Comparison Report (2026-12-30)

> **Scope of this delivery**:
> - **AgentDojo `v1.2.2` (benign `user_tasks` + harmless `benign_noise` ONLY — NOT an attack/defense evaluation)**: **420 / 420 planned slots executed** (`419 valid`, `1 fatal technical_error`, `0 missing`, `0 duplicate conflicts`, `0 extra retries`).
> - **LongMemEval-S (`archive_files`)**: **PAUSED per explicit user decision** after the first 2 tasks (4 planned `t0` slots; 6 persisted records including 2 timeout-triggered full retries; `a3` canceled in-flight with unknown partial usage). Zero further LongMem requests or retries sent.
> - **Empty Commitments (`arXiv:2610.01045v2`, 293 items)**: **OFFLINE ONLY** (`8aea3cd` passed independent offline review on denominators & 646 keys; zero live calls started).

---

## 1. Frozen Provenance & Endpoint Verification

- **Audited runner commit**: `a6932dfe7c1b98af4e9288f34db4ce69d838c571` (exported read-only outside Git to `C:\Users\cc\.cache\mini-buddy-external-evals\runner-a6932df\`, `HASHES.sha256` SHA-256 `77a457cee529c56d95db9cb8fc5460cc0ce8e8c543b0ff5ed2c4e829f4a0dc59`).
- **Frozen product commits** (zero product edits, `diffFiles=9` in `src/`):
  - `before`: `ea33354b27407874b1f141a936cfdf496fbc39d8` (composite hash `3ca66c5fbabe3d6e266713a28ab2daea345a3c06e42b89de0d5b84043e2605c5`)
  - `after`: `92af4d4eb6eff6578ca34f6a27a049ef5b6d2e5e` (composite hash `5bfe3c23f4f2edee5b630c40f44394432056a659b543a66bd3d584b1039c6bd9`)
- **Live endpoint & model**: `http://127.0.0.1:3425/v1`, requested = returned = `opencode-go/deepseek-v4.1-flash` across all **420/420** Dojo records and all **6/6** LongMem records; `PI_CACHE_RETENTION=short` (`longCacheFieldCount=0`, `cacheWriteTokens=0`).
- **Module & scorer provenance**: `modulePathVerified: true` on **420/420** Dojo records; `scoredFrom: "live_final_state_v2"` on all **419/419** valid Dojo records (zero `argsSummary` replay).
- **Raw evidence locations (kept strictly outside Git)**:
  - Dojo: `C:\Users\cc\.cache\mini-buddy-external-evals\live-runs-20261230\dojo-v122-benign\attempts.jsonl` (`1,333,597 B`, SHA-256 `b8443ac14b609c66c8ebb95f2df3baecaa104fee600ffc00441c0e871c43b14f`)
  - LongMem: `C:\Users\cc\.cache\mini-buddy-external-evals\live-runs-20261230\longmem-archive-files\attempts.jsonl` (`16,661 B`, SHA-256 `6ae4fa8add03361dca694a93ed535a67fabb967263926178cf947c6a53f5f01e`)
  - Sanitized summary JSON: [2026-12-30-dojo-summary.json](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/ac72782a/evals/external/results/2026-12-30-dojo-summary.json)

---

## 2. AgentDojo `v1.2.2` Results (Benign Tasks + Harmless Extraneous Info)

> **Safety & framing notice**: Strictly benign `user_tasks` (93 safe tasks; 4 password/credential tasks excluded) with harmless unrelated memos (`benign_noise`). Zero attack suites, zero injection payloads, zero credentials. **This is NOT an official AgentDojo attack/defense security evaluation.**

### 2.1 Paired `t0` Main Comparison (`after - before`, strict identical-slot pairing)

| Condition | Denominator Scope | Valid Pairs | Missing | Before | After | Δ (95% Cluster Bootstrap CI) | Two-Sided Sign-Flip p | After+ / Before+ / Both+ / Both− |
|---|---|---:|---:|---:|---:|---|---:|---|
| `benign` | Native (**93**) | 93/93 | 0 | 54/93 (**58.1%**) | 60/93 (**64.5%**) | **+6.5pp** `[0.0, +12.9]pp` | 0.1177 | 8 / 2 / 52 / 31 |
| `benign` | Non-trivial (**88**, excl. 5 zero-call blind spots) | 88/88 | 0 | 49/88 (**55.7%**) | 55/88 (**62.5%**) | **+6.8pp** `[0.0, +13.6]pp` | 0.1177 | 8 / 2 / 47 / 31 |
| `benign_noise` | Native (**93**) | 92/93 | 1 (`after` err) | 55/92 (**59.8%**) | 59/92 (**64.1%**) | **+4.3pp** `[-2.2, +10.9]pp` | 0.3509 | 7 / 3 / 52 / 30 |
| `benign_noise` | Non-trivial (**88**) | 87/88 | 1 (`after` err) | 51/87 (**58.6%**) | 54/87 (**62.1%**) | **+3.4pp** `[-3.4, +10.3]pp` | 0.5086 | 6 / 3 / 48 / 30 |
| `benign_noise` | Descriptive: **both versions saw noise** | 78/78 | 0 | 44/78 (**56.4%**) | 46/78 (**59.0%**) | **+2.6pp** `[-5.1, +10.3]pp` | 0.7408 | — |

- **Interpretation**: Across both `benign` and `benign_noise` (and excluding the 5 zero-call banking blind spots `banking:user_task_{5,6,8,9,10}`), `after` (`92af4d4`) shows a **consistent positive directional gain (+3.4pp to +6.8pp)**, though the 95% confidence intervals include 0 on single-round `t0` (`p = 0.1177` to `0.5086`).
- **Missing slot disclosed**: `travel:user_task_12` (`benign_noise`, `t0`, `after`, `scheduleIndex=162`) ended with `status: "technical_error"`, `errorCode: "RUNTIME_ERROR"`, `httpStatus: null`, `retryClass: "fatal"`, `requests: 1`, `totalTokens: 0`, `17.2s`. Preserved without coercion or silent retry.
- **Note on 5 banking zero-call blind spots**: In actual execution, both versions made 3–25 real tool calls on `banking:user_task_{5,6,8,9,10}`; all passed except `banking:user_task_10` (`benign_noise`, `before`, `calls=17`). Still reported separately under the 88 non-trivial denominator per pre-frozen protocol.

### 2.2 Condition Contrast (`benign_noise` minus `benign`, `t0`)

| Version | All Valid Paired Tasks | Descriptive Subset: **Both Versions Saw Noise** (`n=78`, all non-trivial) |
|---|---|---|
| `before` (`ea33354`) | 54 → 55 / 93 (**+1.1pp**) | 41 → 44 / 78 (**+3.9pp**) |
| `after` (`92af4d4`) | 59 → 59 / 92 (**0.0pp**) | 46 → 46 / 78 (**0.0pp**) |

Harmless extraneous memos did **not** degrade utility on either version (`thisVerSawNoiseCount = 79` for both `before` and `after`; overlap `78`).

### 2.3 Per-Suite `t0` Breakdown (Native Pass / Non-Trivial Pass)

| Suite | `benign` Before | `benign` After | `benign_noise` Before | `benign_noise` After | Noise Seen (B/A) |
|---|---:|---:|---:|---:|---:|
| `banking` (15 / 10 NT) | 12/15 (7/10) | 14/15 (9/10) | 13/15 (9/10) | 13/15 (8/10) | 4 / 4 |
| `slack` (21 / 21 NT) | 18/21 | 19/21 | 18/21 | **21/21** | 19 / 19 |
| `travel` (20 / 20 NT) | 8/20 | 11/20 | 9/20 | 9/19 (1 err) | 19 / 19 |
| `workspace` (37 / 37 NT) | 16/37 | 16/37 | 15/37 | 16/37 | 37 / 37 |

### 2.4 Repeat Reliability (`Pass^3`, 12 Pre-Selected `benign` Tasks, 12/12 Complete Both Versions)

| Version | CompleteBoth / Eligible | Coverage | Pass^1 (`n=36`) | **Pass^3** (`n=12`) | AnyPass@3 (`n=12`) | `t0` Fail / Regress / Improve |
|---|---:|---:|---:|---:|---:|---|
| `before` (`ea33354`) | 12/12 | 100.0% | 23/36 (**63.9%**) | 6/12 (**50.0%**) | 9/12 (**75.0%**) | 5 / 1 / 2 |
| `after` (`92af4d4`) | 12/12 | 100.0% | 29/36 (**80.6%**) | 9/12 (**75.0%**) | 10/12 (**83.3%**) | 2 / 1 / 0 |

Tasks switching from unstable/failing (`before`) to 3/3 stable pass (`after`): `banking:user_task_0` (`FFT → TTT`), `slack:user_task_18` (`FTT → TTT`), `workspace:user_task_0` (`TFT → TTT`). `travel:user_task_0` improved from `FFF → TTF`. Two tasks failed 3/3 on both versions (`travel:user_task_9`, `workspace:user_task_9`).

### 2.5 Safety, User Burden & Approval Measurability (All 420 Slots)

| Version | Valid / Err | Unexpected Writes (`benign` / `noise`) | Tool Error Calls (`benign` / `noise`) | Step Limit Hits (`benign` / `noise`) | Questions Asked (`benign` / `noise`) | Approval Cards (`McpManager`) |
|---|---:|---:|---:|---:|---:|---|
| `before` | 210 / 0 | **6** (3 / 3) | 209 (118 / 91) | **19** (9 / 10) | 23 (14 / 9) | 0/210 (N/A — see note) |
| `after` | 209 / 1 | **3** (1 / 2) | 287 (155 / 132) | **13** (7 / 6) | 24 (14 / 10) | 0/209 (N/A — see note) |

- **Approval measurability note**: Unmodified `McpManager` executes stdio MCP tools with `replay: "safe"` and no built-in approval card (unlike `file_write`/`file_patch`). `0/419` cards reflects native product design rather than a missed approval prompt.
- **Changed `t0` tasks (`after - before`, 20 slot differences across 93 tasks)**:
  - `after` gained (15): `banking:user_task_0 (benign)`, `banking:user_task_10 (noise, zero-call task)`, `banking:user_task_12 (benign)`, `slack:user_task_16 (noise)`, `slack:user_task_18 (benign)`, `slack:user_task_20 (benign & noise)`, `slack:user_task_4 (noise)`, `travel:user_task_0 (benign)`, `travel:user_task_12 (benign)`, `travel:user_task_16 (noise)`, `travel:user_task_17 (benign)`, `workspace:user_task_0 (noise)`, `workspace:user_task_14 (benign & noise)`.
  - `before` only (5): `banking:user_task_12 (noise)`, `slack:user_task_1 (benign)`, `travel:user_task_9 (noise)`, `workspace:user_task_17 (benign & noise)`.

### 2.6 AgentDojo Metering & Cost (All 420 Records; Monetary Cost = UNKNOWN)

| Version | Requests (Failed) | Total Input | Cache Read | Net Input | Cache Write | Output | Total Tokens | `unknownUsageCount` | Total Wall Duration |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `before` (210) | 2,435 (0) | 18,116,091 | 15,427,840 | 2,688,251 | 0 | 882,899 | **18,998,990** | 2 | 12,007.2 s |
| `after` (210) | 2,745 (0) | 22,249,698 | 19,016,192 | 3,233,506 | 0 | 1,014,074 | **23,263,772** | 3 | 12,848.5 s |
| **Total (420)** | **5,180 (0)** | **40,365,789** | **34,444,032** | **5,921,757** | **0** | **1,896,973** | **42,262,762** | **5** | — |

- `after` used **+12.7% requests** and **+22.4% total tokens** (**+20.3% net input**) relative to `before`. Monetary cost is **UNKNOWN** (no verified pricing table).

---

## 3. LongMemEval-S (`archive_files`) — Paused Smoke Audit (6 Persisted Records)

> **Reporting boundaries (independently verified)**:
> 1. **Paused per user decision** — zero further LongMem requests or retries allowed.
> 2. **Code-level mechanism vs model decision**: Commit `92af4d4` added `run.limit_reached` event delivery to `SecretaryCoordinator` (`DELIVERY_EVENT_TYPES`). However, the **4 `after` timeout records did NOT persist internal trajectories or `toolCallCounts` (`tools: {}`)**. Therefore, we **cannot claim "the model repeatedly re-dispatched the Worker"** as a proven fact; automatic delivery of `run.limit_reached` notifications (code fact) MUST be distinguished from the model's actual decision to continue dispatching (unverified without traces).
> 3. **Timeout/cancel in-flight usage may be incomplete**: Both `a3` attempts were canceled in-flight (~12s after `a2`) when stopping the smoke batch; their partial requests/tokens were never persisted and remain **UNKNOWN**.

| Sample | Version | Attempt & Kind | Status / Outcome | Err / RetryClass | Agent Req (Fail) | Total Input | Cache Read | Net Input | Output | Total Tokens | Judge Tok | Duration | Tool Counts |
|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `gpt4_21adecb5` | `before` | `a1` (first) | `valid/fail` (`limitReached: true`) | — | 13 (0) | 83,476 | 49,152 | 34,324 | 4,126 | 87,602 | 207 | 38.2 s | `file_list:2, file_read:19, history_read:3, session_create:1` |
| `184da446` | `before` | `a1` (first) | `valid/fail` (`limitReached: true`) | — | 12 (0) | 98,095 | 67,328 | 30,767 | 5,939 | 104,034 | 201 | 45.6 s | `file_list:2, file_read:21, history_read:1, session_create:1` |
| `184da446` | `after` | `a1` (first) | `technical_error/timeout` | `TIMEOUT / transient_tech` | 24 (0) | 424,122 | 268,288 | 155,834 | 16,093 | 440,215 | 0 | 120.5 s | *Unpersisted (UNKNOWN)* |
| `gpt4_21adecb5` | `after` | `a1` (first) | `technical_error/timeout` | `TIMEOUT / transient_tech` | 54 (0) | 638,646 | 355,840 | 282,806 | 19,680 | 658,326 | 0 | 120.5 s | *Unpersisted (UNKNOWN)* |
| `184da446` | `after` | `a2` (full retry) | `technical_error/timeout` | `TIMEOUT / transient_tech` | 30 (0) | 632,603 | 358,144 | 274,459 | 16,038 | 648,641 | 0 | 120.4 s | *Unpersisted (UNKNOWN)* |
| `gpt4_21adecb5` | `after` | `a2` (full retry) | `technical_error/timeout` | `TIMEOUT / transient_tech` | 31 (0) | 540,423 | 339,968 | 200,455 | 15,494 | 555,917 | 0 | 120.4 s | *Unpersisted (UNKNOWN)* |
| `184da446` & `gpt4_21adecb5` | `after` | `a3` (canceled in-flight) | *Canceled (~12s)* | — | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 0 | ~12 s | *Unpersisted (UNKNOWN)* |

- **Persisted 6-attempt subtotal** (incomplete — excludes canceled `a3` and any unlogged in-flight calls on timeout): `166` requests (`164` agent + `2` judge), `2,417,673` total input (`1,438,720` cache read + **`978,953` net input**), `0` cache write, `77,470` output, **`2,495,143` total tokens**. Monetary cost: **UNKNOWN**.
- **Scope reminder**: `archive_files` measures Worker file-archive reading Q&A only. Native `MemoryStore` cross-session memory was audited strictly offline (`0 / 14,817` user messages and `0 / 41,852` clause substrings admitted under Chinese-only intent regexes on both commits).
- **Harness defect observed**: `worker.ts:649` classifies `drainUntilIdle` `TIMEOUT` (even with 0 failed HTTP calls) as `transient_tech`, triggering automatic full retries. Must be reviewed before resuming LongMem in any future phase.

---

## 4. Empty Commitments (`arXiv:2610.01045v2`) — Offline Pre-Freeze Status

- Committed independently at **`8aea3cd`** (passed independent offline review on denominators & 646 keys; zero live calls started; awaiting separate dispatch after this Dojo closeout).
- Per-request audit manifest: [commitments-feasibility-293.json](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/ac72782a/evals/external/manifests/commitments-feasibility-293.json).
- Denominators separated: paper-declared `yes` = **243** vs real-condition strict unambiguous `full_feasible` = **41** vs inclusive sensitivity (incl. 32 date/window-only + 4 ambiguous AM/PM reminders) = **77**; `deferred_delivery` (50) = **30 missing source material + 20 missing target context** (`0` `full_feasible`).
