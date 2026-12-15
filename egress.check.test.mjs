import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openUsage } from "./usage.mjs";
import { deferred, jwt, startConsole, tempDir, until } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, KEYS, METRICS_KEY, login } from "./test/support/egress-state.mjs";

const CLAUDE_CHECK = "https://api.anthropic.com/api/oauth/usage";
const CODEX_CHECK = "https://chatgpt.com/backend-api/wham/usage";
const TOKEN = "https://platform.claude.com/v1/oauth/token";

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
const seenOf = async (router, cookie, name) => (await router.snapshot(cookie)).credentials.find((c) => c.name === name).seen;
const replyTo = (checks) => (url) => {
  if (url in checks) return checks[url]();
  throw new Error(`unexpected url: ${url}`);
};

async function relogin(router, cookie) {
  const started = await router.act(cookie, { op: "login-start", name: "claude", issuer: "anthropic" });
  const verifier = new URL(started.body.url).searchParams.get("state");
  return router.act(cookie, { op: "login-complete", login: started.body.login, pasted: `code#${verifier}` });
}

const claudeStub = (held, freshStatus = 200) => (url, init) => {
  if (url === TOKEN) return Response.json({ access_token: "fresh-claude", refresh_token: "r", expires_in: 3600 });
  if (url !== CLAUDE_CHECK && !url.endsWith("/v1/models")) throw new Error(`unexpected url: ${url}`);
  const token = new Headers(init?.headers).get("authorization");
  if (token === "Bearer anthropic-access-token") return held;
  return new Response("{}", { status: freshStatus });
};

test("each issuer's check sends its declared request with the credential's value, never in the URL", async (t) => {
  const stub = upstream();
  const router = await startConsole(t, {
    edit: (state) => { state.credentials.codex = login("openai", { access: "codex-access-value", accountId: "acct-7" }); },
    upstream: stub.stub,
  });
  const cookie = await router.signIn();
  for (const name of ["openrouter-pi", "opencode-pi", "codex", "claude", "google-work"]) {
    const answered = await router.act(cookie, { op: "credential-check", name });
    assert.deepEqual([answered.status, answered.body.ok, answered.body.check.status], [200, true, 200], name);
  }
  const [openrouter, opencode, openai, anthropic, google] = stub.calls;
  assert.deepEqual([openrouter.method, openrouter.url, openrouter.headers.authorization, openrouter.body], ["GET", "https://openrouter.ai/api/v1/key", `Bearer ${KEYS["openrouter-pi"]}`, undefined]);
  assert.deepEqual([opencode.method, opencode.url, opencode.headers.authorization], ["GET", "https://opencode.ai/inference/go/v1/usage", `Bearer ${KEYS["opencode-pi"]}`]);
  assert.deepEqual([openai.method, openai.url, openai.headers.authorization, openai.headers["chatgpt-account-id"]], ["GET", CODEX_CHECK, "Bearer codex-access-value", "acct-7"]);
  assert.deepEqual([anthropic.method, anthropic.url, anthropic.headers.authorization, anthropic.headers["anthropic-beta"]], ["GET", CLAUDE_CHECK, "Bearer anthropic-access-token", "oauth-2025-04-20"]);
  assert.deepEqual([google.method, google.url, google.headers["content-type"], google.body], ["POST", "https://www.googleapis.com/oauth2/v3/tokeninfo", "application/x-www-form-urlencoded", "access_token=google-access-token"]);
  for (const call of stub.calls) assert.doesNotMatch(call.url, /sk-or|oc-test|access-value|access-token/, "no value in a URL");
});

test("a 401 from the check is the credential's last reply and the op's answer, and no body or value comes back", async (t) => {
  const stub = upstream(() => 401);
  const router = await startConsole(t, { upstream: stub.stub });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
  assert.deepEqual([answered.body.ok, answered.body.check.status], [true, 401]);
  assert.equal((await seenOf(router, cookie, "openrouter-pi")).status, 401);
  assert.doesNotMatch(await everything(router, cookie, answered), /reply-body-never-returned|sk-or-v1/);
});

