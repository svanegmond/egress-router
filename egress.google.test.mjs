import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { UPSTREAMS } from "./upstreams.mjs";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { GOOGLE_CLIENT as CLIENT, EGRESSOR_KEYS, fixtureStore, login } from "./test/support/egress-state.mjs";

const ACCESS = "ya29.live-google-access";

/** A router whose laneway Google login is `laneway` (fields over a fresh login) and whose Google token endpoint is `upstream`. */
async function harness({ laneway = { access: ACCESS }, edit = () => {}, upstream } = {}) {
  const { store, file } = await fixtureStore((state) => {
    state.credentials["google-laneway"] = login("google", { refresh: "g-refresh", ...laneway });
    edit(state);
  });
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith("https://oauth2.googleapis.com/")) return upstream(url, init);
    seen.push({ url: String(url), method: init.method, headers: init.headers });
    return new Response("{}", { status: 200 });
  };
  const server = await listen(store, { usage: createUsage(), port: 0, host: "127.0.0.1", log: () => {}, fetch: fetchImpl });
  const call = (egressor, method, path, headers = {}) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${EGRESSOR_KEYS[egressor]}`, ...headers },
      body: method === "GET" ? undefined : "{}",
    });
  return { call, seen, file, close: () => server.close() };
}

const ID = "abc123_-X";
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

test("each Google upstream lets laneway through its granted permissions' methods and paths and nothing else", async () => {
  const h = await harness();
  try {
    for (const [api, shapes] of Object.entries(ALLOWED)) {
      for (const [method, path] of shapes) {
        const response = await h.call("laneway", method, `/google-${api}/${path}`);
        assert.equal(response.status, 200, `${api} ${method} ${path}`);
        const sent = h.seen.at(-1);
        assert.ok(sent.url.endsWith(`/${path}`), `${api} ${method} ${path} sent to ${sent.url}`);
        assert.equal(sent.headers.authorization, `Bearer ${ACCESS}`);
      }
    }
  } finally {
    await h.close();
  }
});

test("permanent delete, mail send, loud or ownership-changing shares and other accounts are denied for laneway", async () => {
  const h = await harness();
  const denied = async (api, method, path) => {
    const response = await h.call("laneway", method, `/google-${api}/${path}`);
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
  assert.equal((await h.call("laneway", "GET", "/google-gmail/gmail/v1/users/me/messages/..%2Fx")).status, 400);
  assert.equal(h.seen.length, 0, "nothing refused reached the upstream");
  await h.close();
});

test("laneway reaches Gmail, sends the stored Google token, and drops the egressor's own authorization", async () => {
  const h = await harness({ upstream: () => assert.fail("no refresh while the token is fresh") });
  try {
    const res = await h.call("laneway", "GET", "/google-gmail/gmail/v1/users/me/messages?q=is%3Aunread");
    assert.equal(res.status, 200);
    assert.equal(h.seen[0].url, "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is%3Aunread");
    assert.equal(h.seen[0].headers.authorization, `Bearer ${ACCESS}`);
    assert.equal(JSON.stringify(h.seen).includes(EGRESSOR_KEYS.laneway), false);
    const draft = await h.call("laneway", "POST", "/google-gmail/gmail/v1/users/me/drafts");
    assert.equal(draft.status, 200);
    assert.equal(h.seen[1].url, "https://gmail.googleapis.com/gmail/v1/users/me/drafts");
    const send = await h.call("laneway", "POST", "/google-gmail/gmail/v1/users/me/messages/send");
    assert.equal(send.status, 403);
    assert.equal(h.seen.length, 2);
  } finally {
    await h.close();
  }
});

test("only laneway holds Google; every other egressor and every denied call is refused before Google sees it", async () => {
  const h = await harness({ upstream: () => assert.fail("no refresh") });
  try {
    assert.equal((await h.call("laneway", "GET", `/google-drive/drive/v3/files/${ID}`)).status, 200);
    assert.equal(h.seen.length, 1);
    assert.equal((await h.call("laneway", "DELETE", `/google-drive/drive/v3/files/${ID}`)).status, 403);
    for (const egressor of ["steve", "unlimiter", "main", "pi"]) {
      assert.equal((await h.call(egressor, "GET", "/google-gmail/gmail/v1/users/me/messages")).status, 403);
      assert.equal((await h.call(egressor, "POST", "/google-gmail/gmail/v1/users/me/messages/send")).status, 403);
    }
    for (const upstream of UPSTREAMS.filter((entry) => entry.issuer === "google")) {
      assert.equal((await h.call("pi", "GET", `${upstream.prefix}/x`)).status, 403, upstream.id);
    }
    assert.equal(h.seen.length, 1);
  } finally {
    await h.close();
  }
});

test("an expired access token is refreshed with the client secret, the refresh token is kept, and no secret reaches the egressor", async () => {
  let refreshes = 0;
  const h = await harness({
    laneway: { access: "stale", expires: 0 },
    upstream: async (_url, init) => {
      refreshes += 1;
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "g-refresh");
      assert.equal(body.get("client_id"), CLIENT.clientId);
      assert.equal(body.get("client_secret"), CLIENT.clientSecret);
      return Response.json({ access_token: "ya29.new", expires_in: 3600 });
    },
  });
  try {
    const first = await h.call("laneway", "GET", "/google-sheets/v4/spreadsheets/" + ID);
    assert.equal(first.status, 200);
    assert.equal(h.seen[0].headers.authorization, "Bearer ya29.new");
    await h.call("laneway", "GET", "/google-docs/v1/documents/" + ID);
    assert.equal(refreshes, 1);
    const stored = JSON.parse(await readFile(h.file, "utf8"));
    assert.equal(stored.credentials["google-laneway"].refresh, "g-refresh");
    assert.equal(stored.credentials["google-laneway"].access, "ya29.new");
    assert.equal(stored.googleClient.clientSecret, CLIENT.clientSecret);
    assert.equal(stored.credentials.claude.access, "anthropic-access-token", "other credentials are kept");
    assert.equal((await first.text()).includes(CLIENT.clientSecret), false);
  } finally {
    await h.close();
  }
});

test("a revoked or missing Google login answers 503 with no fallback and no Google call", async () => {
  const cases = [
    { laneway: { access: "a", expires: 0 }, upstream: async () => new Response("{}", { status: 400 }) },
    { edit: (state) => { delete state.credentials["google-laneway"]; }, upstream: () => assert.fail("no login, no refresh") },
  ];
  for (const options of cases) {
    const h = await harness(options);
    try {
      assert.equal((await h.call("laneway", "GET", "/google-gmail/gmail/v1/users/me/labels")).status, 503);
      assert.equal(h.seen.length, 0);
    } finally {
      await h.close();
    }
  }
});

test("each grant sends the Google login it names", async () => {
  const h = await harness({
    upstream: () => assert.fail("no refresh"),
    edit: (state) => {
      state.credentials["google-other"] = login("google", { access: "other-token" });
      state.grants.steve["google-docs"] = { permissions: ["read"], credential: "google-other" };
    },
  });
  try {
    assert.equal((await h.call("laneway", "GET", `/google-docs/v1/documents/${ID}`)).status, 200);
    assert.equal((await h.call("steve", "GET", `/google-docs/v1/documents/${ID}`)).status, 200);
    assert.deepEqual(h.seen.map((call) => call.headers.authorization), [`Bearer ${ACCESS}`, "Bearer other-token"]);
  } finally {
    await h.close();
  }
});
