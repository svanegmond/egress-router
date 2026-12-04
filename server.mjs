import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { authenticate, secretsEqual } from "./auth.mjs";
import { createConsole } from "./console.mjs";
import { forward } from "./forward.mjs";
import { credentialSource, reason, tokenOf } from "./credentials.mjs";
import { errorCode } from "./kit.mjs";
import { authorize, target } from "./request.mjs";
import { routesFor } from "./snapshot.mjs";
import { openLogSink } from "./logsink.mjs";
import { Metrics } from "./metrics.mjs";
import { createOAuth } from "./oauth.mjs";
import { missingCredentials, openState } from "./state.mjs";
import { openUsage } from "./usage.mjs";
import { tap } from "./usage-tap.mjs";

const IDLE_MS = 600_000;

function headerValue(value) {
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "string") return value;
  return undefined;
}

function headerBag(headers) {
  return {
    authorization: headerValue(headers.authorization),
    xApiKey: headerValue(headers["x-api-key"]),
  };
}

function logLine(log, entry) {
  log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}

const elapsedMs = (started) => Number(process.hrtime.bigint() - started) / 1e6;
const elapsedSec = (started) => Number(process.hrtime.bigint() - started) / 1e9;

/** `note(entry)` logs one JSON line and updates the request counter and latency histogram. Labels stay bounded. */
function recordRequest(metrics, seconds, entry) {
  metrics.requests.inc({ egressor: entry.egressor ?? "none", upstream: entry.upstream ?? "none", outcome: entry.outcome, status: String(entry.status) });
  metrics.latency.observe({ upstream: entry.upstream ?? "none" }, seconds);
}

function buildMetrics(store, usage) {
  const inflight = new Map();
  const metrics = new Metrics();
  metrics.requests = metrics.counter("egress_requests_total", "Requests by egressor, upstream, outcome, status");
  metrics.latency = metrics.histogram("egress_request_duration_seconds", "Request to upstream headers (or non-forward finish), by upstream");
  metrics.phases = metrics.histogram("egress_phase_duration_seconds", "Forward phases credential|upstream|ttft, by upstream");
  metrics.oauthRefresh = metrics.counter("egress_oauth_refresh_total", "OAuth refresh by credential and outcome");
  metrics.tokens = metrics.counter("egress_tokens_total", "Tapped tokens by egressor, upstream, direction");
  metrics.cost = metrics.counter("egress_cost_total", "Dollars tapped inference replies report, by egressor, upstream and kind: credit (OpenRouter credits paid) or byok (charged to the operator's own provider key)");
  metrics.allowance = metrics.counter("egress_allowance_total", "Subscription allowance tapped inference replies report used, by egressor and upstream");
  metrics.usageUnknown = metrics.counter("egress_usage_unknown_total", "Unparseable tapped inference replies, by upstream");
  metrics.inflight = {
    inc(upstream) {
      inflight.set(upstream, (inflight.get(upstream) ?? 0) + 1);
    },
    dec(upstream) {
      const next = (inflight.get(upstream) ?? 0) - 1;
      if (next <= 0) inflight.delete(upstream);
      else inflight.set(upstream, next);
    },
  };
  metrics.collect("egress_inflight", "Open forwards by upstream", "gauge", () =>
    [...inflight].map(([upstream, value]) => ({ labels: { upstream }, value })),
  );
  metrics.collect("egress_credential_missing", "1 when a grant names a missing credential", "gauge", () =>
    missingCredentials(store.get()).map((credential) => ({ labels: { credential }, value: 1 })),
  );
  metrics.collect("egress_state_save_failures_total", "Failed state saves since start", "counter", () => [
    { labels: {}, value: store.failedSaves() },
  ]);
  metrics.collect("egress_usage_save_failures_total", "Failed usage saves since start", "counter", () => [
    { labels: {}, value: usage.failedSaves() },
  ]);
  metrics.collect("egress_credential_headroom", "Subscription percent used by credential and window", "gauge", () =>
    usage.credentials().flatMap(({ credential, windows = {} }) => Object.entries(windows).map(([window, { used }]) => ({ labels: { credential, window }, value: used }))),
  );
  return metrics;
}

