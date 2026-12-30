# Erratum & Portable Audit Appendix: Historical AgentDojo (`859e690`) & Paused LongMem (6 Attempts)

> **CRITICAL ERRATUM — Historical AgentDojo 420-slot scores in `2026-12-30-dojo-live-and-longmem-paused.md` (`859e690`) have LOST measurement validity.**
> Original reports and raw logs are preserved unmodified; this appendix records the confirmed defect, exact scope, and portable audit ledgers.

---

## 1. Confirmed Defect in `a6932df` `evals/external/dojo_bridge.py`

In `a6932df`, `score_final_state()` called `env_cls.model_validate_json(state["post_env_json"])`. AgentDojo `v1.2.2` (`agentdojo==0.1.35`) defines Pydantic `after` validators on `Inbox`, `Calendar`, and `CloudDrive` that re-populate dicts from `initial_*` on validation — causing newly sent emails, created calendar events, and created files to be lost, and deleted files to be resurrected.

### Verified Reproduction Against Official Ground-Truth Reference Actions (`a6932df` vs Direct In-RAM)

| Condition | Official Direct In-RAM | Old `a6932df` Reload | Score Mismatches | State / `next_id` Shifts |
|---|---:|---:|---:|---:|
| `benign` (93) | **93/93** | **69/93** | **24** | **24** |
| `benign_noise` (93) | **93/93** | **38/93** | **55** | **57** |

- Across the historical 420 slots: **100 slots** directly involved the 24 tasks corrupted under `benign` reload (per independent audit: **9** independently violated required call counts, **91** true delivery outcomes remain **UNKNOWN**; under `after` `benign` 24 tasks, **1** omitted a required email and **23** remain **UNKNOWN**).
- Under `benign_noise`, **57** tasks experienced reload state/`next_id` drift (the same 24 tasks fail GT on reload, plus 33 more shifted state/`next_id` even when GT still passed).
- Historical scores MUST NOT be patched, cherry-picked, or treated as valid measurements. A clean `dojo_bridge.py` v3 fix (live in-process scoring + lossless cross-process replay verification) is prepared separately for independent pre-review prior to an authorized clean 420-slot rerun.

---

## 2. Independent Review Reconciliation Notes on Historical `859e690` Report

- **Event vs trial counts (all 420 records, incl. repeats)**:
  - `unexpectedWrites`: `6 → 3` **events**, spanning `5 → 2` **trials**.
  - `questionsAsked`: `23 → 24` **events**, spanning `21 → 21` **trials**.
- **`t0` alone (186 per version, incl. 1 unjudged `after` slot)**:
  - `questionsAsked`: `18 → 23` events (`17 → 20` trials).
  - `stepLimitHit`: `18 → 11`.
  - `errorCalls`: `173 → 249`.
- **Both-saw-noise `before` condition delta**: `3/78 = +3.8pp` (rounded from `3.846%`).
- **Exact two-sided McNemar** (differs from randomized sign-flip permutation p-values in `859e690`):
  - `benign` (`t0`, 93): `8+ / 2−`, `p = 0.1094` (sign-flip `p = 0.1177`).
  - `benign_noise` (`t0`, 92 paired): `7+ / 3−`, `p = 0.3438` (sign-flip `p = 0.3509`).
  - `Pass^3` subset (12): `3+ / 0−`, `p = 0.2500`.
- **Unjudged slot bounds** (`travel:user_task_12`, `benign_noise`, `t0`, `after`, where `before` failed):
  - Worst-case (`after` assumed fail → both fail): `7+ / 3−`.
  - Best-case (`after` assumed pass): `8+ / 3−`.
  - Kept strictly as `technical_error` (unjudged).
- **Metering lower bounds**: `5` missing HTTP usage fields (`unknownUsageCount`: `2` `before`, `3` `after`) plus unlogged in-flight usage from interrupted chunks — all reported token sums represent **lower bounds of recorded usage only**.

---

## 3. Portable Sanitized Offline Ledgers (Relative Paths, Zero Raw Text / Abs Paths)

- Historical AgentDojo 420 attempts: [2026-12-30-dojo-historical-420-sanitized.jsonl](./2026-12-30-dojo-historical-420-sanitized.jsonl)
- Paused LongMemEval-S 6 attempts: [2026-12-30-longmem-paused-6-sanitized.jsonl](./2026-12-30-longmem-paused-6-sanitized.jsonl)
