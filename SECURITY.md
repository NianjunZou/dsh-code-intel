# Security Policy

- Bearer tokens from OpenIDEA's local `server.json` are read per request in memory and never logged, serialized to disk, or returned in tool/API outputs.
- External binaries (`git`, `ast-grep`, `jdtls`, `gopls`, `tsgo`, `clangd`, `basedpyright`) are always invoked via `execFile` / `spawn` with argument arrays (`shell: false`).
- All SQLite & LSP workspace caches live under the plugin cache directory (`~/.dsh/cache/dsh-code-intel/`).
