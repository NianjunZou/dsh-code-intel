# Changelog

## 0.1.1 (2026-12-30)

- Scoped package name as `@pianner/dsh-code-intel` (`plugins.bundle.config` key aligned) and added public `publishConfig` for npm release.

## 0.1.0 (2026-12-29)

- Initial release introducing a zero-RAG, Java-first dual-layer code intelligence plugin (`dsh-code-intel`).
- Added L1 per-worktree incremental `node:sqlite` symbol/inheritance/reference graph (`lib/worktree.js`, `lib/parser.js`, `lib/graph-store.js`) with Maven multi-module awareness, import-filtered `blast_radius`, prod/test caller separation, MyBatis XML linking, and PageRank `map`.
- Added local `ast-grep` wrapper (`lib/ast-grep.js`) for structural AST pattern searches.
- Added L2 dual-routing (`lib/openidea-bridge.js`, `lib/lsp-client.js`, `lib/lsp-pool.js`): reuses live OpenIDEA IDE when running and falls back seamlessly to managed headless LSPs (`jdtls` with persistent `-data` cache + JDK/Maven/Lombok auto-discovery, `gopls`, `tsgo`/`vtsls`, `clangd`, `basedpyright`) with pre-query dirty file sync, LRU eviction, idle reaping, and clean process-tree teardown.
- Added compact single-tool `code_intel` interface with default-on agent guidance, 12 KiB priority-capped output (`lib/format.js`, `lib/index.js`), automatic Java L2 warm-up (`javaLspMode: 'auto'`), cross-platform host memory-budget guardrail (`checkMemoryBudget` falling back cleanly to L1 under low RAM), and two-layer DSH Settings UI (`client/client.js`).
- Added high-contrast rounded tile `icon.svg` for dark/light DSH themes and open-source repository metadata (`package.json`, documentation).
