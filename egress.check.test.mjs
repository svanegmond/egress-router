import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { start } from "./test/support/egress-console.mjs";
import { KEYS, EGRESSOR_KEYS, login } from "./test/support/egress-state.mjs";

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

/** Records every request the router sends upstream whose URL is not one of the token endpoints, answering `status` (200 by default). */
function upstream(status = () => 200) {
  const calls = [];
  const stub = (url, init) => {
    if (url.includes("oauth/token") || url.includes("oauth2.googleapis.com/token")) return undefined;
    calls.push({ url, method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)), body: init?.body });
    return new Response('{"secret":"reply-body-never-returned"}', { status: status(url) });
  };
  return { calls, stub };
}

const everything = async (router, cookie, ...answers) => router.logs.join("\n") + JSON.stringify(await router.snapshot(cookie)) + JSON.stringify(answers);

test("each issuer's check sends its declared request with the credential's value, never in the URL", async () => {
  const stub = upstream();
  const router = await start({
    edit: (state) => { state.credentials.codex = login("openai", { access: "codex-access-value", accountId: "acct-7" }); },
    upstream: stub.stub,
  });
  try {
    const cookie = await router.signIn();
    for (const name of ["openrouter-pi", "opencode-pi", "codex", "claude", "google-laneway"]) {
      const answered = await router.act(cookie, { op: "credential-check", name });
      assert.deepEqual([answered.status, answered.body.ok, answered.body.check.status], [200, true, 200], name);
    }
    const [openrouter, opencode, openai, anthropic, google] = stub.calls;
    assert.deepEqual([openrouter.method, openrouter.url, openrouter.headers.authorization, openrouter.body], ["GET", "https://openrouter.ai/api/v1/key", `Bearer ${KEYS["openrouter-pi"]}`, undefined]);
    assert.deepEqual([opencode.method, opencode.url, opencode.headers.authorization], ["GET", "https://opencode.ai/inference/go/v1/usage", `Bearer ${KEYS["opencode-pi"]}`]);
    assert.deepEqual([openai.method, openai.url, openai.headers.authorization, openai.headers["chatgpt-account-id"]], ["GET", "https://chatgpt.com/backend-api/wham/usage", "Bearer codex-access-value", "acct-7"]);
    assert.deepEqual([anthropic.method, anthropic.url, anthropic.headers.authorization, anthropic.headers["anthropic-beta"]], ["GET", "https://api.anthropic.com/api/oauth/usage", "Bearer anthropic-access-token", "oauth-2025-04-20"]);
    assert.deepEqual([google.method, google.url, google.headers["content-type"], google.body], ["POST", "https://www.googleapis.com/oauth2/v3/tokeninfo", "application/x-www-form-urlencoded", "access_token=google-access-token"]);
    for (const call of stub.calls) assert.doesNotMatch(call.url, /sk-or|oc-test|access-value|access-token/, "no value in a URL");
  } finally {
    await router.server.close();
  }
});

test("a 401 from the check is the credential's last reply and the op's answer, and no body or value comes back", async () => {
  const stub = upstream(() => 401);
  const router = await start({ upstream: stub.stub });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
    assert.deepEqual([answered.body.ok, answered.body.check.status], [true, 401]);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-pi").seen.status, 401);
    assert.doesNotMatch(await everything(router, cookie, answered), /reply-body-never-returned|sk-or-v1/);
  } finally {
    await router.server.close();
  }
});

test("replace and create answer with the check, and a failing check keeps the new key saved", async () => {
  const stub = upstream(() => 401);
  const router = await start({ upstream: stub.stub });
  try {
    const cookie = await router.signIn();
    const replaced = await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-oc-pasted-into-the-wrong-place" });
    assert.deepEqual([replaced.status, replaced.body.check.status], [200, 401]);
    assert.equal(router.store.get().credentials["openrouter-pi"].key, "sk-oc-pasted-into-the-wrong-place");
    assert.equal(stub.calls.at(-1).headers.authorization, "Bearer sk-oc-pasted-into-the-wrong-place");
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-pi").seen.status, 401, "the replace no longer leaves the row blank");

    const created = await router.act(cookie, { op: "credential-create", name: "openrouter-extra", issuer: "openrouter", key: "sk-or-v1-extra-test-key" });
    assert.deepEqual([created.status, created.body.check.status], [200, 401]);
    assert.equal(router.store.get().credentials["openrouter-extra"].key, "sk-or-v1-extra-test-key");
    assert.doesNotMatch(await everything(router, cookie, replaced.body, created.body), /pasted-into-the-wrong-place|extra-test-key/);
  } finally {
    await router.server.close();
  }
});

