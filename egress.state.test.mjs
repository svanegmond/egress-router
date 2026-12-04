import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { openState } from "./state.mjs";
import { KEYS, METRICS_KEY, EGRESSOR_KEYS, fixtureState, fixtureStore, login, stateFile } from "./test/support/egress-state.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));

const ok = () => new Response("{}", { status: 200 });
const get = (server, egressor, path) => fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS[egressor]}` } });
const metrics = async (server) =>
  (await fetch(`http://127.0.0.1:${server.port}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text();
const serve = (store, fetchImpl = ok) => listen(store, { usage: createUsage(), port: 0, host: "127.0.0.1", log: () => {}, fetch: fetchImpl });

test("a grant naming a credential the state lacks answers 503 and raises the gauge, while every other grant works", async () => {
  const { store } = await fixtureStore((state) => { delete state.credentials["opencode-pi"]; });
  const seen = [];
  const server = await serve(store, async (url, init) => {
    seen.push({ url: String(url), authorization: init.headers.authorization });
    return ok();
  });
  try {
    assert.equal((await get(server, "pi", "/opencode-go/zen/go/v1/models")).status, 503);
    assert.equal(seen.length, 0, "the degraded grant reached no upstream");
    const openrouter = await get(server, "pi", "/openrouter/api/v1/models");
    assert.equal(openrouter.status, 200);
    assert.equal(seen[0].authorization, `Bearer ${KEYS["openrouter-pi"]}`);
    assert.equal((await get(server, "main", "/openrouter/api/v1/models")).status, 200);

    const body = await metrics(server);
    assert.match(body, /^egress_credential_missing\{credential="opencode-pi"\} 1$/m);
    assert.equal(body.match(/^egress_credential_missing\{/gm).length, 1);
    assert.match(body, /^egress_requests_total\{egressor="pi",upstream="opencode-go",outcome="no-credential",status="503"\} 1$/m);

    const routes = await (await get(server, "pi", "/routes")).json();
    assert.ok(routes.routes.some((route) => route.id === "opencode-go"), "the grant is still listed");
  } finally {
    await server.close();
  }
});

test("no gauge series while every granted credential is held", async () => {
  const { store } = await fixtureStore();
  const server = await serve(store);
  try {
    assert.equal((await metrics(server)).includes("egress_credential_missing{"), false);
  } finally {
    await server.close();
  }
});

test("a refresh rotation lands in state.json and a restarted router serves it without refreshing again", async () => {
  const { store, file } = await fixtureStore((state) => { state.credentials.claude = login("anthropic", { access: "stale", refresh: "r0", expires: 0 }); });
  let refreshes = 0;
  const sent = [];
  const upstream = async (url, init) => {
    if (String(url).includes("platform.claude.com")) {
      refreshes += 1;
      assert.equal(JSON.parse(init.body).refresh_token, "r0", "only the first start refreshes");
      return Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 3600 });
    }
    sent.push(init.headers.authorization);
    return ok();
  };
  let server = await serve(store, upstream);
  try {
    assert.equal((await get(server, "main", "/anthropic/v1/messages")).status, 200);
  } finally {
    await server.close();
  }
  assert.equal(JSON.parse(await readFile(file, "utf8")).credentials.claude.refresh, "r1");
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  server = await serve(await openState(file), upstream);
  try {
    assert.equal((await get(server, "main", "/anthropic/v1/messages")).status, 200);
  } finally {
    await server.close();
  }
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
    [await stateFile(fixtureState((state) => { state.issuers = { google: { clientId: "issuer-id", clientSecret: "issuer-secret" } }; })), /state\.issuers: unknown field/],
    [await stateFile(fixtureState((state) => { state.credentials["google-work"].clientId = "legacy-id"; })), /credentials\.google-work\.clientId: unknown field/],
  ];
  for (const [file, cause] of cases) {
    const result = start(file);
    assert.equal(result.status, 1, `${file}: ${result.stderr}`);
    assert.match(result.stderr, cause);
    for (const secret of [...Object.values(EGRESSOR_KEYS), ...Object.values(KEYS), METRICS_KEY]) assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
  }
  const garbled = await stateFile();
  await writeFile(garbled, "{ not json");
  assert.match(start(garbled).stderr, /is not JSON/);
});
