import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openState } from "./state.mjs";
import { httpReq, startRouter, tempDir } from "./test/support/egress-helpers.mjs";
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

async function router(t, grants, credentials = CREDENTIALS) {
  const r = await startRouter(t, { store: await openState(await stateFile(stateOf(grants, credentials))) });
  const status = async (method, path) => (await httpReq(r.port, path, { method, headers: { authorization: `Bearer ${KEY_X}`, "content-length": 0 } })).status;
  const allow = async (method, path, expectedUrl) => {
    r.seen.length = 0;
    assert.equal(await status(method, path), 200, `${method} ${path}`);
    assert.equal(r.seen.length, 1, `${method} ${path} should forward once`);
    assert.equal(r.seen[0].method, method);
    assert.equal(r.seen[0].url, expectedUrl);
  };
  const deny = async (method, path, expectedStatus = 403) => {
    r.seen.length = 0;
    assert.equal(await status(method, path), expectedStatus, `${method} ${path}`);
    assert.equal(r.seen.length, 0, `${method} ${path} must not reach upstream`);
  };
  return { ...r, status, allow, deny };
}

test("permissions add nothing else: drafts allows drafts but not reading messages, and send only comes with the permission send", async (t) => {
  const allowGmail = (r, method, path) => r.allow(method, `/google-gmail/gmail/v1/users/me/${path}`, `https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  const denyGmail = (r, method, path) => r.deny(method, `/google-gmail/gmail/v1/users/me/${path}`);
  const drafts = await router(t, google({ gmail: "drafts" }));
  const send = await router(t, google({ gmail: "drafts,send" }));
  const sendOnly = await router(t, google({ gmail: "send" }));
  await denyGmail(drafts, "GET", `messages/${ID}`);
  await denyGmail(drafts, "GET", "messages");
  await allowGmail(drafts, "POST", "drafts");
  await denyGmail(drafts, "POST", "messages/send");
  await drafts.deny("GET", "/google-drive/drive/v3/files");
  await allowGmail(send, "POST", "messages/send");
  await denyGmail(send, "GET", `messages/${ID}`);
  await denyGmail(sendOnly, "POST", "drafts");
});

test("calendar write is its own permission: read cannot mutate; write can create and update events; DELETE stays refused", async (t) => {
  const allowCal = (r, method, path) => r.allow(method, `/google-calendar/calendar/v3/${path}`, `https://www.googleapis.com/calendar/v3/${path}`);
  const denyCal = (r, method, path) => r.deny(method, `/google-calendar/calendar/v3/${path}`);
  const reader = await router(t, google({ calendar: "read" }));
  const writer = await router(t, google({ calendar: "write" }));
  const both = await router(t, google({ calendar: "read,write" }));
  const none = await router(t, google({ drive: "read" }));
  await allowCal(reader, "GET", "users/me/calendarList");
  await allowCal(reader, "GET", `calendars/${ID}/events`);
  await allowCal(reader, "GET", `calendars/${ID}/events/${ID}`);
  await denyCal(reader, "POST", `calendars/${ID}/events`);
  await denyCal(reader, "PATCH", `calendars/${ID}/events/${ID}`);
  await denyCal(reader, "DELETE", `calendars/${ID}/events/${ID}`);
  await denyCal(writer, "GET", "users/me/calendarList");
  await allowCal(writer, "POST", `calendars/${ID}/events`);
  await allowCal(writer, "PATCH", `calendars/${ID}/events/${ID}`);
  await denyCal(writer, "DELETE", `calendars/${ID}/events/${ID}`);
  await allowCal(both, "GET", `calendars/${ID}/events/${ID}`);
  await allowCal(both, "POST", `calendars/${ID}/events`);
  await none.deny("GET", "/google-calendar/calendar/v3/users/me/calendarList");
});

test("sharing is its own permission: without it Drive write cannot share, and share alone cannot read or write files", async (t) => {
  const allowDrive = (r, method, path) => r.allow(method, `/google-drive/drive/v3/${path}`, `https://www.googleapis.com/drive/v3/${path}`);
  const denyDrive = (r, method, path) => r.deny(method, `/google-drive/drive/v3/${path}`);
  const share = `files/${ID}/permissions?sendNotificationEmail=false`;
  const noShare = await router(t, google({ drive: "read,write" }));
  const shareOnly = await router(t, google({ drive: "share" }));
  await denyDrive(noShare, "POST", share);
  await denyDrive(noShare, "DELETE", `files/${ID}/permissions/${ID}`);
  await denyDrive(noShare, "GET", `files/${ID}/permissions`);
  await allowDrive(shareOnly, "POST", share);
  await allowDrive(shareOnly, "DELETE", `files/${ID}/permissions/${ID}`);
  await denyDrive(shareOnly, "GET", `files/${ID}`);
  await denyDrive(shareOnly, "PATCH", `files/${ID}`);
  await denyDrive(shareOnly, "DELETE", `files/${ID}`);
});

test("grants that make no sense fail to load and name the field, the egressor, the upstream and the credential", async (t) => {
  const dir = await tempDir(t, "egress-bad-grants-");
  const googleGrant = (upstreams, credential = "google-x") => ({ google: { credential, upstreams } });
  const cases = [
    [stateOf({ keep: { credential: "google-x", upstreams: { "google-gmail": ["read"] } } }, CREDENTIALS), /grants\.x\.keep: unknown issuer/],
    [stateOf(googleGrant({ "google-keep": ["read"] }), CREDENTIALS), /grants\.x\.google\.upstreams\.google-keep: unknown upstream/],
    [stateOf(googleGrant({ openrouter: ["use"] }), CREDENTIALS), /grants\.x\.google\.upstreams\.openrouter: openrouter is reached with openrouter, not google/],
    [stateOf(googleGrant({}), CREDENTIALS), /grants\.x\.google\.upstreams: needs at least one upstream/],
    [stateOf(googleGrant({ "google-gmail": [] }), CREDENTIALS), /grants\.x\.google\.upstreams\.google-gmail: needs at least one permission/],
    [stateOf(googleGrant({ "google-gmail": ["read"] }, "opencode-x"), { ...CREDENTIALS, ...OPENCODE_X }), /grants\.x\.google\.credential: opencode-x is for opencode/],
    [{ ...stateOf({}, CREDENTIALS), grants: { nobody: {} } }, /grants\.nobody: no such egressor/],
  ];
  for (const [index, [state, pattern]] of cases.entries()) {
    const file = join(dir, `bad-${index}.json`);
    await writeFile(file, JSON.stringify(state), { mode: 0o600 });
    await assert.rejects(() => openState(file), pattern);
  }
});

test("/routes reports the permissions an egressor holds, in the upstream's declared order, not the grant's via real HTTP GET /routes", async (t) => {
  const r = await router(t, google({ gmail: "drafts,read" }));
  const result = await httpReq(r.port, "/routes", { headers: { authorization: `Bearer ${KEY_X}` } });
  assert.equal(result.status, 200);
  const body = JSON.parse(result.body.toString("utf8"));
  assert.equal(Array.isArray(body.routes), true);
  assert.deepEqual(body, {
    egressor: "x",
    routes: [{ id: "google-gmail", prefix: "/google-gmail", permissions: ["read", "drafts"] }],
  });
});

test("OpenCode Go grant permits documented model, usage, and chat routes only", async (t) => {
  const grants = { opencode: { credential: "opencode-x", upstreams: { "opencode-go": ["use"] } } };
  const r = await router(t, grants, OPENCODE_X);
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
  assert.deepEqual(
    r.seen.map((entry) => [entry.method, entry.url]),
    [
      ["GET", "https://opencode.ai/zen/go/v1/models"],
      ["GET", "https://opencode.ai/zen/go/v1/usage"],
      ["POST", "https://opencode.ai/zen/go/v1/chat/completions"],
      ["POST", "https://opencode.ai/zen/go/v1/responses"],
    ],
  );
  const routesRes = await httpReq(r.port, "/routes", { headers: { authorization: `Bearer ${KEY_X}` } });
  assert.equal(routesRes.status, 200);
  assert.deepEqual(JSON.parse(routesRes.body.toString("utf8")), {
    egressor: "x",
    routes: [{ id: "opencode-go", prefix: "/opencode-go", permissions: ["use"] }],
  });
});
