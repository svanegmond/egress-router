import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { connect as tcpConnect } from "node:net";
import { dirname } from "node:path";
import test from "node:test";
import { authenticate } from "./auth.mjs";
import { CredentialMissing, credentialSource } from "./credentials.mjs";
import { createOAuth, jwtAccountId } from "./oauth.mjs";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { createStateStore, validate } from "./state.mjs";
import { KEYS, METRICS_KEY, EGRESSOR_KEYS, fixtureState, fixtureStore, login } from "./test/support/egress-state.mjs";

const ACCESS = "access-token-codex";
const REFRESH = "refresh-token-codex";
const SECRET_VALUES = [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS)];

function jwt(accountId) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })}.sig`;
}

const fresh = () => Date.now() + 3_600_000;

/** The Codex and Claude logins the router tests use, then `edit(state)`. */
const logins = (edit = () => {}) => (state) => {
  state.credentials.codex = login("openai", { access: jwt("acct-9"), refresh: REFRESH, accountId: "acct-9" });
  state.credentials.claude = login("anthropic", { access: "sk-ant-oat-test-token", refresh: "r" });
  edit(state);
};

/** The OAuth refresher over a state whose Claude login is `claude` (fields over a fresh one). */
async function refresher(claude, options = {}) {
  const { store, file } = await fixtureStore((state) => { state.credentials.claude = login("anthropic", claude); });
  return { store, file, oauth: createOAuth({ store, ...options }) };
}

const saved = async (file) => JSON.parse(await readFile(file, "utf8"));

test("route-shaped tokens authenticate only with non-empty segments, for every egressor", () => {
  const { egressors } = validate(fixtureState());
  const shaped = `sk-ant-oat-x.${Buffer.from("{}").toString("base64url")}.${EGRESSOR_KEYS.unlimiter}`;
  assert.equal(authenticate({ authorization: `Bearer ${shaped}` }, egressors), "unlimiter");
  assert.equal(authenticate({ authorization: `Bearer a.b.${EGRESSOR_KEYS.steve}` }, egressors), "steve");
  assert.equal(authenticate({ authorization: `Bearer ..${EGRESSOR_KEYS.unlimiter}` }, egressors), null);
  assert.equal(authenticate({ proxyAuthorization: `Bearer a.b.${EGRESSOR_KEYS.unlimiter}` }, egressors), null);
  assert.equal(authenticate({ xApiKey: `a.b.${EGRESSOR_KEYS.unlimiter}` }, egressors), "unlimiter");
  assert.equal(authenticate({ authorization: "Bearer a.b.wrongkeyvalue123" }, egressors), null);
  assert.equal(authenticate({ authorization: `Bearer ${EGRESSOR_KEYS.unlimiter}.extra` }, egressors), null);
  assert.equal(authenticate({ authorization: `Bearer ${EGRESSOR_KEYS.steve}` }, egressors), "steve");
});

test("a fresh credential is returned without refreshing and the account id comes from the token", async () => {
  const { store } = await fixtureStore((state) => { state.credentials.codex = login("openai", { access: jwt("acct-1"), expires: fresh() }); });
  const oauth = createOAuth({ store, fetch: () => assert.fail("must not refresh") });
  assert.equal((await oauth.credential("codex")).accountId, "acct-1");
});

test("an expiring token is refreshed once for concurrent egressors, the rotation is saved, and every other field and credential is kept", async () => {
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    assert.equal(url, "https://platform.claude.com/v1/oauth/token");
    assert.equal(JSON.parse(init.body).refresh_token, "old-refresh");
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
  };
  const { oauth, file } = await refresher({ access: "old", refresh: "old-refresh", expires: 0, accountId: "acct" }, { fetch: fetchImpl });
  const before = (await saved(file)).credentials;
  const [a, b] = await Promise.all([oauth.credential("claude"), oauth.credential("claude")]);
  assert.equal(calls, 1);
  assert.equal(a.access, "new-access");
  assert.equal(b.access, "new-access");
  const after = (await saved(file)).credentials;
  assert.deepEqual(after.claude, { ...before.claude, access: "new-access", refresh: "new-refresh", expires: after.claude.expires });
  assert.ok(after.claude.expires > Date.now());
  assert.deepEqual({ ...after, claude: null }, { ...before, claude: null });
});

test("a refresh that never answers is attempted once for a herd and then failed fast for the cache window", async () => {
  let calls = 0;
  const { oauth } = await refresher({ expires: 0 }, {
    refreshTimeoutMs: 50,
    fetch: (_url, init) => {
      calls += 1;
      if (!init.signal) return new Promise(() => {});
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  });
  const keepAlive = setInterval(() => {}, 100);
  try {
    const herd = await Promise.allSettled(Array.from({ length: 5 }, () => oauth.credential("claude")));
    assert.ok(herd.every((result) => result.status === "rejected" && /refresh unreachable/.test(result.reason.message)));
    assert.equal(calls, 1);
    await assert.rejects(oauth.credential("claude"), /refresh unreachable/);
    assert.equal(calls, 1);
  } finally {
    clearInterval(keepAlive);
  }
});

test("a rejected refresh is cached so repeated requests do not hit the issuer", async () => {
  let calls = 0;
  const { oauth } = await refresher({ expires: 0 }, {
    failureTtlMs: 60_000,
    fetch: async () => {
      calls += 1;
      return new Response("invalid_grant", { status: 400 });
    },
  });
  for (let i = 0; i < 4; i += 1) await assert.rejects(oauth.credential("claude"), /refresh rejected 400/);
  assert.equal(calls, 1);
});

test("a save that fails after a successful refresh keeps serving the rotated token, counts the failure, and the next save writes the whole state", async () => {
  const state = validate(fixtureState((s) => { s.credentials.claude = login("anthropic", { refresh: "r0", expires: 0 }); }));
  const { file } = await fixtureStore();
  const dir = dirname(file);
  await rm(dir, { recursive: true });
  const warnings = [];
  const store = createStateStore({ file, state, warn: (line) => warnings.push(line) });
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
  const server = await listen(store, { usage: createUsage(), port: 0, host: "127.0.0.1", log: () => {}, fetch: () => assert.fail("no upstream") });
  try {
    const failures = async () => {
      const res = await fetch(`http://127.0.0.1:${server.port}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } });
      return (await res.text()).match(/^egress_state_save_failures_total (\d+)$/m)?.[1];
    };
    assert.equal(await failures(), "1");
  } finally {
    await server.close();
  }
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