test("a completed paste login and a completed device login answer with the check", async () => {
  const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-9" } });
  const stub = upstream((url) => (url.includes("anthropic.com/api/oauth/usage") ? 403 : 200));
  const router = await start({
    upstream: (url, init) => {
      if (url === "https://platform.claude.com/v1/oauth/token") return Response.json({ access_token: "fresh-claude", refresh_token: "r", expires_in: 3600 });
      if (url.endsWith("/deviceauth/usercode")) return Response.json({ device_auth_id: "dev", user_code: "CODE-1", interval: "0" });
      if (url.endsWith("/deviceauth/token")) return Response.json({ authorization_code: "ac", code_verifier: "cv" });
      if (url === "https://auth.openai.com/oauth/token") return Response.json({ access_token: access, refresh_token: "r2", expires_in: 3600 });
      return stub.stub(url, init);
    },
    options: { logins: { sleeper: async () => {} } },
  });
  try {
    const cookie = await router.signIn();
    const started = await router.act(cookie, { op: "login-start", name: "claude", issuer: "anthropic" });
    const verifier = new URL(started.body.url).searchParams.get("state");
    const done = await router.act(cookie, { op: "login-complete", login: started.body.login, pasted: `code#${verifier}` });
    assert.deepEqual([done.status, done.body.ok, done.body.check.status], [200, true, 403]);
    assert.equal(stub.calls.at(-1).headers.authorization, "Bearer fresh-claude");

    const device = await router.act(cookie, { op: "login-start", name: "codex", issuer: "openai" });
    let seen;
    for (let i = 0; i < 200 && seen?.state !== "done"; i++) {
      seen = (await router.act(cookie, { op: "login-status", login: device.body.login })).body;
      await delay(5);
    }
    assert.deepEqual([seen.ok, seen.state, seen.check.status], [true, "done", 200]);
    assert.equal(stub.calls.at(-1).headers["chatgpt-account-id"], "acct-9");
    assert.doesNotMatch(await everything(router, cookie, done.body, seen), /fresh-claude|CODE-1/);
  } finally {
    await router.server.close();
  }
});

test("a check whose request throws records nothing and answers with the error", async () => {
  const router = await start({ upstream: () => { throw new Error("connect ECONNREFUSED"); } });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
    assert.deepEqual([answered.status, Object.keys(answered.body.check)], [200, ["error"]]);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-pi").seen, undefined);
  } finally {
    await router.server.close();
  }
});

test("a login whose refresh fails answers the error and records nothing", async () => {
  const router = await start({
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: 0 }); },
    upstream: (url) => (url.includes("oauth/token") ? new Response("{}", { status: 400 }) : undefined),
  });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "claude" });
    assert.deepEqual(answered.body.check, { error: "oauth claude refresh rejected 400" });
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "claude").seen, undefined);
  } finally {
    await router.server.close();
  }
});

test("credential-check refuses an unknown name and needs the cookie", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const unknown = await router.act(cookie, { op: "credential-check", name: "nobody" });
    assert.deepEqual([unknown.status, unknown.body.error], [400, "credential nobody does not exist"]);
    assert.equal((await router.op({ op: "credential-check", name: "openrouter-pi" })).status, 401);
    assert.deepEqual(router.seen, []);
  } finally {
    await router.server.close();
  }
});

test("a check does not count as a router request", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const before = await router.snapshot(cookie);
    await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
    await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-or-v1-rotated-test-key" });
    assert.equal(router.seen.length, 2, "both checks went upstream");
    const after = await router.snapshot(cookie);
    assert.deepEqual(after.requests, before.requests);
  } finally {
    await router.server.close();
  }
});

const deferred = () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  return { held, release };
};
const until = async (done) => { for (let i = 0; i < 400 && !done(); i++) await delay(5); assert.ok(done(), "timed out waiting"); };
const seenStatus = async (router, cookie, name) => (await router.snapshot(cookie)).credentials.find((c) => c.name === name).seen?.status;
const CLAUDE_CHECK = "https://api.anthropic.com/api/oauth/usage";
const TOKEN = "https://platform.claude.com/v1/oauth/token";

/** Finishes a Claude paste login against a router whose token endpoint hands out `fresh-claude`. */
async function relogin(router, cookie) {
  const started = await router.act(cookie, { op: "login-start", name: "claude", issuer: "anthropic" });
  const verifier = new URL(started.body.url).searchParams.get("state");
  return router.act(cookie, { op: "login-complete", login: started.body.login, pasted: `code#${verifier}` });
}
const claudeStub = (held) => (url, init) => {
  if (url === TOKEN) return Response.json({ access_token: "fresh-claude", refresh_token: "r", expires_in: 3600 });
  const token = new Headers(init?.headers).get("authorization");
  if (token === "Bearer anthropic-access-token" && (url === CLAUDE_CHECK || url.endsWith("/v1/models"))) return held;
  return new Response("{}", { status: 200 });
};

