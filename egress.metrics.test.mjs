import assert from "node:assert/strict";
import { connect as connectTcp } from "node:net";
import test from "node:test";
import { Metrics } from "./metrics.mjs";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { METRICS_KEY, EGRESSOR_KEYS, fixtureStore, login } from "./test/support/egress-state.mjs";

const MAIN_EGRESSOR_KEY = EGRESSOR_KEYS.main;
const STEVE_EGRESSOR_KEY = EGRESSOR_KEYS.steve;
const UNLIMITER_EGRESSOR_KEY = EGRESSOR_KEYS.unlimiter;

/** Parses Prometheus text exposition into `{ metric, labels, value }` rows, skipping HELP/TYPE comments. */
function samples(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)$/.exec(line);
    assert.ok(match, `unparseable metrics line: ${line}`);
    const labels = {};
    if (match[2]) {
      for (const entry of match[2].slice(1, -1).matchAll(/([a-zA-Z0-9_]+)="((?:[^"\\]|\\.)*)"/g)) labels[entry[1]] = entry[2].replace(/\\"/g, '"');
    }
    rows.push({ metric: match[1], labels, value: Number(match[3]) });
  }
  return rows;
}

function find(rows, metric, labels) {
  return rows.find((row) => row.metric === metric && Object.entries(labels).every(([key, value]) => row.labels[key] === value));
}

async function start(options = {}) {
  const { store } = await fixtureStore((state) => {
    if (options.codex) state.credentials.codex = login("openai", options.codex);
  });
  const seen = [];
  const server = await listen(store, { usage: createUsage(),
    host: "127.0.0.1",
    port: 0,
    log: () => {},
    fetch: options.fetch ?? (async (url) => {
      seen.push(String(url));
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    }),
  });
  return { server, store, seen, base: `http://127.0.0.1:${server.port}` };
}

async function metricsText(base, token) {
  const res = await fetch(`${base}/metrics`, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.text() };
}

// Node's fetch() treats a 407 carrying `Proxy-Authenticate` as a proxy challenge and throws instead of returning
// the response (undici's proxy-tunnel path), the same reason egress.test.mjs drives the 407 cases over a raw
// socket instead of fetch().
function request(path, token) {
  return [`GET ${path} HTTP/1.1`, "Host: 127.0.0.1", ...(token === undefined ? [] : [`Authorization: Bearer ${token}`]), "Connection: close", "", ""].join("\r\n");
}

function rawStatus(port, raw) {
  return new Promise((resolve, reject) => {
    const sock = connectTcp(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("status timeout"));
    }, 2000);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const match = /^HTTP\/1\.1 (\d+)/.exec(buf.toString("utf8"));
      if (!match) return;
      clearTimeout(timer);
      sock.destroy();
      resolve(Number(match[1]));
    });
    sock.on("error", (err) => {
      if (err.code === "ECONNRESET" || err.code === "EPIPE") return;
      clearTimeout(timer);
      reject(err);
    });
    sock.write(raw);
  });
}

test("/metrics demands its own key: no credential, an egressor's key, and a wrong key all answer 407", async () => {
  const { server, base } = await start();
  try {
    assert.equal(await rawStatus(server.port, request("/metrics", undefined)), 407);
    assert.equal(await rawStatus(server.port, request("/metrics", MAIN_EGRESSOR_KEY)), 407);
    assert.equal(await rawStatus(server.port, request("/metrics", "wrong-token-value-xx")), 407);
    const ok = await metricsText(base, METRICS_KEY);
    assert.equal(ok.status, 200);
  } finally {
    await server.close();
  }
});

