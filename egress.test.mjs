import assert from "node:assert/strict";
import test from "node:test";
import { rawStatus, startRouter } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, KEYS } from "./test/support/egress-state.mjs";

const { main: MAIN_EGRESSOR_KEY, steve: STEVE_EGRESSOR_KEY, unlimiter: UNLIMITER_EGRESSOR_KEY } = EGRESSOR_KEYS;
const { "openrouter-main": MAIN_KEY, "openrouter-steve": STEVE_KEY, "openrouter-unlimiter": UNLIMITER_KEY } = KEYS;

test("origin sends the egressor key, sets redirect manual, strips Proxy-Authorization, and logs without secrets", { timeout: 5000 }, async (t) => {
  const r = await startRouter(t, {
    upstream: (url) => (url.startsWith("https://openrouter.ai/") ? undefined : new Response("Not Found", { status: 404 })),
  });
  const main = await r.call("main", "POST", "/openrouter/api/v1/chat/completions", '{"model":"openrouter/free"}', { "content-type": "application/json" });
  assert.equal(main.status, 200);
  assert.equal(await main.text(), '{"ok":true}');
  assert.equal(r.seen[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(r.seen[0].headers.authorization, `Bearer ${MAIN_KEY}`);
  assert.equal(r.seen[0].headers.host, "openrouter.ai");
  assert.equal(r.seen[0].redirect, "manual");
  assert.equal(String(r.seen[0].body), '{"model":"openrouter/free"}');
  assert.equal(r.seen[0].headers.authorization.includes(MAIN_EGRESSOR_KEY), false);

  assert.equal((await r.call("steve", "GET", "/openrouter/api/v1/key")).status, 200);
  assert.equal(r.seen[1].url, "https://openrouter.ai/api/v1/key");
  assert.equal(r.seen[1].headers.authorization, `Bearer ${STEVE_KEY}`);

  assert.equal((await r.call("unlimiter", "GET", "/openrouter/api/v1/models")).status, 200);
  assert.equal(r.seen[2].url, "https://openrouter.ai/api/v1/models");
  assert.equal(r.seen[2].headers.authorization, `Bearer ${UNLIMITER_KEY}`);

  const hostile = await rawStatus(r.port, [
    "POST /openrouter/api/v1/models HTTP/1.1",
    `Authorization: Bearer ${MAIN_EGRESSOR_KEY}`,
    "Host: evil.example",
    "Proxy-Authorization: Basic bm9wZTpzZWNyZXQ=",
    "Content-Length: 2",
    "",
    "{}",
  ].join("\r\n"));
  assert.equal(hostile, 200);
  assert.equal(r.seen[3].url, "https://openrouter.ai/api/v1/models");
  assert.equal(r.seen[3].headers.host, "openrouter.ai");
  assert.equal(r.seen[3].headers["proxy-authorization"], undefined);
  assert.equal(r.seen[3].headers.authorization, `Bearer ${MAIN_KEY}`);

  const joined = r.logs.join("\n");
  for (const secret of [MAIN_EGRESSOR_KEY, STEVE_EGRESSOR_KEY, UNLIMITER_EGRESSOR_KEY, MAIN_KEY, STEVE_KEY, UNLIMITER_KEY]) {
    assert.equal(joined.includes(secret), false);
  }
  const forwarded = r.logs.map((line) => JSON.parse(line)).filter((row) => row.upstream === "openrouter" && row.outcome === "forward");
  assert.deepEqual(forwarded.map((row) => ({ egressor: row.egressor, status: row.status })), [
    { egressor: "main", status: 200 },
    { egressor: "steve", status: 200 },
    { egressor: "unlimiter", status: 200 },
    { egressor: "main", status: 200 },
  ]);
});

test("an absolute-form request target with userinfo is refused without reaching upstream", { timeout: 5000 }, async (t) => {
  const r = await startRouter(t);
  for (const url of ["http://egressor:secret@egress:8888/api/v1/models", `http://egressor:${MAIN_EGRESSOR_KEY}@127.0.0.1/api/v1/models`]) {
    assert.equal(await rawStatus(r.port, `GET ${url} HTTP/1.1\r\nAuthorization: Bearer ${MAIN_EGRESSOR_KEY}\r\nHost: 127.0.0.1\r\n\r\n`), 400);
  }
  assert.equal(r.seen.length, 0);
});