test("a check whose upstream is held open does not hold the other console ops", async () => {
  const gate = deferred();
  const router = await start({ upstream: () => gate.held });
  try {
    const cookie = await router.signIn();
    const checking = router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
    await until(() => router.seen.length === 1);
    const other = await Promise.race([
      router.act(cookie, { op: "egressor-create", id: "while-held" }),
      delay(3000).then(() => assert.fail("egressor-create waited behind the held check")),
    ]);
    assert.equal(other.status, 200, "an op queued behind nothing answers while the check waits");
    gate.release(new Response("{}", { status: 200 }));
    assert.deepEqual((await checking).body.check.status, 200);
  } finally {
    gate.release(new Response("{}"));
    await router.server.close();
  }
});

test("a check reply held open across a key replace is not recorded", async () => {
  const gate = deferred();
  const router = await start({
    upstream: (url, init) => (new Headers(init.headers).get("authorization") === `Bearer ${KEYS["openrouter-pi"]}` ? gate.held : new Response("{}", { status: 200 })),
  });
  try {
    const cookie = await router.signIn();
    const checking = router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
    await until(() => router.seen.length === 1);
    assert.equal((await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-or-v1-rotated-test-key" })).body.check.status, 200);
    gate.release(new Response("{}", { status: 401 }));
    assert.deepEqual((await checking).body.check.status, 401, "the caller still hears what the old key got");
    assert.equal(await seenStatus(router, cookie, "openrouter-pi"), 200, "the record is the new key's");
  } finally {
    gate.release(new Response("{}"));
    await router.server.close();
  }
});

test("a login's check reply held open across a re-login is not recorded", async () => {
  const gate = deferred();
  const router = await start({ upstream: claudeStub(gate.held) });
  try {
    const cookie = await router.signIn();
    const checking = router.act(cookie, { op: "credential-check", name: "claude" });
    await until(() => router.seen.includes(CLAUDE_CHECK));
    assert.deepEqual((await relogin(router, cookie)).body.check.status, 200);
    gate.release(new Response("{}", { status: 401 }));
    await checking;
    assert.equal(await seenStatus(router, cookie, "claude"), 200);
  } finally {
    gate.release(new Response("{}"));
    await router.server.close();
  }
});

test("a forwarded reply held open across a re-login is not recorded", async () => {
  const gate = deferred();
  const router = await start({ upstream: claudeStub(gate.held) });
  try {
    const cookie = await router.signIn();
    const forwarded = router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models");
    await until(() => router.seen.some((url) => url.endsWith("/v1/models")));
    assert.deepEqual((await relogin(router, cookie)).body.check.status, 200);
    gate.release(new Response("{}", { status: 401 }));
    assert.equal((await forwarded).status, 401);
    assert.equal(await seenStatus(router, cookie, "claude"), 200);
  } finally {
    gate.release(new Response("{}"));
    await router.server.close();
  }
});

test("a check that cannot get the value answers a code, not a raw message", async () => {
  const router = await start({
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: 0 }); },
    upstream: (url) => { if (url === TOKEN) throw Object.assign(new Error("connect to 10.1.2.3:443 failed"), { code: "ECONNREFUSED" }); },
  });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "claude" });
    assert.deepEqual(answered.body.check, { error: "oauth claude refresh unreachable" });
    assert.doesNotMatch(JSON.stringify(answered), /10\.1\.2\.3/);
  } finally {
    await router.server.close();
  }
});

const CODEX_CHECK = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_BODY = { user_id: "user-planted-id", email: "planted@example.com", rate_limit: { primary_window: { used_percent: 0, reset_at: 1 }, secondary_window: { used_percent: 100 } } };
const CLAUDE_BODY = { five_hour: { utilization: 12.5, resets_at: "x" }, seven_day: { utilization: 100 }, email: "planted@example.com" };
const seenOf = async (router, cookie, name) => (await router.snapshot(cookie)).credentials.find((c) => c.name === name).seen;
const replyTo = (checks) => (url) => (url in checks ? checks[url]() : undefined);

test("a Codex check records the windows from the usage body, dated, and the snapshot holds only the numbers", async () => {
  const router = await start({ upstream: replyTo({ [CODEX_CHECK]: () => Response.json(CODEX_BODY) }) });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
    const seen = await seenOf(router, cookie, "codex");
    assert.deepEqual([seen.status, seen.windows], [200, { "5h": 0, "7d": 100 }]);
    assert.ok(Date.parse(seen.windowsAt) > 0);
    assert.doesNotMatch(await everything(router, cookie, answered.body), /planted|user-planted-id/);
  } finally {
    await router.server.close();
  }
});

