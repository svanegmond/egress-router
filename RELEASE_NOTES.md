# Release notes

## 1.4.0

- Refresh from current router source. An existing 1.3.0 install should replace the tree.
- Grant shape is unchanged from 1.3.0. Keep using `migrate-state.mjs` only when upgrading from 1.2.x state.
- Console, metrics, and credential checks follow the current private router.

## 1.3.0

- Grants are keyed by issuer. A 1.2.1 `state.json` that already has grants will not load. `node migrate-state.mjs <file>` prints the rewrite; `--write` replaces the file and keeps a backup. An empty state file still starts.
- Add credential checks, key rotation, quota windows, and request metrics.
- Replace the console overview, egressor, upstream, and usage pages with Access, Credentials, and Settings.
- A missing or invalid egressor key is HTTP 407. A grant denial is HTTP 403.
- Keep router source and installation separate from SWF. There are no npm dependencies.
