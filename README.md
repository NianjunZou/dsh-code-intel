# `@pianner/dsh-code-intel`

Zero-RAG, **Java-first** dual-layer code intelligence plugin for DeepSeek Harness (`>=0.3.0-rc.4 <0.5.0-0`).

Designed specifically for multi-session, multi-worktree Java & polyglot development without external RAG, without cloud embedding drift, and without requiring OpenIDEA GUI to stay open.

## Architecture Overview

- **One compact `code_intel` tool** (default-on guidance so agents engage it automatically instead of blind `grep`, replacing 60+ bulky schemas): inline concise usage guidance with `map`, `outline`, `symbol`, `hierarchy`, `blast_radius`, `call_hierarchy`, `ast_search`, `diagnostics`, and optional `ide`. Every response is priority-truncated under a configurable byte budget (`12 KiB` default) with explicit provenance (`[source: L2:openidea]`, `[source: L2:jdtls]`, `[source: L1:java-graph]`).
- **L1 Instant Java-First Symbol Graph (zero daemon, millisecond real-time sync)**:
  - Uses Node's built-in `node:sqlite` (`~/.dsh/cache/dsh-code-intel/graphs/<worktreeKey>.sqlite`), isolating every Git worktree (including `.git` pointer files).
  - Query-time `git status` + `mtime/size` incremental dirty-file sync (~5–15ms) guarantees zero stale line numbers after external edits, subagent writes, or branch switches.
  - Java-aware extraction (`package`, `import`, `extends`/`implements` hierarchy, Maven multi-module `pom.xml` boundaries, prod vs test separation, annotations, MyBatis XML mapper `<mapper namespace>` links) + local `ast-grep` structural AST matching.
- **L2 Compiler-Grade Semantic Pool**:
  - **OpenIDEA live reuse** (default preferred when running & trusting the worktree, zero extra memory).
  - **Auto-engaged managed headless LSP fallback with memory-budget guardrail** (`javaLspMode: "auto"` default — warms `jdtls` automatically when host RAM is above `minAvailableMemoryMb`/`minMemoryFreePercent`, and skips spawning gracefully to L1 SQLite + `ast-grep` when memory is constrained; supports persistent `-data` cache + auto-detected JDK 21+/Maven/Lombok, `gopls`, `tsgo`/`vtsls`, `clangd`, `basedpyright`, LRU cap `maxJavaLsp=1`, idle reaping `10m`, and guaranteed process-tree teardown on unload).

## Installation & Verification

Install via npm (`@pianner/dsh-code-intel`) in DSH (**Plugins → Add plugin**), or select a local clone of `https://github.com/NianjunZou/dsh-code-intel`:

- **Release channels**: Stable releases (e.g. `0.1.1`) publish to npm `latest` only so DSH surfaces updates automatically. Prereleases (`-rc.*` / `-beta.*`) are published on demand with `--tag next` (visible in DSH via **Show prereleases**); stable releases do not maintain a duplicate `next` tag.

```sh
git clone https://github.com/NianjunZou/dsh-code-intel.git
cd dsh-code-intel
npm install --ignore-scripts
npm run check
npm test
npm pack --dry-run --ignore-scripts
```

## Documentation

- Engineering guide: [AGENTS.md](AGENTS.md)
- Plugin boundary contract: [PLUGIN-CONTRACT.md](PLUGIN-CONTRACT.md)
- Contributing guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security policy: [SECURITY.md](SECURITY.md)
- Design docs: [docs/README.md](docs/README.md) · [docs/DESIGN.md](docs/DESIGN.md) · [docs/CONTRACTS.md](docs/CONTRACTS.md) · [docs/STANDARDS.md](docs/STANDARDS.md)
- Detail pages: [docs/DETAIL.md](docs/DETAIL.md) / [docs/DETAIL.zh.md](docs/DETAIL.zh.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)

## License

MIT — see [LICENSE](LICENSE).
