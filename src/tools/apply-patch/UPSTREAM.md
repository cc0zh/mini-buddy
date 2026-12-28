# Upstream Provenance: EnsoCode Apply Patch

- **Repository**: `https://github.com/J3n5en/EnsoCode.git`
- **Tag**: `v0.3.11` (tag object SHA: `93be3d5802190fcff257c8f444df06450f5891d4`)
- **Commit SHA**: `7fecd2e942c55f30dc7752cf317721afc8b7cde3`
- **License**: MIT License — see [LICENSE](./LICENSE) (`Copyright (c) 2026 EnsoAI Team`)

> Note: Only the MIT-licensed `v0.3.11` tag files listed below were retrieved and adapted. No later AGPL versions were consulted or used.

## Vendored & Adapted Files (`src/tools/apply-patch/`)

| Local File | Upstream File | Upstream Lines | Upstream SHA-256 | Modifications |
| :--- | :--- | ---: | :--- | :--- |
| `LICENSE` | `LICENSE` | 21 | `b54226dff998291fed97a60a9e5936e0095d685e6f9889a885c36ebe35f3cc5f` | Verbatim copy |
| `types.ts` | `src/agent/applyPatch/types.ts` | 59 | `a1fe2fc82abe39729f3185c101369d78be555d9d1de5d2e5fdbdef7fcd7c3ff5` | Trimmed unused `PatchIo`/`ApplyPatchDetails`/`@shared/types/fileChanges` imports; kept `ApplyPatchChunk` and `ApplyPatchOperation` |
| `parser.ts` | `src/agent/applyPatch/parser.ts` | 461 | `1e091c43d0bda92c28966243c46f190257b80944e7b3f99b1cc0a34287e73965` | Import path only (`./types` → `./types.ts`) + Biome formatting |
| `text.ts` | `src/agent/applyPatch/text.ts` | 238 | `90fdb516d2db86a9e61062ce260b2195658f05ba9f288912b8d8a9664915d9ea` | (1) Import paths → ESM `.ts`; (2) **Ambiguity rejection**: `seekSequence` rejects multiple matches at the winning tier (for both `changeContext` and hunk lines); (3) **Trailing newline preservation**: preserves exact absence/presence of original trailing newline unless patch appends past EOF; (4) returns metadata (`bomPreserved`, `lineEnding`, `trailingNewlinePreserved`) |
| `closest-match.ts` | `src/agent/closestMatch.ts` | 38 | `53f413c766f05f80b0c8c6eb08aca900996becbdd5a1a78ece63bcac05fbecd8` | Formatting only (verbatim logic) |
