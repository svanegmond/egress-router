import { ID, at, rule } from "./kit.mjs";

/**
 * The upstream table: one entry per upstream the router can reach.
 *
 * - `id` names the upstream everywhere (grants, metrics, `/routes`); its `prefix` is `/` + `id`.
 * - `origin` and `base` say where it lives. Every request goes to `origin + base + rest`, where `rest` is the path after
 *   the prefix, and must stay under `origin + base`.
 * - `issuer` is the kind of credential that fits it (a key issuer in `KEY_ISSUERS` in state.mjs, a login issuer in `OAUTH_ISSUERS` in oauth.mjs).
 * - `headers(value)` turns a credential's value (`{ token, accountId? }`) into the headers sent upstream.
 * - `normalize(rest)`, when present, rewrites an allowed path before it is sent.
 * - `inference`, when present, matches the rest of a path whose POST replies carry usage the router counts (model lists,
 *   usage endpoints and `count_tokens` do not match). `headroom`, when present, is `{ headers, scale? }`: `headers` maps each
 *   subscription window to the lower-case response header that reports it, read on every reply whatever its status, and
 *   `scale` (default 1) is what the header's number is multiplied by to give percent used, 0 to 100.
 * - `charge`, when present, says what the `cost` a usage row stores for this upstream is: `"cost"` (money spent) or
 *   `"allowance"` (a subscription allowance used). Rows always carry the field; only the console reads it through `charge`,
 *   and shows neither spend nor allowance for an upstream without one.
 * - A key issuer needs an entry in `KEY_ISSUERS` (below), which declares its credential check; an upstream whose
 *   issuer has none cannot take a pasted key.
 * - `permissions` maps each named permission to its allowed method and path rules. A request is allowed when a
 *   permission the grant holds has a matching rule. Nothing implies another permission.
 */
export const bearer = (value) => ({ authorization: `Bearer ${value.token}` });
/** A Codex login's headers: the bearer token and, when known, its account. */
export const accountHeaders = (value) => ({ ...bearer(value), ...(value.accountId && { "chatgpt-account-id": value.accountId }) });
/** The subscription windows a check reply body reported, `{ window: percent used }`, keeping only non-negative finite numbers. */
export const windowsOf = (found) => Object.fromEntries(Object.entries(found).filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value >= 0));

const USE = "use";
const anything = (path) => [rule(null, path)];

const GMAIL = "gmail/v1/users/me";
const DRIVE = "drive/v3";
const CALENDAR = "calendar/v3";
const SHEET = `v4/spreadsheets/${ID}`;

const upstream = (id, spec) => Object.freeze({ id, prefix: `/${id}`, headers: bearer, ...spec });

/**
 * Google: one login per egressor, five upstreams. Everything is the signed-in account's own (`users/me`), and no rule
 * allows DELETE except removing a sharing permission (`share` on Drive), so nothing can be permanently deleted. Drive
 * trash and restore are a PATCH of `trashed`; calendar cancel is a PATCH of `status`.
 */
