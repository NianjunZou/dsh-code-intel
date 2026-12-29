# `@pianner/dsh-code-intel`

Zero-RAG, **Java-first** dual-layer code intelligence for DeepSeek Harness.

## Highlights

- **Works whether OpenIDEA is running or closed**: automatically reuses a live OpenIDEA IDE index when trusted, and seamlessly falls back to local AST/SQLite symbol graphs + managed headless LSPs (`jdtls`, `gopls`, `tsgo`/`vtsls`, `clangd`, `basedpyright`) when headless or switching into new Git worktrees.
- **Built for multi-worktree Java**: isolates SQLite graphs and `jdtls -data` caches per worktree, syncs dirty files before every query, recognizes Maven `<modules>`, filters Java references by `package` & `import`, links MyBatis XML mappers, and separates production vs test callers in one `blast_radius` call.
- **Low memory & automatic fallback**: default-on `code_intel` guidance with `javaLspMode: "auto"`, single-instance Java `jdtls` (`maxJavaLsp=1`), persistent `-data` cache, 10-minute idle eviction, and cross-platform host memory-budget checks (`minAvailableMemoryMb=2048`, `minMemoryFreePercent=15`) that automatically degrade to L1 SQLite + `ast-grep` when memory is tight.