test("a refresh fails closed on a rejected refresh and a malformed refresh and leaves the stored login untouched", async () => {
  const { store, file } = await fixtureStore((state) => { state.credentials.claude = login("anthropic", { expires: 0 }); });
  const before = await saved(file);
  await assert.rejects(createOAuth({ store, fetch: async () => new Response("no", { status: 400 }) }).credential("claude"), /refresh rejected 400/);
  await assert.rejects(createOAuth({ store, fetch: async () => Response.json({ access_token: "x" }) }).credential("claude"), /malformed/);
  assert.deepEqual(await saved(file), before);
});

test("a credential the state does not hold throws CredentialMissing, and held ones still answer", async () => {
  const { store } = await fixtureStore((state) => { delete state.credentials.claude; });
  const values = credentialSource(store, createOAuth({ store, fetch: () => assert.fail("no refresh") }));
  await assert.rejects(values.value("claude"), CredentialMissing);
  await assert.rejects(values.value("__proto__"), CredentialMissing);
  assert.deepEqual(await values.value("openrouter-main"), { token: KEYS["openrouter-main"] });
  assert.equal((await values.value("codex")).token, store.get().credentials.codex.access);
});

async function harness(upstream) {
  const { store } = await fixtureStore(logins());
  const lines = [];
  const server = await listen(store, { usage: createUsage(),
    port: 0,
    host: "127.0.0.1",
    log: (line) => lines.push(line),
    fetch: upstream,
  });
  return { base: `http://127.0.0.1:${server.port}`, lines, close: () => server.close() };
}

