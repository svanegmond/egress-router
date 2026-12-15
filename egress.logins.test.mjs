import assert from "node:assert/strict";
import test from "node:test";
import { openState } from "./state.mjs";
import { jwt, startConsole, until } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, login } from "./test/support/egress-state.mjs";

const OPENAI_USER_CODE = "https://auth.openai.com/api/accounts/deviceauth/usercode";
const OPENAI_POLL = "https://auth.openai.com/api/accounts/deviceauth/token";
const OPENAI_TOKEN = "https://auth.openai.com/oauth/token";
const ANTHROPIC_TOKEN = "https://platform.claude.com/v1/oauth/token";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const CLAUDE_CHECK = "https://api.anthropic.com/api/oauth/usage";
const GOOGLE_CHECK = "https://www.googleapis.com/oauth2/v3/tokeninfo";
const CODEX_CHECK = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESPONSES = "https://chatgpt.com/backend-api/codex/responses";
const EXPECTED_GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/calendar.events",
].join(" ");

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const withAccount = (id) => jwt({ "https://api.openai.com/auth": { chatgpt_account_id: id } });
const params = (body) => Object.fromEntries(new URLSearchParams(body));
const callback = (router, cookie, query) =>
  fetch(`${router.base}/console/oauth/callback?${new URLSearchParams(query)}`, { headers: { ...(cookie && { cookie }) }, redirect: "manual" });

function providers(routes) {
  const calls = [];
  const unexpected = [];
  const upstream = async (url, init) => {
    if (!Object.hasOwn(routes, url)) {
      unexpected.push(url);
      throw new Error(`unexpected upstream URL: ${url}`);
    }
    calls.push({ url, body: init?.body });
    return routes[url](init);
  };
  return { calls, unexpected, upstream };
}

const clock = (at = 1_700_000_000_000) => {
  const time = { at };
  return { time, now: () => time.at };
};

test("an Anthropic login pastes code#state, sends PKCE and state to the token endpoint, and replaces the credential, clearing its failure", async (t) => {
  const { time, now } = clock();
  const stub = providers({
    [ANTHROPIC_TOKEN]: (init) => {
      const sent = JSON.parse(init.body);
      return sent.grant_type === "authorization_code" ? reply({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }) : reply({}, 400);
    },
    [CLAUDE_CHECK]: () => reply({}),
  });
  const router = await startConsole(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { access: "stale", refresh: "old-refresh", expires: 0 }); },
    upstream: stub.upstream,
    options: { logins: { now }, oauth: { now } },
  });
  const cookie = await router.signIn();
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 503);
  assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "claude").status, "failing");

  const started = await router.act(cookie, { op: "login-start", name: "claude", issuer: "anthropic" });
  assert.equal(started.status, 200);
  assert.equal(started.body.mode, "paste");
  const url = new URL(started.body.url);
  const verifier = url.searchParams.get("state");
  assert.equal(url.origin + url.pathname, "https://claude.ai/oauth/authorize");
  assert.equal(url.searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(url.searchParams.get("code_challenge"));

  const done = await router.act(cookie, { op: "login-complete", login: started.body.login, pasted: `the-code#${verifier}` });
  assert.equal(done.status, 200);
  assert.equal(done.body.check.status, 200);
  assert.deepEqual(stub.unexpected, []);
  const sent = JSON.parse(stub.calls.findLast((c) => c.url === ANTHROPIC_TOKEN).body);
  assert.deepEqual({ ...sent, client_id: undefined }, { grant_type: "authorization_code", client_id: undefined, code: "the-code", state: verifier, redirect_uri: "https://platform.claude.com/oauth/code/callback", code_verifier: verifier });

  const stored = router.store.get().credentials.claude;
  assert.deepEqual({ ...stored, expires: undefined }, { kind: "oauth", issuer: "anthropic", access: "new-access", refresh: "new-refresh", expires: undefined });
  assert.equal(stored.expires, time.at + 3600_000 - 300_000, "five minutes shorter, as pi does");
  assert.deepEqual((await openState(router.file)).get().credentials.claude, stored, "saved to the file");
  assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "claude").status, "present", "the failure is forgotten");
});