test("replace and create answer with the check, and a failing check keeps the new key saved", async (t) => {
  const stub = upstream(() => 401);
  const router = await startConsole(t, { upstream: stub.stub });
  const cookie = await router.signIn();
  const replaced = await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-oc-pasted-into-the-wrong-place" });
  assert.deepEqual([replaced.status, replaced.body.check.status], [200, 401]);
  assert.equal(router.store.get().credentials["openrouter-pi"].key, "sk-oc-pasted-into-the-wrong-place");
  assert.equal(stub.calls.at(-1).headers.authorization, "Bearer sk-oc-pasted-into-the-wrong-place");
  assert.equal((await seenOf(router, cookie, "openrouter-pi")).status, 401, "the replace no longer leaves the row blank");

  const created = await router.act(cookie, { op: "credential-create", name: "openrouter-extra", issuer: "openrouter", key: "sk-or-v1-extra-test-key" });
  assert.deepEqual([created.status, created.body.check.status], [200, 401]);
  assert.equal(router.store.get().credentials["openrouter-extra"].key, "sk-or-v1-extra-test-key");
  assert.doesNotMatch(await everything(router, cookie, replaced.body, created.body), /pasted-into-the-wrong-place|extra-test-key/);
});

test("a completed paste login and a completed device login answer with the check", async (t) => {
  const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-9" } });
  const stub = upstream((url) => (url.includes("anthropic.com/api/oauth/usage") ? 403 : 200));
  const router = await startConsole(t, {
    upstream: (url, init) => {
      if (url === TOKEN) return Response.json({ access_token: "fresh-claude", refresh_token: "r", expires_in: 3600 });
      if (url.endsWith("/deviceauth/usercode")) return Response.json({ device_auth_id: "dev", user_code: "CODE-1", interval: "0" });
      if (url.endsWith("/deviceauth/token")) return Response.json({ authorization_code: "ac", code_verifier: "cv" });
      if (url === "https://auth.openai.com/oauth/token") return Response.json({ access_token: access, refresh_token: "r2", expires_in: 3600 });
      return stub.stub(url, init);
    },
    options: { logins: { sleeper: async () => {} } },
  });
  const cookie = await router.signIn();
  const done = await relogin(router, cookie);
  assert.deepEqual([done.status, done.body.ok, done.body.check.status], [200, true, 403]);
  assert.equal(stub.calls.at(-1).headers.authorization, "Bearer fresh-claude");

  const device = await router.act(cookie, { op: "login-start", name: "codex", issuer: "openai" });
  const seen = await until(async () => {
    const res = (await router.act(cookie, { op: "login-status", login: device.body.login })).body;
    return res.state === "done" && res;
  }, "device login done");
  assert.deepEqual([seen.ok, seen.state, seen.check.status], [true, "done", 200]);
  assert.equal(stub.calls.at(-1).headers["chatgpt-account-id"], "acct-9");
  assert.doesNotMatch(await everything(router, cookie, done.body, seen), /fresh-claude|CODE-1/);
});

test("a check whose request throws records nothing and answers with the error", async (t) => {
  const router = await startConsole(t, { upstream: () => { throw new Error("connect ECONNREFUSED"); } });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
  assert.deepEqual([answered.status, answered.body.check], [200, { error: "upstream unreachable" }]);
  assert.equal(await seenOf(router, cookie, "openrouter-pi"), undefined);
});

test("a login whose refresh fails answers the error and records nothing", async (t) => {
  const router = await startConsole(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: 0 }); },
    upstream: (url) => (url.includes("oauth/token") ? new Response("{}", { status: 400 }) : undefined),
  });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "claude" });
  assert.deepEqual(answered.body.check, { error: "oauth claude refresh rejected 400" });
  assert.equal(await seenOf(router, cookie, "claude"), undefined);
});

test("credential-check refuses an unknown name", async (t) => {
  const router = await startConsole(t);
  const cookie = await router.signIn();
  const unknown = await router.act(cookie, { op: "credential-check", name: "nobody" });
  assert.deepEqual([unknown.status, unknown.body.error], [400, "credential nobody does not exist"]);
  assert.deepEqual(router.seen, []);
});

