# mini-buddy

Minimal TypeScript baseline for M1-A, vendoring the official Pi `1.12.0` Agent execution kernel as the single maintainable execution loop for upcoming secretary and worker layers.

## Scope (M1-A)

- Vendors official `earendil-works/pi` `v1.12.0` (`packages/agent/src/`, excluding `proxy.ts`) under `src/engine/pi/`.
- Exposes the public engine entry point at `src/engine/index.ts`.
- Ports upstream offline unit tests (`agent-loop.test.ts`, `agent.test.ts`) under `tests/upstream/`.
- Verifies `src/engine/index.ts` offline end-to-end via `tests/engine-e2e.test.ts` (owned verification, separate from upstream tests).
- No real model connections, API keys, business tools, or second agent loop.

See [src/engine/pi/UPSTREAM.md](src/engine/pi/UPSTREAM.md) and [src/engine/pi/LICENSE](src/engine/pi/LICENSE) for exact commit SHA, SHA-256 checksums, modifications, and exclusions.

## Requirements

- Node.js `>=22.19.0` (Node 24 LTS recommended)
- pnpm `10.4.1`

## Reproducible Verification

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
