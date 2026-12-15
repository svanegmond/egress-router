import { ID, at, rule } from "./kit.mjs";
import { DAY, HOUR, numberOf, numeric, timeOf, tokenSeconds, windowsOf } from "./windows.mjs";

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
 *   usage endpoints and `count_tokens` do not match). `headroom(headers)`, when present, reads the subscription windows a
 *   reply's lower-case headers report (see `windows.mjs`), on every reply whatever its status.
 * - A key issuer needs an entry in `KEY_ISSUERS` (below), which declares its credential check; an upstream whose
 *   issuer has none cannot take a pasted key.
 * - `audit`, when true, puts the request's method and path (never the query or body) in the router's log line, for an upstream
 *   whose writes must be traceable (a denied attempt is logged the same way).
 * - `permissions` maps each named permission to its allowed method and path rules. A request is allowed when a
 *   permission the grant holds has a matching rule. Nothing implies another permission.
 */
export const bearer = (value) => ({ authorization: `Bearer ${value.token}` });
/** A Codex login's headers: the bearer token and, when known, its account. */
export const accountHeaders = (value) => ({ ...bearer(value), ...(value.accountId && { "chatgpt-account-id": value.accountId }) });

const USE = "use";
const anything = (path) => [rule(null, path)];

const GMAIL = "gmail/v1/users/me";
const DRIVE = "drive/v3";
const CALENDAR = "calendar/v3";
/** The repos the forge's repository permissions reach (`secrets`, `ci`); no other repo or owner. */
const FORGEJO_REPOS = "svanegmond/(infra|swf|f2)";
const FORGEJO_RUNS = `repos/${FORGEJO_REPOS}/actions/runs`;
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
    // Every window is a slot reported as `x-codex-<slot>-used-percent`, `-window-minutes` and `-reset-at` (epoch seconds),
    // seen on 2026-12-02 for the slots `primary` and `secondary`; a plan without a slot reports it with length 0. A free
    // plan has one 30-day primary window; paid plans have more, so every slot the headers name is read.
    headroom: (h) =>
      windowsOf(Object.keys(h).flatMap((header) => /^x-codex-(.+)-window-minutes$/.exec(header)?.slice(1) ?? []).map((slot) => ({
        used: numberOf(h[`x-codex-${slot}-used-percent`]),
        seconds: numberOf(h[`x-codex-${slot}-window-minutes`]) * 60,
        resetsAt: numberOf(h[`x-codex-${slot}-reset-at`]) * 1000,
        slot,
      }))),
    permissions: { [USE]: anything(/^codex\/(responses|models)(\?.*)?$/) },
  }),
  upstream("anthropic", {
    issuer: "anthropic",
    origin: "https://api.anthropic.com",
    base: "/",
    inference: /^v1\/messages(\?|$)/,
    // Every window is reported as `anthropic-ratelimit-unified-<window>-utilization` (0 to 1) and `-reset` (epoch seconds),
    // seen on 2026-12-02 for the windows `5h` and `7d`; every window header is read, a window token naming its length,
    // optionally followed by `_<scope>`.
    headroom: (h) =>
      windowsOf(Object.keys(h).flatMap((header) => /^anthropic-ratelimit-unified-(.+)-utilization$/.exec(header)?.slice(1) ?? []).map((token) => {
        const [length, scope] = token.split(/_(.+)/);
        return {
          used: numberOf(h[`anthropic-ratelimit-unified-${token}-utilization`]) * 100,
          seconds: tokenSeconds(length),
          resetsAt: numberOf(h[`anthropic-ratelimit-unified-${token}-reset`]) * 1000,
          ...(scope && { name: `${length} ${scope}` }),
        };
      })),
    permissions: { [USE]: anything(/^v1\/(messages|messages\/count_tokens|models)(\?.*)?$/) },
  }),
  upstream("opencode-go", {
    issuer: "opencode",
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
/** OpenRouter's budget periods, named like the other providers' windows; a calendar month is taken as 30 days. */
const BUDGET_PERIODS = { daily: { seconds: DAY }, weekly: { seconds: 7 * DAY }, monthly: { seconds: 30 * DAY, name: "month" } };

export const KEY_ISSUERS = Object.freeze({
  // The key endpoint lists the key's budgets: `data.budgets[]` of `{ scope, limit_usd, spend_usd, reset_interval, resets_at }`,
  // seen on 2026-12-02 as one `key_limit` budget resetting `monthly` with an ISO `resets_at`. Each budget with a period is a
  // window of dollars spent; a budget without one has no period to measure against and is not a window.
  openrouter: Object.freeze({
    check: (value) => ({ url: "https://openrouter.ai/api/v1/key", headers: bearer(value) }),
    windows: (body) =>
      windowsOf((Array.isArray(body?.data?.budgets) ? body.data.budgets : []).map((budget) => ({
        used: (numeric(budget?.spend_usd) / numeric(budget?.limit_usd)) * 100,
        seconds: BUDGET_PERIODS[budget?.reset_interval]?.seconds ?? Number.NaN,
        resetsAt: timeOf(budget?.resets_at),
        name: BUDGET_PERIODS[budget?.reset_interval]?.name,
        slot: typeof budget?.scope === "string" ? budget.scope : undefined,
      }))),
  }),
  // The Go usage endpoint refuses a request without a valid key and reports the plan's three allowance windows.
  opencode: Object.freeze({
    check: (value) => ({ url: "https://opencode.ai/inference/go/v1/usage", headers: bearer(value) }),
    // Rolling is a 5-hour window, weekly resets at the week's start, monthly on the plan's monthly anniversary; each says
    // when it resets as an ISO time. Monthly's length varies with the month and is taken as 30 days.
    windows: (body) =>
      windowsOf([
        { used: numeric(body?.usage?.rolling?.percent), seconds: 5 * HOUR, resetsAt: timeOf(body?.usage?.rolling?.resetsAt) },
        { used: numeric(body?.usage?.weekly?.percent), seconds: 7 * DAY, resetsAt: timeOf(body?.usage?.weekly?.resetsAt) },
        { used: numeric(body?.usage?.monthly?.percent), seconds: 30 * DAY, resetsAt: timeOf(body?.usage?.monthly?.resetsAt), name: "month" },
      ]),
  }),
});

export const upstreamById = (id) => UPSTREAMS.find((entry) => entry.id === id);
