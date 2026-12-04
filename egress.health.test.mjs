import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listen } from "./server.mjs";
import { openUsage } from "./usage.mjs";
import { createUsage } from "./usage.mjs";
import { start } from "./test/support/egress-console.mjs";
import { METRICS_KEY, EGRESSOR_KEYS, fixtureStore, login } from "./test/support/egress-state.mjs";

const TOKEN_URLS = ["https://auth.openai.com/oauth/token", "https://platform.claude.com/v1/oauth/token"];
const CLAUDE_CHECK = "https://api.anthropic.com/api/oauth/usage";
const seenOf = async (router, cookie, name) => (await router.snapshot(cookie)).credentials.find((c) => c.name === name).seen;
const near = (iso) => Math.abs(Date.now() - Date.parse(iso)) < 5000;

test("a forwarded reply of any status records its status and time on the credential; a refused request records nothing", async () => {
  let status = 200;
  const router = await start({ upstream: (url) => (url.startsWith("https://openrouter") ? new Response("{}", { status }) : undefined) });
  try {
    const cookie = await router.signIn();
    assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);

    assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models")).status, 200);
    let seen = await seenOf(router, cookie, "openrouter-steve");
    assert.equal(seen.status, 200);
    assert.ok(near(seen.at));
    assert.equal(seen.renewed, undefined, "a key is never renewed");

    status = 401;
    assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models")).status, 401);
    seen = await seenOf(router, cookie, "openrouter-steve");
    assert.equal(seen.status, 401);

    assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/anthropic/v1/models")).status, 403, "ungranted");
    assert.equal(await seenOf(router, cookie, "claude"), undefined);
    assert.equal((await seenOf(router, cookie, "openrouter-steve")).status, 401);
  } finally {
    await router.server.close();
  }
});

test("a fetch that throws records nothing", async () => {
  const router = await start({ upstream: () => { throw new Error("down"); } });
  try {
    const cookie = await router.signIn();
    assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models")).status, 502);
    assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);
  } finally {
    await router.server.close();
  }
});

test("an OAuth refresh that succeeds sets renewed, and one that fails does not, nor does the 503 it causes", async () => {
  let refresh = "ok";
  const router = await start({
    edit: (state) => {
      state.credentials.codex = login("openai", { expires: 0 });
      state.credentials.claude = login("anthropic", { expires: 0 });
    },
    upstream: (url) => {
      if (url === TOKEN_URLS[0]) return Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 });
      if (url === TOKEN_URLS[1]) return refresh === "ok" ? Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }) : new Response("no", { status: 400 });
      return undefined;
    },
  });
  try {
    const cookie = await router.signIn();
    assert.equal((await router.egress(EGRESSOR_KEYS.main, "/openai-codex/codex/responses")).status, 200);
    const codex = await seenOf(router, cookie, "codex");
    assert.ok(near(codex.renewed));
    assert.equal(codex.status, 200);

    refresh = "fail";
    assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 503);
    assert.equal(await seenOf(router, cookie, "claude"), undefined);
  } finally {
    await router.server.close();
  }
});

test("a completed login sets renewed and keeps the rest of the record", async () => {
  const router = await start({
    upstream: (url) => {
      if (url === TOKEN_URLS[1]) return Response.json({ access_token: "n", refresh_token: "n", expires_in: 3600 });
      return url === CLAUDE_CHECK ? new Response("{}", { status: 403 }) : undefined;
    },
  });
  try {
    const cookie = await router.signIn();
    assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 200);
    const before = await seenOf(router, cookie, "claude");
    assert.equal(before.renewed, undefined);

    const started = await router.act(cookie, { op: "login-start", name: "claude", issuer: "anthropic" });
    const verifier = new URL(started.body.url).searchParams.get("state");
    assert.equal((await router.act(cookie, { op: "login-complete", login: started.body.login, pasted: `code#${verifier}` })).status, 200);
    const after = await seenOf(router, cookie, "claude");
    assert.ok(near(after.renewed));
    assert.ok(router.seen.includes(CLAUDE_CHECK), "the login's check went upstream");
    assert.equal(after.status, 403, "the check's reply, not the earlier 200, is the latest reply");
  } finally {
    await router.server.close();
  }
});

