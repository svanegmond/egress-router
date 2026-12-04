import { accountHeaders, bearer } from "./upstreams.mjs";
import { DAY, HOUR, numeric, timeOf, windowsOf } from "./windows.mjs";

const MARGIN_MS = 120_000;
const REFRESH_TIMEOUT_MS = 15_000;
const FAILURE_TTL_MS = 30_000;

/** What a Google login must be granted: the consent asks for these and a login that lacks one is refused. */
export const GOOGLE_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/calendar.events",
]);


/**
 * Refresh endpoints by credential issuer. `rotates: false` means the issuer keeps the refresh token and a refresh
 * answers with an access token only.
 * `check(value)` turns the login's current `{ token, accountId? }` into the one free, non-billable, authenticated
 * request a bad login fails, `{ url, method?, headers, body? }` (see `KEY_ISSUERS` in upstreams.mjs). `windows(body)`, when
 * present, reads the subscription windows from that check's parsed 2xx reply body (see `windows.mjs`).
 */
export const OAUTH_ISSUERS = Object.freeze({
  google: Object.freeze({
    url: "https://oauth2.googleapis.com/token",
    rotates: false,
    check: (value) => ({
      url: "https://www.googleapis.com/oauth2/v3/tokeninfo",
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ access_token: value.token }).toString(),
    }),
    encode: (refresh, _entry, client) => ({
      type: "application/x-www-form-urlencoded",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refresh,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }).toString(),
    }),
  }),
  openai: Object.freeze({
    url: "https://auth.openai.com/oauth/token",
    check: (value) => ({ url: "https://chatgpt.com/backend-api/wham/usage", headers: accountHeaders(value) }),
    // `rate_limit` holds each window as `<slot>_window: { used_percent, limit_window_seconds, reset_at }` (epoch seconds),
    // seen on 2026-12-02 as `primary_window` and `secondary_window: null` on a free plan; every `_window` key is read.
    windows: (body) =>
      windowsOf(Object.entries(body?.rate_limit ?? {}).flatMap(([key, entry]) => /^(.+)_window$/.exec(key)?.slice(1).map((slot) => ({
        used: numeric(entry?.used_percent),
        seconds: numeric(entry?.limit_window_seconds),
        resetsAt: numeric(entry?.reset_at) * 1000,
        slot,
      })) ?? [])),
    encode: (refresh) => ({
      type: "application/x-www-form-urlencoded",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refresh,
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      }).toString(),
    }),
  }),
  anthropic: Object.freeze({
    url: "https://platform.claude.com/v1/oauth/token",
    check: (value) => ({ url: "https://api.anthropic.com/api/oauth/usage", headers: { ...bearer(value), "anthropic-beta": "oauth-2025-04-20" } }),
    // Each window is `five_hour` or `seven_day`, optionally `_<scope>` (`seven_day_opus`, `seven_day_sonnet`, ...), holding
    // `utilization` (a percent) and `resets_at` (ISO); seen on 2026-12-02 with the scoped ones null. Every such key is read.
    windows: (body) =>
      windowsOf(Object.entries(body ?? {}).flatMap(([key, entry]) => {
        const found = /^(five_hour|seven_day)(?:_(.+))?$/.exec(key);
        if (!found || entry === null || typeof entry !== "object") return [];
        const seconds = found[1] === "five_hour" ? 5 * HOUR : 7 * DAY;
        return [{ used: numeric(entry.utilization), seconds, resetsAt: timeOf(entry.resets_at), ...(found[2] && { name: `${found[1] === "five_hour" ? "5h" : "7d"} ${found[2]}` }) }];
      })),
    encode: (refresh) => ({
      type: "application/json",
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
        refresh_token: refresh,
      }),
    }),
  }),
});

export class OAuthUnavailable extends Error {
  constructor(credential, reason) {
    super(`oauth ${credential} ${reason}`);
    this.code = "oauth-unavailable";
  }
}

