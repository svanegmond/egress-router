import assert from "node:assert/strict";
import http from "node:http";
import { connect as connectTcp } from "node:net";
import test from "node:test";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { KEYS, EGRESSOR_KEYS, fixtureStore } from "./test/support/egress-state.mjs";

const EGRESSORS = {
  main: { egressorKey: EGRESSOR_KEYS.main, upstreamKey: KEYS["openrouter-main"] },
  steve: { egressorKey: EGRESSOR_KEYS.steve, upstreamKey: KEYS["openrouter-steve"] },
  unlimiter: { egressorKey: EGRESSOR_KEYS.unlimiter, upstreamKey: KEYS["openrouter-unlimiter"] },
};
const WRONG = "wrongegressorkeyxx1";

/** A router on an ephemeral port with a scripted upstream. `upstream(url, init, seen)` returns a fetch Response. */
async function start(upstream = () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } })) {
  const seen = [];
  const lines = [];
  const fetchImpl = async (url, init) => {
    const body = init.body ? Buffer.from(await new Response(init.body).arrayBuffer()) : Buffer.alloc(0);
    const entry = { url, method: init.method, headers: init.headers, redirect: init.redirect, body };
    seen.push(entry);
    return upstream(url, init, entry);
  };
  const { store } = await fixtureStore();
  const server = await listen(store, { usage: createUsage(), port: 0, host: "127.0.0.1", fetch: fetchImpl, log: (line) => lines.push(line) });
  return { server, seen, lines, base: `http://127.0.0.1:${server.port}` };
}

function raw(port, text) {
  return new Promise((resolve, reject) => {
    const socket = connectTcp(port, "127.0.0.1", () => socket.write(text));
    let data = "";
    socket.on("data", (chunk) => { data += chunk; if (data.includes("\r\n\r\n")) socket.end(); });
    socket.on("close", () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
    socket.on("error", reject);
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error("raw timeout")); });
  });
}

/** node:http accepts odd header values that fetch refuses client-side. */
function request(base, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const bearer = (key) => ({ authorization: `Bearer ${key}` });
const apiKey = (key) => ({ "x-api-key": key });

test("auth matrix: Bearer and x-api-key select the egressor; Authorization present decides alone", { timeout: 10000 }, async () => {
  const { server, seen, base } = await start();
  try {
    const cases = [
      ["bearer ok", bearer(EGRESSORS.unlimiter.egressorKey), 200, EGRESSORS.unlimiter.upstreamKey],
      ["lowercase scheme", { authorization: `bearer ${EGRESSORS.steve.egressorKey}` }, 200, EGRESSORS.steve.upstreamKey],
      ["x-api-key ok", apiKey(EGRESSORS.unlimiter.egressorKey), 200, EGRESSORS.unlimiter.upstreamKey],
      ["x-api-key main", apiKey(EGRESSORS.main.egressorKey), 200, EGRESSORS.main.upstreamKey],
      ["x-api-key steve", apiKey(EGRESSORS.steve.egressorKey), 200, EGRESSORS.steve.upstreamKey],
      ["good bearer beats bad x-api-key", { ...bearer(EGRESSORS.steve.egressorKey), ...apiKey(WRONG) }, 200, EGRESSORS.steve.upstreamKey],
      ["bad bearer does not fall back to good x-api-key", { ...bearer(WRONG), ...apiKey(EGRESSORS.steve.egressorKey) }, 407],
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
    ];
    for (const [name, headers, status, key] of cases) {
      seen.length = 0;
      const res = await request(base, "/openrouter/api/v1/models", { headers });
      assert.equal(res.status, status, name);
      if (status === 200) {
        assert.equal(seen.length, 1, name);
        assert.equal(seen[0].headers.authorization, `Bearer ${key}`, name);
      } else {
        assert.equal(seen.length, 0, `${name}: nothing may reach the upstream`);
        assert.equal(res.headers["proxy-authenticate"], 'Bearer realm="egress"');
      }
    }
  } finally {
    await server.close();
  }
});

test("a repeated x-api-key header is refused rather than guessed", async () => {
  const { server, seen } = await start();
  try {
    const status = await raw(server.port, [
      "GET /openrouter/api/v1/models HTTP/1.1",
      "Host: x",
      `x-api-key: ${EGRESSORS.steve.egressorKey}`,
      `x-api-key: ${EGRESSORS.unlimiter.egressorKey}`,
      "",
      "",
    ].join("\r\n"));
    assert.equal(status, 407);
    assert.equal(seen.length, 0);
  } finally {
    await server.close();
  }
});

test("path matrix: Anthropic Messages path is collapsed, everything else is forwarded as is or refused", { timeout: 10000 }, async () => {
  const { server, seen, base } = await start();
  const o = "https://openrouter.ai";
  try {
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
      seen.length = 0;
      const res = await fetch(`${base}${path}`, { headers: bearer(EGRESSORS.unlimiter.egressorKey) });
      await res.arrayBuffer();
      assert.equal(res.status, 200, path);
      assert.equal(seen[0].url, expected, path);
    }
    // Exact statuses: 400 for malformed or no known prefix, 403 for a well-formed path no permission allows.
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
    ];
    for (const [path, expected] of refused) {
      seen.length = 0;
      const status = await raw(server.port, `GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.unlimiter.egressorKey}\r\n\r\n`);
      assert.equal(status, expected, path);
      assert.equal(seen.length, 0, `${path} must not reach the upstream`);
    }
    for (const target of ["http://evil.example/api/v1/models", "https://openrouter.ai/api/v1/models"]) {
      seen.length = 0;
      const status = await raw(server.port, `GET ${target} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.unlimiter.egressorKey}\r\n\r\n`);
      assert.equal(status, 400, target);
      assert.equal(seen.length, 0);
    }
  } finally {
    await server.close();
  }
});

