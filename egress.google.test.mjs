import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { UPSTREAMS } from "./upstreams.mjs";
import { startRouter } from "./test/support/egress-helpers.mjs";
import { GOOGLE_CLIENT as CLIENT, EGRESSOR_KEYS, login } from "./test/support/egress-state.mjs";

const ACCESS = "ya29.live-google-access";
const ID = "abc123_-X";
const GOOGLE_ORIGINS = {
  gmail: "https://gmail.googleapis.com",
  drive: "https://www.googleapis.com",
  docs: "https://docs.googleapis.com",
  sheets: "https://sheets.googleapis.com",
  calendar: "https://www.googleapis.com",
};
const ALLOWED_ORIGINS = new Set(Object.values(GOOGLE_ORIGINS));

function googleRouter(t, { work = { access: ACCESS }, edit = () => {}, upstream } = {}) {
  const seen = [];
  return startRouter(t, {
    edit: (state) => {
      state.credentials["google-work"] = login("google", { refresh: "g-refresh", ...work });
      edit(state);
    },
    fetch: async (url, init = {}) => {
      const target = String(url);
      if (target === "https://oauth2.googleapis.com/token") return upstream(target, init);
      if (!ALLOWED_ORIGINS.has(new URL(target).origin)) return new Response("Not Found", { status: 404 });
      seen.push({ url: target, method: init.method, headers: init.headers });
      return new Response("{}", { status: 200 });
    },
  }).then((r) => ({ ...r, seen }));
}

const ALLOWED = {
  gmail: [
    ["GET", "gmail/v1/users/me/labels"],
    ["GET", "gmail/v1/users/me/messages?q=from%3Aada&maxResults=5"],
    ["GET", `gmail/v1/users/me/messages/${ID}?format=full`],
    ["GET", `gmail/v1/users/me/threads/${ID}`],
    ["GET", `gmail/v1/users/me/messages/${ID}/attachments/${ID}`],
    ["POST", `gmail/v1/users/me/messages/${ID}/modify`],
    ["POST", "gmail/v1/users/me/messages/batchModify"],
    ["POST", "gmail/v1/users/me/labels"],
    ["GET", "gmail/v1/users/me/drafts"],
    ["GET", `gmail/v1/users/me/drafts/${ID}`],
    ["POST", "gmail/v1/users/me/drafts"],
    ["PUT", `gmail/v1/users/me/drafts/${ID}`],
  ],
  drive: [
    ["GET", "drive/v3/files?q=trashed%3Dfalse"],
    ["GET", `drive/v3/files/${ID}?alt=media`],
    ["GET", `drive/v3/files/${ID}/export?mimeType=application%2Fvnd.openxmlformats-officedocument.spreadsheetml.sheet`],
    ["POST", "upload/drive/v3/files?uploadType=multipart"],
    ["PATCH", `drive/v3/files/${ID}`],
    ["POST", "drive/v3/files?fields=id%2Cname"],
    ["GET", `drive/v3/files/${ID}/permissions?fields=permissions(id,type,emailAddress,role)`],
    ["POST", `drive/v3/files/${ID}/permissions?sendNotificationEmail=false`],
    ["DELETE", `drive/v3/files/${ID}/permissions/${ID}`],
  ],
  docs: [
    ["GET", `v1/documents/${ID}`],
    ["POST", `v1/documents/${ID}:batchUpdate`],
  ],
  sheets: [
    ["GET", `v4/spreadsheets/${ID}`],
    ["GET", `v4/spreadsheets/${ID}/values/Sheet1!A1:B2`],
    ["PUT", `v4/spreadsheets/${ID}/values/Sheet1!A1:B2?valueInputOption=RAW`],
  ],
  calendar: [
    ["GET", "calendar/v3/users/me/calendarList"],
    ["GET", `calendar/v3/calendars/${ID}/events`],
    ["GET", `calendar/v3/calendars/${ID}/events/${ID}`],
    ["POST", `calendar/v3/calendars/${ID}/events`],
    ["PATCH", `calendar/v3/calendars/${ID}/events/${ID}`],
  ],
};

