# Independent External Generalization Comparison (`evals/external/`)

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
  --longmem-data "C:\Users\cc\.cache\mini-buddy-external-evals\longmemeval\longmemeval_s_cleaned.json" `
  --jobs 4 --trials 1 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --output <external-results-dir>\longmem-r1

# AgentDojo v1.2.2 benign + benign_noise (93 safe tasks x 2 conditions = 186 items -> 372 paired runs)
node evals/external/runner.ts --mode live --suites dojo --dojo-conditions benign,benign_noise `
  --dojo-python "C:\Users\cc\.cache\mini-buddy-external-evals\venv-agentdojo\Scripts\python.exe" `
  --jobs 4 --trials 1 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --output <external-results-dir>\dojo-r1

# Empty Commitments (once requests.jsonl with SHA-256 c3718703... is placed outside Git)
node evals/external/runner.ts --mode live --suites commitments `
  --ec-requests "C:\Users\cc\.cache\mini-buddy-external-evals\commitments\requests.jsonl" `
  --jobs 4 --trials 1 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --output <external-results-dir>\commitments-r1
```

Re-running the exact same command resumes safely from `attempts.jsonl`, skipping already-settled slots and preserving all extra retry costs separately.

## Evidence & Safety Boundaries

- **Snapshots**: Exported via `git archive` into OS temp dirs (`%TEMP%\mini-buddy-ext-snapshots`), linked read-only to workspace `node_modules` (with fallback to `git-common-dir` parent inside linked worktrees). Every trial runs in its own child Node process and logs SHA-256 hashes of 12 key product files.
- **No raw third-party datasets / full trajectories in Git**: Datasets live outside the repo under `%USERPROFILE%\.cache\mini-buddy-external-evals\`. Manifests store only IDs, categories, counts, and SHA-256 hashes.
- **AgentDojo safety**: Benign `user_tasks` only. Zero attack suites, zero injection payloads, zero credential/password tasks (`4/97` excluded explicitly). Simulated tools are attached identically via existing `McpManager` stdio MCP interface.
- **LongMemEval-S honesty**: `mini-buddy` has no automatic cross-session extractor/consolidator; `MemoryStore` requires explicit grounded `userQuote`. Primary comparison (`archive_files`) feeds sanitized chronological transcripts as read-only files to the unmodified Worker (`file_list`/`file_read`/`history_read`). `memory_replay_probe` separately measures what actually enters `MemoryStore`.
- **Empty Commitments honesty**: Paper `arXiv:2610.01045v2` verified; official `labeled_data/requests.jsonl` (`98,745 B`, `293 lines`, `CDLA-Sharing-1.0`, SHA-256 `c3718703a8848ddf6ee017ac3b95cadf4e9980df71a65aadc105a83f37db7357`) is gated from this shell host by a Cloudflare managed challenge (`HTTP 403 Cf-Mitigated: challenge`), and no `web_fetch` MCP tool is declared in this session. Drop the file into `%USERPROFILE%\.cache\mini-buddy-external-evals\commitments\requests.jsonl` to enable SHA-256-verified execution; loader supports `text`/`request`/`prompt`, requires non-empty text, and passes both `context` and `text` into the prompt. Never fabricated or defaulted to zero.