test("GET /routes lists only granted upstream ids, prefixes and permissions, never a secret", async () => {
  const h = await harness(async () => assert.fail("no upstream"));
  try {
    const mine = await (await fetch(`${h.base}/routes`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.unlimiter}` } })).json();
    assert.deepEqual(mine, {
      egressor: "unlimiter",
      routes: [
        { id: "openrouter", prefix: "/openrouter", permissions: ["use"] },
        { id: "openai-codex", prefix: "/openai-codex", permissions: ["use"] },
        { id: "anthropic", prefix: "/anthropic", permissions: ["use"] },
      ],
    });
    const main = await (await fetch(`${h.base}/routes`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.main}` } })).json();
    assert.equal(main.egressor, "main");
    assert.deepEqual(main.routes, mine.routes);
    const pi = await (await fetch(`${h.base}/routes`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` } })).json();
    assert.deepEqual(pi, {
      egressor: "pi",
      routes: [
        { id: "openrouter", prefix: "/openrouter", permissions: ["use"] },
        { id: "openai-codex", prefix: "/openai-codex", permissions: ["use"] },
        { id: "anthropic", prefix: "/anthropic", permissions: ["use"] },
        { id: "opencode-go", prefix: "/opencode-go", permissions: ["use"] },
      ],
    });
    const work = await (await fetch(`${h.base}/routes`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.work}` } })).json();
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
    const other = await (await fetch(`${h.base}/routes`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.steve}` } })).json();
    assert.deepEqual(other.routes, [{ id: "openrouter", prefix: "/openrouter", permissions: ["use"] }]);
    const text = JSON.stringify([mine, other, h.lines]);
    for (const secret of [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS), ACCESS, REFRESH, "sk-ant-oat-test-token"]) {
      assert.equal(text.includes(secret), false);
    }
    const anon = await new Promise((resolve, reject) => {
      httpGet(`${h.base}/routes`, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(anon, 407);
  } finally {
    await h.close();
  }
});

test("openai-codex sends the stored token and account id, strips the client secret, and keeps path and body", async () => {
  let seen;
  const h = await harness(async (url, init) => {
    const chunks = [];
    if (init.body) for await (const chunk of init.body) chunks.push(Buffer.from(chunk));
    seen = { url, init, body: Buffer.concat(chunks).toString("utf8") };
    return new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  try {
    const clientToken = `h.${Buffer.from("{}").toString("base64url")}.${EGRESSOR_KEYS.unlimiter}`;
    const res = await fetch(`${h.base}/openai-codex/codex/responses?x=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "openai-beta": "responses=experimental", "content-type": "application/json" },
      body: JSON.stringify({ model: "m" }),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "data: ok\n\n");
    assert.equal(seen.url, "https://chatgpt.com/backend-api/codex/responses?x=1");
    assert.equal(seen.init.headers.authorization, `Bearer ${jwt("acct-9")}`);
    assert.equal(seen.init.headers["chatgpt-account-id"], "acct-9");
    assert.equal(seen.init.headers["openai-beta"], "responses=experimental");
    assert.equal(seen.body, JSON.stringify({ model: "m" }));
    assert.equal(h.lines.join("").includes(EGRESSOR_KEYS.unlimiter), false);
  } finally {
    await h.close();
  }
});

test("anthropic sends the stored OAuth bearer and drops the client key", async () => {
  let seen;
  const h = await harness(async (url, init) => {
    seen = { url, headers: init.headers };
    return Response.json({ ok: true });
  });
  try {
    const res = await fetch(`${h.base}/anthropic/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer sk-ant-oat-x.e30.${EGRESSOR_KEYS.unlimiter}`, "x-app": "cli", "anthropic-beta": "oauth-2025-04-20" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    assert.equal(seen.url, "https://api.anthropic.com/v1/messages");
    assert.equal(seen.headers.authorization, "Bearer sk-ant-oat-test-token");
    assert.equal(seen.headers["x-app"], "cli");
    assert.equal(seen.headers["anthropic-beta"], "oauth-2025-04-20");
  } finally {
    await h.close();
  }
});

test("steve is denied the OAuth routes and never reaches upstream", async () => {
  const h = await harness(async () => assert.fail("must not reach upstream"));
  try {
    for (const egressor of ["steve"]) {
      for (const path of ["/openai-codex/codex/responses", "/anthropic/v1/messages"]) {
        const res = await fetch(`${h.base}${path}`, { method: "POST", headers: { authorization: `Bearer ${EGRESSOR_KEYS[egressor]}` }, body: "{}" });
        assert.equal(res.status, 403);
      }
    }
  } finally {
    await h.close();
  }
});

function raw(port, lines) {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\n\r\n`));
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk;
      const end = data.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/^content-length: *(\d+)/im.exec(data.slice(0, end))?.[1] ?? 0);
      if (Buffer.byteLength(data.slice(end + 4)) >= length) socket.end();
    });
    socket.on("close", () => resolve(data));
    socket.on("error", reject);
    setTimeout(() => socket.destroy(), 5000).unref();
  });
}

const status = (response) => Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1]);

async function rawHarness(edit) {
  const { store } = await fixtureStore(logins(edit));
  const upstream = [];
  const server = await listen(store, { usage: createUsage(),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    fetch: async (url, init) => {
      upstream.push({ url, headers: init.headers });
      return new Response("{}", { status: 200 });
    },
  });
  return { port: server.port, upstream, close: () => server.close() };
}

test("a websocket upgrade on an OAuth upstream is answered 501 and never reaches upstream", async () => {
  const h = await rawHarness();
  try {
    const response = await raw(h.port, [
      "GET /openai-codex/codex/responses HTTP/1.1",
      "Host: x",
      `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
    ]);
    assert.equal(status(response), 501);
    assert.equal(h.upstream.length, 0);
  } finally {
    await h.close();
  }
});