test("the egressor key never reaches the upstream, in either header form, and the real key is the only credential", { timeout: 10000 }, async () => {
  const { server, seen, lines, base } = await start();
  try {
    for (const [name, c] of Object.entries(EGRESSORS)) {
      for (const headers of [bearer(c.egressorKey), apiKey(c.egressorKey)]) {
        seen.length = 0;
        const res = await fetch(`${base}/openrouter/api/v1/v1/messages?beta=true`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "tools-2025" },
          body: '{"model":"x"}',
        });
        await res.arrayBuffer();
        const up = seen[0].headers;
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
    const joined = lines.join("\n");
    for (const c of Object.values(EGRESSORS)) {
      assert.equal(joined.includes(c.egressorKey), false);
      assert.equal(joined.includes(c.upstreamKey), false);
    }
  } finally {
    await server.close();
  }
});

test("a client-supplied chatgpt-account-id is dropped on the OpenRouter upstream too, since it names no OpenRouter credential", async () => {
  const { server, seen } = await start();
  try {
    const status = await raw(server.port, [
      "POST /openrouter/api/v1/chat/completions HTTP/1.1",
      "Host: x",
      `Authorization: Bearer ${EGRESSORS.steve.egressorKey}`,
      "Chatgpt-Account-Id: attacker",
      "Content-Length: 2",
      "",
      "{}",
    ].join("\r\n"));
    assert.equal(status, 200);
    assert.equal("chatgpt-account-id" in seen[0].headers, false);
  } finally {
    await server.close();
  }
});

test("hop-by-hop and connection-listed headers are not forwarded", async () => {
  const { server, seen } = await start();
  try {
    const status = await raw(server.port, [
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
    const up = seen[0].headers;
    for (const name of ["x-secret-hop", "keep-alive", "te", "upgrade", "connection"]) assert.equal(up[name], undefined, name);
    assert.equal(up["x-keep"], "yes");
    assert.equal(up.host, "openrouter.ai");
  } finally {
    await server.close();
  }
});

test("streaming responses arrive incrementally, before the upstream has finished", { timeout: 10000 }, async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { server, base } = await start(() => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode("event: message_start\ndata: {}\n\n"));
        await gate;
        controller.enqueue(encoder.encode("event: message_stop\ndata: {}\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  try {
    const res = await fetch(`${base}/openrouter/api/v1/v1/messages?beta=true`, { method: "POST", headers: { ...apiKey(EGRESSORS.unlimiter.egressorKey) }, body: "{}" });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value).toString(), /message_start/);
    release();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += Buffer.from(value).toString();
    }
    assert.match(rest, /message_stop/);
  } finally {
    release();
    await server.close();
  }
});

test("a client that aborts mid-stream cancels the upstream and leaves the router healthy", { timeout: 10000 }, async () => {
  let cancelled = false;
  let calls = 0;
  let fail;
  const failUpstream = new Promise((resolve) => { fail = resolve; });
  const { server, base } = await start(() => {
    calls++;
    if (calls > 1) return new Response('{"ok":true}');
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: 1\n\n")); },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  try {
    const abort = new AbortController();
    const res = await fetch(`${base}/openrouter/api/v1/chat/completions`, { method: "POST", headers: bearer(EGRESSORS.steve.egressorKey), body: "{}", signal: abort.signal });
    await res.body.getReader().read();
    abort.abort();
    for (let i = 0; i < 100 && !cancelled; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(cancelled, true, "upstream stream must be cancelled");
    const next = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) });
    assert.equal(next.status, 200);
  } finally {
    await server.close();
  }
});

