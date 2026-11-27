# egress-router

Node.js credential egress proxy: grant-based access control, OAuth token refresh, upstream forwarding, operator console, and Prometheus metrics. Zero npm dependencies.

Pair with [swf](https://github.com/svanegmond/swf) (Tiny Software Factory) or any egressor that presents a bearer key and calls `GET /routes`.

**Keywords:** credential proxy, API gateway, egress control, OAuth 2.0, PKCE, device code, OpenRouter, Anthropic, OpenAI Codex, OpenCode Go, Google Gmail/Drive/Docs/Sheets/Calendar, Prometheus, grant policy, least privilege, Node.js ESM

![Operator console: grant matrix and request outcomes](docs/images/overview.jpg)

![Egressors: bearer keys and per-client grants](docs/images/egressors.jpg)

## What it does

- Holds upstream credentials in one `state.json` (mode 0600); callers never see them
- Authenticates each **egressor** by bearer key; authorizes method/path against **grants**
- Injects the grant’s credential and forwards to the upstream origin (path stays under `origin + base`)
- Serves `GET /routes` so clients discover granted upstreams and permissions
- Operator **console** at `/console/` for egressors, credentials, grants, OAuth logins, export/import
- Usage tap on inference replies (tokens/cost/model only); headroom gauges; `/metrics`

### Upstreams (built-in)

| id | issuer | notes |
| --- | --- | --- |
| `openrouter` | openrouter | OpenRouter OpenAI-compatible API |
| `openai-codex` | openai | Codex / ChatGPT backend OAuth |
| `anthropic` | anthropic | Anthropic Messages API OAuth |
| `opencode-go` | opencode | OpenCode Go subscription |
| `google-gmail` / `google-drive` / `google-docs` / `google-sheets` / `google-calendar` | google | Shared Google OAuth client |

## Requirements

- Node.js 22+
- Empty writable directory for `state.json` (and optional `usage.json`, `console-password`, `grants/`)

## Install

```bash
git clone https://github.com/svanegmond/egress-router.git
cd egress-router
# no npm install — runtime is Node stdlib only
```

## Quick start

```bash
mkdir -p /tmp/egress-data
cat > /tmp/egress-data/state.json <<'EOF'
{"egressors":{},"credentials":{},"grants":{}}
EOF
chmod 600 /tmp/egress-data/state.json

EGRESS_STATE_FILE=/tmp/egress-data/state.json \
EGRESS_PORT=8888 \
EGRESS_PUBLIC_ORIGIN=http://127.0.0.1:8888 \
npm start
```

Open `http://127.0.0.1:8888/console/`. First visit sets the console password. Create an egressor (key shown once), paste or OAuth-login credentials, grant upstreams, then point clients at the origin with `Authorization: Bearer <egressor-key>`.

### Environment

| Variable | Purpose |
| --- | --- |
| `EGRESS_STATE_FILE` | Path to `state.json` (required) |
| `EGRESS_PORT` | Listen port (default `8888`) |
| `EGRESS_PUBLIC_ORIGIN` | Public origin for Google OAuth redirect (`…/console/oauth/callback`) |
| `EGRESS_LOG_FILE` | Optional JSONL request log (reopened on `SIGHUP`) |

### Docker

```bash
docker build -t egress-router:1.2.1 .
docker run --rm -p 8888:8888 \
  -v /path/to/data:/var/lib/egress \
  -e EGRESS_STATE_FILE=/var/lib/egress/state.json \
  -e EGRESS_PUBLIC_ORIGIN=http://127.0.0.1:8888 \
  egress-router:1.2.1
```

## Client contract

1. `GET /routes` with egressor bearer → `{ egressor, routes: [{ id, prefix, permissions }] }`
2. Call `<origin><prefix>/<upstream-path>` with the same bearer; router strips caller credentials and injects the grant credential
3. Denied / unauthenticated / missing credential → 403 / 407 / 503 respectively (no secret leakage in bodies or logs)

## Tests

```bash
npm test
```

Uses Node’s built-in test runner and loopback fakes (no live upstreams).

## Design notes

See [AGENTS.md](AGENTS.md): memory-is-truth state store, single validator, credential isolation, usage tap bounds, console ops table.

## Version

`1.2.1` — MIT. Development continues on a private forge; this tree is a public release snapshot.
