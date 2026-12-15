import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { openUsage } from "./usage.mjs";
import { deferred, startConsole, tempDir } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, login } from "./test/support/egress-state.mjs";

const TOKEN_URLS = ["https://auth.openai.com/oauth/token", "https://platform.claude.com/v1/oauth/token"];
const CLAUDE_CHECK = "https://api.anthropic.com/api/oauth/usage";
const seenOf = async (router, cookie, name) => (await router.snapshot(cookie)).credentials.find((c) => c.name === name).seen;
const near = (iso) => Math.abs(Date.now() - Date.parse(iso)) < 5000;

test("a forwarded reply of any status records its status and time on the credential; a refused request records nothing", async (t) => {
  let status = 200;
  const router = await startConsole(t, { upstream: (url) => (url.startsWith("https://openrouter") ? new Response("{}", { status }) : undefined) });
  const cookie = await router.signIn();
  assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);

  assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models")).status, 200);
  let seen = await seenOf(router, cookie, "openrouter-steve");
  assert.equal(seen.status, 200);
  assert.ok(near(seen.at));
  assert.equal(seen.renewed, undefined, "a key is never renewed");

  status = 401;
  assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models")).status, 401);
  assert.equal((await seenOf(router, cookie, "openrouter-steve")).status, 401);

  assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/anthropic/v1/models")).status, 403, "ungranted");
  assert.equal(await seenOf(router, cookie, "claude"), undefined);
  assert.equal((await seenOf(router, cookie, "openrouter-steve")).status, 401);
});

test("a fetch that throws records nothing", async (t) => {
  const router = await startConsole(t, { upstream: () => { throw new Error("down"); } });
  const cookie = await router.signIn();
  assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models")).status, 502);
  assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);
});

test("an OAuth refresh that succeeds sets renewed, and one that fails does not, nor does the 503 it causes", async (t) => {
  let refresh = "ok";
  const router = await startConsole(t, {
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
  const cookie = await router.signIn();
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/openai-codex/codex/responses")).status, 200);
  const codex = await seenOf(router, cookie, "codex");
  assert.ok(near(codex.renewed));
  assert.equal(codex.status, 200);

  refresh = "fail";
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 503);
  assert.equal(await seenOf(router, cookie, "claude"), undefined);
});

test("a completed login sets renewed and keeps the rest of the record", async (t) => {
  const router = await startConsole(t, {
    upstream: (url) => {
      if (url === TOKEN_URLS[1]) return Response.json({ access_token: "n", refresh_token: "n", expires_in: 3600 });
      return url === CLAUDE_CHECK ? new Response("{}", { status: 403 }) : undefined;
    },
  });
  const cookie = await router.signIn();
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 200);
  assert.equal((await seenOf(router, cookie, "claude")).renewed, undefined);

  const started = await router.act(cookie, { op: "login-start", name: "claude", issuer: "anthropic" });
  const verifier = new URL(started.body.url).searchParams.get("state");
  assert.equal((await router.act(cookie, { op: "login-complete", login: started.body.login, pasted: `code#${verifier}` })).status, 200);
  const after = await seenOf(router, cookie, "claude");
  assert.ok(near(after.renewed));
  assert.ok(router.seen.includes(CLAUDE_CHECK), "the login's check went upstream");
  assert.equal(after.status, 403, "the check's reply, not the earlier 200, is the latest reply");
});

test("a reply that lands after its credential was deleted does not bring the record back", async (t) => {
  const gate = deferred();
  const inFlight = deferred();
  const router = await startConsole(t, {
    upstream: async (url) => {
      if (!url.startsWith("https://openrouter")) return undefined;
      inFlight.release();
      await gate.held;
      return new Response("{}", { status: 200 });
    },
  });
  t.after(() => gate.release());
  const cookie = await router.signIn();
  const pending = router.egress(EGRESSOR_KEYS.steve, "/openrouter/api/v1/models");
  await inFlight.held;
  assert.equal((await router.act(cookie, { op: "credential-delete", name: "openrouter-steve" })).status, 200);
  gate.release();
  assert.equal((await pending).status, 200);
  assert.equal(await seenOf(router, cookie, "openrouter-steve"), undefined);
});

test("headroom keeps its own time: a later reply without windows moves status and at, not windowsAt", async (t) => {
  let time = new Date("2026-01-15T10:00:00.000Z");
  const dir = await tempDir(t, "egress-health-");
  const usage = await openUsage(join(dir, "usage.json"), { now: () => time, warn: () => {} });
  let nextReply = new Response("{}", { status: 200, headers: { "x-codex-primary-used-percent": "42.5", "x-codex-primary-window-minutes": "300" } });
  const router = await startConsole(t, {
    usage,
    upstream: (url) => {
      if (url === "https://chatgpt.com/backend-api/codex/responses") return nextReply;
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const cookie = await router.signIn();
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/openai-codex/codex/responses")).status, 200);
  time = new Date("2026-01-15T10:05:00.000Z");
  nextReply = new Response("{}", { status: 401 });
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/openai-codex/codex/responses")).status, 401);
  assert.deepEqual(await seenOf(router, cookie, "codex"), {
    status: 401,
    at: "2026-01-15T10:05:00.000Z",
    windows: { "5h": { used: 42.5, seconds: 18_000 } },
    windowsAt: "2026-01-15T10:00:00.000Z",
  });
});

test("a window reported without a reset keeps the held reset while it is ahead, and loses it once it has passed", async (t) => {
  let time = new Date("2026-01-15T10:00:00.000Z");
  const dir = await tempDir(t, "egress-health-");
  const usage = await openUsage(join(dir, "usage.json"), { now: () => time, warn: () => {} });
  const resetsAtSec = Math.floor(Date.parse("2026-01-15T12:00:00.000Z") / 1000);
  let headers = { "anthropic-ratelimit-unified-5h-utilization": "0.1", "anthropic-ratelimit-unified-5h-reset": String(resetsAtSec) };
  const router = await startConsole(t, {
    usage,
    upstream: (url) => {
      if (url === "https://api.anthropic.com/v1/models") return new Response("{}", { status: 200, headers });
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const cookie = await router.signIn();
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 200);
  time = new Date("2026-01-15T11:00:00.000Z");
  headers = { "anthropic-ratelimit-unified-5h-utilization": "0.2" };
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 200);
  assert.deepEqual((await seenOf(router, cookie, "claude")).windows, { "5h": { used: 20, seconds: 18_000, resetsAt: "2026-01-15T12:00:00.000Z" } });
  time = new Date("2026-01-15T13:00:00.000Z");
  headers = { "anthropic-ratelimit-unified-5h-utilization": "0.01" };
  assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 200);
  assert.deepEqual((await seenOf(router, cookie, "claude")).windows, { "5h": { used: 1, seconds: 18_000 } });
});