test("an upstream stream that errors after the headers ends the client's response and leaves the router healthy", { timeout: 10000 }, async () => {
  let calls = 0;
  let fail;
  const failUpstream = new Promise((resolve) => { fail = resolve; });
  const { server, base } = await start(() => {
    calls++;
    if (calls > 1) return new Response('{"ok":true}');
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: 1\n\n")); },
      pull: () => failUpstream.then(() => { throw new Error("upstream reset"); }),
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  try {
    const res = await fetch(`${base}/openrouter/api/v1/chat/completions`, { method: "POST", headers: bearer(EGRESSORS.steve.egressorKey), body: "{}" });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), "data: 1\n\n");
    fail();
    let ended = false;
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read());
      ended = true;
    } catch {
      ended = true;
    }
    assert.equal(ended, true, "the client's stream ends instead of hanging");
    const next = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) });
    assert.equal(next.status, 200);
  } finally {
    await server.close();
  }
});

test("request bodies pass through byte for byte, including large and binary ones", { timeout: 20000 }, async () => {
  const { server, seen, base } = await start((url, init, entry) => new Response(entry.body));
  try {
    const big = Buffer.alloc(6 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 255;
    const res = await fetch(`${base}/openrouter/api/v1/v1/messages`, { method: "POST", headers: apiKey(EGRESSORS.unlimiter.egressorKey), body: big });
    const echoed = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, 200);
    assert.equal(seen[0].body.equals(big), true, "upstream saw the same bytes");
    assert.equal(echoed.equals(big), true, "client got the same bytes back");
    const empty = await fetch(`${base}/openrouter/api/v1/chat/completions`, { method: "POST", headers: bearer(EGRESSORS.steve.egressorKey) });
    assert.equal(empty.status, 200);
    assert.equal(seen[1].body.length, 0);
  } finally {
    await server.close();
  }
});

test("upstream statuses and headers pass through; hop headers and x-api-key do not come back", { timeout: 10000 }, async () => {
  const replies = [
    new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { "retry-after": "7", "content-type": "application/json", "x-ratelimit-remaining": "0" } }),
    new Response('{"error":"bad"}', { status: 400 }),
    new Response("boom", { status: 500 }),
    new Response(null, { status: 204 }),
    new Response("", { status: 302, headers: { location: "https://openrouter.ai/elsewhere" } }),
    new Response('{"ok":true}', { status: 200, headers: { "x-api-key": "upstream-leak", connection: "close", "transfer-encoding": "identity" } }),
  ];
  const { server, base } = await start(() => replies.shift());
  try {
    const one = await fetch(`${base}/openrouter/api/v1/chat/completions`, { method: "POST", headers: bearer(EGRESSORS.steve.egressorKey), body: "{}" });
    assert.equal(one.status, 429);
    assert.equal(one.headers.get("retry-after"), "7");
    assert.equal(one.headers.get("x-ratelimit-remaining"), "0");
    assert.match(await one.text(), /slow down/);
    assert.equal((await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) })).status, 400);
    assert.equal((await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) })).status, 500);
    assert.equal((await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) })).status, 204);
    const redirect = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey), redirect: "manual" });
    assert.equal(redirect.status, 302, "redirects are returned, never followed");
    assert.equal(redirect.headers.get("location"), "https://openrouter.ai/elsewhere");
    const last = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) });
    assert.equal(last.headers.get("x-api-key"), null);
  } finally {
    await server.close();
  }
});

test("upstream failures become 502 with a code in the log and no key", { timeout: 10000 }, async () => {
  const { server, lines, base } = await start(() => {
    const err = new TypeError("fetch failed");
    err.cause = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    throw err;
  });
  try {
    const res = await fetch(`${base}/openrouter/api/v1/v1/messages`, { method: "POST", headers: apiKey(EGRESSORS.unlimiter.egressorKey), body: "{}" });
    assert.equal(res.status, 502);
    const row = JSON.parse(lines.at(-1));
    assert.deepEqual({ egressor: row.egressor, status: row.status, error: row.error }, { egressor: "unlimiter", status: 502, error: "ECONNRESET" });
    assert.equal(lines.join("\n").includes(EGRESSORS.unlimiter.upstreamKey), false);
    const again = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.unlimiter.egressorKey) });
    assert.equal(again.status, 502, "still answering after a failure");
  } finally {
    await server.close();
  }
});

