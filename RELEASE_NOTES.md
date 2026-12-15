# Release notes

## 1.4.0

Replace the tree. Grant shape is unchanged from 1.3.0, so a current `state.json` still loads. Use `migrate-state.mjs` only when coming from 1.2.x.

What is new:

- The console nav is Usage, Access, Credentials, Inspector, and Settings.
- **Usage** is the spend and quota page (1d / 7d / 30d): hourly credit/BYOK chart, tables by egressor and by model, and links to credentials that cannot serve. Opening the page refreshes quota. Spend and cache no longer live on Access.
- **Access** is only the grants grid (egressors × issuers), history, new egressor, and key rotation.
- **Inspector** is off until you set a keep window (last 25 or 100, up to 500). It holds recent hits in memory: request, forwarded headers (with rewrites and strips), response, and a timing waterfall. Secrets are redacted; you can hide 407s. The nav shows a recording dot while the window is above zero.
- **Credentials** sort by name, health, quota, and who uses them, with a summary of cannot-serve / may-not / unused. Opening the page checks every credential; Check all runs it again. The nav shows an alert when one cannot serve.

Upstream list for this public build is unchanged: OpenRouter, OpenAI Codex, Anthropic, OpenCode Go, and the Google APIs.

## 1.3.0

- Grants are keyed by issuer. A 1.2.1 `state.json` that already has grants will not load. `node migrate-state.mjs <file>` prints the rewrite; `--write` replaces the file and keeps a backup. An empty state file still starts.
- Add credential checks, key rotation, quota windows, and request metrics.
- Replace the console overview, egressor, upstream, and usage pages with Access, Credentials, and Settings.
- A missing or invalid egressor key is HTTP 407. A grant denial is HTTP 403.
- Keep router source and installation separate from SWF. There are no npm dependencies.