test("a check does not count as a router request", async (t) => {
  const router = await startConsole(t, {
    upstream: (url) => {
      if (url === "https://openrouter.ai/api/v1/key" || url === "https://openrouter.ai/api/v1/models") {
        return new Response("{}", { status: 200 });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const cookie = await router.signIn();
  const requests = async () => (await (await router.raw("/metrics", { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text()).split("\n").filter((line) => line.startsWith("egress_requests_total"));
  assert.deepEqual(await requests(), []);
  await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
  await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-or-v1-rotated-test-key" });
  assert.equal(router.seen.length, 2, "both checks went upstream");
  assert.deepEqual(await requests(), []);
  assert.equal((await router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models")).status, 200);
  assert.deepEqual(await requests(), ['egress_requests_total{egressor="pi",upstream="openrouter",outcome="forward",status="200"} 1']);
});

test("a check whose upstream is held open does not hold the other console ops", async (t) => {
  const gate = deferred();
  const router = await startConsole(t, { upstream: () => gate.held });
  t.after(() => gate.release(new Response("{}")));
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
});

test("a check reply held open across a key replace is not recorded", async (t) => {
  const gate = deferred();
  const router = await startConsole(t, {
    upstream: (url, init) => (new Headers(init.headers).get("authorization") === `Bearer ${KEYS["openrouter-pi"]}` ? gate.held : new Response("{}", { status: 200 })),
  });
  t.after(() => gate.release(new Response("{}")));
  const cookie = await router.signIn();
  const checking = router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
  await until(() => router.seen.length === 1);
  assert.equal((await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-or-v1-rotated-test-key" })).body.check.status, 200);
  gate.release(new Response("{}", { status: 401 }));
  assert.deepEqual((await checking).body.check.status, 401, "the caller still hears what the old key got");
  assert.equal((await seenOf(router, cookie, "openrouter-pi")).status, 200, "the record is the new key's");
});

test("a login's check reply held open across a re-login is not recorded", async (t) => {
  const gate = deferred();
  const router = await startConsole(t, { upstream: claudeStub(gate.held, 401) });
  t.after(() => gate.release(new Response("{}")));
  const cookie = await router.signIn();
  const checking = router.act(cookie, { op: "credential-check", name: "claude" });
  await until(() => router.seen.includes(CLAUDE_CHECK));
  assert.deepEqual((await relogin(router, cookie)).body.check.status, 401);
  gate.release(Response.json(CLAUDE_BODY));
  await checking;
  const seen = await seenOf(router, cookie, "claude");
  assert.equal(seen.status, 401);
  assert.equal(seen.windows, undefined);
});

test("a forwarded reply held open across a re-login is not recorded", async (t) => {
  const gate = deferred();
  const router = await startConsole(t, { upstream: claudeStub(gate.held) });
  t.after(() => gate.release(new Response("{}")));
  const cookie = await router.signIn();
  const forwarded = router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models");
  await until(() => router.seen.some((url) => url.endsWith("/v1/models")));
  assert.deepEqual((await relogin(router, cookie)).body.check.status, 200);
  gate.release(new Response("{}", { status: 401 }));
  assert.equal((await forwarded).status, 401);
  assert.equal((await seenOf(router, cookie, "claude")).status, 200);
});

test("a check that cannot get the value answers a code, not a raw message", async (t) => {
  const router = await startConsole(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { expires: 0 }); },
    upstream: (url) => { if (url === TOKEN) throw Object.assign(new Error("connect to 10.1.2.3:443 failed"), { code: "ECONNREFUSED" }); },
  });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "claude" });
  assert.deepEqual(answered.body.check, { error: "oauth claude refresh unreachable" });
  assert.doesNotMatch(JSON.stringify(answered), /10\.1\.2\.3/);
});

// The shape a free-plan Codex login's wham/usage answered on 2026-12-02: one 30-day window, the secondary null.
const CODEX_BODY = {
  user_id: "user-planted-id",
  email: "planted@example.com",
  plan_type: "free",
  rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 6, limit_window_seconds: 2_592_000, reset_after_seconds: 2_299_741, reset_at: 1_798_525_728 }, secondary_window: null },
};
const CODEX_WINDOWS = { "30d": { used: 6, seconds: 2_592_000, resetsAt: "2026-12-29T06:28:48.000Z" } };
// Trimmed from what a Claude login's oauth/usage answered on 2026-12-02: the scoped windows null, the newer `limits` list beside them.
const CLAUDE_BODY = {
  five_hour: { utilization: 78, utilization_precise: 77.8, resets_at: "2026-12-02T22:10:00.511705+00:00", limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
  seven_day: { utilization: 7, utilization_precise: 7, resets_at: "2026-12-08T08:00:00.511735+00:00", limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: null,
  extra_usage: { is_enabled: false, utilization: null },
  limits: [{ kind: "session", group: "session", percent: 78, severity: "warning", resets_at: "2026-12-02T22:09:59.804556+00:00", scope: null, is_active: true, percent_precise: 77.8 }],
  email: "planted@example.com",
};
const CLAUDE_WINDOWS = { "5h": { used: 78, seconds: 18_000, resetsAt: "2026-12-02T22:10:00.511Z" }, "7d": { used: 7, seconds: 604_800, resetsAt: "2026-12-08T08:00:00.511Z" } };

test("a Codex check records each window from the usage body with its length and reset, and the op answer carries the fresh record without leaking fields", async (t) => {
  const dir = await tempDir(t, "egress-check-");
  const fixed = new Date("2026-12-02T12:00:00.000Z");
  const usage = await openUsage(join(dir, "usage.json"), { now: () => fixed, warn: () => {} });
  const router = await startConsole(t, { usage, upstream: replyTo({ [CODEX_CHECK]: () => Response.json(CODEX_BODY) }) });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
  const seen = await seenOf(router, cookie, "codex");
  assert.deepEqual([seen.status, seen.windows], [200, CODEX_WINDOWS]);
  assert.deepEqual(answered.body.check.seen, seen);
  assert.equal(seen.windowsAt, "2026-12-02T12:00:00.000Z");
  assert.doesNotMatch(await everything(router, cookie, answered.body), /planted|user-planted-id/);
});

test("a Codex plan with both windows records both, each named by its length", async (t) => {
  const body = { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1_798_525_728 }, secondary_window: { used_percent: 55, limit_window_seconds: 604_800, reset_at: 1_798_525_728 } } };
  const router = await startConsole(t, { upstream: replyTo({ [CODEX_CHECK]: () => Response.json(body) }) });
  const cookie = await router.signIn();
  await router.act(cookie, { op: "credential-check", name: "codex" });
  assert.deepEqual((await seenOf(router, cookie, "codex")).windows, {
    "5h": { used: 20, seconds: 18_000, resetsAt: "2026-12-29T06:28:48.000Z" },
    "7d": { used: 55, seconds: 604_800, resetsAt: "2026-12-29T06:28:48.000Z" },
  });
});

test("an Anthropic check records five_hour and seven_day with their resets, and a scoped seven_day window under its scope", async (t) => {
  const router = await startConsole(t, { upstream: replyTo({ [CLAUDE_CHECK]: () => Response.json(CLAUDE_BODY) }) });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "claude" });
  assert.deepEqual((await seenOf(router, cookie, "claude")).windows, CLAUDE_WINDOWS);
  assert.doesNotMatch(await everything(router, cookie, answered.body), /planted/);

  const scoped = await startConsole(t, { upstream: replyTo({ [CLAUDE_CHECK]: () => Response.json({ ...CLAUDE_BODY, seven_day_opus: { utilization: 40, resets_at: "2026-12-08T08:00:00+00:00" } }) }) });
  const scopedCookie = await scoped.signIn();
  await scoped.act(scopedCookie, { op: "credential-check", name: "claude" });
  assert.deepEqual((await seenOf(scoped, scopedCookie, "claude")).windows["7d opus"], { used: 40, seconds: 604_800, resetsAt: "2026-12-08T08:00:00.000Z" });
});

test("an OpenCode Go check records the rolling, weekly and monthly allowance windows", async (t) => {
  const body = {
    usage: {
      rolling: { status: "ok", percent: 0, resetsAt: "2026-12-02T20:39:49.040Z" },
      weekly: { status: "ok", percent: 85, resetsAt: "2026-12-07T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-21T00:12:08.000Z" },
    },
    account: "planted@example.com",
  };
  const windows = {
    "5h": { used: 0, seconds: 18_000, resetsAt: "2026-12-02T20:39:49.040Z" },
    "7d": { used: 85, seconds: 604_800, resetsAt: "2026-12-07T00:00:00.000Z" },
    month: { used: 100, seconds: 2_592_000, resetsAt: "2026-12-21T00:12:08.000Z" },
  };
  const router = await startConsole(t, { upstream: replyTo({ "https://opencode.ai/inference/go/v1/usage": () => Response.json(body) }) });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "opencode-pi" });
  assert.deepEqual((await seenOf(router, cookie, "opencode-pi")).windows, windows);
  assert.deepEqual(answered.body.check.seen.windows, windows);
  assert.doesNotMatch(await everything(router, cookie, answered.body), /planted/);
});