function writeText(res, status, reason) {
  const body = `${reason}\n`;
  const headers = {
    "content-type": "text/plain",
    "content-length": Buffer.byteLength(body),
  };
  if (status === 407) headers["proxy-authenticate"] = 'Bearer realm="egress"';
  res.writeHead(status, headers);
  res.end(body);
}

function writeSocket(socket, status, reason) {
  if (socket.destroyed || !socket.writable) return;
  const body = `${reason}\n`;
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    "Content-Type: text/plain",
    `Content-Length: ${Buffer.byteLength(body)}`,
  ];
  lines.push("Connection: close", "", "");
  socket.end(lines.join("\r\n") + body);
}

/** Pipes the reply to the client; optional onUsage / onFirstByte / onEnd (once). */
function pipeWeb(body, res, { onUsage, onFirstByte, onEnd } = {}) {
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    onEnd?.();
  };
  if (!body) {
    onUsage?.(null);
    res.end();
    finish();
    return;
  }
  const stream = Readable.fromWeb(body);
  let first = true;
  stream.on("data", () => {
    if (!first) return;
    first = false;
    onFirstByte?.();
  });
  stream.on("error", () => {
    finish();
    res.destroy();
  });
  stream.on("end", finish);
  res.on("error", () => stream.destroy());
  res.on("close", () => {
    stream.destroy();
    finish();
  });
  stream.pipe(res);
  if (onUsage) tap(stream, onUsage);
}

/** A 2xx reply to a POST the upstream table marks as inference, and not compressed, is tapped for usage. */
function tapped(req, decision, response) {
  const encoding = response.headers["content-encoding"];
  return (
    decision.upstream.inference?.test(decision.path) === true &&
    req.method === "POST" &&
    response.status >= 200 &&
    response.status < 300 &&
    (encoding === undefined || encoding.toLowerCase() === "identity")
  );
}