test("request counters and latency move with real traffic, labelled by egressor/upstream/outcome/status with no key in the body", async () => {
  const { server, base } = await start();
  try {
    const ok = await fetch(`${base}/openrouter/api/v1/models`, { headers: { authorization: `Bearer ${MAIN_EGRESSOR_KEY}` } });
    assert.equal(ok.status, 200);
    const denied = await fetch(`${base}/openai-codex/codex/responses`, { headers: { authorization: `Bearer ${STEVE_EGRESSOR_KEY}` } });
    assert.equal(denied.status, 403);
    assert.equal(await rawStatus(server.port, request("/openrouter/api/v1/models", "not-a-real-key-xxxxxx")), 407);

    const { status, body } = await metricsText(base, METRICS_KEY);
    assert.equal(status, 200);
    const rows = samples(body);

    assert.equal(find(rows, "egress_requests_total", { egressor: "main", upstream: "openrouter", outcome: "forward", status: "200" })?.value, 1);
    assert.equal(find(rows, "egress_requests_total", { egressor: "steve", upstream: "openai-codex", outcome: "deny", status: "403" })?.value, 1);
    assert.equal(find(rows, "egress_requests_total", { egressor: "none", upstream: "none", outcome: "unauthenticated", status: "407" })?.value, 1);

    for (const upstream of ["openrouter", "none"]) {
      const infBucket = find(rows, "egress_request_duration_seconds_bucket", { upstream, le: "+Inf" });
      assert.ok(infBucket && infBucket.value >= 1, `latency histogram did not record upstream=${upstream}`);
      assert.ok(find(rows, "egress_request_duration_seconds_count", { upstream })?.value >= 1);
    }
    assert.ok(find(rows, "egress_phase_duration_seconds_count", { upstream: "openrouter", phase: "credential" })?.value >= 1);
    assert.ok(find(rows, "egress_phase_duration_seconds_count", { upstream: "openrouter", phase: "upstream" })?.value >= 1);
    assert.equal(find(rows, "egress_phase_duration_seconds_count", { upstream: "none", phase: "credential" }), undefined);
    assert.equal(find(rows, "egress_inflight", { upstream: "openrouter" }), undefined);

    assert.equal(body.includes(MAIN_EGRESSOR_KEY), false);
    assert.equal(body.includes(STEVE_EGRESSOR_KEY), false);
    assert.equal(body.includes(METRICS_KEY), false);
    assert.equal(body.includes("sk-or-v1-main-test"), false);
    for (const row of rows) {
      for (const value of Object.values(row.labels)) assert.doesNotMatch(value, /\//, "a label looks like it carries a path");
    }
  } finally {
    await server.close();
  }
});

test("a failed OAuth refresh counts as an oauth_refresh_total failure and also appears as a 503 request", async () => {
  const { server, base } = await start({
    codex: { access: "stale", refresh: "stale-refresh", expires: 0 },
    fetch: async (url) => {
      if (String(url).includes("auth.openai.com")) return new Response("nope", { status: 400 });
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const res = await fetch(`${base}/openai-codex/codex/responses`, { headers: { authorization: `Bearer ${UNLIMITER_EGRESSOR_KEY}` } });
    assert.equal(res.status, 503);
    const rows = samples((await metricsText(base, METRICS_KEY)).body);
    assert.equal(find(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "failure" })?.value, 1);
    assert.equal(find(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "success" }), undefined);
    assert.equal(find(rows, "egress_requests_total", { egressor: "unlimiter", upstream: "openai-codex", outcome: "no-credential", status: "503" })?.value, 1);
  } finally {
    await server.close();
  }
});

test("a successful OAuth refresh counts as an oauth_refresh_total success", async () => {
  const { server, base } = await start({
    codex: { access: "stale", refresh: "stale-refresh", expires: 0 },
    fetch: async (url) => {
      if (String(url).includes("auth.openai.com")) {
        return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
      }
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const res = await fetch(`${base}/openai-codex/codex/responses`, { headers: { authorization: `Bearer ${UNLIMITER_EGRESSOR_KEY}` } });
    assert.equal(res.status, 200);
    const rows = samples((await metricsText(base, METRICS_KEY)).body);
    assert.equal(find(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "success" })?.value, 1);
    assert.equal(find(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "failure" }), undefined);
  } finally {
    await server.close();
  }
});

test("/routes counts as outcome=list with upstream=none", async () => {
  const { server, base } = await start();
  try {
    const res = await fetch(`${base}/routes`, { headers: { authorization: `Bearer ${MAIN_EGRESSOR_KEY}` } });
    assert.equal(res.status, 200);
    const rows = samples((await metricsText(base, METRICS_KEY)).body);
    assert.equal(find(rows, "egress_requests_total", { egressor: "main", upstream: "none", outcome: "list", status: "200" })?.value, 1);
  } finally {
    await server.close();
  }
});

test("an unexpected failure answers 500, counts once as outcome=error, and /routes is not also counted as list", async () => {
  const { server, store, base } = await start();
  const get = store.get;
  try {
    store.get = () => ({
      ...get(),
      get grants() {
        throw new Error("grants unreadable");
      },
    });
    const res = await fetch(`${base}/routes`, { headers: { authorization: `Bearer ${MAIN_EGRESSOR_KEY}` } });
    assert.equal(res.status, 500);
    store.get = get;
    const rows = samples((await metricsText(base, METRICS_KEY)).body);
    assert.equal(find(rows, "egress_requests_total", { outcome: "error", status: "500" })?.value, 1);
    assert.equal(find(rows, "egress_requests_total", { outcome: "list" }), undefined);
  } finally {
    store.get = get;
    await server.close();
  }
});

const encoder = new TextEncoder();

function openRouterUsageStream() {
  const frames = [
    `data: ${JSON.stringify({ model: "a/b", choices: [{ delta: { content: "hi" } }], usage: null })}\n\n`,
    `data: ${JSON.stringify({ model: "a/b", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, cost: 0.002, is_byok: true, cost_details: { upstream_inference_cost: 0.03 } } })}\n\ndata: [DONE]\n\n`,
  ];
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent < frames.length) controller.enqueue(encoder.encode(frames[sent++]));
      else controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

test("a tapped OpenRouter inference reply increments egress_tokens_total for input, cached and output, and egress_cost_total for credit and byok", async () => {
  const { server, base } = await start({ fetch: async () => openRouterUsageStream() });
  try {
    const res = await fetch(`${base}/openrouter/api/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` },
      body: "{}",
    });
    assert.equal(res.status, 200);
    await res.text();
    const deadline = Date.now() + 3000;
    let rows;
    for (;;) {
      rows = samples((await metricsText(base, METRICS_KEY)).body);
      if (find(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "input" })) break;
      if (Date.now() > deadline) throw new Error("timed out waiting for egress_tokens_total");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(find(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "input" })?.value, 100);
    assert.equal(find(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "cached" })?.value, 40);
    assert.equal(find(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "output" })?.value, 20);
    const tokenRows = rows.filter((row) => row.metric === "egress_tokens_total");
    assert.equal(tokenRows.length, 3);
    for (const row of tokenRows) assert.equal(row.labels.model, undefined);
    assert.equal(find(rows, "egress_cost_total", { egressor: "pi", upstream: "openrouter", kind: "credit" })?.value, 0.002);
    assert.equal(find(rows, "egress_cost_total", { egressor: "pi", upstream: "openrouter", kind: "byok" })?.value, 0.03);
    assert.equal(rows.some((row) => row.metric === "egress_allowance_total"), false, "OpenRouter reports no allowance");
    assert.ok(find(rows, "egress_phase_duration_seconds_count", { upstream: "openrouter", phase: "ttft" })?.value >= 1);
    assert.equal(find(rows, "egress_usage_unknown_total", { upstream: "openrouter" }), undefined);
  } finally {
    await server.close();
  }
});

