import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTcp } from "node:net";
import { Readable } from "node:stream";
import test from "node:test";
import { authenticate } from "./auth.mjs";
import { forward } from "./forward.mjs";
import { authorize, target } from "./request.mjs";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { validate } from "./state.mjs";
import { upstreamById } from "./upstreams.mjs";
import { EGRESSOR_KEYS, KEYS, METRICS_KEY, fixtureState, fixtureStore } from "./test/support/egress-state.mjs";

const { main: MAIN_EGRESSOR_KEY, steve: STEVE_EGRESSOR_KEY, unlimiter: UNLIMITER_EGRESSOR_KEY } = EGRESSOR_KEYS;
const {
  "openrouter-main": MAIN_KEY,
  "openrouter-steve": STEVE_KEY,
  "openrouter-unlimiter": UNLIMITER_KEY,
  "openrouter-pi": PI_KEY,
  "openrouter-laneway": LANEWAY_KEY,
  "opencode-pi": OPENCODE_GO_KEY,
} = KEYS;
const WRONG_EGRESSOR_KEY = "wrongegressorkeyxx";

/** The key the router sends for an egressor's grant on an upstream. */
const keyFor = (state, egressor, upstream) => state.credentials[state.grants[egressor][upstream].credential].key;

const loaded = (edit) => validate(fixtureState(edit));

