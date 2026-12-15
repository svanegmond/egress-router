import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { createOAuth } from "./oauth.mjs";
import { openState, validate } from "./state.mjs";
import { jwt, rawStatus, startRouter } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, KEYS, fixtureState, fixtureStore, login, stateFile } from "./test/support/egress-state.mjs";

const ACCESS = "access-token-codex";
const REFRESH = "refresh-token-codex";
const SECRET_VALUES = [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS)];
const jwtAccount = (accountId) => jwt({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } });

const logins = (edit = () => {}) => (state) => {
  state.credentials.codex = login("openai", { access: jwtAccount("acct-9"), refresh: REFRESH, accountId: "acct-9" });
  state.credentials.claude = login("anthropic", { access: "sk-ant-oat-real-token", refresh: "r" });
  edit(state);
};

const saved = async (file) => JSON.parse(await readFile(file, "utf8"));

test("an expiring token is refreshed once for concurrent egressors, the rotation is saved, and every other field and credential is kept", async (t) => {
  let now = 1_000_000;
  let refreshCalls = 0;
  let apiCalls = 0;
  const r = await startRouter(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { access: "old", refresh: "old-refresh", expires: now, accountId: "acct" }); },
    options: { oauth: { now: () => now } },
    upstream: async (url, init) => {
      if (url === "https://platform.claude.com/v1/oauth/token") {
        refreshCalls += 1;
        assert.equal(JSON.parse(init.body).refresh_token, "old-refresh");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
      }
      if (url === "https://api.anthropic.com/v1/messages") {
        apiCalls += 1;
        assert.equal(init.headers.authorization, "Bearer new-access");
        return new Response('{"ok":true}', { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  const before = (await saved(r.file)).credentials;
  const [a, b] = await Promise.all([
    r.call("unlimiter", "POST", "/anthropic/v1/messages", "{}"),
    r.call("main", "POST", "/anthropic/v1/messages", "{}"),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(refreshCalls, 1);
  assert.equal(apiCalls, 2);
  const after = (await saved(r.file)).credentials;
  assert.deepEqual(after.claude, { ...before.claude, access: "new-access", refresh: "new-refresh", expires: now + 3_600_000 });
  assert.deepEqual({ ...after, claude: null }, { ...before, claude: null });
});

test("a refresh that never answers is attempted once for a herd and then failed fast for the cache window", async (t) => {
  let now = 1_000_000;
  let calls = 0;
  const r = await startRouter(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: now }); },
    options: { oauth: { now: () => now, refreshTimeoutMs: 50, failureTtlMs: 30_000 } },
    upstream: (url, init) => {
      if (url !== "https://platform.claude.com/v1/oauth/token") return new Response("Not Found", { status: 404 });
      calls += 1;
      assert.ok(init.signal, "refresh must receive abort signal");
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  });
  const herd = await Promise.all(Array.from({ length: 5 }, () => r.call("unlimiter", "POST", "/anthropic/v1/messages", "{}")));
  assert.deepEqual(herd.map((res) => res.status), [503, 503, 503, 503, 503]);
  assert.equal(calls, 1);
  assert.equal((await r.call("unlimiter", "POST", "/anthropic/v1/messages", "{}")).status, 503);
  assert.equal(calls, 1);
  assert.deepEqual(r.seen.map((entry) => entry.url), ["https://platform.claude.com/v1/oauth/token"]);
});

test("a rejected refresh is cached so repeated requests do not hit the issuer", async (t) => {
  let now = 1_000_000;
  let calls = 0;
  const r = await startRouter(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: now }); },
    options: { oauth: { now: () => now, failureTtlMs: 60_000 } },
    upstream: (url) => {
      if (url === "https://platform.claude.com/v1/oauth/token") {
        calls += 1;
        return new Response("invalid_grant", { status: 400 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await r.call("unlimiter", "POST", "/anthropic/v1/messages", "{}")).status, 503);
  }
  assert.equal(calls, 1);
  now += 60_000;
  assert.equal((await r.call("unlimiter", "POST", "/anthropic/v1/messages", "{}")).status, 503);
  assert.equal(calls, 2);
});

test("a save that fails after a successful refresh keeps serving the rotated token, counts the failure, and the next save writes the whole state", async (t) => {
  const state = validate(fixtureState((s) => { s.credentials.claude = login("anthropic", { refresh: "r0", expires: 0 }); }));
  const file = await stateFile(state);
  const dir = dirname(file);
  const warnings = [];
  const store = await openState(file, { warn: (line) => warnings.push(line) });
  await rm(dir, { recursive: true });
  const seen = [];
  const oauth = createOAuth({
    store,
    marginMs: 0,
    fetch: async (_url, init) => {
      seen.push(JSON.parse(init.body).refresh_token);
      return Response.json({ access_token: `a${seen.length}`, refresh_token: `r${seen.length}`, expires_in: seen.length === 1 ? 0 : 3600 });
    },
  });
  assert.equal((await oauth.credential("claude")).access, "a1");
  assert.match(warnings.join(""), /state save failed/);
  const r = await startRouter(t, { store, fetch: () => assert.fail("no upstream") });
  assert.equal((await r.metrics()).text.match(/^egress_state_save_failures_total (\d+)$/m)?.[1], "1");
  await r.close();

  await mkdir(dir);
  assert.equal((await oauth.credential("claude")).access, "a2");
  assert.deepEqual(seen, ["r0", "r1"]);
  const after = await saved(file);
  assert.equal(after.credentials.claude.refresh, "r2");
  assert.deepEqual(Object.keys(after), ["metricsKey", "googleClient", "egressors", "credentials", "grants"]);
  assert.equal(Object.keys(after.credentials).length, Object.keys(state.credentials).length);
  assert.equal(warnings.join("").includes("r1"), false);
});

test("concurrent saves both land, one after the other, and the file holds the last state", async () => {
  const { store, file } = await fixtureStore();
  const put = (name, access) => store.update((state) => ({ ...state, credentials: { ...state.credentials, [name]: { ...state.credentials[name], access } } }));
  assert.deepEqual(await Promise.all([put("codex", "first"), put("claude", "second"), put("codex", "third")]), [null, null, null]);
  const after = (await saved(file)).credentials;
  assert.equal(after.codex.access, "third");
  assert.equal(after.claude.access, "second");
  assert.equal((await readFile(file, "utf8")).endsWith("}\n"), true);
});

test("an invalid next state is refused whole: memory and file keep the last good state", async () => {
  const { store, file } = await fixtureStore();
  const before = await readFile(file, "utf8");
  assert.throws(() => store.update((state) => ({ ...state, metricsKey: "has space" })), /metricsKey: /);
  assert.equal(store.get().metricsKey, validate(fixtureState()).metricsKey);
  assert.equal(await readFile(file, "utf8"), before);
});

test("GET /routes lists only granted upstream ids, prefixes and permissions, never a secret", async (t) => {
  const r = await startRouter(t, { edit: logins(), fetch: async () => assert.fail("no upstream") });
  const mine = await (await r.call("unlimiter", "GET", "/routes")).json();
  assert.deepEqual(mine, {
    egressor: "unlimiter",
    routes: [
      { id: "openrouter", prefix: "/openrouter", permissions: ["use"] },
      { id: "openai-codex", prefix: "/openai-codex", permissions: ["use"] },
      { id: "anthropic", prefix: "/anthropic", permissions: ["use"] },
    ],
  });
  const main = await (await r.call("main", "GET", "/routes")).json();
  assert.equal(main.egressor, "main");
  assert.deepEqual(main.routes, mine.routes);
  const pi = await (await r.call("pi", "GET", "/routes")).json();
  assert.deepEqual(pi, {
    egressor: "pi",
    routes: [...mine.routes, { id: "opencode-go", prefix: "/opencode-go", permissions: ["use"] }],
  });
  const work = await (await r.call("work", "GET", "/routes")).json();
  assert.deepEqual(work, {
    egressor: "work",
    routes: [
      { id: "openrouter", prefix: "/openrouter", permissions: ["use"] },
      { id: "google-gmail", prefix: "/google-gmail", permissions: ["read", "label", "drafts"] },
      { id: "google-drive", prefix: "/google-drive", permissions: ["read", "write", "share"] },
      { id: "google-docs", prefix: "/google-docs", permissions: ["read", "write"] },
      { id: "google-sheets", prefix: "/google-sheets", permissions: ["read", "write"] },
      { id: "google-calendar", prefix: "/google-calendar", permissions: ["read", "write"] },
    ],
  });
  const other = await (await r.call("steve", "GET", "/routes")).json();
  assert.deepEqual(other.routes, [{ id: "openrouter", prefix: "/openrouter", permissions: ["use"] }]);
  const text = JSON.stringify([mine, other, r.logs]);
  for (const secret of [...SECRET_VALUES, ACCESS, REFRESH, "sk-ant-oat-real-token"]) assert.equal(text.includes(secret), false);
});

test("openai-codex sends the stored token and account id, strips the client secret, and keeps path and body", async (t) => {
  const r = await startRouter(t, {
    edit: logins((state) => { delete state.credentials.codex.accountId; }),
    upstream: (url) => (
      url === "https://chatgpt.com/backend-api/codex/responses?x=1"
        ? new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
        : new Response("Not Found", { status: 404 })
    ),
  });
  const clientToken = `h.${Buffer.from("{}").toString("base64url")}.${EGRESSOR_KEYS.unlimiter}`;
  const res = await r.call("unlimiter", "POST", "/openai-codex/codex/responses?x=1", JSON.stringify({ model: "m" }), {
    authorization: `Bearer ${clientToken}`,
    "openai-beta": "responses=experimental",
    "content-type": "application/json",
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "data: ok\n\n");
  assert.equal(r.seen.length, 1);
  assert.equal(r.seen[0].url, "https://chatgpt.com/backend-api/codex/responses?x=1");
  assert.equal(r.seen[0].headers.authorization, `Bearer ${jwtAccount("acct-9")}`);
  assert.equal(r.seen[0].headers["chatgpt-account-id"], "acct-9");
  assert.equal(r.seen[0].headers["openai-beta"], "responses=experimental");
  assert.equal(String(r.seen[0].body), JSON.stringify({ model: "m" }));
  assert.equal(r.logs.join("").includes(EGRESSOR_KEYS.unlimiter), false);
});

test("anthropic sends the stored OAuth bearer and drops the client key", async (t) => {
  const r = await startRouter(t, { edit: logins() });
  const res = await r.call("unlimiter", "POST", "/anthropic/v1/messages", "{}", {
    authorization: `Bearer sk-ant-oat-x.e30.${EGRESSOR_KEYS.unlimiter}`,
    "x-app": "cli",
    "anthropic-beta": "oauth-2025-04-20",
  });
  assert.equal(res.status, 200);
  assert.equal(r.seen[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(r.seen[0].headers.authorization, "Bearer sk-ant-oat-real-token");
  assert.equal(r.seen[0].headers["x-app"], "cli");
  assert.equal(r.seen[0].headers["anthropic-beta"], "oauth-2025-04-20");
});

test("a websocket upgrade on an OAuth upstream is answered 501 and never reaches upstream", async (t) => {
  const r = await startRouter(t, { edit: logins() });
  const status = await rawStatus(r.port, [
    "GET /openai-codex/codex/responses HTTP/1.1",
    "Host: x",
    `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "",
    "",
  ].join("\r\n"));
  assert.equal(status, 501);
  assert.equal(r.seen.length, 0);
});

test("malformed or traversing OAuth paths are rejected before any credential or upstream use", async (t) => {
  const r = await startRouter(t, { edit: logins() });
  for (const path of ["/anthropic/../x", "/anthropic/.%2e/x", "/anthropic/%2f/x", "/anthropic//x", "/openai-codex//evil.com/x", "/anthropic/", "/openai-codex/codex/responses#.."]) {
    const status = await rawStatus(r.port, `POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSOR_KEYS.unlimiter}\r\nContent-Length: 0\r\n\r\n`);
    assert.equal(status, 400, path);
  }
  assert.equal(r.seen.length, 0);
});

test("only the allowlisted upstream paths are reachable on each OAuth upstream", async (t) => {
  const r = await startRouter(t, { edit: logins() });
  const attempt = (path) => rawStatus(r.port, `POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSOR_KEYS.unlimiter}\r\nContent-Length: 0\r\n\r\n`);
  assert.equal(await attempt("/openai-codex/accounts/check"), 403);
  assert.equal(await attempt("/openai-codex/conversations"), 403);
  assert.equal(await attempt("/anthropic/v1/organizations"), 403);
  assert.equal(await attempt("/anthropic/api/oauth/profile"), 403);
  assert.equal(r.seen.length, 0);
  assert.equal(await attempt("/openai-codex/codex/responses"), 200);
  assert.equal(await attempt("/anthropic/v1/messages"), 200);
  assert.equal(await attempt("/anthropic/v1/messages/count_tokens"), 200);
  assert.equal(r.seen.length, 3);
});

test("client identity headers never reach upstream and cannot override the ones the router sends", async (t) => {
  const r = await startRouter(t, { edit: logins() });
  await rawStatus(r.port, [
    "POST /openai-codex/codex/responses HTTP/1.1",
    "Host: x",
    `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
    `X-Api-Key: ${EGRESSOR_KEYS.unlimiter}`,
    "Chatgpt-Account-Id: attacker",
    `Proxy-Authorization: Bearer ${EGRESSOR_KEYS.steve}`,
    "X-Custom-Hop: secret-hop",
    "Connection: x-custom-hop",
    "Content-Length: 0",
    "",
    "",
  ].join("\r\n"));
  assert.equal(r.seen.length, 1);
  const sent = r.seen[0].headers;
  assert.equal(sent["chatgpt-account-id"], "acct-9");
  assert.equal(sent.authorization, `Bearer ${jwtAccount("acct-9")}`);
  for (const name of ["x-api-key", "proxy-authorization", "x-custom-hop", "content-length"]) assert.equal(name in sent, false, name);
  const everything = JSON.stringify(sent);
  for (const secret of SECRET_VALUES) assert.equal(everything.includes(secret), false);
});

test("a missing credential returns 503 naming the reason, without touching upstream", async (t) => {
  const r = await startRouter(t, { edit: (state) => { delete state.credentials.claude; }, fetch: async () => assert.fail("no upstream") });
  assert.equal((await r.call("unlimiter", "POST", "/anthropic/v1/messages", "")).status, 503);
  assert.match(r.logs.join(""), /credential claude is missing/);
});

// One case per branch of refresh(): the fetch throws, the issuer answers not-ok, the body is not JSON, a rotated token is missing.
const BAD_REFRESHES = {
  "a network failure": { reply: () => { throw new TypeError("fetch failed"); }, reason: /refresh unreachable/ },
  "a 5xx": { reply: () => new Response("boom", { status: 502 }), reason: /refresh rejected 502/ },
  "a non-JSON 200": { reply: () => new Response("<html>secret-provider-body</html>", { status: 200 }), reason: /refresh response malformed: non-JSON/ },
  "a 200 without a rotated refresh token": { reply: () => Response.json({ access_token: "secret-access-x", expires_in: 3600 }), reason: /refresh response malformed: missing refresh_token/ },
};
const REFRESH_ROUTES = [
  ["claude", "anthropic", "/anthropic/v1/messages", "https://platform.claude.com/v1/oauth/token"],
  ["codex", "openai", "/openai-codex/codex/responses", "https://auth.openai.com/oauth/token"],
];

for (const [credential, issuer, path, tokenUrl] of REFRESH_ROUTES) {
  for (const [name, { reply, reason }] of Object.entries(BAD_REFRESHES)) {
    test(`${credential}: a refresh answered with ${name} gives the client 503, reaches no API upstream and leaves the stored login untouched`, async (t) => {
      const stored = login(issuer, { access: jwtAccount("acct-1"), refresh: "stored-refresh", expires: 0, accountId: "acct-1" });
      const r = await startRouter(t, {
        edit: (state) => { state.credentials[credential] = stored; },
        upstream: (url) => (url === tokenUrl ? reply() : new Response("Not Found", { status: 404 })),
      });
      assert.equal((await r.call("unlimiter", "POST", path, "")).status, 503, name);
      assert.match(r.logs.join(""), reason);
      assert.doesNotMatch(r.logs.join(""), /secret-provider-body|secret-access-x/);
      assert.equal(r.seen.length, 1, "only the refresh was attempted");
      assert.equal(r.seen[0].url, tokenUrl);
      assert.deepEqual((await saved(r.file)).credentials[credential], stored);
    });
  }
}

test("without a stored account id a client-supplied chatgpt-account-id is still dropped", async (t) => {
  for (const access of ["opaque-token", "two.parts", "a.not-json-payload.c"]) {
    const r = await startRouter(t, { edit: logins((state) => { state.credentials.codex = login("openai", { access, refresh: REFRESH }); }) });
    const res = await r.call("unlimiter", "POST", "/openai-codex/codex/responses", "", { "chatgpt-account-id": "attacker" });
    assert.equal(res.status, 200);
    assert.equal(r.seen.length, 1);
    assert.equal("chatgpt-account-id" in r.seen[0].headers, false);
  }
});

test("malformed and denied requests never load or refresh a credential", async (t) => {
  let issuerCalls = 0;
  const r = await startRouter(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: 0 }); },
    upstream: (url) => { if (url.includes("oauth/token")) issuerCalls += 1; },
  });
  const send = (path, egressor) => rawStatus(r.port, `POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${EGRESSOR_KEYS[egressor]}\r\nContent-Length: 0\r\n\r\n`);
  assert.equal(await send("/anthropic//x", "unlimiter"), 400);
  assert.equal(await send("/anthropic/v1/organizations", "unlimiter"), 403);
  assert.equal(await send("/anthropic/v1/messages", "steve"), 403);
  assert.equal(issuerCalls, 0);
});
