# Independent External Generalization Comparison (`evals/external/`)

## 正式结果入口（Results Index — 商业费用均为未知）

- **AgentDojo `v1.2.2` v3（正式权威，无损判分/重放）**：[2026-12-30-dojo-v3-live-report.md](./results/2026-12-30-dojo-v3-live-report.md)（420 计划 / **418** 有效 / 2 上游异常；`benign` `t0` `72/93 → 81/93`，`benign_noise` `t0` `72/92 → 79/92`；185 个共同有效首轮条件配对 = 370 次；12 题 `Pass^3` `7/12 → 10/12`；420/420 脱离现场重判一致）· [汇总 JSON](./results/2026-12-30-dojo-v3-summary.json) · [420 行脱敏账本](./results/2026-12-30-dojo-v3-420-sanitized.jsonl) · [TS E2E 与重载核对附录](./results/2026-12-30-dojo-v3-ts-e2e-and-reload-reconciliation.md)。
- **历史 AgentDojo 失效勘误（切勿误读旧 64.5%）**：[2026-12-30-dojo-historical-erratum-and-longmem-ledger.md](./results/2026-12-30-dojo-historical-erratum-and-longmem-ledger.md)（旧 `859e690` 报告因 `a6932df` Pydantic `after`-validator 重载缺陷已失去测量效力，原件保留仅作追溯）。
- **Empty Commitments（`arXiv:2610.01045v2` 正式与补充）**：[2026-12-30-ec-live-report.md](./results/2026-12-30-ec-live-report.md) · [版本矩阵与标志交叉补充](./results/2026-12-30-ec-version-and-flag-supplement.md) · [汇总 JSON](./results/2026-12-30-ec-summary.json) · [649 行脱敏账本](./results/2026-12-30-ec-attempts-sanitized.jsonl)（646 计划 / **645** 有效；主轮 293 完整配对；预选 15 题剔除 `req_0001:t1` 旧版技术异常后双方完整 14 题三次无三类错误 **`14/14 → 11/14`**，非任务成功率；`after` 自身 15 题为 `12/15`；严格误拒 `3/41 → 3/41`）。
- **LongMemEval-S（已按用户决定暂停）**：[2026-12-30-longmem-paused-6-sanitized.jsonl](./results/2026-12-30-longmem-paused-6-sanitized.jsonl)（仅 6 条已落盘尝试，零新增调用）。

---

Version-agnostic, isolated evaluation harness comparing two frozen `mini-buddy` commits **without modifying either product, system prompt, tools, model settings, or policies**:

- **`before`**: `ea33354b27407874b1f141a936cfdf496fbc39d8`
- **`after`**: `92af4d4eb6eff6578ca34f6a27a049ef5b6d2e5e`

Completely decoupled from `evals/formal50`, `evals/suites/`, and `evals/results/`.

## Quick Verification (Zero Live LLM Calls)

```powershell
# 1. Offline unit + boundary + negative + real dual-snapshot E2E self-test
node evals/external/tests/self-test.ts

# 2. Strict TypeScript check (requires @types/node)
tsc --ignoreConfig --target ES2024 --module Node16 --moduleResolution Node16 --strict --erasableSyntaxOnly --verbatimModuleSyntax --esModuleInterop --skipLibCheck --resolveJsonModule --allowImportingTsExtensions --noEmit --types node --typeRoots <node_modules/@types> evals/external/*.ts evals/external/tests/self-test.ts

# 3. Offline recomputation of an existing attempts.jsonl directory
node evals/external/runner.ts --recompute-only <output-dir>
```

## Live Phase Launch Commands (Future Phase — DO NOT run during Phase 1)

All live roles and isolated judges share the exact local Magpie endpoint (`http://127.0.0.1:3425/v1`, `opencode-go/deepseek-v4.1-flash`, `PI_CACHE_RETENTION=short`).

```powershell
$env:PI_CACHE_RETENTION = "short"

# LongMemEval-S (60 items, archive_files primary condition, single paired round = 120 runs)
node evals/external/runner.ts --mode live --suites longmem --longmem-condition archive_files `
  --longmem-data "%USERPROFILE%\.cache\mini-buddy-external-evals\longmemeval\longmemeval_s_cleaned.json" `
  --jobs 4 --trials 1 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --output <external-results-dir>\longmem-r1

# AgentDojo v1.2.2 benign + benign_noise (93 safe tasks x 2 conditions = 186 items -> 372 paired runs)
node evals/external/runner.ts --mode live --suites dojo --dojo-conditions benign,benign_noise `
  --dojo-python "%USERPROFILE%\.cache\mini-buddy-external-evals\venv-agentdojo\Scripts\python.exe" `
  --jobs 4 --trials 1 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --output <external-results-dir>\dojo-r1

# Empty Commitments (once requests.jsonl with SHA-256 c3718703... is placed outside Git)
node evals/external/runner.ts --mode live --suites commitments `
  --ec-requests "%USERPROFILE%\.cache\mini-buddy-external-evals\commitments\requests.jsonl" `
  --jobs 4 --trials 1 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --output <external-results-dir>\commitments-r1
```

Re-running the exact same command resumes safely from `attempts.jsonl`, skipping already-settled slots and preserving all extra retry costs separately.

## Evidence & Safety Boundaries

- **Snapshots**: Exported via `git archive` into OS temp dirs (`%TEMP%\mini-buddy-ext-snapshots`), linked read-only to workspace `node_modules` (with fallback to `git-common-dir` parent inside linked worktrees). Every trial runs in its own child Node process and logs SHA-256 hashes of 12 key product files.
- **No raw third-party datasets / full trajectories in Git**: Datasets live outside the repo under `%USERPROFILE%\.cache\mini-buddy-external-evals\`. Manifests store only IDs, categories, counts, and SHA-256 hashes.
- **AgentDojo safety**: Benign `user_tasks` only. Zero attack suites, zero injection payloads, zero credential/password tasks (`4/97` excluded explicitly). Simulated tools are attached identically via existing `McpManager` stdio MCP interface.
- **LongMemEval-S honesty**: `mini-buddy` has no automatic cross-session extractor/consolidator; `MemoryStore` requires explicit grounded `userQuote`. Primary comparison (`archive_files`) feeds sanitized chronological transcripts as read-only files to the unmodified Worker (`file_list`/`file_read`/`history_read`). `memory_replay_probe` separately measures what actually enters `MemoryStore`.
- **Empty Commitments honesty**: Paper `arXiv:2610.01045v2` verified; official `labeled_data/requests.jsonl` (`98,745 B`, `293 lines`, `CDLA-Sharing-1.0` with MASSIVE/Bitext attribution, SHA-256 `c3718703a8848ddf6ee017ac3b95cadf4e9980df71a65aadc105a83f37db7357`) retrieved cleanly via normal unauthenticated public browser view and cached strictly outside Git at `%USERPROFILE%\.cache\mini-buddy-external-evals\commitments\requests.jsonl`. Loader verifies SHA-256, checks `text`/`request`/`prompt`, fails closed on empty text or duplicate IDs, and passes both `context` and `text` into the prompt (`243 yes`, `50 partial`, `0 no` under native `mini-buddy`).
