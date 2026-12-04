# Egress Router

A credential boundary for AI tools and other clients. The router stores provider credentials, grants each client specific upstream access, and injects credentials only when a request is allowed.

Pair it with [Tiny Software Factory](https://github.com/svanegmond/swf) or any client that uses the router's bearer-key contract.

## How it works

- An **egressor** is a client identity with its own bearer key.
- An **upstream** is a service such as OpenRouter, Anthropic, or Google.
- A **grant** gives an egressor permission to use selected upstream paths with a named credential.

The router validates each request before forwarding it. It removes caller-supplied provider credentials and injects the credential named by the grant. Egressor keys cannot open the operator console.

The router also provides OAuth login and refresh, a web console, request metrics, and usage summaries. It never returns stored credentials in routes, logs, or error messages.

## Requirements

- Node.js `22` or newer.
- A writable directory for router state and usage data.

The router uses Node.js built-ins and has no npm dependencies.

## Install

```bash
git clone https://github.com/svanegmond/egress-router.git
cd egress-router
```

## Quick start

Create an empty state file and restrict access to it:

```bash
mkdir -p data
printf '{"egressors":{},"credentials":{},"grants":{}}\n' > data/state.json
chmod 600 data/state.json
```

Start the router:

```bash
EGRESS_STATE_FILE="$PWD/data/state.json" \
EGRESS_PORT=8888 \
npm start
```

Open [http://127.0.0.1:8888/console/](http://127.0.0.1:8888/console/) and set the console password. Create an egressor, add provider credentials, and grant the upstream paths that client needs. The router shows each egressor key once.

Keep the console on a trusted network. Use HTTPS when clients connect across a network. Store `state.json` with mode `0600` and restrict its parent directory to the router operator.

## Configuration

| Variable | Purpose |
| --- | --- |
| `EGRESS_STATE_FILE` | Path to the existing router state file. |
| `EGRESS_PORT` | Listen port. Defaults to `8888`. |
| `EGRESS_PUBLIC_ORIGIN` | Public HTTPS origin used for Google OAuth callbacks. |
| `EGRESS_LOG_FILE` | Optional JSONL request log. The router reopens it on `SIGHUP`. |

Usage data is stored in `usage.json` beside the state file. It contains request totals and observed quota windows, not prompts or model replies.

## Connect a client

1. Create an egressor in the console and copy its key.
2. Grant that egressor the upstreams and permissions it needs.
3. Configure the client with the router origin and egressor key.
4. Call `GET /routes` with `Authorization: Bearer <egressor-key>` to discover granted upstreams.
5. Send requests to `<origin>/<upstream-id>/...` with the same bearer key.

The router returns `407` when the key is missing or invalid, `403` when a grant denies the request, and `503` when a granted credential is unavailable. It does not expose the provider credential to the client.

## Upgrading a 1.2.1 state file

An empty `state.json` still starts. A 1.2.1 file that already has grants does not: grants were keyed by upstream, and they are now keyed by issuer, with each issuer holding one credential and the upstreams that credential may open.

Preview the rewrite, then replace the file. The old file is kept beside it.

```bash
node migrate-state.mjs data/state.json
node migrate-state.mjs data/state.json --write
```

If one egressor used two credentials for upstreams of the same issuer, the script stops and names them. Pick one credential, edit the file, and run it again.

For SWF, set `SWF_EGRESS_URL` and `SWF_EGRESS_KEY` in the factory process. See [SWF's router setup](https://github.com/svanegmond/swf#use-the-egress-router).

## Tests

```bash
npm test
```

Tests use local fake upstreams. They do not call provider APIs.

## License

MIT. See [LICENSE](LICENSE).