test("methods: GET, HEAD, DELETE and OPTIONS reach the grant; CONNECT is dropped and the router keeps serving", { timeout: 10000 }, async () => {
  const { server, seen, base } = await start();
  try {
    for (const method of ["GET", "HEAD", "DELETE", "OPTIONS"]) {
      const res = await fetch(`${base}/openrouter/api/v1/models`, { method, headers: bearer(EGRESSORS.steve.egressorKey) });
      await res.arrayBuffer();
      assert.equal(res.status, 200, method);
      assert.equal(seen.at(-1).method, method);
    }
    const before = seen.length;
    const connect = await raw(server.port, `CONNECT openrouter.ai:443 HTTP/1.1\r\nHost: openrouter.ai:443\r\nProxy-Authorization: Bearer ${EGRESSORS.steve.egressorKey}\r\n\r\n`);
    assert.equal(connect, 0, "the connection closes without any HTTP response");
    assert.equal(seen.length, before, "nothing reached upstream");
    const next = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) });
    await next.arrayBuffer();
    assert.equal(next.status, 200, "router still healthy");
  } finally {
    await server.close();
  }
});

test("keep-alive: many requests over one socket, mixed header forms, all keyed correctly", { timeout: 15000 }, async () => {
  const { server, seen } = await start();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const get = (path, headers) => new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: server.port, path, headers, agent }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      }).on("error", reject);
    });
    for (let i = 0; i < 20; i++) {
      const c = Object.values(EGRESSORS)[i % 3];
      const status = await get(i % 2 ? "/openrouter/api/v1/v1/messages?beta=true" : "/openrouter/api/v1/models", i % 2 ? apiKey(c.egressorKey) : bearer(c.egressorKey));
      assert.equal(status, 200);
      assert.equal(seen.at(-1).headers.authorization, `Bearer ${c.upstreamKey}`);
    }
    assert.equal(seen.length, 20);
  } finally {
    agent.destroy();
    await server.close();
  }
});

test("concurrency: 60 parallel mixed requests each get their own egressor's key", { timeout: 20000 }, async () => {
  const { server, seen, lines, base } = await start(async (url, init, entry) => {
    await new Promise((r) => setTimeout(r, Math.random() * 20));
    return new Response(JSON.stringify({ key: entry.headers.authorization }));
  });
  try {
    const jobs = Array.from({ length: 60 }, (_, i) => {
      const [name, c] = Object.entries(EGRESSORS)[i % 3];
      const headers = i % 2 ? apiKey(c.egressorKey) : bearer(c.egressorKey);
      const path = i % 2 ? "/openrouter/api/v1/v1/messages?beta=true" : "/openrouter/api/v1/chat/completions";
      return fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify({ i }) })
        .then(async (res) => ({ name, c, body: await res.json(), status: res.status }));
    });
    for (const result of await Promise.all(jobs)) {
      assert.equal(result.status, 200);
      assert.equal(result.body.key, `Bearer ${result.c.upstreamKey}`, `${result.name} got another egressor's key`);
    }
    assert.equal(seen.length, 60);
    const byEgressor = Object.fromEntries(Object.keys(EGRESSORS).map((n) => [n, lines.map((l) => JSON.parse(l)).filter((r) => r.egressor === n && r.status === 200).length]));
    assert.deepEqual(byEgressor, { main: 20, steve: 20, unlimiter: 20 });
  } finally {
    await server.close();
  }
});

test("malformed requests never reach the upstream and never crash the router", { timeout: 10000 }, async () => {
  const { server, seen, base } = await start();
  try {
    const hostile = [
      "GARBAGE\r\n\r\n",
      "GET /openrouter/api/v1/models HTTP/1.1\r\n\r\n",
      `GET /openrouter/api/v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: ${"A".repeat(20000)}\r\n\r\n`,
      `POST /openrouter/api/v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.steve.egressorKey}\r\nContent-Length: abc\r\n\r\n`,
      `POST /openrouter/api/v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSORS.steve.egressorKey}\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    ];
    const before = seen.length;
    for (const text of hostile) {
      const status = await raw(server.port, text);
      assert.ok(status >= 400 && status < 500, `${JSON.stringify(text.slice(0, 40))} got ${status}`);
    }
    assert.equal(seen.length, before, "no hostile request reached the upstream");
    const ok = await fetch(`${base}/openrouter/api/v1/models`, { headers: bearer(EGRESSORS.steve.egressorKey) });
    assert.equal(ok.status, 200, "router still serves");
    assert.equal(seen.length, before + 1);
  } finally {
    await server.close();
  }
});