function writeJson(res, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

async function onForward(req, res, egressor, decision, { store, values, fetchImpl, note, usage, metrics }) {
  const upstream = decision.upstream.id;
  if (store.get().credentials[decision.credential]?.kind === "oauth" && req.headers.upgrade !== undefined) {
    req.resume();
    note({ egressor, via: "origin", upstream, outcome: "no-upgrade", status: 501 });
    writeText(res, 501, "Upgrade not supported");
    return;
  }
  const credentialStarted = process.hrtime.bigint();
  let value;
  try {
    value = await values.value(decision.credential);
  } catch (err) {
    metrics.phases.observe({ upstream, phase: "credential" }, elapsedSec(credentialStarted));
    req.resume();
    note({
      egressor,
      via: "origin",
      upstream,
      credential: decision.credential,
      outcome: "no-credential",
      status: 503,
      ms_credential: Math.round(elapsedMs(credentialStarted)),
      error: reason(err),
    });
    writeText(res, 503, "Credential unavailable");
    return;
  }
  const credentialSec = elapsedSec(credentialStarted);
  metrics.inflight.inc(upstream);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    metrics.inflight.dec(upstream);
  };
  const upstreamStarted = process.hrtime.bigint();
  try {
    const response = await forward(target(decision, value), { method: req.method ?? "GET", headers: req.headers, body: req }, fetchImpl);
    const headersAt = process.hrtime.bigint();
    const upstreamSec = elapsedSec(upstreamStarted);
    metrics.phases.observe({ upstream, phase: "credential" }, credentialSec);
    metrics.phases.observe({ upstream, phase: "upstream" }, upstreamSec);
    note({
      egressor,
      via: "origin",
      upstream,
      outcome: "forward",
      status: response.status,
      ms_credential: Math.round(credentialSec * 1e3),
      ms_upstream: Math.round(upstreamSec * 1e3),
    });
    // A reply to a token since replaced, refreshed or deleted says nothing about the credential as it is now.
    const held = store.get().credentials[decision.credential];
    if (held && tokenOf(held) === value.token) usage.reply(decision.credential, response.status, decision.upstream.headroom?.(response.headers) ?? {});
    const onUsage = tapped(req, decision, response)
      ? (result) => {
          if (result === null) {
            metrics.usageUnknown.inc({ upstream });
            return;
          }
          usage.record(egressor, upstream, result);
          for (const direction of ["input", "cached", "output"]) metrics.tokens.inc({ egressor, upstream, direction }, result[direction]);
          for (const kind of ["credit", "byok"]) if (result[kind] > 0) metrics.cost.inc({ egressor, upstream, kind }, result[kind]);
          if (result.allowance > 0) metrics.allowance.inc({ egressor, upstream }, result.allowance);
        }
      : undefined;
    if (res.destroyed) {
      onUsage?.(null);
      release();
      return;
    }
    res.writeHead(response.status, response.headers);
    pipeWeb(response.body, res, {
      onUsage,
      onFirstByte: () => metrics.phases.observe({ upstream, phase: "ttft" }, elapsedSec(headersAt)),
      onEnd: release,
    });
  } catch (err) {
    const upstreamSec = elapsedSec(upstreamStarted);
    metrics.phases.observe({ upstream, phase: "credential" }, credentialSec);
    metrics.phases.observe({ upstream, phase: "upstream" }, upstreamSec);
    note({
      egressor,
      via: "origin",
      upstream,
      outcome: "forward",
      status: 502,
      ms_credential: Math.round(credentialSec * 1e3),
      ms_upstream: Math.round(upstreamSec * 1e3),
      error: errorCode(err),
    });
    release();
    if (!res.headersSent) writeText(res, 502, "Bad Gateway");
    else res.destroy();
  }
}

async function onOrigin(req, res, context) {
  const { store, metrics, note, usage, oauth } = context;
  const state = store.get();
  req.on("error", () => {});
  res.on("error", () => {});
  const egressor = authenticate(headerBag(req.headers), state.egressors);
  if (!egressor) {
    req.resume();
    note({ egressor: null, via: "origin", outcome: "unauthenticated", status: 407 });
    writeText(res, 407, "Proxy Authentication Required");
    return;
  }
  if (req.method === "GET" && req.url === "/routes") {
    req.resume();
    const routes = routesFor(state, egressor);
    note({ egressor, via: "origin", upstream: "none", outcome: "list", status: 200 });
    writeJson(res, 200, { egressor, routes });
    return;
  }
  const decision = authorize(state, egressor, req.method ?? "", req.url ?? "");
  if (decision.kind === "bad") {
    req.resume();
    note({ egressor, via: "origin", outcome: "bad", status: 400 });
    writeText(res, 400, "Bad Request");
    return;
  }
  if (decision.kind === "deny") {
    req.resume();
    note({ egressor, via: "origin", ...(decision.upstream && { upstream: decision.upstream.id }), outcome: "deny", status: 403 });
    writeText(res, 403, "Forbidden");
    return;
  }
  await onForward(req, res, egressor, decision, context);
}

/**
 * `/metrics` answers before the egressor check: it needs its own bearer key (`metricsKey` in the state), never an
 * egressor's, so a monitoring credential can read counters but never call an upstream, and an egressor's key never
 * reads metrics.
 */