test("deleting a credential drops its record", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models");
    assert.ok(await seenOf(router, cookie, "openrouter-steve"));
    assert.equal((await router.act(cookie, { op: "credential-delete", name: "openrouter-steve" })).status, 200);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-steve").status, "missing");
    assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);
  } finally {
    await router.server.close();
  }
});

test("the record round-trips through usage.json across a restart, and the gauge reads it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-health-"));
  const file = join(dir, "usage.json");
  const serve = async (usage, fetchImpl) => listen((await fixtureStore()).store, { usage, port: 0, host: "127.0.0.1", log: () => {}, fetch: fetchImpl });
  try {
    const first = await openUsage(file, { warn: () => {} });
    const one = await serve(first, async () => new Response("{}", { status: 429, headers: { "x-codex-primary-used-percent": "42.5", "x-codex-primary-window-minutes": "300" } }));
    try {
      await fetch(`http://127.0.0.1:${one.port}/openai-codex/codex/responses`, { method: "POST", headers: { authorization: `Bearer ${EGRESSOR_KEYS.main}` }, body: "{}" });
    } finally {
      await one.close();
    }
    first.renewed("codex");
    assert.equal(await first.save(), true);

    const second = await openUsage(file);
    assert.deepEqual(second.credentials(), first.credentials());
    const [record] = second.credentials();
    assert.equal(record.status, 429);
    assert.deepEqual(record.windows, { "5h": { used: 42.5, seconds: 18_000 } });
    assert.ok(record.renewed);
    const two = await serve(second, async () => new Response("{}"));
    try {
      const metrics = await (await fetch(`http://127.0.0.1:${two.port}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text();
      assert.match(metrics, /^egress_credential_headroom\{credential="codex",window="5h"\} 42.5$/m);
    } finally {
      await two.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a reply that lands after its credential was deleted does not bring the record back", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let arrived;
  const inFlight = new Promise((resolve) => { arrived = resolve; });
  const router = await start({ upstream: async (url) => { if (!url.startsWith("https://openrouter")) return undefined; arrived(); await held; return new Response("{}", { status: 200 }); } });
  try {
    const cookie = await router.signIn();
    const pending = router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models");
    await inFlight;
    assert.equal((await router.act(cookie, { op: "credential-delete", name: "openrouter-steve" })).status, 200);
    release();
    assert.equal((await pending).status, 200);
    assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);
  } finally {
    release();
    await router.server.close();
  }
});

test("headroom keeps its own time: a later reply without windows moves status and at, not windowsAt", () => {
  let time = new Date("2026-01-15T10:00:00.000Z");
  const usage = createUsage({ now: () => time });
  usage.reply("codex", 200, { "5h": { used: 42.5, seconds: 18_000 } });
  time = new Date("2026-01-15T10:05:00.000Z");
  usage.reply("codex", 401);
  assert.deepEqual(usage.seen("codex"), { status: 401, at: "2026-01-15T10:05:00.000Z", windows: { "5h": { used: 42.5, seconds: 18_000 } }, windowsAt: "2026-01-15T10:00:00.000Z" });
});

test("a window reported without a reset keeps the held reset while it is ahead, and loses it once it has passed", () => {
  let time = new Date("2026-01-15T10:00:00.000Z");
  const usage = createUsage({ now: () => time });
  const resetsAt = Date.parse("2026-01-15T12:00:00.000Z");
  usage.reply("claude", 200, { "5h": { used: 10, seconds: 18_000, resetsAt } });
  time = new Date("2026-01-15T11:00:00.000Z");
  usage.reply("claude", 200, { "5h": { used: 20, seconds: 18_000 } });
  assert.deepEqual(usage.seen("claude").windows, { "5h": { used: 20, seconds: 18_000, resetsAt: "2026-01-15T12:00:00.000Z" } });
  time = new Date("2026-01-15T13:00:00.000Z");
  usage.reply("claude", 200, { "5h": { used: 1, seconds: 18_000 } });
  assert.deepEqual(usage.seen("claude").windows, { "5h": { used: 1, seconds: 18_000 } });
});