test("each Google upstream lets work through its granted permissions' methods and paths and drops work's bearer", async (t) => {
  const r = await googleRouter(t, { upstream: () => assert.fail("no refresh while the token is fresh") });
  for (const [api, shapes] of Object.entries(ALLOWED)) {
    for (const [method, path] of shapes) {
      const response = await r.call("work", method, `/google-${api}/${path}`, method === "GET" ? undefined : "{}");
      assert.equal(response.status, 200, `${api} ${method} ${path}`);
      const sent = r.seen.at(-1);
      assert.equal(sent.method, method);
      assert.equal(sent.url, `${GOOGLE_ORIGINS[api]}/${path}`, `${api} ${method} ${path} sent to ${sent.url}`);
      assert.equal(sent.headers.authorization, `Bearer ${ACCESS}`);
    }
  }
  assert.equal(JSON.stringify(r.seen).includes(EGRESSOR_KEYS.work), false);
});

test("permanent delete, mail send, loud or ownership-changing shares and other accounts are denied for work", async (t) => {
  const r = await googleRouter(t);
  const denied = async (api, method, path) => {
    const response = await r.call("work", method, `/google-${api}/${path}`, method === "GET" ? undefined : "{}");
    assert.equal(response.status, 403, `${api} ${method} ${path} must be denied`);
  };
  await denied("drive", "DELETE", `drive/v3/files/${ID}`);
  await denied("drive", "DELETE", "drive/v3/files/trash");
  await denied("drive", "POST", `drive/v3/files/${ID}/permissions`);
  await denied("drive", "POST", `drive/v3/files/${ID}/permissions?sendNotificationEmail=true`);
  await denied("drive", "POST", `drive/v3/files/${ID}/permissions?sendNotificationEmail=false&emailMessage=hi`);
  await denied("drive", "POST", `drive/v3/files/${ID}/permissions?sendNotificationEmail=false&transferOwnership=true`);
  await denied("drive", "PATCH", `drive/v3/files/${ID}/permissions/${ID}`);
  await denied("drive", "DELETE", `drive/v3/files/${ID}/permissions/${ID}?useDomainAdminAccess=true`);
  await denied("drive", "DELETE", `drive/v3/files/${ID}/permissions`);
  await denied("gmail", "POST", "gmail/v1/users/me/messages/batchDelete");
  await denied("sheets", "POST", `v4/spreadsheets/${ID}/values/A1:append`);
  await denied("sheets", "POST", `v4/spreadsheets/${ID}/values/A1:clear`);
  await denied("gmail", "POST", "gmail/v1/users/me/messages/send");
  await denied("gmail", "POST", `gmail/v1/users/me/messages/${ID}/trash`);
  await denied("gmail", "DELETE", `gmail/v1/users/me/messages/${ID}`);
  await denied("gmail", "GET", `gmail/v1/users/other@example.com/messages`);
  await denied("gmail", "POST", `gmail/v1/users/me/drafts/${ID}/send`);
  await denied("gmail", "POST", "gmail/v1/users/me/drafts/send");
  await denied("gmail", "DELETE", `gmail/v1/users/me/drafts/${ID}`);
  await denied("gmail", "POST", `gmail/v1/users/me/threads/${ID}/modify`);
  await denied("drive", "POST", `drive/v3/files/${ID}/copy`);
  await denied("drive", "GET", "drive/v3/about");
  await denied("sheets", "POST", `v4/spreadsheets/${ID}:batchUpdate`);
  await denied("docs", "DELETE", `v1/documents/${ID}`);
  await denied("docs", "POST", "v1/documents");
  await denied("sheets", "DELETE", `v4/spreadsheets/${ID}`);
  await denied("sheets", "GET", `v4/spreadsheets/${ID}/developerMetadata/1`);
  await denied("calendar", "DELETE", `calendar/v3/calendars/${ID}/events/${ID}`);
  await denied("calendar", "POST", `calendar/v3/calendars/${ID}/events/${ID}/move`);
  await denied("calendar", "POST", "calendar/v3/calendars");
  assert.equal((await r.call("work", "GET", "/google-gmail/gmail/v1/users/me/messages/..%2Fx")).status, 400);
  assert.equal(r.seen.length, 0, "nothing refused reached the upstream");
});

