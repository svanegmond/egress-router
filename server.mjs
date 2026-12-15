import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { authenticate, secretsEqual } from "./auth.mjs";
import { createConsole } from "./console.mjs";
import { forward } from "./forward.mjs";
import { createInspector } from "./inspector.mjs";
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
const IGNORED_INSPECTOR_PATHS = new Set(["/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"]);

const headerValue = (value) => (Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : undefined);

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function requestId(headers) {
  const presented = headerValue(headers["x-request-id"]);
  return presented && REQUEST_ID_RE.test(presented) ? presented : randomUUID();
}

function logLine(log, entry) {
  log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}

const elapsedSec = (started) => Number(process.hrtime.bigint() - started) / 1e9;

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

function writeReply(res, status, type, body, id, extra) {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    ...extra,
    ...(id !== undefined && { "x-request-id": id }),
  });
  res.end(body);
}

function writeText(res, status, reason, id) {
  writeReply(res, status, "text/plain", `${reason}\n`, id, status === 407 ? { "proxy-authenticate": 'Bearer realm="egress"' } : undefined);
}

function endError(res, status, reason, id) {
  if (!res.headersSent) writeText(res, status, reason, id);
  else res.destroy();
}

/** What an audited upstream's log line adds: the method and the path without its query. */
const requestShape = (req) => ({ method: req.method, path: (req.url ?? "").split("?", 1)[0] });

function reject(req, res, note, status, message, { id, egressor, denyReason, ...rest }, hit) {
  req.resume();
  note({ id, egressor, via: "origin", ...rest, status });
  if (denyReason) hit?.setDenyReason(denyReason);
  hit?.finish();
  writeText(res, status, message, id);
}

/** Pipes the reply to the client; `onUsage` is optional and `onFirstByte` / `onEnd` run at most once. */
function pipeWeb(body, res, { onUsage, onFirstByte, onChunk, onEnd }) {
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    onEnd();
  };
  if (!body) {
    onUsage?.(null);
    res.end();
    finish();
    return;
  }
  const stream = Readable.fromWeb(body);
  stream.once("data", onFirstByte);
  if (onChunk) stream.on("data", onChunk);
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