test("a pending login is single-use, expires, and a paste that cannot be read leaves it pending", async (t) => {
  const { time, now } = clock();
  const stub = providers({
    [ANTHROPIC_TOKEN]: () => reply({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
    [CLAUDE_CHECK]: () => reply({}),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { logins: { now, ttlMs: 60_000 }, oauth: { now } } });
  const cookie = await router.signIn();
  const begin = async () => {
    const started = (await router.act(cookie, { op: "login-start", name: "claude-two", issuer: "anthropic" })).body;
    return { id: started.login, state: new URL(started.url).searchParams.get("state") };
  };
  const first = await begin();
  assert.equal((await router.act(cookie, { op: "login-complete", login: first.id, pasted: "code#another-login" })).status, 400);
  assert.equal((await router.act(cookie, { op: "login-complete", login: first.id, pasted: "   " })).status, 400);
  assert.equal(stub.calls.length, 0, "nothing was exchanged");
  assert.equal((await router.act(cookie, { op: "login-complete", login: first.id, pasted: `code#${first.state}` })).status, 200);
  const again = await router.act(cookie, { op: "login-complete", login: first.id, pasted: `code#${first.state}` });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /expired or was already used/);
  assert.equal(stub.calls.filter((c) => c.url === ANTHROPIC_TOKEN).length, 1, "the second paste exchanged nothing");

  const second = await begin();
  time.at += 61_000;
  assert.equal((await router.act(cookie, { op: "login-complete", login: second.id, pasted: `code#${second.state}` })).status, 400);
  assert.deepEqual((await router.act(cookie, { op: "login-status", login: second.id })).body.state, "gone");
  assert.equal(stub.calls.filter((c) => c.url === ANTHROPIC_TOKEN).length, 1);
  assert.deepEqual(stub.unexpected, []);
});

test("a login the provider rejects is used up, stores nothing and shows no provider text", async (t) => {
  const stub = providers({ [ANTHROPIC_TOKEN]: () => new Response("the code leaked-provider-text is bad", { status: 400 }) });
  const router = await startConsole(t, { upstream: stub.upstream });
  const cookie = await router.signIn();
  const started = (await router.act(cookie, { op: "login-start", name: "claude-two", issuer: "anthropic" })).body;
  const state = new URL(started.url).searchParams.get("state");
  const failed = await router.act(cookie, { op: "login-complete", login: started.login, pasted: `secret-code#${state}` });
  assert.equal(failed.status, 400);
  assert.doesNotMatch(JSON.stringify(failed.body), /leaked-provider-text|secret-code/);
  assert.equal(router.store.get().credentials["claude-two"], undefined);
  assert.equal((await router.act(cookie, { op: "login-complete", login: started.login, pasted: `secret-code#${state}` })).status, 400);
  assert.equal(stub.calls.length, 1, "the rejected login was not retried");
  assert.doesNotMatch(router.logs.join("\n"), /secret-code|leaked-provider-text/);
  assert.deepEqual(stub.unexpected, []);
});

test("a Google callback uses the issuer client, saves a credential without client fields, and redirects with a safe result", async (t) => {
  const { time, now } = clock();
  const stub = providers({
    [GOOGLE_TOKEN]: () => reply({ access_token: "g-access", refresh_token: "g-refresh", expires_in: 3000, scope: EXPECTED_GOOGLE_SCOPES }),
    [GOOGLE_CHECK]: () => reply({}),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { publicOrigin: "https://egress.example.com", logins: { now }, oauth: { now } } });
  const cookie = await router.signIn();
  const started = (await router.act(cookie, { op: "login-start", name: "google-new", issuer: "google" })).body;
  const url = new URL(started.url);
  assert.equal(started.mode, "callback");
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(
    { client: url.searchParams.get("client_id"), redirect: url.searchParams.get("redirect_uri"), prompt: url.searchParams.get("prompt"), access: url.searchParams.get("access_type"), scope: url.searchParams.get("scope") },
    { client: "client-id", redirect: "https://egress.example.com/console/oauth/callback", prompt: "consent", access: "offline", scope: EXPECTED_GOOGLE_SCOPES },
  );
  const state = url.searchParams.get("state");
  assert.ok(state);
  const done = await callback(router, cookie, { state, code: "g-code" });
  assert.equal(done.status, 303);
  assert.equal(done.headers.get("location"), "/console/credentials.html?login=success&name=google-new");
  assert.deepEqual(params(stub.calls.find((call) => call.url === GOOGLE_TOKEN).body), {
    grant_type: "authorization_code",
    code: "g-code",
    client_id: "client-id",
    client_secret: "client-secret-value",
    redirect_uri: "https://egress.example.com/console/oauth/callback",
  });
  assert.deepEqual(router.store.get().credentials["google-new"], { kind: "oauth", issuer: "google", access: "g-access", refresh: "g-refresh", expires: time.at + 3_000_000 });
  assert.deepEqual(router.store.get().googleClient, { clientId: "client-id", clientSecret: "client-secret-value" });
  assert.equal(router.store.get().credentials["google-work"].clientId, undefined);
  assert.deepEqual((await openState(router.file)).get().credentials["google-new"], router.store.get().credentials["google-new"]);
  const visible = `${done.headers.get("location")}\n${router.logs.join("\n")}\n${JSON.stringify(await router.snapshot(cookie))}`;
  assert.doesNotMatch(visible, /g-code|g-refresh|g-access|client-secret-value/);
  assert.deepEqual(stub.unexpected, []);
});

test("Google callback state is cookie-bound, expires, and is single-use", async (t) => {
  const { time, now } = clock();
  const stub = providers({
    [GOOGLE_TOKEN]: () => reply({ access_token: "g", refresh_token: "r", expires_in: 3000, scope: EXPECTED_GOOGLE_SCOPES }),
    [GOOGLE_CHECK]: () => reply({}),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { publicOrigin: "https://egress.example.com", logins: { now, ttlMs: 60_000 }, oauth: { now } } });
  const cookie = await router.signIn();
  const begin = async (name) => new URL((await router.act(cookie, { op: "login-start", name, issuer: "google" })).body.url).searchParams.get("state");

  const first = await begin("google-one");
  assert.equal((await callback(router, undefined, { state: first, code: "secret-code" })).status, 401, "a missing cookie does not consume state");
  const wrong = await callback(router, cookie, { state: "wrong-state", code: "secret-code" });
  assert.equal(wrong.status, 303);
  assert.match(wrong.headers.get("location"), /login=error/);
  assert.equal(stub.calls.length, 0);
  assert.equal((await callback(router, cookie, { state: first, code: "secret-code" })).status, 303);
  const reused = await callback(router, cookie, { state: first, code: "secret-code" });
  assert.match(reused.headers.get("location"), /expired\+or\+was\+already\+used/);
  assert.equal(stub.calls.filter((call) => call.url === GOOGLE_TOKEN).length, 1);

  const expired = await begin("google-two");
  time.at += 61_000;
  const late = await callback(router, cookie, { state: expired, code: "another-code" });
  assert.match(late.headers.get("location"), /expired\+or\+was\+already\+used/);
  assert.equal(stub.calls.filter((call) => call.url === GOOGLE_TOKEN).length, 1);
  assert.doesNotMatch(`${reused.headers.get("location")}\n${late.headers.get("location")}\n${router.logs.join("\n")}`, /secret-code|another-code/);
  assert.deepEqual(stub.unexpected, []);
});

test("one googleClient starts later credential logins, and public origin must be an https origin only", async (t) => {
  const originError = "Google login is unavailable: set EGRESS_PUBLIC_ORIGIN to the router's public origin, for example https://egress.example.com";
  const callbackFor = "https://egress.example.com/console/oauth/callback";
  const noUpstream = (url) => { throw new Error(`unexpected upstream URL: ${url}`); };
  const router = await startConsole(t, { upstream: noUpstream, options: { publicOrigin: "https://egress.example.com" } });
  const cookie = await router.signIn();
  for (const name of ["google-first", "google-second"]) {
    const started = await router.act(cookie, { op: "login-start", name, issuer: "google" });
    assert.equal(new URL(started.body.url).searchParams.get("client_id"), "client-id");
    assert.equal(new URL(started.body.url).searchParams.get("redirect_uri"), callbackFor);
  }
  for (const publicOrigin of [undefined, "http://egress.example.com", "https://egress.example.com/path", "not-a-url"]) {
    const bad = await startConsole(t, { upstream: noUpstream, ...(publicOrigin !== undefined && { options: { publicOrigin } }) });
    const badCookie = await bad.signIn();
    const refused = await bad.act(badCookie, { op: "login-start", name: "google-new", issuer: "google" });
    assert.deepEqual([refused.status, refused.body.error], [400, originError]);
  }
});

test("a Codex device login shows the code and address, polls until approved, then stores access, refresh, expires and accountId", async (t) => {
  const { time, now } = clock();
  let polls = 0;
  const access = withAccount("acct-1");
  const stub = providers({
    [OPENAI_USER_CODE]: () => reply({ device_auth_id: "dev-1", user_code: "ABCD-1234", interval: "0" }),
    [OPENAI_POLL]: () => (++polls < 3 ? reply({ error: { code: "deviceauth_authorization_pending" } }, polls === 1 ? 403 : 400) : reply({ authorization_code: "auth-code-1", code_verifier: "verifier-1" })),
    [OPENAI_TOKEN]: () => reply({ access_token: access, refresh_token: "codex-refresh", expires_in: 7200 }),
    [CODEX_CHECK]: () => reply({}),
    [CODEX_RESPONSES]: () => reply({}),
  });
  const router = await startConsole(t, {
    edit: (state) => { state.credentials.codex = login("openai", { access: "old", refresh: "old-refresh", expires: 0 }); },
    upstream: stub.upstream,
    options: { logins: { now, sleeper: async () => {} }, oauth: { now } },
  });
  const cookie = await router.signIn();
  const started = await router.act(cookie, { op: "login-start", name: "codex", issuer: "openai" });
  assert.equal(started.status, 200);
  assert.equal(started.body.mode, "device");
  assert.equal(started.body.userCode, "ABCD-1234");
  assert.equal(started.body.url, "https://auth.openai.com/codex/device");
  await until(async () => (await router.act(cookie, { op: "login-status", login: started.body.login })).body.state === "done", "the device login done", 2000);
  assert.equal(polls, 3);
  assert.deepEqual(JSON.parse(stub.calls.find((c) => c.url === OPENAI_POLL).body), { device_auth_id: "dev-1", user_code: "ABCD-1234" });
  assert.deepEqual(params(stub.calls.find((c) => c.url === OPENAI_TOKEN).body), {
    grant_type: "authorization_code",
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    code: "auth-code-1",
    code_verifier: "verifier-1",
    redirect_uri: "https://auth.openai.com/deviceauth/callback",
  });
  const stored = router.store.get().credentials.codex;
  assert.deepEqual(stored, { kind: "oauth", issuer: "openai", access, refresh: "codex-refresh", expires: time.at + 7_200_000, accountId: "acct-1" });
  assert.deepEqual((await openState(router.file)).get().credentials.codex, stored);
  assert.equal((await router.raw("/openai-codex/codex/responses", { method: "POST", headers: { authorization: `Bearer ${EGRESSOR_KEYS.main}` }, body: "{}" })).status, 200, "the new login serves traffic");
  assert.doesNotMatch(router.logs.join("\n") + JSON.stringify(await router.snapshot(cookie)), /ABCD-1234|auth-code-1|verifier-1|codex-refresh|dev-1/);
  assert.deepEqual(stub.unexpected, []);
});

test("a Codex device login times out after 15 minutes and stores nothing", async (t) => {
  const { time, now } = clock();
  let timedOut = false;
  const stub = providers({
    [OPENAI_USER_CODE]: () => reply({ device_auth_id: "dev-2", user_code: "WXYZ-9999", interval: 5 }),
    [OPENAI_POLL]: () => reply({}, 404),
  });
  const router = await startConsole(t, {
    upstream: stub.upstream,
    options: {
      logins: {
        now,
        sleeper: async (ms) => {
          assert.equal(timedOut, false, "sleeper must not be called after timeout");
          time.at += ms * 12;
        },
      },
      oauth: { now },
    },
  });
  const cookie = await router.signIn();
  const started = (await router.act(cookie, { op: "login-start", name: "codex-two", issuer: "openai" })).body;
  const failed = await until(async () => {
    const seen = (await router.act(cookie, { op: "login-status", login: started.login })).body;
    return seen.state === "failed" && seen;
  }, "the device login failed", 2000);
  await until(() => router.logs.some((line) => JSON.parse(line).outcome === "failed"), "timeout log", 2000);
  timedOut = true;
  assert.match(failed.error, /expired before it was approved/);
  assert.deepEqual(stub.calls.map((c) => c.url), [OPENAI_USER_CODE, ...Array(14).fill(OPENAI_POLL)]);
  assert.equal(router.store.get().credentials["codex-two"], undefined);
  assert.deepEqual(stub.unexpected, []);
});

test("a Codex login whose token carries no account id, or whose poll is refused, fails without saving", async (t) => {
  let pollAnswer = () => reply({ authorization_code: "c", code_verifier: "v" });
  const stub = providers({
    [OPENAI_USER_CODE]: () => reply({ device_auth_id: "dev-3", user_code: "QRST-0000", interval: 0 }),
    [OPENAI_POLL]: () => pollAnswer(),
    [OPENAI_TOKEN]: () => reply({ access_token: jwt({}), refresh_token: "r", expires_in: 3600 }),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { logins: { sleeper: async () => {} } } });
  const cookie = await router.signIn();
  const failure = async () => {
    const started = (await router.act(cookie, { op: "login-start", name: "codex-three", issuer: "openai" })).body;
    return until(async () => {
      const seen = (await router.act(cookie, { op: "login-status", login: started.login })).body;
      return seen.state === "failed" && seen.error;
    }, "a failed device login", 2000);
  };
  assert.match(await failure(), /no account id/);
  pollAnswer = () => reply({ error: "access_denied" }, 400);
  assert.match(await failure(), /refused the device login \(400\)/);
  assert.equal(router.store.get().credentials["codex-three"], undefined);
  assert.deepEqual(stub.unexpected, []);
});

test("a login is refused before the provider is asked when its name is bad or taken by a key, and every OAuth issuer has a flow", async (t) => {
  const stub = providers({
    [OPENAI_USER_CODE]: () => reply({ device_auth_id: "dev-4", user_code: "AAAA-1111", interval: 0 }),
    [OPENAI_POLL]: () => reply({}, 404),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { publicOrigin: "https://egress.example.com", logins: { sleeper: () => new Promise(() => {}) } } });
  const cookie = await router.signIn();
  for (const [name, issuer] of [["Bad Name", "anthropic"], ["openrouter-steve", "anthropic"], ["claude", "google"], ["claude", "nonsense"]]) {
    assert.equal((await router.act(cookie, { op: "login-start", name, issuer })).status, 400, `${name} ${issuer}`);
  }
  assert.equal(stub.calls.length, 0);
  for (const issuer of ["google", "openai", "anthropic"]) {
    const started = await router.act(cookie, { op: "login-start", name: `login-${issuer}`, issuer });
    assert.equal(started.status, 200, issuer);
  }
  assert.deepEqual((await router.snapshot(cookie)).oauthIssuers, [{ id: "google" }, { id: "openai" }, { id: "anthropic" }]);
  assert.ok((await router.act(cookie, { op: "login-start", name: "login-hint", issuer: "anthropic" })).body.hint, "a paste login answers its hint");
  assert.deepEqual(stub.unexpected, []);
});

test("an Anthropic paste with no state, or a bare code, is refused and leaves the login pending", async (t) => {
  const stub = providers({
    [ANTHROPIC_TOKEN]: () => reply({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
    [CLAUDE_CHECK]: () => reply({}),
  });
  const router = await startConsole(t, { upstream: stub.upstream });
  const cookie = await router.signIn();
  const claude = (await router.act(cookie, { op: "login-start", name: "claude-two", issuer: "anthropic" })).body;
  for (const pasted of ["bare-code", "code#"]) {
    const refused = await router.act(cookie, { op: "login-complete", login: claude.login, pasted });
    assert.equal(refused.status, 400, pasted);
    assert.match(refused.body.error, /no state/);
  }
  assert.equal(stub.calls.length, 0, "nothing was exchanged");
  const state = new URL(claude.url).searchParams.get("state");
  assert.equal((await router.act(cookie, { op: "login-complete", login: claude.login, pasted: `code#${state}` })).status, 200, "still pending");
  assert.deepEqual(stub.unexpected, []);
});

test("a device login whose credential is deleted before approval saves nothing and stops polling", async (t) => {
  let bodyRead = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const stub = providers({
    [OPENAI_USER_CODE]: () => reply({ device_auth_id: "dev-5", user_code: "DDDD-5555", interval: 1 }),
    [OPENAI_POLL]: async () => {
      await gate;
      const body = new ReadableStream({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ authorization_code: "c", code_verifier: "v" })));
          controller.close();
          bodyRead = true;
        },
      });
      return new Response(body, { status: 200 });
    },
    [OPENAI_TOKEN]: () => reply({ access_token: withAccount("acct-5"), refresh_token: "r", expires_in: 3600 }),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { logins: { sleeper: async () => {} } } });
  const cookie = await router.signIn();
  const started = (await router.act(cookie, { op: "login-start", name: "codex-five", issuer: "openai" })).body;
  await until(() => stub.calls.some((c) => c.url === OPENAI_POLL), "the first poll", 2000);
  await router.store.update((state) => ({ ...state, credentials: { ...state.credentials, "codex-five": login("openai", { accountId: "old" }) } }));
  const update = router.store.update;
  let held;
  const saving = new Promise((resolve) => { held = resolve; });
  let swapped;
  const memoryChanged = new Promise((resolve) => { swapped = resolve; });
  router.store.update = (change) => {
    const done = update(change);
    swapped();
    return done.then(async (code) => { await saving; return code; });
  };
  const deleting = router.act(cookie, { op: "credential-delete", name: "codex-five" });
  await memoryChanged;
  router.store.update = update;
  release();
  await until(() => bodyRead, "the stub approving while the delete's save is still open", 2000);
  await new Promise((resolve) => setImmediate(resolve));
  held();
  assert.equal((await deleting).status, 200);
  assert.equal(router.store.get().credentials["codex-five"], undefined, "the late approval does not bring it back");
  assert.equal(stub.calls.filter((c) => c.url === OPENAI_TOKEN).length, 0, "no exchange after the delete");
  assert.equal((await router.act(cookie, { op: "login-status", login: started.login })).body.state, "gone");
  assert.deepEqual(stub.unexpected, []);
});

