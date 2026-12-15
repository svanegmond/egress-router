import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { startConsole } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, KEYS } from "./test/support/egress-state.mjs";

const SSE_REPLY = [
  'event: message_start',
  'data: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":120,"cache_read_input_tokens":40}}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello "}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","usage":{"output_tokens":18}}',
  '',
].join("\n");

async function signedInRouter(t, opts = {}) {
  const router = await startConsole(t, opts);
  const cookie = await router.signIn();
  const op = (name, args = {}) => router.act(cookie, { op: name, ...args });
  const call = (egressor, method, path, body, headers = {}) =>
    fetch(`${router.base}${path}`, {
      method,
      headers: {
        ...(egressor ? { authorization: `Bearer ${EGRESSOR_KEYS[egressor] ?? egressor}` } : {}),
        ...headers,
      },
      ...(body !== undefined && { body }),
    });
  return { router, cookie, op, call };
}

test("inspector defaults to 0 (keep nothing) and rejects unauthenticated API calls", async (t) => {
  const { router, op, call } = await signedInRouter(t);

  assert.equal((await router.op({ op: "inspector-list" })).status, 401);
  assert.equal((await router.op({ op: "inspector-config", limit: 10 })).status, 401);

  const before = await op("inspector-list");
  assert.equal(before.status, 200);
  assert.equal(before.body.limit, 0);
  assert.equal(before.body.count, 0);
  assert.deepEqual(before.body.entries, []);

  // Forwarded, /routes, and denied calls capture nothing while window is 0.
  await (await call("pi", "GET", "/routes")).text();
  await (await call("pi", "POST", "/openrouter/api/v1/chat/completions", '{"model":"x"}', { "content-type": "application/json" })).text();
  await (await call("steve", "POST", "/google-gmail/gmail/v1/users/me/messages/send", "{}")).text();

  const after = await op("inspector-list");
  assert.equal(after.body.limit, 0);
  assert.equal(after.body.count, 0);
  assert.deepEqual(after.body.entries, []);
});

test("inspector captures asked, sent, received, timings, usage, headroom, and redacts credentials", async (t) => {
  const { op, call } = await signedInRouter(t, {
    upstream: async () =>
      new Response(SSE_REPLY, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "anthropic-ratelimit-unified-5h-utilization": "0.42",
          "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600),
        },
      }),
  });

  const cfg = await op("inspector-config", { limit: 10 });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.limit, 10);

  const reqBody = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] });
  const res = await call("main", "POST", "/anthropic/v1/messages", reqBody, {
    "content-type": "application/json",
    "x-request-id": "req-inspect-1",
    "x-custom-trace": "abc123",
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), SSE_REPLY);

  const list = await op("inspector-list");
  assert.equal(list.body.count, 1);
  const [summary] = list.body.entries;
  assert.equal(summary.id, "req-inspect-1");
  assert.equal(summary.egressor, "main");
  assert.equal(summary.upstream, "anthropic");
  assert.equal(summary.credential, "claude");
  assert.equal(summary.outcome, "forward");
  assert.equal(summary.status, 200);
  assert.equal(summary.inFlight, false);
  assert.equal(summary.usage.model, "claude-sonnet-4-5");
  assert.equal(summary.usage.input, 160);
  assert.equal(summary.usage.cached, 40);
  assert.equal(summary.usage.output, 18);
  for (const field of ["total", "upstream", "ttft"]) {
    const value = summary.timings[field];
    assert.ok(Number.isFinite(value) && value >= 0, `timings.${field}: ${value}`);
  }

  const detail = await op("inspector-entry", { seq: summary.seq });
  assert.equal(detail.status, 200);
  const { entry } = detail.body;
  assert.equal(entry.asked.body, reqBody);
  assert.equal(entry.asked.bytes, Buffer.byteLength(reqBody));
  assert.equal(entry.asked.truncated, false);
  assert.equal(entry.asked.headers["x-custom-trace"], "abc123");
  assert.equal(entry.asked.headers.authorization, "[redacted]");

  assert.equal(entry.sent.url, "https://api.anthropic.com/v1/messages");
  assert.equal(entry.sent.headers["accept-encoding"], "identity");
  assert.equal(entry.sent.headers.authorization, "[redacted]");

  assert.equal(entry.received.status, 200);
  assert.equal(entry.received.body, SSE_REPLY);
  assert.equal(entry.received.bytes, Buffer.byteLength(SSE_REPLY));
  assert.equal(entry.received.truncated, false);
  assert.equal(entry.headroom["5h"].used, 42);

  // Neither caller key nor upstream OAuth/API secrets appear anywhere in inspector output.
  const dump = JSON.stringify({ list: list.body, detail: detail.body });
  for (const secret of [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS), "anthropic-access-token", "anthropic-refresh-token"]) {
    assert.ok(!dump.includes(secret), `inspector output must not leak secret ${secret}`);
  }
});

