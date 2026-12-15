import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { deferred, httpReq, rawStatus, startRouter, streamed, until } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, KEYS } from "./test/support/egress-state.mjs";

const EGRESSORS = {
  main: { egressorKey: EGRESSOR_KEYS.main, upstreamKey: KEYS["openrouter-main"] },
  steve: { egressorKey: EGRESSOR_KEYS.steve, upstreamKey: KEYS["openrouter-steve"] },
  unlimiter: { egressorKey: EGRESSOR_KEYS.unlimiter, upstreamKey: KEYS["openrouter-unlimiter"] },
};
const WRONG = "wrongegressorkeyxx1";
const bearer = (key) => ({ authorization: `Bearer ${key}` });
const apiKey = (key) => ({ "x-api-key": key });

test("auth matrix: Bearer and x-api-key select the egressor; Authorization present decides alone", { timeout: 10000 }, async (t) => {
  const r = await startRouter(t);
  const cases = [
    ["bearer ok", bearer(EGRESSORS.unlimiter.egressorKey), 200, EGRESSORS.unlimiter.upstreamKey],
    ["lowercase scheme", { authorization: `bearer ${EGRESSORS.steve.egressorKey}` }, 200, EGRESSORS.steve.upstreamKey],
    ["route-shaped bearer", bearer(`sk-ant-oat-x.${Buffer.from("{}").toString("base64url")}.${EGRESSORS.unlimiter.egressorKey}`), 200, EGRESSORS.unlimiter.upstreamKey],
    ["route-shaped bearer a.b", bearer(`a.b.${EGRESSORS.steve.egressorKey}`), 200, EGRESSORS.steve.upstreamKey],
    ["x-api-key ok", apiKey(EGRESSORS.unlimiter.egressorKey), 200, EGRESSORS.unlimiter.upstreamKey],
    ["route-shaped x-api-key", apiKey(`a.b.${EGRESSORS.unlimiter.egressorKey}`), 200, EGRESSORS.unlimiter.upstreamKey],
    ["x-api-key main", apiKey(EGRESSORS.main.egressorKey), 200, EGRESSORS.main.upstreamKey],
    ["x-api-key steve", apiKey(EGRESSORS.steve.egressorKey), 200, EGRESSORS.steve.upstreamKey],
    ["good bearer beats bad x-api-key", { ...bearer(EGRESSORS.steve.egressorKey), ...apiKey(WRONG) }, 200, EGRESSORS.steve.upstreamKey],
    ["bad bearer does not fall back to good x-api-key", { ...bearer(WRONG), ...apiKey(EGRESSORS.steve.egressorKey) }, 407],
    ["route-shaped bearer with empty segments", bearer(`..${EGRESSORS.unlimiter.egressorKey}`), 407],
    ["route-shaped bearer with wrong key", bearer(`a.b.${WRONG}`), 407],
    ["route-shaped bearer with extra segment", bearer(`${EGRESSORS.unlimiter.egressorKey}.extra`), 407],
    ["wrong x-api-key", apiKey(WRONG), 407],
    ["wrong bearer", bearer(WRONG), 407],
    ["no credentials", {}, 407],
    ["empty x-api-key", { "x-api-key": "" }, 407],
    ["blank x-api-key", { "x-api-key": "   " }, 407],
    ["x-api-key with a space", apiKey(`${EGRESSORS.steve.egressorKey} extra`), 407],
    ["x-api-key key prefix", apiKey(EGRESSORS.steve.egressorKey.slice(0, -1)), 407],
    ["x-api-key key plus suffix", apiKey(`${EGRESSORS.steve.egressorKey}x`), 407],
    ["Basic is not an origin credential", { authorization: `Basic ${Buffer.from(`u:${EGRESSORS.steve.egressorKey}`).toString("base64")}` }, 407],
    ["Proxy-Authorization is not an origin credential", { "proxy-authorization": `Bearer ${EGRESSORS.steve.egressorKey}` }, 407],
    ["bearer without token", { authorization: "Bearer" }, 407],
    ["Bearer without token does not fall back to good x-api-key", { authorization: "Bearer", ...apiKey(EGRESSORS.steve.egressorKey) }, 407],
    ["Basic does not fall back to good x-api-key", { authorization: `Basic ${Buffer.from(`u:${EGRESSORS.steve.egressorKey}`).toString("base64")}`, ...apiKey(EGRESSORS.steve.egressorKey) }, 407],
  ];
  for (const [name, headers, status, key] of cases) {
    r.seen.length = 0;
    const res = await httpReq(r.base, "/openrouter/api/v1/models", { headers });
    assert.equal(res.status, status, name);
    if (status === 200) {
      assert.equal(r.seen.length, 1, name);
      assert.equal(r.seen[0].headers.authorization, `Bearer ${key}`, name);
    } else {
      assert.equal(r.seen.length, 0, `${name}: nothing may reach the upstream`);
      assert.equal(res.headers["proxy-authenticate"], 'Bearer realm="egress"');
    }
  }
});

