# Engineering Standards (`dsh-code-intel`)

1. All files must pass `npm run check` (`scripts/check.mjs` + `node --test test/*.test.js`).
2. Zero hardcoded user home paths, internal hostnames, or credential tokens.
3. UI components must use shared `@deepseek-ai/dsh-client-ui-primitives` and host `--dsw-alias-*` CSS tokens only.
4. Child LSP processes must be cleaned up on idle eviction, LRU replacement, and plugin disposal.