test("only work holds Google; every other egressor and every denied call is refused before Google sees it", async (t) => {
  const r = await googleRouter(t, { upstream: () => assert.fail("no refresh") });
  assert.equal((await r.call("work", "GET", `/google-drive/drive/v3/files/${ID}`)).status, 200);
  assert.equal(r.seen.length, 1);
  assert.equal((await r.call("work", "DELETE", `/google-drive/drive/v3/files/${ID}`)).status, 403);
  for (const egressor of ["steve", "unlimiter", "main", "pi"]) {
    assert.equal((await r.call(egressor, "GET", "/google-gmail/gmail/v1/users/me/messages")).status, 403);
    assert.equal((await r.call(egressor, "POST", "/google-gmail/gmail/v1/users/me/messages/send", "{}")).status, 403);
  }
  for (const upstream of UPSTREAMS.filter((entry) => entry.issuer === "google")) {
    assert.equal((await r.call("pi", "GET", `${upstream.prefix}/x`)).status, 403, upstream.id);
  }
  assert.equal(r.seen.length, 1);
});

test("an expired access token is refreshed with the client secret, the refresh token is kept, and no secret reaches the egressor", async (t) => {
  let refreshes = 0;
  const r = await googleRouter(t, {
    work: { access: "stale", expires: 0 },
    upstream: async (url, init) => {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      refreshes += 1;
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "g-refresh");
      assert.equal(body.get("client_id"), CLIENT.clientId);
      assert.equal(body.get("client_secret"), CLIENT.clientSecret);
      return Response.json({ access_token: "ya29.new", expires_in: 3600 });
    },
  });
  const first = await r.call("work", "GET", `/google-sheets/v4/spreadsheets/${ID}`);
  assert.equal(first.status, 200);
  assert.equal(r.seen[0].url, `https://sheets.googleapis.com/v4/spreadsheets/${ID}`);
  assert.equal(r.seen[0].headers.authorization, "Bearer ya29.new");
  const second = await r.call("work", "GET", `/google-docs/v1/documents/${ID}`);
  assert.equal(second.status, 200);
  assert.equal(r.seen[1].url, `https://docs.googleapis.com/v1/documents/${ID}`);
  assert.equal(r.seen[1].headers.authorization, "Bearer ya29.new");
  assert.equal(refreshes, 1);
  const stored = JSON.parse(await readFile(r.file, "utf8"));
  assert.equal(stored.credentials["google-work"].refresh, "g-refresh");
  assert.equal(stored.credentials["google-work"].access, "ya29.new");
  assert.equal(stored.googleClient.clientSecret, CLIENT.clientSecret);
  assert.equal(stored.credentials.claude.access, "anthropic-access-token", "other credentials are kept");
  assert.equal((await first.text()).includes(CLIENT.clientSecret), false);
});

test("a revoked or missing Google login answers 503 with no fallback and no Google call", async (t) => {
  const cases = [
    { work: { access: "a", expires: 0 }, upstream: async (url) => { assert.equal(url, "https://oauth2.googleapis.com/token"); return new Response("{}", { status: 400 }); } },
    { edit: (state) => { delete state.credentials["google-work"]; }, upstream: () => assert.fail("no login, no refresh") },
  ];
  for (const options of cases) {
    const r = await googleRouter(t, options);
    assert.equal((await r.call("work", "GET", "/google-gmail/gmail/v1/users/me/labels")).status, 503);
    assert.equal(r.seen.length, 0);
  }
});

test("each grant sends the Google login it names", async (t) => {
  const r = await googleRouter(t, {
    upstream: () => assert.fail("no refresh"),
    edit: (state) => {
      state.credentials["google-other"] = login("google", { access: "other-token" });
      state.grants.steve.google = { credential: "google-other", upstreams: { "google-docs": ["read"] } };
    },
  });
  assert.equal((await r.call("work", "GET", `/google-docs/v1/documents/${ID}`)).status, 200);
  assert.equal((await r.call("steve", "GET", `/google-docs/v1/documents/${ID}`)).status, 200);
  assert.deepEqual(r.seen.map((call) => call.headers.authorization), [`Bearer ${ACCESS}`, "Bearer other-token"]);
});
