# Architecture Design: `dsh-code-intel`

## Context & Problem Statement

Standard coding agents waste turns and context tokens when exploring multi-module Java repositories via `grep` and full-file reads, while cloud/vector RAG suffers from embedding staleness on local branches. Relying exclusively on a desktop IDE's MCP server (such as standalone IDE MCP bridges) leaves headless sessions stranded when the IDE is closed or when an agent switches into an untracked Git worktree. Meanwhile, spinning up unmanaged headless Eclipse JDT.LS processes per worktree quickly exhausts 16 GB RAM and leaves orphaned JVMs behind.

## Goals & Non-Goals

- **Goals**:
  1. Zero-RAG, zero-native-npm-addon local code intelligence using Node's built-in `node:sqlite`, local `ast-grep`, optional OpenIDEA reuse, and managed headless LSPs.
  2. First-class Java multi-module Maven support: module boundaries, FQN/import-filtered `blast_radius`, `extends`/`implements` hierarchy, prod/test separation, Lombok + JDK 21+ + persistent `-data` cache for `jdtls`, and MyBatis XML mapper linkage.
  3. Worktree isolation & real-time external edit awareness across concurrent sessions without OS file-watcher leaks.
  4. Single compact `code_intel` tool schema + strict 12 KiB output cap.
- **Non-Goals**:
  - Not a file editor or refactoring writer (file writes stay in native editing tools).
  - Does not install JDKs, Maven, or language servers automatically; detects local installations cleanly and degrades gracefully to L1.

## Architecture Decisions

1. **Query-time incremental dirty detection** (`lib/worktree.js` + `lib/graph-store.js`): checks Git `HEAD` + `git status --porcelain` + `statSync(mtimeMs, size)` before each query (~5–15ms on incremental edits), then pushes `didChangeWatchedFiles` / `didChange` to active L2 LSPs.
2. **Auto-engaged `jdtls` with memory-budget guardrail (`javaLspMode="auto"`, `maxJavaLsp=1`)**: automatically warms headless `jdtls` in background on Java repositories (when OpenIDEA is offline and host available memory meets `minAvailableMemoryMb` / `minMemoryFreePercent`), waits up to `autoWaitMs` (`2500ms` default) on `blast_radius`/`call_hierarchy` for L2 semantics, and gracefully skips spawning back to L1 SQLite + `ast-grep` under memory pressure. Persists `-data` caches per worktree key for 3–6s warm reconnects and evicts idle LSPs after 10 minutes.
3. **References & Benchmarks**: informed by 2026 community patterns (`agent-lsp` aggregated `blast_radius`, Aider `RepoMap` PageRank budgeting, `codebase-memory-mcp` local SQLite symbol graph, `tsgo --lsp`, and persistent `jdtls -data` workspace reuse).