async function onForward(req, res, egressor, decision, { store, values, fetchImpl, note, log, usage, metrics, id, hit }) {
  const upstream = decision.upstream.id;
  hit?.setContext({ egressor, upstream, credential: decision.credential });
  if (store.get().credentials[decision.credential]?.kind === "oauth" && req.headers.upgrade !== undefined) {
    return reject(req, res, note, 501, "Upgrade not supported", { id, egressor, upstream, outcome: "no-upgrade" }, hit);
  }
  const credentialStarted = process.hrtime.bigint();
  let value;
  try {
    value = await values.value(decision.credential);
  } catch (err) {
    const credentialSec = elapsedSec(credentialStarted);
    metrics.phases.observe({ upstream, phase: "credential" }, credentialSec);
    return reject(req, res, note, 503, "Credential unavailable", {
      id,
      egressor,
      upstream,
      credential: decision.credential,
      outcome: "no-credential",
      ms_credential: Math.round(credentialSec * 1e3),
      error: reason(err),
    }, hit);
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
  const finishUpstream = (status, error) => {
    const upstreamSec = elapsedSec(upstreamStarted);
    metrics.phases.observe({ upstream, phase: "credential" }, credentialSec);
    metrics.phases.observe({ upstream, phase: "upstream" }, upstreamSec);
    note({
      id,
      egressor,
      via: "origin",
      upstream,
      outcome: "forward",
      status,
      ms_credential: Math.round(credentialSec * 1e3),
      ms_upstream: Math.round(upstreamSec * 1e3),
      ...(decision.upstream.audit && requestShape(req)),
      ...(error && { error }),
    });
  };
  try {
    const inspectForward = hit ? { onSent: (info) => hit.setSent(info), onRequestChunk: (chunk) => hit.onRequestChunk(chunk) } : undefined;
    const response = await forward(target(decision, value), { method: req.method ?? "GET", headers: req.headers, body: req }, fetchImpl, inspectForward);
    const headersAt = process.hrtime.bigint();
    finishUpstream(response.status);
    // A reply to a token since replaced, refreshed or deleted says nothing about the credential as it is now.
    const headroom = decision.upstream.headroom?.(response.headers) ?? {};
    hit?.setResponse({ status: response.status, headers: response.headers, headroom });
    const held = store.get().credentials[decision.credential];
    if (held && tokenOf(held) === value.token) usage.reply(decision.credential, response.status, headroom);
    const onUsage = tapped(req, decision, response)
      ? (result) => {
          if (result === null) {
            metrics.usageUnknown.inc({ upstream });
            logLine(log, { id, egressor, upstream, outcome: "usage", usage: "unknown" });
            return;
          }
          hit?.setUsage(result);
          usage.record(egressor, upstream, result);
          for (const direction of ["input", "cached", "output"]) metrics.tokens.inc({ egressor, upstream, direction }, result[direction]);
          for (const kind of ["credit", "byok"]) if (result[kind] > 0) metrics.cost.inc({ egressor, upstream, kind }, result[kind]);
          if (result.allowance > 0) metrics.allowance.inc({ egressor, upstream }, result.allowance);
          logLine(log, {
            id,
            egressor,
            upstream,
            outcome: "usage",
            model: result.model,
            input: result.input,
            cached: result.cached,
            output: result.output,
            credit: result.credit,
            byok: result.byok,
            allowance: result.allowance,
          });
        }
      : undefined;
    if (res.destroyed) {
      onUsage?.(null);
      release();
      hit?.finish("aborted");
      return;
    }
    res.writeHead(response.status, { ...response.headers, "x-request-id": id });
    pipeWeb(response.body, res, {
      onUsage,
      onFirstByte: () => {
        const ttftSec = elapsedSec(headersAt);
        metrics.phases.observe({ upstream, phase: "ttft" }, ttftSec);
        hit?.onFirstByte(ttftSec);
      },
      onChunk: hit ? (chunk) => hit.onResponseChunk(chunk) : undefined,
      onEnd: () => {
        release();
        hit?.finish();
      },
    });
  } catch (err) {
    finishUpstream(502, errorCode(err));
    release();
    hit?.finish(errorCode(err));
    endError(res, 502, "Bad Gateway", id);
  }
}

async function onOrigin(req, res, context) {
  const { store, note, id, hit } = context;
  const state = store.get();
  req.on("error", () => {});
  res.on("error", () => {});
  const egressor = authenticate({ authorization: headerValue(req.headers.authorization), xApiKey: headerValue(req.headers["x-api-key"]) }, state.egressors);
  if (!egressor) return reject(req, res, note, 407, "Proxy Authentication Required", { id, egressor: null, outcome: "unauthenticated" }, hit);
  if (req.method === "GET" && req.url === "/routes") {
    req.resume();
    const routes = routesFor(state, egressor);
    const payload = `${JSON.stringify({ egressor, routes })}\n`;
    note({ id, egressor, via: "origin", upstream: "none", outcome: "list", status: 200 });
    hit?.setResponse({ status: 200, headers: { "content-type": "application/json" } });
    hit?.onResponseChunk(Buffer.from(payload));
    hit?.finish();
    writeReply(res, 200, "application/json", payload, id);
    return;
  }
  const decision = authorize(state, egressor, req.method ?? "", req.url ?? "");
  if (decision.kind === "bad") return reject(req, res, note, 400, "Bad Request", { id, egressor, outcome: "bad" }, hit);
  if (decision.kind === "deny") {
    return reject(req, res, note, 403, "Forbidden", { id, egressor, ...(decision.upstream && { upstream: decision.upstream.id }), outcome: "deny", denyReason: decision.reason, ...(decision.upstream?.audit && requestShape(req)) }, hit);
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
  writeReply(res, 200, "text/plain; version=0.0.4", metrics.render());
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
  const inspector = options.inspector ?? createInspector();
  const { onConsole, close: closeConsole } = await createConsole({ store, oauth, values, usage, inspector, log, fetch: fetchImpl, publicOrigin: options.publicOrigin, logins: options.logins });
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
        logLine(log, { event: "console-error", error: errorCode(err) });
        endError(res, 500, "Internal Server Error");
      });
      return;
    }
    const started = process.hrtime.bigint();
    const id = requestId(req.headers);
    const hit = IGNORED_INSPECTOR_PATHS.has(req.url) ? null : inspector.begin({ id, method: req.method, url: req.url, headers: req.headers, startedAt: started });
    /** Logs one JSON line and updates the request counter and latency histogram. Labels stay bounded. */
    const note = (entry) => {
      logLine(log, entry);
      hit?.note(entry);
      metrics.requests.inc({ egressor: entry.egressor ?? "none", upstream: entry.upstream ?? "none", outcome: entry.outcome, status: String(entry.status) });
      metrics.latency.observe({ upstream: entry.upstream ?? "none" }, elapsedSec(started));
    };
    onOrigin(req, res, { store, metrics, usage, values, fetchImpl, note, log, id, hit }).catch((err) => {
      note({ id, egressor: null, via: "origin", outcome: "error", status: 500, error: errorCode(err) });
      hit?.finish(errorCode(err));
      endError(res, 500, "Internal Server Error", id);
    });
  });
  server.on("clientError", (_err, socket) => {
    if (!socket.destroyed && socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: 12\r\nConnection: close\r\n\r\nBad Request\n");
    }
  });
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