test("Anthropic's unified headers give each window in percent with its reset, as Claude sent them on 2026-12-02", async (t) => {
  const headers = {
    "anthropic-ratelimit-unified-5h-reset": "1796249400",
    "anthropic-ratelimit-unified-5h-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.78",
    "anthropic-ratelimit-unified-7d-reset": "1796716800",
    "anthropic-ratelimit-unified-7d-status": "allowed",
    "anthropic-ratelimit-unified-7d-utilization": "0.07",
    "anthropic-ratelimit-unified-fallback-percentage": "0.5",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": "1796249400",
    "anthropic-ratelimit-unified-status": "allowed",
  };
  const router = await startConsole(t, { upstream: () => new Response("{}", { status: 200, headers }) });
  const cookie = await router.signIn();
  await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models");
  assert.deepEqual((await seenOf(router, cookie, "claude")).windows, { "5h": { used: 78, seconds: 18_000, resetsAt: "2026-12-02T22:10:00.000Z" }, "7d": { used: 7, seconds: 604_800, resetsAt: "2026-12-08T08:00:00.000Z" } });
});

test("an OpenRouter check records each budget with a period as a window of dollars spent", async (t) => {
  const body = {
    data: {
      label: "planted-label",
      limit: 10,
      limit_reset: "monthly",
      limit_remaining: 9.9284332,
      budgets: [
        { scope: "key_limit", guardrail_id: null, budget_id: null, limit_usd: 10, spend_usd: 0.0715668, remaining_usd: 9.9284332, reset_interval: "monthly", resets_at: "2027-01-01T00:00:00.000Z", include_byok: false },
        { scope: "guardrail", limit_usd: 2, spend_usd: 1, reset_interval: "daily", resets_at: "2026-12-03T00:00:00.000Z" },
        { scope: "lifetime", limit_usd: 100, spend_usd: 5, reset_interval: null, resets_at: null },
      ],
      usage: 0.179607,
      byok_usage: 361.49265187,
      creator_user_id: "planted-user",
    },
  };
  const router = await startConsole(t, { upstream: replyTo({ "https://openrouter.ai/api/v1/key": () => Response.json(body) }) });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "openrouter-pi" });
  assert.deepEqual((await seenOf(router, cookie, "openrouter-pi")).windows, {
    month: { used: 0.715668, seconds: 2_592_000, resetsAt: "2027-01-01T00:00:00.000Z" },
    "1d": { used: 50, seconds: 86_400, resetsAt: "2026-12-03T00:00:00.000Z" },
  });
  assert.doesNotMatch(await everything(router, cookie, answered.body), /planted/);
});

