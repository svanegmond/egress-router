import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { listen } from "./server.mjs";
import { routesFor, snapshot } from "./snapshot.mjs";
import { createUsage } from "./usage.mjs";
import { openState, validate } from "./state.mjs";
import { GOOGLE_CLIENT, METRICS_KEY, login, stateFile } from "./test/support/egress-state.mjs";

const KEY_X = "xegressorkeyvalue";
const OPENCODE_KEY = "oc_test_opencode_go_key";
const ID = "abc123_-X";
const CREDENTIALS = { "google-x": login("google") };
const OPENCODE_X = { "opencode-x": { kind: "key", issuer: "opencode", key: OPENCODE_KEY } };
const google = (spec) => ({
  google: { credential: "google-x", upstreams: Object.fromEntries(Object.entries(spec).map(([api, permissions]) => [`google-${api}`, permissions.split(",")])) },
});
const stateOf = (grants, credentials) => ({ metricsKey: METRICS_KEY, googleClient: { ...GOOGLE_CLIENT }, egressors: { x: { key: KEY_X } }, credentials, grants: { x: grants } });
const load = (grants, credentials = CREDENTIALS) => validate(stateOf(grants, credentials));
const view = (state) => snapshot(state, { usage: createUsage(), oauth: { outcome: () => undefined } });