async function readFetchBody(body) {
  if (!body) return "";
  const reader = body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

test("the state is valid only when egressor keys, the metrics key and credential keys all differ, and names the holders, not the values", () => {
  const state = loaded();
  assert.deepEqual(Object.keys(state.egressors), ["steve", "unlimiter", "main", "pi", "laneway"]);

  const refused = (edit, message) => assert.throws(() => loaded(edit), (err) => {
    assert.match(err.message, message);
    for (const value of [MAIN_EGRESSOR_KEY, STEVE_EGRESSOR_KEY, MAIN_KEY, STEVE_KEY, UNLIMITER_KEY]) assert.equal(err.message.includes(value), false);
    return true;
  });
  refused((s) => { s.egressors.steve.key = MAIN_EGRESSOR_KEY; }, /^egressor steve and egressor main hold the same value$/);
  refused((s) => { s.metricsKey = STEVE_EGRESSOR_KEY; }, /^the metrics key and egressor steve hold the same value$/);
  refused((s) => { s.credentials["openrouter-steve"].key = MAIN_KEY; }, /^credential openrouter-steve and credential openrouter-main hold the same value$/);
  refused((s) => { s.credentials["opencode-pi"].key = UNLIMITER_KEY; }, /^credential openrouter-unlimiter and credential opencode-pi hold the same value$/);
  refused((s) => { s.egressors.main.key = "short"; }, /egressors\.main\.key: must be 16 or more/);
  refused((s) => { s.egressors.steve.key = "steve+key+value!!!!"; }, /egressors\.steve\.key/);
  refused((s) => { s.credentials["openrouter-main"].key = ""; }, /credentials\.openrouter-main\.key/);
  refused((s) => { s.credentials["openrouter-main"].key = "has space"; }, /credentials\.openrouter-main\.key/);
  refused((s) => { s.metricsKey = ""; }, /^metricsKey: /);
  assert.equal("metricsKey" in loaded((s) => { delete s.metricsKey; }), false, "a fresh router has no metrics key");

  const dotted = loaded((s) => {
    s.credentials["openrouter-main"].key = "sk-or-v1.main.key";
    s.credentials["openrouter-steve"].key = "sk-or-v1.steve.key.xxxx";
  });
  assert.equal(keyFor(dotted, "main", "openrouter"), "sk-or-v1.main.key");
});

test("a state still using the old field names is refused, naming the field", () => {
  const refused = (edit, message) => assert.throws(() => loaded(edit), message);
  refused((s) => { s.egressors.main = { secret: EGRESSOR_KEYS.main }; }, /egressors\.main\.secret/);
  refused((s) => { s.metricsToken = METRICS_KEY; }, /state\.metricsToken/);
});

test("policy: what each egressor can reach", async () => {
  const { server, base } = await start();
  try {
    const status = async (egressor, path) => (await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS[egressor]}` } })).status;
    assert.equal(await status("laneway", "/openrouter/api/v1/models"), 200);
    assert.equal(await status("laneway", "/openai-codex/codex/responses"), 403);
    assert.equal(await status("laneway", "/anthropic/v1/messages"), 403);
    assert.equal(await status("steve", "/opencode-go/zen/go/v1/models"), 403);
  } finally {
    await server.close();
  }
});

test("OpenCode Go upstream sends the router key and forwards only granted paths", async () => {
  const config = loaded((state) => {
    state.grants = { pi: { "opencode-go": { permissions: ["use"], credential: "opencode-pi" } } };
  });
  const hit = authorize(config, "pi", "POST", "/opencode-go/zen/go/v1/chat/completions");
  const request = new Readable({ read() { this.push(null); } });
  request.headers = { authorization: "Bearer caller-key", "content-type": "application/json" };
  request.body = request;
  let sent;
  const response = await forward(target(hit, { token: keyFor(config, "pi", "opencode-go") }), request, async (url, options) => {
    sent = { url, headers: options.headers };
    return new Response("ok");
  });
  assert.equal(sent.url, "https://opencode.ai/zen/go/v1/chat/completions");
  assert.equal(sent.headers.authorization, `Bearer ${OPENCODE_GO_KEY}`);
  assert.equal(response.status, 200);
});

test("authenticate selects the egressor from the Authorization bearer only", () => {
  const { egressors } = loaded();
  assert.equal(authenticate({ authorization: `Bearer ${MAIN_EGRESSOR_KEY}` }, egressors), "main");
  assert.equal(authenticate({ authorization: `Bearer ${STEVE_EGRESSOR_KEY}` }, egressors), "steve");
  assert.equal(authenticate({ authorization: `Bearer ${UNLIMITER_EGRESSOR_KEY}` }, egressors), "unlimiter");
  assert.equal(authenticate({ authorization: `Bearer ${WRONG_EGRESSOR_KEY}` }, egressors), null);
  assert.equal(authenticate({ proxyAuthorization: `Bearer ${MAIN_EGRESSOR_KEY}` }, egressors), null);
});

test("origin-form /openrouter/api/v1 is forwarded and malformed or out-of-base targets are refused with exact statuses", { timeout: 5000 }, async () => {
  const { server, seen, base } = await start();
  try {
    const raw = (target) => rawStatus(server.port, `GET ${target} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${MAIN_EGRESSOR_KEY}\r\n\r\n`);
    assert.equal(await raw("/openrouter/api/v1/chat/completions"), 200);
    assert.equal(seen.length, 1);
    assert.equal(await raw("http://openrouter.ai/api/v1/models"), 400);
    assert.equal(await raw(`http://egressor:secret@egress:8888/api/v1/models`), 400);
    assert.equal(await raw("/api/v1/models"), 400, "no prefix");
    assert.equal(await raw("/openrouter/api/v1"), 403);
    assert.equal(await raw("/openrouter/models"), 403);
    assert.equal(await raw("/openrouter/api/v2/models"), 403);
    assert.equal(seen.length, 1, "nothing refused reached upstream");
  } finally {
    await server.close();
  }
});

test("authorize names the egressor's own credential for each grant", async () => {
  const config = loaded();
  const names = {};
  for (const egressor of ["main", "steve", "unlimiter", "pi", "laneway"]) {
    const decision = authorize(config, egressor, "GET", "/openrouter/api/v1/models");
    assert.equal(decision.kind, "forward");
    assert.equal(decision.upstream.id, "openrouter");
    names[egressor] = decision.credential;
  }
  assert.deepEqual(names, { main: "openrouter-main", steve: "openrouter-steve", unlimiter: "openrouter-unlimiter", pi: "openrouter-pi", laneway: "openrouter-laneway" });
  assert.equal(authorize(config, "main", "POST", "/openrouter/api/v1/chat/completions").path, "api/v1/chat/completions");
  assert.equal(authorize(config, "main", "POST", "/openrouter/api/v1/v1/messages?beta=true").path, "api/v1/messages?beta=true");
  assert.equal(authorize(config, "main", "POST", "/openrouter/api/v1/v1/messagesX").path, "api/v1/v1/messagesX");
});

async function start(fetchImpl, log = () => {}) {
  const seen = [];
  const { store } = await fixtureStore();
  const server = await listen(store, { usage: createUsage(),
    host: "127.0.0.1",
    port: 0,
    log,
    fetch: fetchImpl ?? (async (url, init) => {
      seen.push({
        url,
        authorization: init.headers.authorization,
        host: init.headers.host,
        proxyAuthorization: init.headers["proxy-authorization"],
        redirect: init.redirect,
        body: await readFetchBody(init.body),
      });
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  });
  return { server, seen, base: `http://127.0.0.1:${server.port}` };
}

test("origin sends the egressor key, refuses a bad main key, and still serves steve", { timeout: 5000 }, async () => {
  const lines = [];
  const { server, seen, base } = await start(undefined, (line) => lines.push(line));
  try {
    const refused = await rawStatus(server.port, [
      "POST /openrouter/api/v1/chat/completions HTTP/1.1",
      `Authorization: Bearer ${WRONG_EGRESSOR_KEY}`,
      "Host: 127.0.0.1",
      "Content-Length: 2",
      "",
      "{}",
    ].join("\r\n"));
    assert.equal(refused, 407);
    assert.equal(seen.length, 0);

    const main = await fetch(`${base}/openrouter/api/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MAIN_EGRESSOR_KEY}`,
        "content-type": "application/json",
      },
      body: '{"model":"openrouter/free"}',
    });
    assert.equal(main.status, 200);
    assert.equal(await main.text(), '{"ok":true}');
    assert.equal(seen[0].url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(seen[0].authorization, `Bearer ${MAIN_KEY}`);
    assert.equal(seen[0].host, "openrouter.ai");
    assert.equal(seen[0].redirect, "manual");
    assert.equal(seen[0].body, '{"model":"openrouter/free"}');
    assert.equal(seen[0].authorization.includes(MAIN_EGRESSOR_KEY), false);

    const steve = await fetch(`${base}/openrouter/api/v1/key`, {
      headers: { authorization: `Bearer ${STEVE_EGRESSOR_KEY}` },
    });
    assert.equal(steve.status, 200);
    assert.equal(seen[1].authorization, `Bearer ${STEVE_KEY}`);
    assert.notEqual(seen[0].authorization, seen[1].authorization);

    const unlimiter = await fetch(`${base}/openrouter/api/v1/models`, {
      headers: { authorization: `Bearer ${UNLIMITER_EGRESSOR_KEY}` },
    });
    assert.equal(unlimiter.status, 200);
    assert.equal(seen[2].authorization, `Bearer ${UNLIMITER_KEY}`);
    assert.equal(seen[2].authorization.includes(UNLIMITER_EGRESSOR_KEY), false);
    seen.splice(2, 1);

    const hostile = await rawStatus(server.port, [
      "POST /openrouter/api/v1/models HTTP/1.1",
      `Authorization: Bearer ${MAIN_EGRESSOR_KEY}`,
      "Host: evil.example",
      "Proxy-Authorization: Basic bm9wZTpzZWNyZXQ=",
      "Content-Length: 2",
      "",
      "{}",
    ].join("\r\n"));
    assert.equal(hostile, 200);
    assert.equal(seen[2].url, "https://openrouter.ai/api/v1/models");
    assert.equal(seen[2].host, "openrouter.ai");
    assert.equal(seen[2].proxyAuthorization, undefined);
    assert.equal(seen[2].authorization, `Bearer ${MAIN_KEY}`);

    const joined = lines.join("\n");
    assert.equal(joined.includes(MAIN_EGRESSOR_KEY), false);
    assert.equal(joined.includes(STEVE_EGRESSOR_KEY), false);
    assert.equal(joined.includes(MAIN_KEY), false);
    assert.equal(joined.includes(STEVE_KEY), false);
    const forwarded = lines.map((line) => JSON.parse(line)).filter((row) => row.upstream === "openrouter" && row.outcome === "forward");
    assert.deepEqual(forwarded.map((row) => ({ egressor: row.egressor, status: row.status })), [
      { egressor: "main", status: 200 },
      { egressor: "steve", status: 200 },
      { egressor: "unlimiter", status: 200 },
      { egressor: "main", status: 200 },
    ]);
    assert.equal(joined.includes(UNLIMITER_EGRESSOR_KEY), false);
    assert.equal(joined.includes(UNLIMITER_KEY), false);
  } finally {
    await server.close();
  }
});

test("an absolute-form request target is refused without reaching upstream", { timeout: 5000 }, async () => {
  const { server, seen } = await start();
  try {
    const absolute = await rawStatus(
      server.port,
      `GET http://egressor:${MAIN_EGRESSOR_KEY}@127.0.0.1/api/v1/models HTTP/1.1\r\nAuthorization: Bearer ${MAIN_EGRESSOR_KEY}\r\nHost: 127.0.0.1\r\n\r\n`,
    );
    assert.equal(absolute, 400);
    assert.equal(seen.length, 0);
  } finally {
    await server.close();
  }
});

function rawStatus(port, request) {
  return new Promise((resolve, reject) => {
    const sock = connectTcp(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("status timeout"));
    }, 2000);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const match = /^HTTP\/1\.1 (\d+)/.exec(buf.toString("utf8"));
      if (!match) return;
      clearTimeout(timer);
      sock.destroy();
      resolve(Number(match[1]));
    });
    sock.on("error", (err) => {
      if (err.code === "ECONNRESET" || err.code === "EPIPE") return;
      clearTimeout(timer);
      reject(err);
    });
    sock.write(request);
  });
}