test("a body that is not JSON, lacks the fields or holds non-numbers records the status and no windows", async (t) => {
  const cases = [
    () => new Response("not json", { status: 200 }),
    () => Response.json({ rate_limit: {} }),
    () => Response.json({ rate_limit: { primary_window: { used_percent: "9" } } }),
    () => new Response("null", { status: 200 }),
    () => Response.json({ rate_limit: { primary_window: { used_percent: -5, limit_window_seconds: 18_000 } } }),
    () => Response.json({ rate_limit: { primary_window: { used_percent: 9 } } }),
    () => Response.json({ rate_limit: { primary_window: { used_percent: 9, limit_window_seconds: 0 } } }),
  ];
  let next;
  const router = await startConsole(t, { upstream: replyTo({ [CODEX_CHECK]: () => next() }) });
  const cookie = await router.signIn();
  for (const make of cases) {
    next = make;
    const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
    assert.deepEqual(answered.body.check.status, 200);
    const seen = await seenOf(router, cookie, "codex");
    assert.deepEqual([seen.status, seen.windows], [200, undefined]);
  }
});

test("a non-2xx check reply records no windows even when its body has them", async (t) => {
  const router = await startConsole(t, { upstream: replyTo({ [CODEX_CHECK]: () => Response.json(CODEX_BODY, { status: 401 }) }) });
  const cookie = await router.signIn();
  await router.act(cookie, { op: "credential-check", name: "codex" });
  const seen = await seenOf(router, cookie, "codex");
  assert.deepEqual([seen.status, seen.windows], [401, undefined]);
});

test("a body over the cap records no windows and still answers the check", async (t) => {
  const padded = JSON.stringify({ ...CODEX_BODY, pad: "x".repeat(300 * 1024) });
  const router = await startConsole(t, { upstream: replyTo({ [CODEX_CHECK]: () => new Response(padded, { status: 200 }) }) });
  const cookie = await router.signIn();
  const answered = await router.act(cookie, { op: "credential-check", name: "codex" });
  assert.deepEqual(answered.body.check.status, 200);
  assert.equal((await seenOf(router, cookie, "codex")).windows, undefined);
});