export function jwtAccountId(token) {
  if (typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    // Non-JWT opaque token that happens to contain two dots; never log token contents.
    return undefined;
  }
  const id = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * Router-side OAuth logins held in the state store. Refresh replaces `access`, `refresh` and `expires` and keeps every
 * other field, through `store.update`, so rotation lands in memory first and then in the file. One process owns
 * refresh, so rotation never races another refresher. Caches are keyed by credential name.
 */
export function createOAuth({
  store,
  fetch = globalThis.fetch,
  now = Date.now,
  marginMs = MARGIN_MS,
  refreshTimeoutMs = REFRESH_TIMEOUT_MS,
  failureTtlMs = FAILURE_TTL_MS,
  // Called once per actual refresh attempt (not for cache hits or a replayed cached failure) with the credential
  // name (`codex`, `claude`, `google-work`) and "success" or "failure".
  onRefresh = () => {},
}) {
  const flights = new Map();
  const failures = new Map();
  const outcomes = new Map();
  const generations = new Map();
  const stored = (name) => store.get().credentials[name];
  const generation = (name) => generations.get(name) ?? 0;

  // A refresh belongs to the credential it started from. After `forget(name)` (a console delete or a new login) its
  // result is dropped: the store keeps what the console wrote and no cache learns of the stale attempt.
  async function refresh(name, entry) {
    const born = generation(name);
    try {
      const next = await attemptRefresh(name, entry);
      if (generation(name) === born) {
        outcomes.set(name, "success");
        onRefresh(name, "success");
      }
      return next;
    } catch (err) {
      if (generation(name) === born && stored(name)?.refresh === entry.refresh) {
        outcomes.set(name, "failure");
        onRefresh(name, "failure");
      }
      throw err;
    }
  }

  async function attemptRefresh(name, entry) {
    const spec = OAUTH_ISSUERS[entry.issuer];
    const request = spec.encode(entry.refresh, entry, entry.issuer === "google" ? store.get().googleClient : undefined);
    let res;
    try {
      res = await fetch(spec.url, {
        method: "POST",
        headers: { "content-type": request.type },
        body: request.body,
        signal: AbortSignal.timeout(refreshTimeoutMs),
      });
    } catch {
      throw new OAuthUnavailable(name, "refresh unreachable");
    }
    if (!res.ok) throw new OAuthUnavailable(name, `refresh rejected ${res.status}`);
    let data;
    try {
      data = await res.json();
    } catch {
      throw new OAuthUnavailable(name, "refresh response malformed: non-JSON");
    }
    const rotates = spec.rotates !== false;
    if (!data || typeof data !== "object") {
      throw new OAuthUnavailable(name, "refresh response malformed: not an object");
    }
    const missing = [];
    if (!data.access_token) missing.push("access_token");
    if (rotates && !data.refresh_token) missing.push("refresh_token");
    if (typeof data.expires_in !== "number") missing.push("expires_in");
    if (missing.length > 0) {
      throw new OAuthUnavailable(name, `refresh response malformed: missing ${missing.join(",")}`);
    }
    const next = {
      ...entry,
      access: data.access_token,
      refresh: rotates ? data.refresh_token : entry.refresh,
      expires: now() + data.expires_in * 1000,
    };
    let applied = false;
    await store.update((state) => {
      applied = state.credentials[name]?.refresh === entry.refresh;
      return applied ? { ...state, credentials: { ...state.credentials, [name]: next } } : state;
    });
    if (!applied) throw new OAuthUnavailable(name, "changed during refresh");
    return next;
  }

  function view(entry) {
    return { access: entry.access, accountId: entry.accountId ?? jwtAccountId(entry.access) };
  }

  /** The current `{ access, accountId }` for an OAuth credential, refreshed when it is about to expire. */
  async function credential(name) {
    const first = stored(name);
    if (first.expires > now() + marginMs) return view(first);
    const failed = failures.get(name);
    if (failed && failed.until > now()) throw failed.error;
    let flight = flights.get(name);
    if (!flight) {
      const born = generation(name);
      flight = (async () => {
        const current = stored(name);
        if (current.expires > now() + marginMs) return view(current);
        try {
          const next = view(await refresh(name, current));
          if (generation(name) === born) failures.delete(name);
          return next;
        } catch (error) {
          if (generation(name) === born) failures.set(name, { until: now() + failureTtlMs, error });
          throw error;
        }
      })().finally(() => {
        if (flights.get(name) === flight) flights.delete(name);
      });
      flights.set(name, flight);
    }
    return flight;
  }

  return {
    credential,
    /** The last refresh's outcome for `name` ("success" or "failure"), or undefined before any. */
    outcome: (name) => outcomes.get(name),
    /** Drops everything remembered about `name`: its failure cache, its refresh in flight and its last outcome. */
    forget(name) {
      generations.set(name, generation(name) + 1);
      failures.delete(name);
      flights.delete(name);
      outcomes.delete(name);
    },
  };
}