test("inflight is 1 while an upstream body is held open and 0 after it ends", async () => {
  let releaseBody;
  const gate = new Promise((resolve) => {
    releaseBody = resolve;
  });
  const { server, base } = await start({
    fetch: async () => {
      const body = new ReadableStream({
        start(controller) {
          gate.then(() => {
            controller.enqueue(encoder.encode('{"ok":true}'));
            controller.close();
          });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const pending = fetch(`${base}/openrouter/api/v1/models`, { headers: { authorization: `Bearer ${MAIN_EGRESSOR_KEY}` } });
    const deadline = Date.now() + 3000;
    for (;;) {
      const rows = samples((await metricsText(base, METRICS_KEY)).body);
      if (find(rows, "egress_inflight", { upstream: "openrouter" })?.value === 1) break;
      if (Date.now() > deadline) throw new Error("timed out waiting for egress_inflight=1");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    releaseBody();
    assert.equal((await pending).status, 200);
    await pending.then((res) => res.text());
    const after = samples((await metricsText(base, METRICS_KEY)).body);
    assert.equal(find(after, "egress_inflight", { upstream: "openrouter" }), undefined);
  } finally {
    releaseBody();
    await server.close();
  }
});

test("a tapped inference reply the scanner cannot parse increments egress_usage_unknown_total", async () => {
  const { server, base } = await start({
    fetch: async () =>
      new Response("data: not-json\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  try {
    const res = await fetch(`${base}/openrouter/api/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` },
      body: "{}",
    });
    assert.equal(res.status, 200);
    await res.text();
    const deadline = Date.now() + 3000;
    let rows;
    for (;;) {
      rows = samples((await metricsText(base, METRICS_KEY)).body);
      if (find(rows, "egress_usage_unknown_total", { upstream: "openrouter" })) break;
      if (Date.now() > deadline) throw new Error("timed out waiting for egress_usage_unknown_total");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(find(rows, "egress_usage_unknown_total", { upstream: "openrouter" })?.value, 1);
    assert.equal(find(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "input" }), undefined);
  } finally {
    await server.close();
  }
});