/** A real router for egressor x with a stored Google login and a stubbed upstream; `status(method, path)` is the HTTP status x gets. */
async function router(grants, credentials = CREDENTIALS) {
  const store = await openState(await stateFile(stateOf(grants, credentials)));
  const seen = [];
  const server = await listen(store, { usage: createUsage(),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    fetch: async (url) => {
      seen.push(String(url));
      return new Response("{}", { status: 200 });
    },
  });
  const status = (method, path) =>
    new Promise((resolve, reject) => {
      // node:http sends the path as written; fetch() would resolve `..` before the router saw it.
      const req = httpRequest({ port: server.port, host: "127.0.0.1", method, path, headers: { authorization: `Bearer ${KEY_X}`, "content-length": 0 } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
  return { status, seen, close: () => server.close() };
}

test("permissions add nothing else: drafts allows drafts but not reading messages, and send only comes with the permission send", async () => {
  const gmail = (r, method, path) => r.status(method, `/google-gmail/gmail/v1/users/me/${path}`);
  const drafts = await router(google({ gmail: "drafts" }));
  const send = await router(google({ gmail: "drafts,send" }));
  const sendOnly = await router(google({ gmail: "send" }));
  try {
    assert.equal(await gmail(drafts, "GET", `messages/${ID}`), 403);
    assert.equal(await gmail(drafts, "GET", "messages"), 403);
    assert.equal(await gmail(drafts, "POST", "drafts"), 200);
    assert.equal(await gmail(drafts, "POST", "messages/send"), 403);
    assert.equal(await drafts.status("GET", "/google-drive/drive/v3/files"), 403);
    assert.equal(await gmail(send, "POST", "messages/send"), 200);
    assert.equal(await gmail(send, "GET", `messages/${ID}`), 403);
    assert.equal(await gmail(sendOnly, "POST", "drafts"), 403);
  } finally {
    await Promise.all([drafts.close(), send.close(), sendOnly.close()]);
  }
});

test("calendar write is its own permission: read cannot mutate; write can create and update events; DELETE stays refused", async () => {
  const cal = (r, method, path) => r.status(method, `/google-calendar/calendar/v3/${path}`);
  const reader = await router(google({ calendar: "read" }));
  const writer = await router(google({ calendar: "write" }));
  const both = await router(google({ calendar: "read,write" }));
  const none = await router(google({ drive: "read" }));
  try {
    assert.equal(await cal(reader, "GET", "users/me/calendarList"), 200);
    assert.equal(await cal(reader, "GET", `calendars/${ID}/events`), 200);
    assert.equal(await cal(reader, "GET", `calendars/${ID}/events/${ID}`), 200);
    assert.equal(await cal(reader, "POST", `calendars/${ID}/events`), 403);
    assert.equal(await cal(reader, "PATCH", `calendars/${ID}/events/${ID}`), 403);
    assert.equal(await cal(reader, "DELETE", `calendars/${ID}/events/${ID}`), 403);
    assert.equal(await cal(writer, "GET", "users/me/calendarList"), 403);
    assert.equal(await cal(writer, "POST", `calendars/${ID}/events`), 200);
    assert.equal(await cal(writer, "PATCH", `calendars/${ID}/events/${ID}`), 200);
    assert.equal(await cal(writer, "DELETE", `calendars/${ID}/events/${ID}`), 403);
    assert.equal(await cal(both, "GET", `calendars/${ID}/events/${ID}`), 200);
    assert.equal(await cal(both, "POST", `calendars/${ID}/events`), 200);
    assert.equal(await none.status("GET", "/google-calendar/calendar/v3/users/me/calendarList"), 403);
  } finally {
    await Promise.all([reader.close(), writer.close(), both.close(), none.close()]);
  }
});

test("sharing is its own permission: without it Drive write cannot share, and share alone cannot read or write files", async () => {
  const drive = (r, method, path) => r.status(method, `/google-drive/drive/v3/${path}`);
  const share = `files/${ID}/permissions?sendNotificationEmail=false`;
  const noShare = await router(google({ drive: "read,write" }));
  const shareOnly = await router(google({ drive: "share" }));
  try {
    assert.equal(await drive(noShare, "POST", share), 403);
    assert.equal(await drive(noShare, "DELETE", `files/${ID}/permissions/${ID}`), 403);
    assert.equal(await drive(noShare, "GET", `files/${ID}/permissions`), 403);
    assert.equal(await drive(shareOnly, "POST", share), 200);
    assert.equal(await drive(shareOnly, "DELETE", `files/${ID}/permissions/${ID}`), 200);
    assert.equal(await drive(shareOnly, "GET", `files/${ID}`), 403);
    assert.equal(await drive(shareOnly, "PATCH", `files/${ID}`), 403);
    assert.equal(await drive(shareOnly, "DELETE", `files/${ID}`), 403);
  } finally {
    await Promise.all([noShare.close(), shareOnly.close()]);
  }
});

test("grants that make no sense fail to load and name the field, the egressor, the upstream and the credential", () => {
  const fails = (grants, pattern, credentials = CREDENTIALS) => assert.throws(() => load(grants, credentials), pattern);
  const googleGrant = (upstreams, credential = "google-x") => ({ google: { credential, upstreams } });
  fails({ keep: { credential: "google-x", upstreams: { "google-gmail": ["read"] } } }, /grants\.x\.keep: unknown issuer/);
  fails(googleGrant({ "google-keep": ["read"] }), /grants\.x\.google\.upstreams\.google-keep: unknown upstream/);
  fails(googleGrant({ openrouter: ["use"] }), /grants\.x\.google\.upstreams\.openrouter: openrouter is reached with openrouter, not google/);
  fails(googleGrant({}), /grants\.x\.google\.upstreams: needs at least one upstream/);
  fails(googleGrant({ "google-gmail": ["writ"] }), /grants\.x\.google\.upstreams\.google-gmail: unknown permission "writ"/);
  fails(googleGrant({ "google-gmail": [] }), /grants\.x\.google\.upstreams\.google-gmail: needs at least one permission/);
  fails(googleGrant({ "google-gmail": ["read"] }, "opencode-x"), /grants\.x\.google\.credential: opencode-x is for opencode/, { ...CREDENTIALS, ...OPENCODE_X });
  assert.throws(() => validate({ ...stateOf({}, CREDENTIALS), grants: { nobody: {} } }), /grants\.nobody: no such egressor/);
});

test("/routes reports the permissions an egressor holds, in the upstream's declared order, not the grant's", async () => {
  const config = load(google({ gmail: "drafts,read" }));
  const entry = routesFor(config, "x").find((held) => held.id === "google-gmail");
  assert.deepEqual(entry, { id: "google-gmail", prefix: "/google-gmail", permissions: ["read", "drafts"] });
});

test("OpenCode Go grant permits documented model, usage, and chat routes only", async () => {
  const grants = { opencode: { credential: "opencode-x", upstreams: { "opencode-go": ["use"] } } };
  const r = await router(grants, OPENCODE_X);
  try {
    const call = (method, path) => r.status(method, `/opencode-go/${path}`);
    assert.equal(await call("GET", "zen/go/v1/models"), 200);
    assert.equal(await call("GET", "zen/go/v1/usage"), 200);
    assert.equal(await call("POST", "zen/go/v1/chat/completions"), 200);
    assert.equal(await call("POST", "zen/go/v1/responses"), 200);
    assert.equal(await call("POST", "zen/go/v1/messages"), 403);
    assert.equal(await call("GET", "zen/go/v1/unknown"), 403);
    assert.equal(await call("POST", "zen/go/v1/models"), 403);
    assert.equal(await call("DELETE", "zen/go/v1/usage"), 403);
    assert.equal(await call("GET", "zen/go/v1/models/../usage"), 400);
    assert.equal(await call("GET", "/zen/go/v1/models"), 400, "an empty path segment is malformed");
    assert.equal(r.seen.length, 4);
  } finally {
    await r.close();
  }
  assert.deepEqual(routesFor(load(grants, OPENCODE_X), "x"), [{ id: "opencode-go", prefix: "/opencode-go", permissions: ["use"] }]);
});

test("two credentials cannot hold one key, and the error names them, not the value", () => {
  const credentials = { ...OPENCODE_X, "opencode-y": { kind: "key", issuer: "opencode", key: OPENCODE_KEY } };
  assert.throws(() => load({}, credentials), (error) => {
    assert.equal(error.message, "credential opencode-x and credential opencode-y hold the same value");
    return true;
  });
  assert.doesNotThrow(() => load({}, { ...credentials, "opencode-y": { kind: "key", issuer: "opencode", key: "oc_test_other_key" } }));
});

test("an egressor with no google grant reports no google upstream", async () => {
  const state = load({ openrouter: { credential: "openrouter-x", upstreams: { openrouter: ["use"] } } }, { "openrouter-x": { kind: "key", issuer: "openrouter", key: "sk-or-v1-x" } });
  assert.deepEqual(routesFor(state, "x").filter((entry) => entry.id.startsWith("google-")), []);
});

test("the snapshot lists egressors, upstreams, credentials and grants, and never an egressor or credential key value", () => {
  const state = load(google({ gmail: "read" }));
  const seen = view(state);
  assert.deepEqual(seen.credentials, [{ name: "google-x", kind: "oauth", issuer: "google", status: "present" }]);
  assert.deepEqual(seen.grants, { x: { google: { credential: "google-x", upstreams: { "google-gmail": ["read"] } } } });
  assert.deepEqual(seen.usage, []);
  const text = JSON.stringify(seen);
  for (const secret of [KEY_X, CREDENTIALS["google-x"].access, CREDENTIALS["google-x"].refresh, GOOGLE_CLIENT.clientSecret]) assert.equal(text.includes(secret), false);
});
