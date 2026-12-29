# Plugin Boundary Contract (`dsh-code-intel`)

- **Host owns**: session lifecycle, working directory projection (`workingDirectory`), `tools` registry, `connection` HTTP server, and plugin settings persistence (`dsh-code-intel`).
- **Plugin owns**:
  - Single tool registration (`code_intel`) with read-only semantic queries;
  - Per-worktree SQLite symbol graph & `jdtls -data` caches under `~/.dsh/cache/dsh-code-intel/` (never writes files inside user repositories);
  - Lifecycle supervision of plugin-spawned headless LSP child processes (reaped on idle timeout, LRU eviction, and Cordis `dispose()`).
- **Hard invariants**:
  - Zero edits or writes to business repository files;
  - Optional `OpenIDEA` and `connection` / `workingDirectory` integrations degrade gracefully when absent;
  - Output strictly capped at `maxOutputBytes` (`12 KiB` default).
