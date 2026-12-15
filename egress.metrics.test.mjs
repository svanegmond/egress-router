import assert from "node:assert/strict";
import test from "node:test";
import { deferred, findMetric, parseMetrics, rawStatus, sse, sseData, startRouter, streamed, until } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, METRICS_KEY, login } from "./test/support/egress-state.mjs";

const { main: MAIN_EGRESSOR_KEY, steve: STEVE_EGRESSOR_KEY } = EGRESSOR_KEYS;
const rawGet = (path, token) =>
  [`GET ${path} HTTP/1.1`, "Host: 127.0.0.1", ...(token === undefined ? [] : [`Authorization: Bearer ${token}`]), "Connection: close", "", ""].join("\r\n");

test("/metrics demands its own key: no credential, an egressor's key, and a wrong key all answer 407", async (t) => {
  const r = await startRouter(t);
  assert.equal(await rawStatus(r.port, rawGet("/metrics", undefined)), 407);
  assert.equal(await rawStatus(r.port, rawGet("/metrics", MAIN_EGRESSOR_KEY)), 407);
  assert.equal(await rawStatus(r.port, rawGet("/metrics", "wrong-token-value-xx")), 407);
  assert.equal((await r.metrics(METRICS_KEY)).status, 200);
});

test("request counters and latency move with real traffic, labelled by egressor/upstream/outcome/status with no key in the body", async (t) => {
  const r = await startRouter(t);
  assert.equal((await r.call("main", "GET", "/openrouter/api/v1/models")).status, 200);
  assert.equal((await r.call("steve", "GET", "/openai-codex/codex/responses")).status, 403);
  assert.equal(await rawStatus(r.port, rawGet("/openrouter/api/v1/models", "not-a-real-key-xxxxxx")), 407);

  const { status, text } = await r.metrics();
  assert.equal(status, 200);
  const rows = parseMetrics(text);

  assert.equal(findMetric(rows, "egress_requests_total", { egressor: "main", upstream: "openrouter", outcome: "forward", status: "200" })?.value, 1);
  assert.equal(findMetric(rows, "egress_requests_total", { egressor: "steve", upstream: "openai-codex", outcome: "deny", status: "403" })?.value, 1);
  assert.equal(findMetric(rows, "egress_requests_total", { egressor: "none", upstream: "none", outcome: "unauthenticated", status: "407" })?.value, 1);

  for (const upstream of ["openrouter", "none"]) {
    assert.equal(findMetric(rows, "egress_request_duration_seconds_bucket", { upstream, le: "+Inf" })?.value, 1, `latency histogram did not record upstream=${upstream}`);
    assert.equal(findMetric(rows, "egress_request_duration_seconds_count", { upstream })?.value, 1);
  }
  assert.equal(findMetric(rows, "egress_phase_duration_seconds_count", { upstream: "openrouter", phase: "credential" })?.value, 1);
  assert.equal(findMetric(rows, "egress_phase_duration_seconds_count", { upstream: "openrouter", phase: "upstream" })?.value, 1);
  assert.equal(findMetric(rows, "egress_phase_duration_seconds_count", { upstream: "none", phase: "credential" }), undefined);
  assert.equal(findMetric(rows, "egress_inflight", { upstream: "openrouter" }), undefined);

  for (const secret of [MAIN_EGRESSOR_KEY, STEVE_EGRESSOR_KEY, METRICS_KEY, "sk-or-v1-main-test"]) assert.equal(text.includes(secret), false);
  for (const row of rows) for (const value of Object.values(row.labels)) assert.doesNotMatch(value, /\//, "a label looks like it carries a path");
});

test("a failed OAuth refresh counts as an oauth_refresh_total failure and also appears as a 503 request", async (t) => {
  const r = await startRouter(t, {
    edit: (state) => { state.credentials.codex = login("openai", { access: "stale", refresh: "stale-refresh", expires: 0 }); },
    upstream: (url) => (url.includes("auth.openai.com") ? new Response("nope", { status: 400 }) : undefined),
  });
  assert.equal((await r.call("unlimiter", "GET", "/openai-codex/codex/responses")).status, 503);
  const rows = parseMetrics((await r.metrics()).text);
  assert.equal(findMetric(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "failure" })?.value, 1);
  assert.equal(findMetric(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "success" }), undefined);
  assert.equal(findMetric(rows, "egress_requests_total", { egressor: "unlimiter", upstream: "openai-codex", outcome: "no-credential", status: "503" })?.value, 1);
});