test("malformed or traversing OAuth paths are rejected before any credential or upstream use", async () => {
  const h = await rawHarness();
  try {
    for (const path of [
      "/anthropic/../x",
      "/anthropic/.%2e/x",
      "/anthropic/%2f/x",
      "/anthropic//x",
      "/openai-codex//evil.com/x",
      "/anthropic/",
      "/openai-codex/codex/responses#..",
    ]) {
      const response = await raw(h.port, [
        `POST ${path} HTTP/1.1`,
        "Host: x",
        `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
        "Content-Length: 0",
      ]);
      assert.equal(status(response), 400, path);
    }
    assert.equal(h.upstream.length, 0);
  } finally {
    await h.close();
  }
});

test("only the allowlisted upstream paths are reachable on each OAuth upstream", async () => {
  const h = await rawHarness();
  try {
    const attempt = async (path) =>
      status(await raw(h.port, [`POST ${path} HTTP/1.1`, "Host: x", `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`, "Content-Length: 0"]));
    assert.equal(await attempt("/openai-codex/accounts/check"), 403);
    assert.equal(await attempt("/openai-codex/conversations"), 403);
    assert.equal(await attempt("/anthropic/v1/organizations"), 403);
    assert.equal(await attempt("/anthropic/api/oauth/profile"), 403);
    assert.equal(h.upstream.length, 0);
    assert.equal(await attempt("/openai-codex/codex/responses"), 200);
    assert.equal(await attempt("/anthropic/v1/messages"), 200);
    assert.equal(await attempt("/anthropic/v1/messages/count_tokens"), 200);
    assert.equal(h.upstream.length, 3);
  } finally {
    await h.close();
  }
});

test("client identity headers never reach upstream and cannot override the ones the router sends", async () => {
  const h = await rawHarness();
  try {
    await raw(h.port, [
      "POST /openai-codex/codex/responses HTTP/1.1",
      "Host: x",
      `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
      `X-Api-Key: ${EGRESSOR_KEYS.unlimiter}`,
      "Chatgpt-Account-Id: attacker",
      `Proxy-Authorization: Bearer ${EGRESSOR_KEYS.steve}`,
      "X-Custom-Hop: secret-hop",
      "Connection: x-custom-hop",
      "Content-Length: 0",
    ]);
    assert.equal(h.upstream.length, 1);
    const sent = h.upstream[0].headers;
    assert.equal(sent["chatgpt-account-id"], "acct-9");
    assert.equal(sent.authorization, `Bearer ${jwt("acct-9")}`);
    for (const name of ["x-api-key", "proxy-authorization", "x-custom-hop", "content-length"]) assert.equal(name in sent, false, name);
    const everything = JSON.stringify(sent);
    for (const secret of SECRET_VALUES) assert.equal(everything.includes(secret), false);
  } finally {
    await h.close();
  }
});

test("a missing credential returns 503 naming the reason, without touching upstream", async () => {
  const lines = [];
  const { store } = await fixtureStore((state) => { delete state.credentials.claude; });
  const server = await listen(store, { usage: createUsage(),
    port: 0,
    host: "127.0.0.1",
    log: (line) => lines.push(line),
    fetch: async () => assert.fail("no upstream"),
  });
  try {
    const response = await raw(server.port, [
      "POST /anthropic/v1/messages HTTP/1.1",
      "Host: x",
      `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
      "Content-Length: 0",
    ]);
    assert.equal(status(response), 503);
    assert.match(lines.join(""), /credential claude is missing/);
  } finally {
    await server.close();
  }
});

// One case per branch of refresh(): the fetch throws, the issuer answers not-ok, the body is not JSON, a rotated token is missing.
// (A timeout is the same branch as a network failure; its abort wiring is covered by "a refresh that never answers".)
const BAD_REFRESHES = {
  "a network failure": { reply: () => { throw new TypeError("fetch failed"); }, reason: /refresh unreachable/ },
  "a 5xx": { reply: () => new Response("boom", { status: 502 }), reason: /refresh rejected 502/ },
  "a non-JSON 200": { reply: () => new Response("<html>secret-provider-body</html>", { status: 200 }), reason: /refresh response malformed: non-JSON/ },
  "a 200 without a rotated refresh token": { reply: () => Response.json({ access_token: "secret-access-x", expires_in: 3600 }), reason: /refresh response malformed: missing refresh_token/ },
};
const REFRESH_ROUTES = [
  ["claude", "anthropic", "/anthropic/v1/messages", "platform.claude.com"],
  ["codex", "openai", "/openai-codex/codex/responses", "auth.openai.com"],
];

for (const [credential, issuer, path, tokenHost] of REFRESH_ROUTES) {
  for (const [name, { reply, reason }] of Object.entries(BAD_REFRESHES)) {
    test(`${credential}: a refresh answered with ${name} gives the client 503, reaches no API upstream and leaves the stored login untouched`, async () => {
      const stored = login(issuer, { access: jwt("acct-1"), refresh: "stored-refresh", expires: 0, accountId: "acct-1" });
      const { store, file } = await fixtureStore((state) => { state.credentials[credential] = stored; });
      const calls = [];
      const lines = [];
      const server = await listen(store, { usage: createUsage(),
        port: 0,
        host: "127.0.0.1",
        log: (line) => lines.push(line),
        fetch: async (url) => {
          calls.push(String(url));
          if (String(url).includes(tokenHost)) return reply();
          return new Response("{}", { status: 200 });
        },
      });
      try {
        const response = await raw(server.port, [`POST ${path} HTTP/1.1`, "Host: x", `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`, "Content-Length: 0"]);
        assert.equal(status(response), 503, name);
        assert.match(lines.join(""), reason);
        assert.doesNotMatch(lines.join(""), /secret-provider-body|secret-access-x/);
        assert.deepEqual(calls.filter((url) => !url.includes(tokenHost)), [], "no API request without a credential");
        assert.ok(calls.length >= 1, "the refresh was attempted");
        assert.deepEqual((await saved(file)).credentials[credential], stored);
      } finally {
        await server.close();
      }
    });
  }
}

test("jwtAccountId extracts chatgpt_account_id from a JWT and returns undefined for opaque or malformed tokens", () => {
  assert.equal(jwtAccountId(jwt("acct-42")), "acct-42");
  assert.equal(jwtAccountId("opaque-token"), undefined);
  assert.equal(jwtAccountId("two.parts"), undefined);
  assert.equal(jwtAccountId("a.not-json-payload.c"), undefined);
  assert.equal(jwtAccountId(""), undefined);
  assert.equal(jwtAccountId(undefined), undefined);
});

test("without a stored account id a client-supplied chatgpt-account-id is still dropped", async () => {
  const h = await rawHarness((state) => { state.credentials.codex = login("openai", { access: "opaque-token", refresh: REFRESH }); });
  try {
    await raw(h.port, [
      "POST /openai-codex/codex/responses HTTP/1.1",
      "Host: x",
      `Authorization: Bearer ${EGRESSOR_KEYS.unlimiter}`,
      "Chatgpt-Account-Id: attacker",
      "Content-Length: 0",
    ]);
    assert.equal(h.upstream.length, 1);
    assert.equal("chatgpt-account-id" in h.upstream[0].headers, false);
  } finally {
    await h.close();
  }
});

test("malformed and denied requests never load or refresh a credential", async () => {
  const { store } = await fixtureStore((state) => { state.credentials.claude = login("anthropic", { expires: 0 }); });
  let issuerCalls = 0;
  const server = await listen(store, { usage: createUsage(),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    fetch: async (url) => {
      if (String(url).includes("oauth/token")) issuerCalls += 1;
      return new Response("{}");
    },
  });
  try {
    const send = async (path, egressor) =>
      status(await raw(server.port, [`POST ${path} HTTP/1.1`, "Host: x", `Authorization: Bearer ${EGRESSOR_KEYS[egressor]}`, "Content-Length: 0"]));
    assert.equal(await send("/anthropic//x", "unlimiter"), 400);
    assert.equal(await send("/anthropic/v1/organizations", "unlimiter"), 403);
    assert.equal(await send("/anthropic/v1/messages", "steve"), 403);
    assert.equal(issuerCalls, 0);
  } finally {
    await server.close();
  }
});