test("forward refuses a path that leaves the upstream's base", async () => {
  const decision = {
    kind: "forward",
    upstream: upstreamById("openai-codex"),
    credential: "codex",
    path: "../v1/secrets",
  };
  await assert.rejects(
    () => forward(target(decision, { token: "t" }), {
      method: "GET",
      headers: {},
      body: { resume() {} },
    }, () => {
      throw new Error("fetch must not run");
    }),
    /upstream origin mismatch/,
  );
});

function moduleClosure(entry) {
  const needed = new Set([entry]);
  for (const name of needed) {
    const src = readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
    for (const match of src.matchAll(/from "\.\/([\w.-]+\.mjs)"/g)) needed.add(match[1]);
  }
  return needed;
}

test("the preflight runs from state.mjs and its imports alone and names the cause without disclosure", () => {
  const dir = mkdtempSync(join(tmpdir(), "egress-preflight-"));
  try {
    for (const name of moduleClosure("state.mjs")) copyFileSync(new URL(`./${name}`, import.meta.url), join(dir, name));
    const preflight = (file) =>
      spawnSync(process.execPath, ["--input-type=module", "-e", "import {openState} from './state.mjs'; await openState(process.env.EGRESS_STATE_FILE)"], {
        cwd: dir,
        env: { EGRESS_STATE_FILE: file },
        encoding: "utf8",
      });
    const write = (name, text) => {
      const file = join(dir, name);
      writeFileSync(file, text);
      return file;
    };
    const ok = preflight(write("ok.json", JSON.stringify(fixtureState())));
    assert.equal(ok.status, 0, ok.stderr);
    const clash = preflight(write("clash.json", JSON.stringify(fixtureState((s) => { s.credentials["openrouter-steve"].key = MAIN_KEY; }))));
    assert.notEqual(clash.status, 0);
    assert.match(clash.stderr, /credential openrouter-steve and credential openrouter-main hold the same value/);
    const garbled = preflight(write("garbled.json", `{"metricsKey": "${MAIN_KEY}" oops`));
    assert.notEqual(garbled.status, 0);
    assert.match(garbled.stderr, /is not JSON/);
    const missing = preflight(join(dir, "absent.json"));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /unreadable \(ENOENT\)/);
    for (const secret of [MAIN_EGRESSOR_KEY, STEVE_EGRESSOR_KEY, MAIN_KEY, STEVE_KEY, UNLIMITER_EGRESSOR_KEY, UNLIMITER_KEY]) {
      assert.ok(!`${clash.stdout}${clash.stderr}${garbled.stdout}${garbled.stderr}`.includes(secret), "preflight output discloses a credential");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
