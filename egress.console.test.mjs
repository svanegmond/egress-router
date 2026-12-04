import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listen } from "./server.mjs";
import { openState } from "./state.mjs";
import { createUsage, openUsage } from "./usage.mjs";
import { PASSWORD, start } from "./test/support/egress-console.mjs";
import { KEYS, METRICS_KEY, EGRESSOR_KEYS, fixtureState, fixtureStore, login } from "./test/support/egress-state.mjs";

const FRESH = (state) => {
  state.egressors = {};
  state.credentials = {};
  state.grants = {};
  delete state.metricsKey;
};

/** fetch() throws on a 407 with Proxy-Authenticate, so the 407 cases read the status over node:http. `path` is sent exactly as given. */
function status(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
}

const everyValue = (state, extra = []) => [
  ...(state.googleClient ? Object.values(state.googleClient) : []),
  ...Object.values(state.egressors).map((e) => e.key),
  ...Object.values(state.credentials).flatMap((c) => (c.kind === "key" ? [c.key] : [c.access, c.refresh])),
  ...(state.metricsKey ? [state.metricsKey] : []),
  ...extra,
];

test("GET / redirects to the console", async () => {
  const router = await start();
  try {
    const res = await router.raw("/", { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/console/");
  } finally {
    await router.server.close();
  }
});

test("first run shows only set password, sets it once, and a short or second password is refused", async () => {
  const router = await start();
  try {
    for (const path of ["/console/", "/console/credentials.html", "/console/settings.html"]) {
      const res = await router.raw(path);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /data-mode="set"/);
    }
    assert.equal((await router.raw("/console/snapshot.js")).status, 401);
    assert.equal((await (await router.op({ op: "password", password: "short" })).json()).error, "password must be at least 12 characters");
    const cookie = await router.signIn();
    assert.match(cookie, /^egress_console=[0-9a-f]{64}$/);
    const file = join(router.dir, "console-password");
    assert.match(await readFile(file, "utf8"), /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const second = await router.op({ op: "password", password: "another-password-2" });
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /already set/);
    assert.equal((await router.act(cookie, { op: "login", password: "another-password-2" })).status, 401, "the first password still holds");
  } finally {
    await router.server.close();
  }
});

test("login sets a long-lived cookie, a wrong password answers 401, and deleting the password file signs everyone out", async () => {
  const router = await start();
  try {
    const first = await router.signIn();
    const wrong = await router.op({ op: "login", password: "not-the-password" });
    assert.equal(wrong.status, 401);
    assert.deepEqual(await wrong.json(), { error: "wrong password" });
    const right = await router.op({ op: "login", password: PASSWORD });
    assert.equal(right.status, 200);
    const header = right.headers.get("set-cookie");
    assert.match(header, /^egress_console=[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=\/console; Max-Age=315360000$/);
    const cookie = header.split(";")[0];
    assert.equal(cookie, first, "the cookie is a function of the password file");

    const signedOut = await (await router.raw("/console/")).text();
    assert.match(signedOut, /data-mode="login"/);
    assert.ok(signedOut.includes("console-password"), "the reset instructions name the password file");
    const page = await (await router.raw("/console/", { headers: { cookie } })).text();
    assert.match(page, /mountChrome\("access"/);

    await writeFile(join(router.dir, "console-password"), "scrypt$00$00");
    assert.equal((await router.raw("/console/snapshot.js", { headers: { cookie } })).status, 401, "a cookie from an earlier file stops working at once");
    assert.match(await (await router.raw("/console/", { headers: { cookie } })).text(), /data-mode="login"/);
  } finally {
    await router.server.close();
  }
});

test("a POST needs the header, JSON and the cookie, an oversized body answers 413, and an egressor key never opens the console", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const withoutHeader = await fetch(`${router.base}/console/api`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ op: "grants" }) });
    assert.equal(withoutHeader.status, 403);
    const notJson = await router.op({ op: "grants" }, { cookie, headers: { "content-type": "text/plain" } });
    assert.equal(notJson.status, 415);
    const noCookie = await router.op({ op: "egressor-create", id: "nobody" });
    assert.equal(noCookie.status, 401);
    assert.equal(router.store.get().egressors.nobody, undefined);
    const big = await fetch(`${router.base}/console/api`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-egress-console": "1", cookie },
      body: JSON.stringify({ op: "import", pad: "x".repeat(2_000_000) }),
    });
    assert.equal(big.status, 413);
    assert.equal((await router.op({ op: "nope" }, { cookie })).status, 400);
    assert.equal((await router.op({ op: "constructor" }, { cookie })).status, 400, "ops are looked up by own key");

    const bearer = await router.raw("/console/", { headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` } });
    assert.match(await bearer.text(), /data-mode="login"/);
    assert.equal((await router.raw("/console/snapshot.js", { headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` } })).status, 401);
    assert.equal((await router.op({ op: "egressor-create", id: "viabearer" }, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` } })).status, 401);
  } finally {
    await router.server.close();
  }
});

test("console URLs never answer 407, are not counted as requests, and serve only the files in egress/console with safe headers", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const counted = async () => (await (await router.raw("/metrics", { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text()).match(/^egress_requests_total\{.*$/gm) ?? [];
    const before = await counted();
    for (const path of ["/console", "/console/", "/console/console.css", "/console/console.js", "/console/access.html", "/console/nothing"]) await router.raw(path, { headers: { cookie } });
    await router.raw("/console/", {});
    assert.deepEqual(await counted(), before);
    assert.equal(await status(router.base, "/console/", {}), 200);
    assert.equal(await status(router.base, "/console/nothing", {}), 404);

    const css = await router.raw("/console/console.css");
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
    const page = await router.raw("/console/access.html", { headers: { cookie } });
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    for (const res of [css, page]) {
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
    }
    const names = await readdir(new URL("./console/", import.meta.url));
    for (const name of names.filter((n) => n !== "login.html")) assert.equal((await router.raw(`/console/${name}`, { headers: { cookie } })).status, 200, name);
    assert.equal((await router.raw("/console/login.html", { headers: { cookie } })).status, 404);
    for (const path of ["/console/%2e%2e/server.mjs", "/console/..%2fstate.json", "/console//etc/passwd", "/console/grants/x.json", "/console/console-password"]) {
      assert.equal(await status(router.base, path, { cookie }), 404, path);
    }
    assert.equal((await router.raw("/console/api", { headers: { cookie } })).status, 404, "api is POST only");
    assert.equal((await router.raw("/console/access.html", { method: "PUT", headers: { cookie } })).status, 405);
    const snap = await router.raw("/console/snapshot.js", { headers: { cookie } });
    assert.equal(snap.headers.get("cache-control"), "no-store");
    assert.equal(snap.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.match(await snap.text(), /^window\.SNAPSHOT=\{.*\};\n$/s);
  } finally {
    await router.server.close();
  }
});

test("the snapshot holds no secret, key, token or password value, and carries status, versions and fresh", async () => {
  const router = await start({ edit: (state) => { delete state.credentials["opencode-pi"]; } });
  try {
    const cookie = await router.signIn();
    const created = await router.act(cookie, { op: "egressor-create", id: "scan" });
    const keyed = await router.act(cookie, { op: "credential-create", name: "openrouter-scan", issuer: "openrouter", key: "sk-or-v1-scan-test-key" });
    assert.equal(keyed.status, 200);
    const res = await router.raw("/console/snapshot.js", { headers: { cookie } });
    const text = await res.text();
    for (const value of everyValue(router.store.get(), [PASSWORD, created.body.key])) assert.equal(text.includes(value), false);
    const view = await router.snapshot(cookie);
    assert.equal(view.fresh, false);
    assert.deepEqual(view.versions, []);
    const status = Object.fromEntries(view.credentials.map((c) => [c.name, c.status]));
    assert.equal(status["openrouter-pi"], "present");
    assert.equal(status["opencode-pi"], "missing", "a credential a grant names and the state lacks");
    assert.deepEqual(view.credentials.find((c) => c.name === "opencode-pi"), { name: "opencode-pi", kind: null, issuer: "opencode", status: "missing" });
  } finally {
    await router.server.close();
  }
});

test("the snapshot describes what each permission allows, in declared order", async () => {
  const router = await start();
  try {
    const view = await router.snapshot(await router.signIn());
    const of = (id) => view.upstreams.find((u) => u.id === id).permissions;
    assert.deepEqual(Object.keys(of("google-gmail")), ["read", "label", "drafts", "send"]);
    assert.deepEqual(of("google-gmail").send, ["POST gmail/v1/users/me/messages/send"]);
    assert.deepEqual(of("google-drive").share, [
      "GET drive/v3/files/{id}/permissions",
      "POST drive/v3/files/{id}/permissions?sendNotificationEmail=false",
      "DELETE drive/v3/files/{id}/permissions/{id}",
    ]);
    assert.deepEqual(of("openrouter").use, ["ANY api/v1/…"]);
  } finally {
    await router.server.close();
  }
});

test("headroom a reply reported survives a save and a restart into the snapshot and /metrics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-headroom-"));
  const file = join(dir, "usage.json");
  const serve = async (usage, fetchImpl) => {
    const { store } = await fixtureStore();
    return listen(store, { usage, port: 0, host: "127.0.0.1", log: () => {}, fetch: fetchImpl });
  };
  try {
    const first = await openUsage(file, { warn: () => {} });
    const upstream = await serve(first, async () => new Response("{}", { status: 429, headers: { "x-codex-primary-used-percent": "42.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1798525728", "x-codex-secondary-used-percent": "10", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": "1798525728" } }));
    try {
      await fetch(`http://127.0.0.1:${upstream.port}/openai-codex/codex/responses`, { method: "POST", headers: { authorization: `Bearer ${EGRESSOR_KEYS.main}` }, body: "{}" });
    } finally {
      await upstream.close();
    }
    assert.equal(await first.save(), true);

    const server = await serve(await openUsage(file), async () => new Response("{}"));
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const login = await fetch(`${base}/console/api`, { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1" }, body: JSON.stringify({ op: "password", password: PASSWORD }) });
      const cookie = login.headers.get("set-cookie").split(";")[0];
      const page = await (await fetch(`${base}/console/snapshot.js`, { headers: { cookie } })).text();
      const view = JSON.parse(page.replace(/^window\.SNAPSHOT=/, "").replace(/;\s*$/, ""));
      const { seen } = view.credentials.find((c) => c.name === "codex");
      assert.deepEqual(seen.windows, { "5h": { used: 42.5, seconds: 18_000, resetsAt: "2026-12-29T06:28:48.000Z" }, "7d": { used: 10, seconds: 604_800, resetsAt: "2026-12-29T06:28:48.000Z" } });
      assert.equal(seen.status, 429);
      assert.ok(!Number.isNaN(Date.parse(seen.at)));
      const metrics = await (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text();
      assert.match(metrics, /^egress_credential_headroom\{credential="codex",window="5h"\} 42.5$/m);
    } finally {
      await server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deleting a credential clears its headroom from the snapshot and /metrics", async () => {
  const usage = createUsage();
  usage.reply("codex", 200, { "5h": { used: 42.5, seconds: 18_000 } });
  const router = await start({ usage });
  try {
    const cookie = await router.signIn();
    const metrics = async () => (await fetch(`${router.base}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text();
    assert.deepEqual((await router.snapshot(cookie)).credentials.find((c) => c.name === "codex").seen.windows, { "5h": { used: 42.5, seconds: 18_000 } });
    assert.match(await metrics(), /^egress_credential_headroom\{credential="codex",window="5h"\} 42.5$/m);
    assert.equal((await router.act(cookie, { op: "credential-delete", name: "codex" })).status, 200);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "codex").seen, undefined);
    assert.equal((await metrics()).includes("egress_credential_headroom{"), false);
  } finally {
    await router.server.close();
  }
});

test("a grants change saves, survives a restart, keeps the last 10 versions and restores one; a stale before is refused", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const original = (await router.snapshot(cookie)).grants;
    const section = () => structuredClone(original);
    const before = router.store.get().grants;
    const edited = structuredClone(before);
    edited.steve.openai = { credential: "codex", upstreams: { "openai-codex": ["use"] } };
    const saved = await router.act(cookie, { op: "grants", grants: edited, before: section() });
    assert.deepEqual([saved.status, saved.body], [200, { ok: true }]);
    assert.equal((await router.egress(EGRESSOR_KEYS.steve, "/routes").then((r) => r.json())).routes.some((r) => r.id === "openai-codex"), true);
    const reopened = await openState(router.file);
    assert.deepEqual(reopened.get().grants, edited, "the file holds the change");

    const versions = (await router.snapshot(cookie)).versions.map((version) => version.file);
    assert.equal(versions.length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(router.dir, "grants", versions[0]), "utf8")), before, "a version is the grants it replaced");
    assert.deepEqual((await router.snapshot(cookie)).versions[0].grants, before, "the snapshot carries each version's grants");

    const stale = await router.act(cookie, { op: "grants", grants: before, before: section() });
    assert.deepEqual([stale.status, stale.body.error], [400, "changed since loaded; Refresh"]);
    const invalid = await router.act(cookie, { op: "grants", grants: { ...edited, steve: { openrouter: { credential: "openrouter-steve", upstreams: { openrouter: ["nope"] } } } }, before: edited });
    assert.match(invalid.body.error, /unknown permission "nope"/);
    assert.equal((await router.snapshot(cookie)).versions.length, 1, "a refused change writes no version");

    let current = edited;
    for (let i = 0; i < 11; i++) {
      const next = structuredClone(current);
      next.pi.openrouter = { credential: i % 2 ? "openrouter-pi" : "openrouter-main", upstreams: { openrouter: ["use"] } };
      assert.equal((await router.act(cookie, { op: "grants", grants: next, before: current })).status, 200);
      current = next;
    }
    const kept = (await router.snapshot(cookie)).versions.map((version) => version.file);
    assert.equal(kept.length, 10);
    assert.deepEqual([...kept].sort().reverse(), kept, "newest first");

    const restored = await router.act(cookie, { op: "restore", version: kept[0] });
    assert.equal(restored.status, 200);
    const target = JSON.parse(await readFile(join(router.dir, "grants", kept[0]), "utf8"));
    assert.deepEqual(router.store.get().grants, target);
    assert.equal((await router.snapshot(cookie)).versions.length, 10, "the restore wrote a version of what it replaced");
    assert.equal((await router.act(cookie, { op: "restore", version: "../state.json" })).status, 400);
  } finally {
    await router.server.close();
  }
});

test("an egressor is created with a key shown once, works, and stops working when deleted along with its grants", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const dup = await router.act(cookie, { op: "egressor-create", id: "pi" });
    assert.match(dup.body.error, /already exists/);
    const made = await router.act(cookie, { op: "egressor-create", id: "scratch" });
    assert.equal(made.status, 200);
    const { key } = made.body;
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual((await (await router.egress(key, "/routes")).json()).routes, []);
    assert.equal((await router.act(cookie, { op: "grants", grants: { ...router.store.get().grants, scratch: { openrouter: { credential: "openrouter-pi", upstreams: { openrouter: ["use"] } } } }, before: router.store.get().grants })).status, 200);
    assert.equal((await router.egress(key, "/openrouter/api/v1/models")).status, 200);
    assert.equal((await openState(router.file)).get().egressors.scratch.key, key, "saved in the state file");

    const gone = await router.act(cookie, { op: "egressor-delete", id: "scratch" });
    assert.equal(gone.status, 200);
    assert.equal(await status(router.base, "/routes", { authorization: `Bearer ${key}` }), 407);
    assert.equal(router.store.get().grants.scratch, undefined);
    assert.equal(everyValue(router.store.get()).includes(key), false);
    assert.match((await router.act(cookie, { op: "egressor-delete", id: "scratch" })).body.error, /does not exist/);
  } finally {
    await router.server.close();
  }
});

test("rotating an egressor's key shows the new key once, stops the old one at once and keeps its grants", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const grants = structuredClone(router.store.get().grants.pi);
    const rotated = await router.act(cookie, { op: "egressor-rotate-key", id: "pi" });
    assert.equal(rotated.status, 200);
    const { key } = rotated.body;
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await status(router.base, "/routes", { authorization: `Bearer ${EGRESSOR_KEYS.pi}` }), 407, "the old key stops working");
    assert.equal((await router.egress(key, "/openrouter/api/v1/models")).status, 200);
    assert.deepEqual(router.store.get().grants.pi, grants);
    assert.equal((await openState(router.file)).get().egressors.pi.key, key, "saved in the state file");
    assert.equal(JSON.stringify(await router.snapshot(cookie)).includes(key), false, "the snapshot never carries it");
    assert.match((await router.act(cookie, { op: "egressor-rotate-key", id: "nobody" })).body.error, /does not exist/);
  } finally {
    await router.server.close();
  }
});

test("deleting an egressor keeps a grant version, and restoring a version that names it succeeds without its grants", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const grants = router.store.get().grants;
    const edited = structuredClone(grants);
    edited.steve.openai = { credential: "codex", upstreams: { "openai-codex": ["use"] } };
    assert.equal((await router.act(cookie, { op: "grants", grants: edited, before: grants })).status, 200);
    assert.equal((await router.act(cookie, { op: "egressor-delete", id: "pi" })).status, 200);
    const versions = (await router.snapshot(cookie)).versions.map((version) => version.file);
    assert.equal(versions.length, 2, "the delete kept a version");
    assert.ok(JSON.parse(await readFile(join(router.dir, "grants", versions[0]), "utf8")).pi, "it holds the deleted egressor's grants");

    const restored = await router.act(cookie, { op: "restore", version: versions[0] });
    assert.deepEqual([restored.status, restored.body], [200, { ok: true }]);
    const now = router.store.get().grants;
    assert.equal(now.pi, undefined, "grants for the deleted egressor are not restored");
    assert.deepEqual(now.steve, edited.steve);
    assert.deepEqual((await openState(router.file)).get().grants, now);
  } finally {
    await router.server.close();
  }
});

test("replacing a key sends the new key upstream at once, clears the old last reply, and refuses OAuth logins", async () => {
  const sent = [];
  const router = await start({
    upstream: (url, init) => {
      sent.push(new Headers(init.headers).get("authorization"));
      return url.endsWith("/api/v1/key") ? new Response("{}", { status: 401 }) : undefined;
    },
  });
  try {
    const cookie = await router.signIn();
    assert.equal((await router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models")).status, 200);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-pi").seen.status, 200);

    const replaced = await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-or-v1-rotated-test-key" });
    assert.deepEqual([replaced.status, JSON.stringify(replaced.body).includes("rotated")], [200, false]);
    const row = (await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-pi");
    assert.deepEqual([row.kind, row.issuer, row.seen.status], ["key", "openrouter", 401], "the old key's 200 is gone; the check's reply is the record");
    assert.equal((await openState(router.file)).get().credentials["openrouter-pi"].key, "sk-or-v1-rotated-test-key");

    assert.equal((await router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models")).status, 200);
    assert.deepEqual(sent, [`Bearer ${KEYS["openrouter-pi"]}`, "Bearer sk-or-v1-rotated-test-key", "Bearer sk-or-v1-rotated-test-key"]);

    assert.match((await router.act(cookie, { op: "credential-replace", name: "codex", key: "sk-x" })).body.error, /not a key credential/);
    assert.match((await router.act(cookie, { op: "credential-replace", name: "nothing-here", key: "sk-x" })).body.error, /not a key credential/);
  } finally {
    await router.server.close();
  }
});

test("a reply to the old key that lands after a replace is not recorded; a key another credential holds is refused", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const router = await start({ upstream: (url) => (url.endsWith("/api/v1/key") ? new Response("{}", { status: 200 }) : held) });
  try {
    const cookie = await router.signIn();
    const inFlight = router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models");
    while (router.seen.length === 0) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: "sk-or-v1-rotated-test-key" })).status, 200);
    release(new Response("{}", { status: 401 }));
    assert.equal((await inFlight).status, 401);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "openrouter-pi").seen.status, 200, "the check's reply, not the old key's 401");

    const taken = await router.act(cookie, { op: "credential-replace", name: "openrouter-pi", key: KEYS["openrouter-main"] });
    assert.match(taken.body.error, /hold the same value/);
    assert.equal(JSON.stringify(taken.body).includes(KEYS["openrouter-main"]), false);
    assert.equal(router.store.get().credentials["openrouter-pi"].key, "sk-or-v1-rotated-test-key");
  } finally {
    release(new Response("{}"));
    await router.server.close();
  }
});

test("a key credential is created and deleted; deleting it makes its grants answer 503", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const same = await router.act(cookie, { op: "credential-create", name: "openrouter-extra", issuer: "openrouter", key: KEYS["openrouter-pi"] });
    assert.match(same.body.error, /hold the same value/);
    assert.equal(JSON.stringify(same.body).includes(KEYS["openrouter-pi"]), false);
    assert.match((await router.act(cookie, { op: "credential-create", name: "openrouter-pi", issuer: "openrouter", key: "sk-or-v1-other" })).body.error, /already exists/);
    assert.match((await router.act(cookie, { op: "credential-create", name: "x", issuer: "nowhere", key: "sk-or-v1-other" })).body.error, /issuer/);
    const oauth = await router.act(cookie, { op: "credential-create", name: "openai-key", issuer: "openai", key: "sk-openai-test-key" });
    assert.deepEqual([oauth.status, oauth.body.error], [400, "issuer openai is an OAuth login, not a key"]);
    assert.equal(router.store.get().credentials["openai-key"], undefined);
    assert.deepEqual((await router.snapshot(cookie)).keyIssuers, ["openrouter", "opencode"]);
    assert.equal((await router.act(cookie, { op: "credential-create", name: "openrouter-extra", issuer: "openrouter", key: "sk-or-v1-extra-test-key" })).status, 200);
    assert.equal((await openState(router.file)).get().credentials["openrouter-extra"].key, "sk-or-v1-extra-test-key");

    assert.equal((await router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models")).status, 200);
    assert.equal((await router.act(cookie, { op: "credential-delete", name: "openrouter-pi" })).status, 200);
    assert.equal((await router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models")).status, 503);
    assert.equal((await router.egress(EGRESSOR_KEYS.main, "/openrouter/api/v1/models")).status, 200, "other grants are unaffected");
    const view = await router.snapshot(cookie);
    assert.equal(view.credentials.find((c) => c.name === "openrouter-pi").status, "missing");
    assert.match((await router.act(cookie, { op: "credential-delete", name: "openrouter-pi" })).body.error, /does not exist/);
  } finally {
    await router.server.close();
  }
});

test("a failing refresh shows as failing, and deleting the credential clears that name's failure cache and status", async () => {
  const router = await start({
    edit: (state) => { state.credentials.claude = login("anthropic", { access: "stale", refresh: "r0", expires: 0 }); },
    upstream: async (url) => (url.includes("/oauth/token") ? new Response("{}", { status: 400 }) : undefined),
  });
  try {
    const cookie = await router.signIn();
    assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 503);
    const failing = (await router.snapshot(cookie)).credentials.find((c) => c.name === "claude");
    assert.equal(failing.status, "failing");
    assert.equal((await router.act(cookie, { op: "credential-delete", name: "claude" })).status, 200);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "claude").status, "missing", "named by a grant, no longer in the state, no failure remembered");
    await router.store.update((state) => ({ ...state, credentials: { ...state.credentials, claude: login("anthropic", { access: "stale", refresh: "r0", expires: 0 }) } }));
    const attempts = router.seen.length;
    assert.equal((await router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models")).status, 503, "the refresh is refused again, not replayed from the old cache");
    assert.ok(router.seen.length > attempts, "it reached the token endpoint instead of replaying a cached failure");
  } finally {
    await router.server.close();
  }
});

test("a refresh that finishes after its credential was deleted does not bring the credential back", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const reached = new Promise((resolve) => { started = resolve; });
  const router = await start({
    edit: (state) => { state.credentials.claude = login("anthropic", { access: "stale", refresh: "r0", expires: 0 }); },
    upstream: async (url) => {
      if (!url.includes("/oauth/token")) return undefined;
      started();
      await gate;
      return new Response(JSON.stringify({ access_token: "fresh", refresh_token: "r1", expires_in: 3600 }), { status: 200 });
    },
  });
  try {
    const cookie = await router.signIn();
    const pending = router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models");
    await reached;
    assert.equal((await router.act(cookie, { op: "credential-delete", name: "claude" })).status, 200);
    release();
    assert.equal((await pending).status, 503);
    assert.equal(router.store.get().credentials.claude, undefined);
    assert.equal((await openState(router.file)).get().credentials.claude, undefined);
    assert.equal((await router.snapshot(cookie)).credentials.find((c) => c.name === "claude").status, "missing");
  } finally {
    await router.server.close();
  }
});

test("a refresh rotation that lands while the console saves is kept", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const reached = new Promise((resolve) => { started = resolve; });
  const router = await start({
    edit: (state) => { state.credentials.claude = login("anthropic", { access: "stale", refresh: "r0", expires: 0 }); },
    upstream: async (url) => {
      if (!url.includes("/oauth/token")) return undefined;
      started();
      await gate;
      return new Response(JSON.stringify({ access_token: "fresh", refresh_token: "r1", expires_in: 3600 }), { status: 200 });
    },
  });
  try {
    const cookie = await router.signIn();
    const pending = router.egress(EGRESSOR_KEYS.main, "/anthropic/v1/models");
    await reached;
    assert.equal((await router.act(cookie, { op: "egressor-create", id: "meanwhile" })).status, 200);
    release();
    assert.equal((await pending).status, 200);
    const saved = (await openState(router.file)).get();
    assert.equal(saved.credentials.claude.refresh, "r1", "the rotation landed on the latest state");
    assert.ok(saved.egressors.meanwhile, "and the console's change was kept");
  } finally {
    await router.server.close();
  }
});

test("export needs the password and logs one line with no values; the file never carries the password hash", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const wrong = await router.act(cookie, { op: "export", password: "not-the-password" });
    assert.deepEqual([wrong.status, wrong.body], [401, { error: "wrong password" }]);
    const res = await router.op({ op: "export", password: PASSWORD }, { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="egress-state.json"');
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), router.store.get());
    assert.equal(text.includes("scrypt$"), false);
    const lines = router.logs.filter((l) => l.includes("console-export"));
    assert.equal(lines.length, 1);
    for (const value of everyValue(router.store.get(), [PASSWORD])) assert.equal(router.logs.join("\n").includes(value), false);
    assert.equal((await router.op({ op: "export", password: PASSWORD })).status, 401, "signed out");
  } finally {
    await router.server.close();
  }
});

test("import refuses a router that has egressors or credentials, and onto a fresh one replaces the state and leaves the password and versions alone", async () => {
  const donor = fixtureState();
  const router = await start({ edit: FRESH });
  try {
    const cookie = await router.signIn();
    assert.equal((await router.snapshot(cookie)).fresh, true);
    const passwordFile = join(router.dir, "console-password");
    const hash = await readFile(passwordFile, "utf8");

    assert.match((await router.act(cookie, { op: "import", state: { egressors: { x: { key: "short" } }, credentials: {}, grants: {} } })).body.error, /egressors\.x\.key/);
    const imported = await router.act(cookie, { op: "import", state: donor });
    assert.deepEqual([imported.status, imported.body], [200, { ok: true }]);
    assert.equal(await readFile(passwordFile, "utf8"), hash);
    assert.deepEqual(await readdir(router.dir).then((names) => names.filter((n) => n === "grants")), [], "no grant version was written");
    assert.deepEqual((await openState(router.file)).get(), router.store.get(), "the file holds it");
    assert.equal((await router.snapshot(cookie)).fresh, false);
    assert.equal((await router.egress(EGRESSOR_KEYS.pi, "/openrouter/api/v1/models")).status, 200);

    const again = await router.act(cookie, { op: "import", state: donor });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /not fresh/);
  } finally {
    await router.server.close();
  }
});

test("a fresh router with no metrics token answers 407 on /metrics, including to Bearer undefined", async () => {
  const router = await start({ edit: FRESH });
  try {
    for (const headers of [{}, { authorization: "Bearer undefined" }, { authorization: "Bearer " }, { authorization: `Bearer ${METRICS_KEY}` }]) {
      assert.equal(await status(router.base, "/metrics", headers), 407, JSON.stringify(headers));
    }
  } finally {
    await router.server.close();
  }
});

test("the snapshot reports only whether a Google OAuth client is configured", async () => {
  const router = await start({ edit: (state) => { delete state.googleClient; delete state.credentials["google-work"]; } });
  try {
    const cookie = await router.signIn();
    const missing = await router.snapshot(cookie);
    assert.equal(missing.googleClientConfigured, false);
    const snapText = await (await router.raw("/console/snapshot.js", { headers: { cookie } })).text();
    assert.equal(snapText.includes("client-id"), false);
    assert.equal(snapText.includes("client-secret"), false);
    const saved = await router.act(cookie, { op: "google-client-set", clientId: "my-client-id", clientSecret: "my-client-secret" });
    assert.deepEqual([saved.status, saved.body], [200, { ok: true }]);
    assert.deepEqual(router.store.get().googleClient, { clientId: "my-client-id", clientSecret: "my-client-secret" });
    const configured = await router.snapshot(cookie);
    assert.equal(configured.googleClientConfigured, true);
    const configuredText = await (await router.raw("/console/snapshot.js", { headers: { cookie } })).text();
    const visible = `${JSON.stringify(saved.body)}\n${configuredText}\n${router.logs.join("\n")}`;
    for (const value of ["my-client-id", "my-client-secret"]) assert.equal(visible.includes(value), false);
    assert.match((await router.act(cookie, { op: "google-client-set", clientId: "", clientSecret: "x" })).body.error, /clientId/);
  } finally {
    await router.server.close();
  }
});

test("google-client-set refuses a new client id while a Google login exists", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    const refused = await router.act(cookie, { op: "google-client-set", clientId: "other-client", clientSecret: "other-secret-value" });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /remove Google logins before changing the OAuth client/);
    assert.equal(router.store.get().googleClient.clientId, "client-id");
    const rotated = await router.act(cookie, { op: "google-client-set", clientId: "client-id", clientSecret: "rotated-secret-value" });
    assert.equal(rotated.status, 200);
    assert.equal(router.store.get().googleClient.clientSecret, "rotated-secret-value");
  } finally {
    await router.server.close();
  }
});

test("a fresh router can set the Google client then start Google login; without it login-start refuses", async () => {
  const router = await start({
    edit: (state) => { delete state.googleClient; state.credentials = {}; },
    options: { publicOrigin: "https://egress.example.com" },
  });
  try {
    const cookie = await router.signIn();
    const refused = await router.act(cookie, { op: "login-start", name: "google-new", issuer: "google" });
    assert.deepEqual([refused.status, refused.body.error], [400, "Configure the Google OAuth client first"]);
    assert.equal((await router.act(cookie, { op: "google-client-set", clientId: "client-id", clientSecret: "client-secret-value" })).status, 200);
    const started = await router.act(cookie, { op: "login-start", name: "google-new", issuer: "google" });
    assert.equal(started.status, 200);
    assert.equal(new URL(started.body.url).searchParams.get("client_id"), "client-id");
    assert.doesNotMatch(`${JSON.stringify(started.body)}\n${router.logs.join("\n")}`, /client-secret-value/);
  } finally {
    await router.server.close();
  }
});

test("a failed save answers not saved with the error code, and the change is live until restart", async () => {
  const router = await start();
  try {
    const cookie = await router.signIn();
    // A directory where state.json was makes the save's rename fail.
    await rm(router.file);
    await mkdir(router.file);
    const res = await router.act(cookie, { op: "egressor-create", id: "unsaved" });
    assert.equal(res.status, 500);
    assert.match(res.body.error, /^not saved \([A-Z]+\); live until restart$/);
    assert.ok(router.store.get().egressors.unsaved);
  } finally {
    await router.server.close();
  }
});