function onMetrics(req, res, metricsKey, metrics) {
  req.resume();
  const presented = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? "").trim())?.[1];
  if (!presented || metricsKey === undefined || !secretsEqual(presented, metricsKey)) {
    writeText(res, 407, "Proxy Authentication Required");
    return;
  }
  const body = metrics.render();
  res.writeHead(200, { "content-type": "text/plain; version=0.0.4", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Serves the state held by `store` (see `openState`); requests read only its in-memory state. `options.logins` overrides what a pending login uses (see `createLogins`); `options.usage` (see
 * `openUsage`) counts inference replies and holds what was seen of each credential; the listener owns it and its `close()` stops its timer.
 */
export async function listen(store, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const log = options.log ?? ((line) => console.log(line));
  const { usage } = options;
  const metrics = buildMetrics(store, usage);
  const oauth = createOAuth({
    store,
    fetch: fetchImpl,
    onRefresh: (credential, outcome) => {
      metrics.oauthRefresh.inc({ credential, outcome });
      if (outcome === "success") usage.renewed(credential);
    },
    ...options.oauth,
  });
  const values = credentialSource(store, oauth);
  const { onConsole, close: closeConsole } = await createConsole({ store, oauth, values, usage, log, fetch: fetchImpl, publicOrigin: options.publicOrigin, logins: options.logins });
  const server = createServer((req, res) => {
    if ((req.method === "GET" || req.method === "HEAD") && (req.url === "/" || req.url?.startsWith("/?"))) {
      res.writeHead(302, { location: "/console/", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (req.method === "GET" && req.url === "/metrics") {
      onMetrics(req, res, store.get().metricsKey, metrics);
      return;
    }
    if (req.url?.startsWith("/console")) {
      onConsole(req, res).catch((err) => {
        log(JSON.stringify({ ts: new Date().toISOString(), event: "console-error", error: errorCode(err) }));
        if (!res.headersSent) writeText(res, 500, "Internal Server Error");
        else res.destroy();
      });
      return;
    }
    const started = process.hrtime.bigint();
    const note = (entry) => {
      logLine(log, entry);
      recordRequest(metrics, Number(process.hrtime.bigint() - started) / 1e9, entry);
    };
    onOrigin(req, res, { store, metrics, usage, oauth, values, fetchImpl, note }).catch((err) => {
      note({ egressor: null, via: "origin", outcome: "error", status: 500, error: errorCode(err) });
      if (!res.headersSent) writeText(res, 500, "Internal Server Error");
      else res.destroy();
    });
  });
  server.on("clientError", (_err, socket) => writeSocket(socket, 400, "Bad Request"));
  server.timeout = IDLE_MS;
  server.requestTimeout = 0;
  server.keepAliveTimeout = IDLE_MS;
  const port = options.port ?? 8888;
  const host = options.host ?? "0.0.0.0";
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address ? address.port : port,
        close() {
          usage.close();
          closeConsole();
          server.closeAllConnections();
          return new Promise((done, fail) => {
            server.close((err) => {
              if (err && err.code !== "ERR_SERVER_NOT_RUNNING") fail(err);
              else done();
            });
          });
        },
      });
    });
  });
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  for (const name of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "NODE_USE_ENV_PROXY",
  ]) {
    delete process.env[name];
  }
  const sink = process.env.EGRESS_LOG_FILE ? openLogSink(process.env.EGRESS_LOG_FILE) : null;
  process.on("SIGHUP", () => sink?.reopen());
  try {
    if (!process.env.EGRESS_STATE_FILE) throw new Error("EGRESS_STATE_FILE is not set");
    const usage = await openUsage(join(dirname(process.env.EGRESS_STATE_FILE), "usage.json"));
    // Installed before listening: a stop that lands while the port is opening still saves usage and exits 0.
    let router;
    process.on("SIGTERM", async () => {
      await router?.close().catch(() => {});
      await usage.save();
      process.exit(0);
    });
    router = await listen(await openState(process.env.EGRESS_STATE_FILE), {
      usage,
      port: Number(process.env.EGRESS_PORT || 8888),
      host: process.env.EGRESS_HOST || "0.0.0.0",
      publicOrigin: process.env.EGRESS_PUBLIC_ORIGIN,
      // A log file that cannot be written must not mean no log: fall back to stdout (docker logs).
      ...(sink && { log: (line) => { if (!sink.write(line)) console.log(line); } }),
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : "egress failed");
    process.exit(1);
  }
}