test("a repeated x-api-key header is refused rather than guessed", async (t) => {
  const r = await startRouter(t);
  const status = await rawStatus(r.port, [
    "GET /openrouter/api/v1/models HTTP/1.1",
    "Host: x",
    `x-api-key: ${EGRESSORS.steve.egressorKey}`,
    `x-api-key: ${EGRESSORS.unlimiter.egressorKey}`,
    "",
    "",
  ].join("\r\n"));
  assert.equal(status, 407);
  assert.equal(r.seen.length, 0);
});

test("path matrix: Anthropic Messages path is collapsed, everything else is forwarded as is or refused", { timeout: 10000 }, async (t) => {
  const r = await startRouter(t);
  const o = "https://openrouter.ai";
  const forwarded = [
    ["/openrouter/api/v1/models", `${o}/api/v1/models`],
    ["/openrouter/api/v1/models?supported_parameters=tools", `${o}/api/v1/models?supported_parameters=tools`],
    ["/openrouter/api/v1/chat/completions", `${o}/api/v1/chat/completions`],
    ["/openrouter/api/v1/v1/messages", `${o}/api/v1/messages`],
    ["/openrouter/api/v1/v1/messages?beta=true", `${o}/api/v1/messages?beta=true`],
    ["/openrouter/api/v1/v1/messages?beta=true&x=%2e", `${o}/api/v1/messages?beta=true&x=%2e`],
    ["/openrouter/api/v1/v1/messagesX", `${o}/api/v1/v1/messagesX`],
    ["/openrouter/api/v1/v1/messages/count_tokens", `${o}/api/v1/v1/messages/count_tokens`],
    ["/openrouter/api/v1/v1/other", `${o}/api/v1/v1/other`],
  ];
  for (const [path, expected] of forwarded) {
    r.seen.length = 0;
    const res = await fetch(`${r.base}${path}`, { headers: bearer(EGRESSORS.unlimiter.egressorKey) });
    await res.arrayBuffer();
    assert.equal(res.status, 200, path);
    assert.equal(r.seen[0].url, expected, path);
  }
  const refused = [
    ["/openrouter/api/v1/../keys", 400],
    ["/openrouter/api/v1/../../auth/session", 400],
    ["/openrouter/api/v1/%2e%2e/keys", 400],
    ["/openrouter/api/v1/%2E%2E/keys", 400],
    ["/openrouter/api/v1/..%2fkeys", 400],
    ["/openrouter/api/v1/a%2fb", 400],
    ["/openrouter/api/v1/a%5cb", 400],
    ["/openrouter/api/v1/a\\b", 400],
    ["/openrouter/api/v1/a%00b", 400],
    ["/openrouter/api/v1/./../x", 400],
    ["/openrouter/api/v1", 403],
    ["/openrouter/api/v2/models", 403],
    ["/openrouter/keys", 403],
    ["/api/", 400],
    ["/", 302],
    ["//evil.example/api/v1/models", 400],
    ["http://evil.example/api/v1/models", 400],
    ["https://openrouter.ai/api/v1/models", 400],
  ];
  for (const [path, expected] of refused) {
    r.seen.length = 0;
    const status = await rawStatus(r.port, `GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.unlimiter.egressorKey}\r\n\r\n`);
    assert.equal(status, expected, path);
    assert.equal(r.seen.length, 0, `${path} must not reach the upstream`);
  }
});