test("a device login polls no faster than once a second, and slow_down lengthens the wait by five seconds", async (t) => {
  const waits = [];
  let polls = 0;
  const stub = providers({
    [OPENAI_USER_CODE]: () => reply({ device_auth_id: "dev-6", user_code: "EEEE-6666", interval: 0 }),
    [OPENAI_POLL]: () => (++polls === 1 ? reply({ error: "slow_down" }, 400) : polls === 2 ? reply({}, 404) : reply({ authorization_code: "c", code_verifier: "v" })),
    [OPENAI_TOKEN]: () => reply({ access_token: withAccount("acct-6"), refresh_token: "r", expires_in: 3600 }),
    [CODEX_CHECK]: () => reply({}),
  });
  const router = await startConsole(t, { upstream: stub.upstream, options: { logins: { sleeper: async (ms) => { waits.push(ms); } } } });
  const cookie = await router.signIn();
  const started = (await router.act(cookie, { op: "login-start", name: "codex-six", issuer: "openai" })).body;
  await until(async () => (await router.act(cookie, { op: "login-status", login: started.login })).body.state === "done", "the device login done", 2000);
  assert.deepEqual(waits, [1000, 6000, 6000], "floor of one second, then slow_down adds five and keeps it");
  assert.deepEqual(stub.unexpected, []);
});
