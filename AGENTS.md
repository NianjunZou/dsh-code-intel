# AGENTS.md (`dsh-code-intel`)

- Follow plugin-contract boundaries in [PLUGIN-CONTRACT.md](PLUGIN-CONTRACT.md).
- Keep all repo files free of machine-specific home paths (`/Users/...`), private IP addresses, or credentials.
- Never embed hex/rgb color literals in [client/client.js](client/client.js); use host `--dsw-alias-*` / `--dsw-radius-*` CSS custom properties only.
- Run `npm run check` (`node scripts/check.mjs && npm test`) after every change.
