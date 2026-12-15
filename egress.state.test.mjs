import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openState } from "./state.mjs";
import { httpReq, startRouter, tempDir } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, KEYS, METRICS_KEY, fixtureState, login, stateFile } from "./test/support/egress-state.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));

test("a grant naming a credential the state lacks answers 503 and raises the gauge, while every other grant works", async (t) => {
  const r = await startRouter(t, { edit: (state) => { delete state.credentials["opencode-pi"]; } });
  assert.equal((await r.call("pi", "GET", "/opencode-go/zen/go/v1/models")).status, 503);
  assert.equal(r.seen.length, 0, "the degraded grant reached no upstream");
  assert.equal((await r.call("pi", "GET", "/openrouter/api/v1/models")).status, 200);
  assert.equal(r.seen[0].headers.authorization, `Bearer ${KEYS["openrouter-pi"]}`);
  assert.equal((await r.call("main", "GET", "/openrouter/api/v1/models")).status, 200);

  const { text } = await r.metrics();
  assert.match(text, /^egress_credential_missing\{credential="opencode-pi"\} 1$/m);
  assert.equal(text.match(/^egress_credential_missing\{/gm).length, 1);
  assert.match(text, /^egress_requests_total\{egressor="pi",upstream="opencode-go",outcome="no-credential",status="503"\} 1$/m);

  const routes = await (await r.call("pi", "GET", "/routes")).json();
  assert.ok(routes.routes.some((route) => route.id === "opencode-go"), "the grant is still listed");
});

test("no gauge series while every granted credential is held", async (t) => {
  const r = await startRouter(t);
  const { status, text } = await r.metrics();
  assert.equal(status, 200);
  assert.match(text, /^# TYPE egress_credential_missing gauge$/m);
  assert.equal(text.includes("egress_credential_missing{"), false);
});

test("a refresh rotation lands in state.json and a restarted router serves it without refreshing again", async (t) => {
  let refreshes = 0;
  const sent = [];
  const upstream = async (url, init) => {
    if (url === "https://platform.claude.com/v1/oauth/token") {
      refreshes += 1;
      assert.equal(JSON.parse(init.body).refresh_token, "r0", "only the first start refreshes");
      return Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 });
    }
    if (url === "https://api.anthropic.com/v1/messages") {
      sent.push(init.headers.authorization);
      return new Response("{}", { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };
  const first = await startRouter(t, {
    edit: (state) => { state.credentials.claude = login("anthropic", { access: "stale", refresh: "r0", expires: 0 }); },
    upstream,
  });
  assert.equal((await first.call("main", "GET", "/anthropic/v1/messages")).status, 200);
  await first.close();
  assert.equal(JSON.parse(await readFile(first.file, "utf8")).credentials.claude.refresh, "r1");
  assert.equal((await stat(first.file)).mode & 0o777, 0o600);

  const second = await startRouter(t, { store: await openState(first.file), upstream });
  assert.equal((await second.call("main", "GET", "/anthropic/v1/messages")).status, 200);
  assert.deepEqual(sent, ["Bearer a1", "Bearer a1"]);
  assert.equal(refreshes, 1);
});

test("the router refuses to start on a missing, unreadable or invalid state file and names the cause", async () => {
  const start = (file) =>
    spawnSync(process.execPath, [SERVER], {
      env: { PATH: process.env.PATH, EGRESS_PORT: "0", EGRESS_HOST: "127.0.0.1", ...(file && { EGRESS_STATE_FILE: file }) },
      encoding: "utf8",
      timeout: 5000,
    });
  const cases = [
    [undefined, /EGRESS_STATE_FILE is not set/],
    ["/nonexistent/state.json", /unreadable \(ENOENT\)/],
    [await stateFile(fixtureState((state) => { state.egressors.pi.key = EGRESSOR_KEYS.main; })), /egressor main and egressor pi hold the same value/],
    [await stateFile(fixtureState((state) => { state.credentials.codex.expires = "soon"; })), /credentials\.codex\.expires: must be a number/],
    [await stateFile(fixtureState((state) => { delete state.googleClient; })), /credentials\.google-work\.issuer: issuer google is not configured/],
    [await stateFile(fixtureState((state) => { state.googleClient.clientSecret = ""; })), /googleClient\.clientSecret: must be a non-empty string/],
    [await stateFile(fixtureState((state) => { state.grants.pi.openrouter.upstreams.openrouter = ["admin"]; })), /grants\.pi\.openrouter\.upstreams\.openrouter: unknown permission "admin"/],
    [await stateFile(fixtureState((state) => { state.extra = 1; })), /state\.extra: unknown field/],
  ];
  for (const [file, cause] of cases) {
    const result = start(file);
    assert.equal(result.status, 1, `${file}: ${result.stderr}`);
    assert.match(result.stderr, cause);
    for (const secret of [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS), METRICS_KEY]) {
      assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
    }
  }
  const garbled = await stateFile();
  await writeFile(garbled, "{ not json");
  assert.match(start(garbled).stderr, /is not JSON/);
});

test("openState rejects key clashes and malformed keys without disclosing values", async (t) => {
  const dir = await tempDir(t, "egress-validate-");
  const secrets = [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS), METRICS_KEY];
  const cases = [
    [(s) => { s.metricsKey = EGRESSOR_KEYS.steve; }, /the metrics key and egressor steve hold the same value$/],
    [(s) => { s.credentials["openrouter-steve"].key = KEYS["openrouter-main"]; }, /credential openrouter-steve and credential openrouter-main hold the same value$/],
    [(s) => { s.credentials["opencode-pi"].key = KEYS["openrouter-unlimiter"]; }, /credential openrouter-unlimiter and credential opencode-pi hold the same value$/],
    [(s) => { s.egressors.main.key = "short"; }, /egressors\.main\.key: must be 16 or more/],
    [(s) => { s.egressors.steve.key = "steve+key+value!!!!"; }, /egressors\.steve\.key/],
    [(s) => { s.credentials["openrouter-main"].key = ""; }, /credentials\.openrouter-main\.key/],
    [(s) => { s.credentials["openrouter-main"].key = "has space"; }, /credentials\.openrouter-main\.key/],
    [(s) => { s.metricsKey = ""; }, /metricsKey: /],
  ];
  for (const [index, [edit, pattern]] of cases.entries()) {
    const file = join(dir, `bad-${index}.json`);
    await writeFile(file, JSON.stringify(fixtureState(edit)), { mode: 0o600 });
    await assert.rejects(() => openState(file), (err) => {
      assert.match(err.message, pattern);
      for (const secret of secrets) assert.equal(err.message.includes(secret), false);
      return true;
    });
  }
});

test("optional metricsKey and dotted credential keys load through openState and serve over HTTP", async (t) => {
  const dir = await tempDir(t, "egress-open-");

  const noMetricsFile = join(dir, "no-metrics.json");
  await writeFile(noMetricsFile, JSON.stringify(fixtureState((s) => { delete s.metricsKey; })), { mode: 0o600 });
  const noMetrics = await startRouter(t, {
    store: await openState(noMetricsFile),
    upstream: (url) => (url === "https://openrouter.ai/api/v1/models" ? undefined : new Response("Not Found", { status: 404 })),
  });
  assert.equal("metricsKey" in noMetrics.store.get(), false);
  assert.equal((await httpReq(noMetrics.port, "/metrics", { headers: { authorization: `Bearer ${METRICS_KEY}` } })).status, 407);
  assert.equal((await noMetrics.call("main", "GET", "/openrouter/api/v1/models")).status, 200);

  const dottedFile = join(dir, "dotted.json");
  await writeFile(dottedFile, JSON.stringify(fixtureState((s) => {
    s.credentials["openrouter-main"].key = "sk-or-v1.main.key";
    s.credentials["openrouter-steve"].key = "sk-or-v1.steve.key.xxxx";
  })), { mode: 0o600 });
  const dotted = await startRouter(t, {
    store: await openState(dottedFile),
    upstream: (url) => (url === "https://openrouter.ai/api/v1/models" ? undefined : new Response("Not Found", { status: 404 })),
  });
  assert.equal((await dotted.call("main", "GET", "/openrouter/api/v1/models")).status, 200);
  assert.equal(dotted.seen[0].headers.authorization, "Bearer sk-or-v1.main.key");
  assert.equal((await dotted.call("steve", "GET", "/openrouter/api/v1/models")).status, 200);
  assert.equal(dotted.seen[1].headers.authorization, "Bearer sk-or-v1.steve.key.xxxx");
});