test("the egressor key never reaches the upstream, in either header form, and the real key is the only credential", { timeout: 10000 }, async (t) => {
  const r = await startRouter(t);
  for (const [name, c] of Object.entries(EGRESSORS)) {
    for (const headers of [bearer(c.egressorKey), apiKey(c.egressorKey)]) {
      r.seen.length = 0;
      const res = await fetch(`${r.base}/openrouter/api/v1/v1/messages?beta=true`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "tools-2025", "chatgpt-account-id": "attacker" },
        body: '{"model":"x"}',
      });
      await res.arrayBuffer();
      const up = r.seen[0].headers;
      assert.equal(up.authorization, `Bearer ${c.upstreamKey}`, name);
      assert.equal(up["x-api-key"], undefined, `${name}: x-api-key must be stripped`);
      assert.equal(JSON.stringify(up).includes(c.egressorKey), false, `${name}: egressor key leaked in a header`);
      assert.equal(up["anthropic-version"], "2023-06-01");
      assert.equal(up["anthropic-beta"], "tools-2025");
      assert.equal(up["content-type"], "application/json");
      assert.equal(up["accept-encoding"], "identity");
      assert.equal(up.host, "openrouter.ai");
      assert.equal("content-length" in up, false, `${name}: content-length must be dropped, not relayed`);
      assert.equal("chatgpt-account-id" in up, false, `${name}: chatgpt-account-id is an OAuth credential header, never OpenRouter's`);
    }
  }
  const joined = r.logs.join("\n");
  for (const c of Object.values(EGRESSORS)) {
    assert.equal(joined.includes(c.egressorKey), false);
    assert.equal(joined.includes(c.upstreamKey), false);
  }
});

test("hop-by-hop and connection-listed headers are not forwarded", async (t) => {
  const r = await startRouter(t);
  const status = await rawStatus(r.port, [
    "POST /openrouter/api/v1/chat/completions HTTP/1.1",
    "Host: evil.example",
    `Authorization: Bearer ${EGRESSORS.steve.egressorKey}`,
    "Connection: keep-alive, x-secret-hop",
    "x-secret-hop: leak",
    "Keep-Alive: timeout=5",
    "TE: trailers",
    "Upgrade: websocket",
    "x-keep: yes",
    "Content-Length: 2",
    "",
    "{}",
  ].join("\r\n"));
  assert.equal(status, 200);
  const up = r.seen[0].headers;
  for (const name of ["x-secret-hop", "keep-alive", "te", "upgrade", "connection"]) assert.equal(up[name], undefined, name);
  assert.equal(up["x-keep"], "yes");
  assert.equal(up.host, "openrouter.ai");
});

