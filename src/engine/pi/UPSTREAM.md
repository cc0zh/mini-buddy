# Upstream Provenance: Pi Agent Core

- **Repository**: `https://github.com/earendil-works/pi.git`
- **Tag**: `v1.12.0`
- **Commit SHA**: `145f6b3a1f9239e82e587ad60a17290227ae1b55`
- **Source directory**: `packages/agent/src/` and `packages/agent/test/`
- **License**: MIT License — see [LICENSE](./LICENSE) (`Copyright (c) 2026 Earendil Inc.`)
- **Runtime dependencies pinned**:
  - `@earendil-works/pi-ai`: `1.12.0` (npm dist integrity: `sha512-JaQvaX24cTrreTFmMI9MvU2ISXCHlUe+S5NYRLhdjXkwpUEwUF8JWhNig3bqcZmQqWVj5Mvx+hMqkeWL28zSMw==`)
  - `@earendil-works/pi-schema`: `1.12.0` (npm dist integrity: `sha512-S2EtyTUr3yatxbGNEOebOCQz7hY9UaRK7xps6Zmn00J2RYrkjejaqGWOxQRTMYOBWvn4HU0DGuT2JlPrS9IN6g==`)

Note: `@earendil-works/pi-agent-core` (`1.12.0`, integrity `sha512-lOE6giImdk6Wi4WIPCSqBVJMtSuUhl7ws+eJRfskunHcZQ0bbWCXqRYEdMj0e01iJNZ+4O/pSUa3MLXSdug9ow==`) is **not** installed; its source is vendored here as the single executable loop.

## Vendored Source Files (`src/engine/pi/`)

| Local File | Upstream File | SHA-256 (Upstream) | Modifications |
| :--- | :--- | :--- | :--- |
| `LICENSE` | `LICENSE` | `4780a6e9d4b2213784027092b8f305d49059728495fab1ddb93f3c6fb8b283c7` | Verbatim copy |
| `agent-loop.ts` | `packages/agent/src/agent-loop.ts` | `62480ec03f459676bb05a3536daafb7a66c162d963ad1115824d80c472004379` | M1-B abort guard (local SHA-256: `4c2860fbed2c83a77c18e3a28da4351b066aacb20d7a62456d24c907843e53c2`): exits after `turn_end` when `signal?.aborted` and guards `prepareRequest` / `transformContext` / `convertToLlm` / `getApiKey` / `streamFunction` so aborted runs never enter `streamFn` |
| `agent.ts` | `packages/agent/src/agent.ts` | `30d3ff1c0f5bc01ff4649f4b79cc277b8f230f42c115abba495e0dc3e1c4b5fe` | Verbatim copy |
| `stream-fn.ts` | `packages/agent/src/stream-fn.ts` | `1f9dee101a5ce1052558458d9ce47e53e05187224e879217899059a80d90bc45` | Verbatim copy |
| `types.ts` | `packages/agent/src/types.ts` | `b6879c4489826b9fa2f00692e2f97f1572beaacd02d84a29b3f777782dc9a977` | Verbatim copy |
| `index.ts` | `packages/agent/src/index.ts` | `8bec36d174aee7e4326b1bfa61b4d7c6ac19dd659439e70f91d2d448794cc892` | Trimmed: removed `export * from "./proxy.ts";` |

### Excluded Upstream Source Files

- `packages/agent/src/proxy.ts` — HTTP proxy stream transport; excluded per M1-A scope (mini-buddy runs direct or host-provided `StreamFn`).

## Ported Upstream Tests (`tests/upstream/`)

| Local File | Upstream File | SHA-256 (Upstream) | Modifications |
| :--- | :--- | :--- | :--- |
| `tests/upstream/agent-loop.test.ts` | `packages/agent/test/agent-loop.test.ts` | `2e3e8918fef55a265ed6e1e8a1998c84ce266d73c7994536a2665c520ee22bf0` | Import paths only: `"../src/..."` → `"../../src/engine/pi/..."` (3 lines) |
| `tests/upstream/agent.test.ts` | `packages/agent/test/agent.test.ts` | `51fbc2f5c29b1ec36501bff12373d1f3ae999e780385f00e701d62daa7431280` | Import path only: `"../src/index.ts"` → `"../../src/engine/pi/index.ts"` (1 line) |

### Excluded Upstream Tests & Rationale

- `packages/agent/test/e2e.test.ts` — Live LLM provider integration tests requiring network access and API keys; out of scope for M1-A offline baseline.
- `packages/agent/test/proxy.test.ts` — Tests excluded `src/proxy.ts`.
- `packages/agent/test/agent-tool-typebox.test.ts` — Type-only check using mock TypeBox 1.x interfaces; excluded to keep the ported upstream suite focused on `agent-loop.test.ts` and `agent.test.ts`.
- `packages/agent/test/utils/{calculate,get-current-time,wait-for-tick}.ts` — Only referenced by excluded `e2e.test.ts` (unused by `agent-loop.test.ts` and `agent.test.ts`).

### Non-Upstream Tests

- `tests/engine-e2e.test.ts` is owned by mini-buddy for independent offline end-to-end verification against `src/engine/index.ts`. It is not counted as an upstream test.
