# mini-buddy

Minimal TypeScript foundation for **M1-A** (vendored Pi `1.12.0` execution kernel) and **M1-B** (direct `@earendil-works/pi-ai` provider/model registry, real streaming transport, cancellation boundary fix, and minimal interactive dev entry).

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
- **Deferred (M1-C and later)**:
  - Production tools, Runtime orchestration, Secretary layer, formal CLI/TUI, desktop UI (M8), and dedicated evaluation suite (M9).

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

### Interactive Commands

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
- **Real provider API**: requires a valid provider key configured in your local process environment. Offline local-SSE tests do **not** count as live provider verification.