test("streaming responses arrive incrementally, before the upstream has finished", { timeout: 10000 }, async (t) => {
  const gate = deferred();
  const encoder = new TextEncoder();
  const r = await startRouter(t, {
    upstream: () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode("event: message_start\ndata: {}\n\n"));
            await gate.held;
            controller.enqueue(encoder.encode("event: message_stop\ndata: {}\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  t.after(() => gate.release());
  const res = await fetch(`${r.base}/openrouter/api/v1/v1/messages?beta=true`, { method: "POST", headers: apiKey(EGRESSORS.unlimiter.egressorKey), body: "{}" });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.match(Buffer.from(first.value).toString(), /message_start/);
  gate.release();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += Buffer.from(value).toString();
  }
  assert.match(rest, /message_stop/);
});

test("a client that aborts mid-stream cancels the upstream and leaves the router healthy", { timeout: 10000 }, async (t) => {
  let cancelled = false;
  let calls = 0;
  const r = await startRouter(t, {
    upstream: () => {
      calls++;
      if (calls > 1) return new Response('{"ok":true}');
      return new Response(
        new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode("data: 1\n\n")); },
          cancel() { cancelled = true; },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const abort = new AbortController();
  const res = await fetch(`${r.base}/openrouter/api/v1/chat/completions`, { method: "POST", headers: bearer(EGRESSORS.steve.egressorKey), body: "{}", signal: abort.signal });
  await res.body.getReader().read();
  abort.abort();
  await until(() => cancelled, "upstream stream cancel", 2000);
  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/models")).status, 200);
});

test("an upstream stream that errors after the headers ends the client's response and leaves the router healthy", { timeout: 10000 }, async (t) => {
  let calls = 0;
  const gate = deferred();
  const r = await startRouter(t, {
    upstream: () => {
      calls++;
      if (calls > 1) return new Response('{"ok":true}');
      return new Response(
        new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode("data: 1\n\n")); },
          pull: () => gate.held.then(() => { throw new Error("upstream reset"); }),
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const res = await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}");
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: 1\n\n");
  gate.release();
  await assert.rejects(async () => {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read());
  }, /terminated|closed|aborted/i);
  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/models")).status, 200);
});

test("request bodies pass through byte for byte, including large and binary ones", { timeout: 20000 }, async (t) => {
  const r = await startRouter(t, { upstream: (_url, _init, entry) => new Response(entry.body) });
  const big = Buffer.alloc(6 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 255;
  const res = await fetch(`${r.base}/openrouter/api/v1/v1/messages`, { method: "POST", headers: apiKey(EGRESSORS.unlimiter.egressorKey), body: big });
  const echoed = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200);
  assert.equal(r.seen[0].body.equals(big), true, "upstream saw the same bytes");
  assert.equal(echoed.equals(big), true, "client got the same bytes back");
  const empty = await r.call("steve", "POST", "/openrouter/api/v1/chat/completions");
  assert.equal(empty.status, 200);
  assert.equal(r.seen[1].body.length, 0);
});

test("upstream statuses and headers pass through; hop headers and x-api-key do not come back", { timeout: 10000 }, async (t) => {
  const replies = [
    new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { "retry-after": "7", "content-type": "application/json", "x-ratelimit-remaining": "0" } }),
    new Response('{"error":"bad"}', { status: 400 }),
    new Response("boom", { status: 500 }),
    new Response(null, { status: 204 }),
    new Response("", { status: 302, headers: { location: "https://openrouter.ai/elsewhere" } }),
    new Response('{"ok":true}', {
      status: 200,
      headers: {
        "x-api-key": "upstream-leak",
        authorization: "Bearer upstream-leak",
        "chatgpt-account-id": "acct-leak",
        "proxy-authenticate": "Basic",
        connection: "close, x-hop-secret",
        "x-hop-secret": "leak",
        "keep-alive": "timeout=5",
        te: "trailers",
        trailers: "x-foo",
        upgrade: "websocket",
        "transfer-encoding": "identity",
        "x-keep": "yes",
      },
    }),
  ];
  const r = await startRouter(t, { upstream: () => replies.shift() });
  const one = await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}");
  assert.equal(one.status, 429);
  assert.equal(one.headers.get("retry-after"), "7");
  assert.equal(one.headers.get("x-ratelimit-remaining"), "0");
  assert.match(await one.text(), /slow down/);
  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/models")).status, 400);
  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/models")).status, 500);
  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/models")).status, 204);
  const redirect = await fetch(`${r.base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey), redirect: "manual" });
  assert.equal(redirect.status, 302, "redirects are returned, never followed");
  assert.equal(redirect.headers.get("location"), "https://openrouter.ai/elsewhere");
  const last = await httpReq(r.base, "/openrouter/api/v1/models", { headers: { ...bearer(EGRESSORS.steve.egressorKey), connection: "close" } });
  assert.equal(last.status, 200);
  assert.equal(last.body.toString("utf8"), '{"ok":true}');
  assert.equal(last.headers["x-keep"], "yes");
  assert.equal(last.headers.connection, "close");
  assert.notEqual(last.headers["transfer-encoding"], "identity");
  for (const name of ["x-hop-secret", "keep-alive", "proxy-authenticate", "te", "trailers", "upgrade", "x-api-key", "authorization", "chatgpt-account-id"]) {
    assert.equal(last.headers[name], undefined, `${name} must not come back`);
  }
});

test("upstream failures become 502 with a code in the log and no key", { timeout: 10000 }, async (t) => {
  const r = await startRouter(t, {
    upstream: () => {
      const err = new TypeError("fetch failed");
      err.cause = Object.assign(new Error("reset"), { code: "ECONNRESET" });
      throw err;
    },
  });
  const res = await fetch(`${r.base}/openrouter/api/v1/v1/messages`, { method: "POST", headers: apiKey(EGRESSORS.unlimiter.egressorKey), body: "{}" });
  assert.equal(res.status, 502);
  const row = JSON.parse(r.logs.at(-1));
  assert.deepEqual({ egressor: row.egressor, status: row.status, error: row.error }, { egressor: "unlimiter", status: 502, error: "ECONNRESET" });
  assert.equal(r.logs.join("\n").includes(EGRESSORS.unlimiter.upstreamKey), false);
  assert.equal((await r.call("unlimiter", "GET", "/openrouter/api/v1/models")).status, 502, "still answering after a failure");
});

test("methods: GET, HEAD, DELETE and OPTIONS reach the grant; CONNECT is dropped and the router keeps serving", { timeout: 10000 }, async (t) => {
  const r = await startRouter(t);
  for (const method of ["GET", "HEAD", "DELETE", "OPTIONS"]) {
    const res = await r.call("steve", method, "/openrouter/api/v1/models");
    await res.arrayBuffer();
    assert.equal(res.status, 200, method);
    assert.equal(r.seen.at(-1).method, method);
  }
  const before = r.seen.length;
  const connect = await rawStatus(r.port, `CONNECT openrouter.ai:443 HTTP/1.1\r\nHost: openrouter.ai:443\r\nProxy-Authorization: Bearer ${EGRESSORS.steve.egressorKey}\r\n\r\n`);
  assert.equal(connect, 0, "the connection closes without any HTTP response");
  assert.equal(r.seen.length, before, "nothing reached upstream");
  const next = await r.call("steve", "GET", "/openrouter/api/v1/models");
  await next.arrayBuffer();
  assert.equal(next.status, 200, "router still healthy");
});

test("keep-alive: many requests over one socket, mixed header forms, all keyed correctly", { timeout: 15000 }, async (t) => {
  const r = await startRouter(t);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const get = (path, headers) =>
    new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: r.port, path, headers, agent }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      }).on("error", reject);
    });
  for (let i = 0; i < 20; i++) {
    const c = Object.values(EGRESSORS)[i % 3];
    const status = await get(i % 2 ? "/openrouter/api/v1/v1/messages?beta=true" : "/openrouter/api/v1/models", i % 2 ? apiKey(c.egressorKey) : bearer(c.egressorKey));
    assert.equal(status, 200);
    assert.equal(r.seen.at(-1).headers.authorization, `Bearer ${c.upstreamKey}`);
  }
  assert.equal(r.seen.length, 20);
});

test("concurrency: 60 parallel mixed requests each get their own egressor's key", { timeout: 20000 }, async (t) => {
  const r = await startRouter(t, {
    upstream: async (_url, _init, entry) => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
      return new Response(JSON.stringify({ key: entry.headers.authorization }));
    },
  });
  const jobs = Array.from({ length: 60 }, (_, i) => {
    const [name, c] = Object.entries(EGRESSORS)[i % 3];
    const headers = i % 2 ? apiKey(c.egressorKey) : bearer(c.egressorKey);
    const path = i % 2 ? "/openrouter/api/v1/v1/messages?beta=true" : "/openrouter/api/v1/chat/completions";
    return fetch(`${r.base}${path}`, { method: "POST", headers, body: JSON.stringify({ i }) })
      .then(async (res) => ({ name, c, body: await res.json(), status: res.status }));
  });
  for (const result of await Promise.all(jobs)) {
    assert.equal(result.status, 200);
    assert.equal(result.body.key, `Bearer ${result.c.upstreamKey}`, `${result.name} got another egressor's key`);
  }
  assert.equal(r.seen.length, 60);
  const byEgressor = Object.fromEntries(Object.keys(EGRESSORS).map((n) => [n, r.logs.map((l) => JSON.parse(l)).filter((row) => row.egressor === n && row.status === 200).length]));
  assert.deepEqual(byEgressor, { main: 20, steve: 20, unlimiter: 20 });
});

test("malformed requests never reach the upstream and never crash the router", { timeout: 10000 }, async (t) => {
  const r = await startRouter(t);
  const hostile = [
    ["GARBAGE\r\n\r\n", 400],
    ["GET /openrouter/api/v1/models HTTP/1.1\r\n\r\n", 400],
    [`GET /openrouter/api/v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: ${"A".repeat(20000)}\r\n\r\n`, 400],
    [`POST /openrouter/api/v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.steve.egressorKey}\r\nContent-Length: abc\r\n\r\n`, 400],
    [`POST /openrouter/api/v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.steve.egressorKey}\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`, 400],
  ];
  for (const [text, expected] of hostile) {
    const status = await rawStatus(r.port, text);
    assert.equal(status, expected, `${JSON.stringify(text.slice(0, 40))} got ${status}`);
  }
  assert.equal(r.seen.length, 0, "no hostile request reached the upstream");
  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/models")).status, 200, "router still serves");
  assert.equal(r.seen.length, 1);
});