export const UPSTREAMS = Object.freeze([
  upstream("openrouter", {
    issuer: "openrouter",
    charge: "cost",
    origin: "https://openrouter.ai",
    base: "/",
    inference: /^api\/v1\/(chat\/completions|responses|messages)(\?|$)/,
    permissions: { [USE]: anything(/^api\/v1\//) },
    // The Anthropic Messages client appends /v1/messages to a base URL that already ends in /api/v1. OpenRouter
    // serves that endpoint at /api/v1/messages, so the doubled path is collapsed. No other path is rewritten.
    normalize: (rest) => (/^api\/v1\/v1\/messages(\?.*)?$/.test(rest) ? rest.replace("api/v1/v1/", "api/v1/") : rest),
  }),
  upstream("openai-codex", {
    issuer: "openai",
    origin: "https://chatgpt.com",
    base: "/backend-api/",
    headers: accountHeaders,
    inference: /^codex\/responses(\?|$)/,
    headroom: { headers: { "5h": "x-codex-primary-used-percent", "7d": "x-codex-secondary-used-percent" } },
    permissions: { [USE]: anything(/^codex\/(responses|models)(\?.*)?$/) },
  }),
  upstream("anthropic", {
    issuer: "anthropic",
    origin: "https://api.anthropic.com",
    base: "/",
    inference: /^v1\/messages(\?|$)/,
    headroom: { scale: 100, headers: { "5h": "anthropic-ratelimit-unified-5h-utilization", "7d": "anthropic-ratelimit-unified-7d-utilization" } },
    permissions: { [USE]: anything(/^v1\/(messages|messages\/count_tokens|models)(\?.*)?$/) },
  }),
  upstream("opencode-go", {
    issuer: "opencode",
    charge: "allowance",
    origin: "https://opencode.ai",
    base: "/",
    inference: /^zen\/go\/v1\/(chat\/completions|responses)(\?|$)/,
    permissions: {
      [USE]: [
        rule(["GET"], /^zen\/go\/v1\/(models|usage)(\?.*)?$/),
        rule(["POST"], /^zen\/go\/v1\/chat\/completions(\?.*)?$/),
        rule(["POST"], /^zen\/go\/v1\/responses(\?.*)?$/),
      ],
    },
  }),
  upstream("google-gmail", {
    issuer: "google",
    origin: "https://gmail.googleapis.com",
    base: "/",
    permissions: {
      read: [
        rule(["GET"], at(`${GMAIL}/labels`)),
        rule(["GET"], at(`${GMAIL}/(messages|threads|labels)/${ID}`)),
        rule(["GET"], at(`${GMAIL}/(messages|threads)`)),
        rule(["GET"], at(`${GMAIL}/messages/${ID}/attachments/${ID}`)),
      ],
      label: [
        rule(["POST"], at(`${GMAIL}/messages/${ID}/modify`)),
        rule(["POST"], at(`${GMAIL}/messages/batchModify`)),
        rule(["POST"], at(`${GMAIL}/labels`)),
      ],
      drafts: [
        rule(["GET"], at(`${GMAIL}/drafts`)),
        rule(["GET"], at(`${GMAIL}/drafts/${ID}`)),
        rule(["POST"], at(`${GMAIL}/drafts`)),
        rule(["PUT"], at(`${GMAIL}/drafts/${ID}`)),
      ],
      send: [rule(["POST"], at(`${GMAIL}/messages/send`))],
    },
  }),
  upstream("google-drive", {
    issuer: "google",
    origin: "https://www.googleapis.com",
    base: "/",
    permissions: {
      read: [
        rule(["GET"], at(`${DRIVE}/files`)),
        rule(["GET"], at(`${DRIVE}/files/${ID}`)),
        rule(["GET"], at(`${DRIVE}/files/${ID}/export`)),
      ],
      write: [
        rule(["POST"], at(`${DRIVE}/files`)),
        rule(["PATCH"], at(`${DRIVE}/files/${ID}`)),
        rule(["POST"], at(`upload/${DRIVE}/files`)),
      ],
      // Share and unshare come together. The share rule pins the query exactly: no notification mail (so no
      // `emailMessage` side channel), and no ownership transfer or admin access. Roles are in the body, which the
      // router cannot see; a client holding `share` can share any of the account's files with anyone.
      share: [
        rule(["GET"], at(`${DRIVE}/files/${ID}/permissions`)),
        rule(["POST"], new RegExp(`^${DRIVE}/files/${ID}/permissions\\?sendNotificationEmail=false$`)),
        rule(["DELETE"], new RegExp(`^${DRIVE}/files/${ID}/permissions/${ID}$`)),
      ],
    },
  }),
  upstream("google-docs", {
    issuer: "google",
    origin: "https://docs.googleapis.com",
    base: "/",
    permissions: {
      read: [rule(["GET"], at(`v1/documents/${ID}`))],
      write: [rule(["POST"], at(`v1/documents/${ID}:batchUpdate`))],
    },
  }),
  upstream("google-sheets", {
    issuer: "google",
    origin: "https://sheets.googleapis.com",
    base: "/",
    permissions: {
      read: [rule(["GET"], at(SHEET)), rule(["GET"], at(`${SHEET}/values/[^?/]+`))],
      write: [rule(["PUT"], at(`${SHEET}/values/[^?/]+`))],
    },
  }),
  upstream("google-calendar", {
    issuer: "google",
    origin: "https://www.googleapis.com",
    base: "/",
    permissions: {
      read: [
        rule(["GET"], at(`${CALENDAR}/users/me/calendarList`)),
        rule(["GET"], at(`${CALENDAR}/calendars/${ID}/events`)),
        rule(["GET"], at(`${CALENDAR}/calendars/${ID}/events/${ID}`)),
      ],
      write: [
        rule(["POST"], at(`${CALENDAR}/calendars/${ID}/events`)),
        rule(["PATCH"], at(`${CALENDAR}/calendars/${ID}/events/${ID}`)),
      ],
    },
  }),
]);

/**
 * The issuers a pasted key may be for, each with its credential check: `check(value)` turns a credential's value
 * (`{ token, accountId? }`) into the one free, non-billable, authenticated request a bad credential fails,
 * `{ url, method?, headers, body? }`. The value goes in a header or the body, never in the URL. An OAuth issuer's
 * check is declared with its refresh in `OAUTH_ISSUERS` (oauth.mjs).
 */
export const KEY_ISSUERS = Object.freeze({
  openrouter: Object.freeze({ check: (value) => ({ url: "https://openrouter.ai/api/v1/key", headers: bearer(value) }) }),
  // The Go usage endpoint refuses a request without a valid key and reports the plan's three allowance windows.
  opencode: Object.freeze({
    check: (value) => ({ url: "https://opencode.ai/inference/go/v1/usage", headers: bearer(value) }),
    windows: (body) => windowsOf({ "5h": body?.usage?.rolling?.percent, "7d": body?.usage?.weekly?.percent, month: body?.usage?.monthly?.percent }),
  }),
});

export const upstreamById = (id) => UPSTREAMS.find((entry) => entry.id === id);