test("a successful OAuth refresh counts as an oauth_refresh_total success", async (t) => {
  const r = await startRouter(t, {
    edit: (state) => { state.credentials.codex = login("openai", { access: "stale", refresh: "stale-refresh", expires: 0 }); },
    upstream: (url) => (url.includes("auth.openai.com") ? Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 }) : undefined),
  });
  assert.equal((await r.call("unlimiter", "GET", "/openai-codex/codex/responses")).status, 200);
  const rows = parseMetrics((await r.metrics()).text);
  assert.equal(findMetric(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "success" })?.value, 1);
  assert.equal(findMetric(rows, "egress_oauth_refresh_total", { credential: "codex", outcome: "failure" }), undefined);
});

test("/routes counts as outcome=list with upstream=none", async (t) => {
  const r = await startRouter(t);
  assert.equal((await r.call("main", "GET", "/routes")).status, 200);
  const rows = parseMetrics((await r.metrics()).text);
  assert.equal(findMetric(rows, "egress_requests_total", { egressor: "main", upstream: "none", outcome: "list", status: "200" })?.value, 1);
});

test("a tapped OpenRouter inference reply increments egress_tokens_total for input, cached and output, and egress_cost_total for credit and byok", async (t) => {
  const r = await startRouter(t, {
    upstream: () =>
      streamed([
        sse(sseData({ model: "a/b", choices: [{ delta: { content: "hi" } }], usage: null })),
        sse(sseData({ model: "a/b", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, cost: 0.002, is_byok: true, cost_details: { upstream_inference_cost: 0.03 } } }), "data: [DONE]"),
      ], { headers: { "content-type": "text/event-stream" } }),
  });
  const res = await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}");
  assert.equal(res.status, 200);
  await res.text();
  const rows = await until(async () => {
    const parsed = parseMetrics((await r.metrics()).text);
    return findMetric(parsed, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "input" }) && parsed;
  }, "egress_tokens_total", 3000);
  assert.equal(findMetric(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "input" })?.value, 100);
  assert.equal(findMetric(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "cached" })?.value, 40);
  assert.equal(findMetric(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "output" })?.value, 20);
  const tokenRows = rows.filter((row) => row.metric === "egress_tokens_total");
  assert.equal(tokenRows.length, 3);
  for (const row of tokenRows) assert.equal(row.labels.model, undefined);
  assert.equal(findMetric(rows, "egress_cost_total", { egressor: "pi", upstream: "openrouter", kind: "credit" })?.value, 0.002);
  assert.equal(findMetric(rows, "egress_cost_total", { egressor: "pi", upstream: "openrouter", kind: "byok" })?.value, 0.03);
  assert.equal(rows.some((row) => row.metric === "egress_allowance_total"), false, "OpenRouter reports no allowance");
  assert.equal(findMetric(rows, "egress_phase_duration_seconds_count", { upstream: "openrouter", phase: "ttft" })?.value, 1);
  assert.equal(findMetric(rows, "egress_usage_unknown_total", { upstream: "openrouter" }), undefined);
});

test("inflight is 1 while an upstream body is held open and 0 after it ends", async (t) => {
  const gate = deferred();
  const encoder = new TextEncoder();
  const r = await startRouter(t, {
    upstream: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            gate.held.then(() => { controller.enqueue(encoder.encode('{"ok":true}')); controller.close(); });
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  t.after(() => gate.release());
  const pending = r.call("main", "GET", "/openrouter/api/v1/models");
  await until(async () => findMetric(parseMetrics((await r.metrics()).text), "egress_inflight", { upstream: "openrouter" })?.value === 1, "egress_inflight=1", 3000);
  gate.release();
  const res = await pending;
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(findMetric(parseMetrics((await r.metrics()).text), "egress_inflight", { upstream: "openrouter" }), undefined);
});

test("a tapped inference reply the scanner cannot parse increments egress_usage_unknown_total", async (t) => {
  const r = await startRouter(t, {
    upstream: () => new Response("data: not-json\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const res = await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}");
  assert.equal(res.status, 200);
  await res.text();
  const rows = await until(async () => {
    const parsed = parseMetrics((await r.metrics()).text);
    return findMetric(parsed, "egress_usage_unknown_total", { upstream: "openrouter" }) && parsed;
  }, "egress_usage_unknown_total", 3000);
  assert.equal(findMetric(rows, "egress_usage_unknown_total", { upstream: "openrouter" })?.value, 1);
  assert.equal(findMetric(rows, "egress_tokens_total", { egressor: "pi", upstream: "openrouter", direction: "input" }), undefined);
});
