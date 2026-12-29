# Contracts (`dsh-code-intel`)

## Tool Contract (`code_intel`)

- **Tool Name**: `code_intel`
- **Required Parameter**: `action` in `['map', 'outline', 'symbol', 'hierarchy', 'blast_radius', 'call_hierarchy', 'ast_search', 'diagnostics', 'ide']`
- **Working Directory Resolution**: `args.projectPath` -> `ctx.get('workingDirectory')?.get(exec.agent.session)` -> `process.cwd()`, canonicalized to the owning Git worktree / Maven root via `resolveWorktreeRoot()`.
- **Output Provenance**: every response starts with `[source: L2:openidea | ...]`, `[source: L2:<lsp> | ...]`, or `[source: L1:java-graph | ...]` and is byte-capped (`maxOutputBytes`, default `12288`).

## HTTP Control Routes (Optional `connection` service)

- `GET /api/dsh-code-intel/status`: returns `{ version, cacheDir, config, backends: { l1Graph, astGrep, openIdea, toolchain, memory }, activeLsps, indexedWorktrees }`.
- `POST /api/dsh-code-intel/evict`: `{ key? }` evicts a specific or all active headless LSP processes and returns `{ ok, evicted, activeLsps }`.
- `POST /api/dsh-code-intel/probe`: `{ action, projectPath, ... }` runs an on-demand diagnostic probe.

## Client Slots & Config Namespace

- Namespace: `dsh-code-intel` (Cordis `configForms.get('dsh-code-intel')`)
- Slots: `plugins.item` (`id: 'dsh-code-intel'`) and `plugins.bundle.config` (`key: '@pianner/dsh-code-intel'`)