test("inspector captures non-forwarded outcomes, enforces ring size, truncates large bodies, compresses at rest, and clears cleanly", async (t) => {
  const bigReply = "x".repeat(1200 * 1024);
  const { router, op, call } = await signedInRouter(t, {
    upstream: async (_url, init) => {
      if (init?.body) await new Response(init.body).arrayBuffer();
      return new Response(bigReply, { status: 200, headers: { "content-type": "text/plain" } });
    },
  });

  await op("inspector-config", { limit: 3 });

  // 1: unauthenticated (407; use node:http since undici fetch rejects 407 as a network error)
  const unauthStatus = await new Promise((resolve, reject) => {
    const req = http.get(`${router.base}/openrouter/api/v1/models`, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
  });
  assert.equal(unauthStatus, 407);
  // 2: denied (403)
  assert.equal((await call("steve", "POST", "/google-gmail/gmail/v1/users/me/messages/send", "{}")).status, 403);
  // 3: /routes list (200)
  assert.equal((await call("pi", "GET", "/routes")).status, 200);
  // 4: large forwarded reply (evicts #1)
  const bigReq = "q".repeat(1100 * 1024);
  const forwarded = await call("pi", "POST", "/openrouter/api/v1/chat/completions", bigReq, { "content-type": "text/plain" });
  assert.equal(forwarded.status, 200);
  assert.equal((await forwarded.text()).length, bigReply.length);

  const list = await op("inspector-list");
  assert.equal(list.body.count, 3);
  assert.ok(list.body.stats.rawBytes >= 2 * 1024 * 1024, "tracks uncompressed captured bytes");
  assert.ok(list.body.stats.storedBytes < list.body.stats.rawBytes / 10, "compresses repetitive bodies strongly in RAM");
  assert.deepEqual(
    list.body.entries.map((e) => [e.outcome, e.status]),
    [
      ["forward", 200],
      ["list", 200],
      ["deny", 403],
    ],
  );

  // Evicted seq #1 is gone.
  assert.equal((await op("inspector-entry", { seq: 1 })).status, 404);

  // Large request and response bodies are bounded at 1 MiB with exact total bytes and lazy decompression.
  const latest = (await op("inspector-entry", { seq: list.body.entries[0].seq })).body.entry;
  assert.equal(latest.asked.truncated, true);
  assert.equal(latest.asked.bytes, bigReq.length);
  assert.equal(latest.asked.body.length, 1024 * 1024);
  assert.equal(latest.received.truncated, true);
  assert.equal(latest.received.bytes, bigReply.length);
  assert.equal(latest.received.body.length, 1024 * 1024);

  // Shrinking window trims immediately.
  const shrunk = await op("inspector-config", { limit: 1 });
  assert.equal(shrunk.body.count, 1);

  // Clear empties entries while preserving limit.
  const cleared = await op("inspector-clear");
  assert.equal(cleared.body.limit, 1);
  assert.equal(cleared.body.count, 0);

  // Invalid limits are refused cleanly.
  assert.equal((await op("inspector-config", { limit: -1 })).status, 400);
  assert.equal((await op("inspector-config", { limit: 501 })).status, 400);
  assert.equal((await op("inspector-config", { limit: 1.5 })).status, 400);

  // Setting limit back to 0 drops everything and stops capturing.
  await call("pi", "GET", "/routes");
  assert.equal((await op("inspector-list")).body.count, 1);
  const off = await op("inspector-config", { limit: 0 });
  assert.equal(off.body.limit, 0);
  assert.equal(off.body.count, 0);
  await call("pi", "GET", "/routes");
  assert.equal((await op("inspector-list")).body.count, 0);
});

test("inspector records denyReason, requestedModel on non-2xx, errorSummary, searchText, and ignores /favicon.ico", async (t) => {
  const { router, op, call } = await signedInRouter(t, {
    upstream: async () =>
      new Response(JSON.stringify({ error: { message: "Rate limit exceeded for claude-sonnet-4-5" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "120" },
      }),
  });

  await op("inspector-config", { limit: 10 });

  // /favicon.ico probes must never pollute or evict the inspector ring buffer.
  await new Promise((resolve, reject) => {
    const req = http.get(`${router.base}/favicon.ico`, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
  });

  // 1: 403 due to no grant for upstream
  const noGrant = await call("steve", "POST", "/google-gmail/gmail/v1/users/me/messages/send", "{}");
  assert.equal(noGrant.status, 403);

  // 2: 403 due to method/path not allowed by granted permissions (work has read-only on google-gmail, not send)
  const badPerm = await call("work", "POST", "/google-gmail/gmail/v1/users/me/messages/send", "{}");
  assert.equal(badPerm.status, 403);

  // 3: 429 upstream error on inference POST -> extracts requestedModel, errorSummary, and searchText
  const rateLimited = await call("main", "POST", "/anthropic/v1/messages", JSON.stringify({
    model: "claude-sonnet-4-5",
    tools: [{ name: "query_metrics", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "Check latency spike" }],
  }), {
    "content-type": "application/json",
  });
  assert.equal(rateLimited.status, 429);
  await rateLimited.text();

  const list = await op("inspector-list");
  assert.equal(list.body.count, 3);
  const [hit429, hitBadPerm, hitNoGrant] = list.body.entries;

  assert.equal(hit429.status, 429);
  assert.equal(hit429.usage, null);
  assert.equal(hit429.requestedModel, "claude-sonnet-4-5");
  assert.equal(hit429.errorSummary, "Rate limit exceeded for claude-sonnet-4-5");
  assert.equal(hit429.denyReason, null);
  assert.match(hit429.searchText, /api\.anthropic\.com/);
  assert.match(hit429.searchText, /retry-after 120/);
  assert.match(hit429.searchText, /query_metrics/);
  assert.match(hit429.searchText, /Check latency spike/);
  assert.ok(hit429.searchText.length <= 512);

  assert.equal(hitBadPerm.status, 403);
  assert.match(hitBadPerm.denyReason, /^POST gmail\/v1\/users\/me\/messages\/send not allowed by granted permissions \[.+\]$/);

  assert.equal(hitNoGrant.status, 403);
  assert.equal(hitNoGrant.denyReason, "no grant for upstream google-gmail");

  const detail429 = (await op("inspector-entry", { seq: hit429.seq })).body.entry;
  assert.equal(detail429.requestedModel, "claude-sonnet-4-5");
  assert.equal(detail429.errorSummary, "Rate limit exceeded for claude-sonnet-4-5");
});

test("inspector detects incomplete/aborted SSE streams, ignores apple-touch-icon, and indexes correlation headers + received SSE tools", async (t) => {
  let mode = "aborted";
  const { router, op, call } = await signedInRouter(t, {
    upstream: async (_url, init) => {
      if (init?.body) await new Response(init.body).arrayBuffer();
      if (mode === "aborted") {
        return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (mode === "incomplete") {
        const partial = [
          'event: content_block_start',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"team_send"}}',
          '',
          'event: content_block_delta',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"to\\":"}}',
          '',
        ].join("\n");
        return new Response(partial, {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-generation-id": "gen-abc-999" },
        });
      }
      return new Response(
        `${SSE_REPLY}event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });

  await op("inspector-config", { limit: 10 });

  // Apple touch icon probes must not pollute inspector ring buffer.
  for (const probePath of ["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"]) {
    await new Promise((resolve, reject) => {
      const req = http.get(`${router.base}${probePath}`, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
    });
  }

  // 1: Aborted 0-byte 200 SSE stream
  mode = "aborted";
  assert.equal((await (await call("main", "POST", "/anthropic/v1/messages", '{"model":"claude-sonnet-4-5"}', { "content-type": "application/json" })).text()), "");

  // 2: Incomplete SSE stream with >64KB request body, x-session-id, x-generation-id, and received tool_use "team_send"
  mode = "incomplete";
  const hugePrompt = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "p".repeat(70 * 1024) }] });
  await (await call("main", "POST", "/anthropic/v1/messages", hugePrompt, {
    "content-type": "application/json",
    "x-session-id": "sess-firehose-42",
  })).text();

  // 3: Complete SSE stream with message_stop -> incompleteStream is null
  mode = "complete";
  await (await call("main", "POST", "/anthropic/v1/messages", '{"model":"claude-sonnet-4-5"}', { "content-type": "application/json" })).text();

  const list = await op("inspector-list");
  assert.equal(list.body.count, 3);
  const [hitComplete, hitIncomplete, hitAborted] = list.body.entries;

  assert.equal(hitComplete.incompleteStream, null);
  assert.equal(hitComplete.replyPreview, "hello world");
  assert.deepEqual(hitComplete.tools, []);
  assert.match(hitAborted.incompleteStream, /Aborted SSE · 0 B/);
  assert.match(hitIncomplete.incompleteStream, /Incomplete SSE/);
  assert.equal(hitIncomplete.requestedModel, "claude-sonnet-4-5");
  assert.equal(hitIncomplete.askedBytes, Buffer.byteLength(hugePrompt));
  const detailIncomplete = (await op("inspector-entry", { seq: hitIncomplete.seq })).body.entry;
  assert.equal(detailIncomplete.asked.bytes, Buffer.byteLength(hugePrompt));
  assert.deepEqual(hitIncomplete.tools, ["team_send"]);
  assert.match(hitIncomplete.searchText, /sess-firehose-42/);
  assert.match(hitIncomplete.searchText, /gen-abc-999/);
  assert.match(hitIncomplete.searchText, /team_send/);
});