test("an Anthropic check records the windows from five_hour and seven_day", async () => {
  const router = await start({ upstream: replyTo({ [CLAUDE_CHECK]: () => Response.json(CLAUDE_BODY) }) });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "claude" });
    assert.deepEqual((await seenOf(router, cookie, "claude")).windows, { "5h": 12.5, "7d": 100 });
    assert.doesNotMatch(await everything(router, cookie, answered.body), /planted/);
  } finally {
    await router.server.close();
  }
});

test("an OpenCode Go check records the rolling, weekly and monthly allowance windows", async () => {
  const body = { usage: { rolling: { status: "ok", percent: 30, resetsAt: "x" }, weekly: { status: "rate-limited", percent: 100 }, monthly: { status: "ok", percent: 50 } }, account: "planted@example.com" };
  const router = await start({ upstream: replyTo({ "https://opencode.ai/inference/go/v1/usage": () => Response.json(body) }) });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "opencode-pi" });
    assert.deepEqual((await seenOf(router, cookie, "opencode-pi")).windows, { "5h": 30, "7d": 100, month: 50 });
    assert.deepEqual(answered.body.check.seen.windows, { "5h": 30, "7d": 100, month: 50 });
    assert.doesNotMatch(await everything(router, cookie, answered.body), /planted/);
  } finally {
    await router.server.close();
  }
});

test("an Anthropic header of 0.42 is stored as 42", async () => {
  const router = await start({ upstream: () => new Response("{}", { status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.42" } }) });
  try {
    const cookie = await router.signIn();
    await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models");
    assert.deepEqual((await seenOf(router, cookie, "claude")).windows, { "5h": 42 });
  } finally {
    await router.server.close();
  }
});

test("a body that is not JSON, lacks the fields or holds non-numbers records the status and no windows", async () => {
  for (const make of [() => new Response("not json", { status: 200 }), () => Response.json({ rate_limit: {} }), () => Response.json({ rate_limit: { primary_window: { used_percent: "9" } } }), () => new Response("null", { status: 200 }), () => Response.json({ rate_limit: { primary_window: { used_percent: -5 } } })]) {
    const router = await start({ upstream: replyTo({ [CODEX_CHECK]: make }) });
    try {
      const cookie = await router.signIn();
      const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
      assert.deepEqual(answered.body.check.status, 200);
      const seen = await seenOf(router, cookie, "codex");
      assert.deepEqual([seen.status, seen.windows], [200, undefined]);
    } finally {
      await router.server.close();
    }
  }
});

test("a non-2xx check reply records no windows even when its body has them", async () => {
  const router = await start({ upstream: replyTo({ [CODEX_CHECK]: () => Response.json(CODEX_BODY, { status: 401 }) }) });
  try {
    const cookie = await router.signIn();
    await router.act(cookie, { op: "credential-check", name: "codex" });
    const seen = await seenOf(router, cookie, "codex");
    assert.deepEqual([seen.status, seen.windows], [401, undefined]);
  } finally {
    await router.server.close();
  }
});

test("a body over the cap records no windows and still answers the check", async () => {
  const padded = JSON.stringify({ ...CODEX_BODY, pad: "x".repeat(300 * 1024) });
  const router = await start({ upstream: replyTo({ [CODEX_CHECK]: () => new Response(padded, { status: 200 }) }) });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
    assert.deepEqual(answered.body.check.status, 200);
    assert.equal((await seenOf(router, cookie, "codex")).windows, undefined);
  } finally {
    await router.server.close();
  }
});

test("a check reply with windows held open across a re-login records nothing", async () => {
  const gate = deferred();
  const router = await start({ upstream: claudeStub(gate.held) });
  try {
    const cookie = await router.signIn();
    const checking = router.act(cookie, { op: "credential-check", name: "claude" });
    await until(() => router.seen.includes(CLAUDE_CHECK));
    await relogin(router, cookie);
    gate.release(Response.json(CLAUDE_BODY));
    await checking;
    assert.equal((await seenOf(router, cookie, "claude")).windows, undefined);
  } finally {
    gate.release(new Response("{}"));
    await router.server.close();
  }
});

test("the check op answer carries the fresh record, windows included, and only numbers, status and times", async () => {
  const router = await start({ upstream: replyTo({ [CODEX_CHECK]: () => Response.json(CODEX_BODY) }) });
  try {
    const cookie = await router.signIn();
    const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
    const { seen } = answered.body.check;
    assert.deepEqual([seen.status, seen.windows], [200, { "5h": 0, "7d": 100 }]);
    assert.deepEqual(seen, (await seenOf(router, cookie, "codex")));
    assert.doesNotMatch(JSON.stringify(answered.body), /planted|user-planted-id/);
  } finally {
    await router.server.close();
  }
});
