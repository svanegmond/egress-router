import { createHash, randomBytes } from "node:crypto";
import { GOOGLE_SCOPES, OAUTH_ISSUERS, jwtAccountId } from "./oauth.mjs";
import { validate } from "./state.mjs";

const TTL_MS = 15 * 60_000;
const RESULT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SLOW_DOWN_MS = 5_000;
const MIN_INTERVAL_MS = 1_000;
const ANTHROPIC_MARGIN_MS = 5 * 60_000;

const OPENAI = Object.freeze({
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  tokenUrl: "https://auth.openai.com/oauth/token",
  userCodeUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
  pollUrl: "https://auth.openai.com/api/accounts/deviceauth/token",
  verificationUri: "https://auth.openai.com/codex/device",
  redirectUri: "https://auth.openai.com/deviceauth/callback",
});
const ANTHROPIC = Object.freeze({
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  authorizeUrl: "https://claude.ai/oauth/authorize",
  tokenUrl: "https://platform.claude.com/v1/oauth/token",
  redirectUri: "https://platform.claude.com/oauth/code/callback",
  scope: "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
});
const GOOGLE = Object.freeze({
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
});
const GOOGLE_ORIGIN_ERROR = "Google login is unavailable: set EGRESS_PUBLIC_ORIGIN to the router's public origin, for example https://egress.tinyplanet.ca";

/** A reason the operator can act on. Its message is fixed text, never a code, token, client secret or provider reply. */
export class LoginError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
const form = (fields) => ({ type: "application/x-www-form-urlencoded", body: new URLSearchParams(fields).toString() });
const json = (fields) => ({ type: "application/json", body: JSON.stringify(fields) });

function googleRedirectUri(publicOrigin) {
  let url;
  try {
    url = new URL(publicOrigin);
  } catch {
    throw new LoginError(GOOGLE_ORIGIN_ERROR);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.origin !== url.href.replace(/\/$/, "")) {
    throw new LoginError(GOOGLE_ORIGIN_ERROR);
  }
  return `${url.origin}/console/oauth/callback`;
}

/** POSTs to an issuer endpoint and answers `{ ok, status, data }`; a transport failure throws naming only the issuer. */
async function post(ctx, label, url, { type, body }) {
  let res;
  try {
    res = await ctx.fetch(url, {
      method: "POST",
      headers: { "content-type": type, accept: "application/json" },
      body,
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    throw new LoginError(`${label} unreachable`);
  }
  return { status: res.status, ok: res.ok, data: await res.json().catch(() => null) };
}

/** A token endpoint's answer to an authorization code, checked to hold a full rotating login. */
async function exchange(ctx, label, url, request) {
  const { ok, status, data } = await post(ctx, label, url, request);
  if (!ok) throw new LoginError(`${label} rejected the login (${status})`);
  if (!data?.access_token || !data.refresh_token || typeof data.expires_in !== "number") throw new LoginError(`${label} answered without a full login`);
  return data;
}

function parsePasted(pasted) {
  const value = typeof pasted === "string" ? pasted.trim() : "";
  if (!value) throw new LoginError("paste what the provider showed");
  let url;
  try {
    url = new URL(value);
  } catch {
    const [code, state] = value.split("#", 2);
    return { code, state };
  }
  if (url.searchParams.has("error")) throw new LoginError("the provider refused the consent");
  return { code: url.searchParams.get("code"), state: url.searchParams.get("state") };
}

function codeFor(pasted, state) {
  const parsed = parsePasted(pasted);
  if (!parsed.code) throw new LoginError("no code in what was pasted");
  if (!parsed.state) throw new LoginError("what was pasted has no state; paste the whole address or code#state");
  if (parsed.state !== state) throw new LoginError("that code is from a different login; start again");
  return parsed.code;
}

const FLOWS = {
  openai: {
    mode: "device",
    async begin(ctx) {
      const { ok, status, data } = await post(ctx, "OpenAI", OPENAI.userCodeUrl, json({ client_id: OPENAI.clientId }));
      if (!ok) throw new LoginError(status === 404 ? "OpenAI has no device code login for this server" : `OpenAI refused the device code (${status})`);
      const seconds = typeof data?.interval === "string" ? Number(data.interval.trim()) : data?.interval;
      if (!data?.device_auth_id || !data.user_code || !Number.isFinite(seconds) || seconds < 0) throw new LoginError("OpenAI answered without a device code");
      return {
        view: { url: OPENAI.verificationUri, userCode: data.user_code },
        keep: { deviceAuthId: data.device_auth_id, userCode: data.user_code, intervalMs: Math.max(MIN_INTERVAL_MS, seconds * 1000) },
      };
    },
    async wait(ctx, entry, pending) {
      let { intervalMs } = entry;
      for (;;) {
        await ctx.sleep(intervalMs, ctx.signal);
        if (!pending()) return undefined;
        if (ctx.now() >= entry.expires) throw new LoginError("the device code expired before it was approved");
        const { ok, status, data } = await post(ctx, "OpenAI", OPENAI.pollUrl, json({ device_auth_id: entry.deviceAuthId, user_code: entry.userCode }));
        if (!pending()) return undefined;
        if (ok) {
          if (!data?.authorization_code || !data.code_verifier) throw new LoginError("OpenAI answered without an authorization code");
          const login = await exchange(ctx, "OpenAI", OPENAI.tokenUrl, form({
            grant_type: "authorization_code",
            client_id: OPENAI.clientId,
            code: data.authorization_code,
            code_verifier: data.code_verifier,
            redirect_uri: OPENAI.redirectUri,
          }));
          const accountId = jwtAccountId(login.access_token);
          if (!accountId) throw new LoginError("OpenAI's token carries no account id");
          return { kind: "oauth", issuer: "openai", access: login.access_token, refresh: login.refresh_token, expires: ctx.now() + login.expires_in * 1000, accountId };
        }
        const code = typeof data?.error === "object" ? data.error?.code : data?.error;
        if (code === "slow_down") intervalMs += SLOW_DOWN_MS;
        else if (status !== 403 && status !== 404 && code !== "deviceauth_authorization_pending") throw new LoginError(`OpenAI refused the device login (${status})`);
      }
    },
  },

  anthropic: {
    mode: "paste",
    hint: "Paste the code Anthropic shows afterwards (code#state).",
    async begin() {
      const verifier = base64url(randomBytes(32));
      const params = new URLSearchParams({
        code: "true",
        client_id: ANTHROPIC.clientId,
        response_type: "code",
        redirect_uri: ANTHROPIC.redirectUri,
        scope: ANTHROPIC.scope,
        code_challenge: base64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
        state: verifier,
      });
      return { view: { url: `${ANTHROPIC.authorizeUrl}?${params}` }, keep: { verifier } };
    },
    code: (entry, pasted) => codeFor(pasted, entry.verifier),
    async exchange(ctx, entry, code) {
      const login = await exchange(ctx, "Anthropic", ANTHROPIC.tokenUrl, json({
        grant_type: "authorization_code",
        client_id: ANTHROPIC.clientId,
        code,
        state: entry.verifier,
        redirect_uri: ANTHROPIC.redirectUri,
        code_verifier: entry.verifier,
      }));
      return { kind: "oauth", issuer: "anthropic", access: login.access_token, refresh: login.refresh_token, expires: ctx.now() + login.expires_in * 1000 - ANTHROPIC_MARGIN_MS };
    },
  },

  google: {
    mode: "callback",
    async begin(ctx) {
      const client = ctx.store.get().googleClient;
      if (!client) throw new LoginError("Configure the Google OAuth client first");
      const redirectUri = googleRedirectUri(ctx.publicOrigin);
      const state = base64url(randomBytes(16));
      const params = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GOOGLE_SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent",
        state,
      });
      return { view: { url: `${GOOGLE.authorizeUrl}?${params}` }, keep: { state, redirectUri } };
    },
    async exchange(ctx, entry, code) {
      const client = ctx.store.get().googleClient;
      if (!client) throw new LoginError("Configure the Google OAuth client first");
      const { ok, status, data } = await post(ctx, "Google", GOOGLE.tokenUrl, form({
        grant_type: "authorization_code",
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: entry.redirectUri,
      }));
      if (!ok) throw new LoginError(`Google rejected the login (${status})`);
      if (!data?.access_token || typeof data.expires_in !== "number") throw new LoginError("Google answered without a full login");
      if (!data.refresh_token) throw new LoginError("Google sent no refresh token; revoke the app at myaccount.google.com/permissions and log in again");
      const granted = String(data.scope ?? "").split(" ");
      const missing = GOOGLE_SCOPES.filter((scope) => !granted.includes(scope));
      if (missing.length > 0) throw new LoginError(`the consent did not grant: ${missing.join(", ")}`);
      return {
        kind: "oauth",
        issuer: "google",
        access: data.access_token,
        refresh: data.refresh_token,
        expires: ctx.now() + data.expires_in * 1000,
      };
    },
  },
};

/** The state with `login` as credential `name`; a login replaces a login of that name and nothing else. */
function place(state, name, login) {
  const held = Object.hasOwn(state.credentials, name) ? state.credentials[name] : undefined;
  if (held && !(held.kind === "oauth" && held.issuer === login.issuer)) throw new Error(`credential ${name} already exists and is not a ${login.issuer} login`);
  return { ...state, credentials: { ...state.credentials, [name]: login } };
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

export function createLogins({ store, oauth, usage, check, publicOrigin, fetch = globalThis.fetch, now = Date.now, ttlMs = TTL_MS, sleeper = sleep, log = () => {} }) {
  const pending = new Map();
  const closing = new AbortController();
  const ctx = { store, publicOrigin, fetch, now, sleep: sleeper, signal: closing.signal };

  const record = (entry, result) => log(JSON.stringify({ ts: new Date(now()).toISOString(), event: "console-login", credential: entry.name, issuer: entry.issuer, outcome: result }));

  function live(id) {
    const entry = pending.get(id);
    if (entry && entry.expires <= now() && (entry.mode !== "device" || entry.state !== "waiting")) pending.delete(id);
    return pending.get(id);
  }

  async function commit(entry, login) {
    let code;
    try {
      code = await store.update((state) => place(state, entry.name, login));
    } catch (error) {
      throw new LoginError(error.message);
    }
    oauth.forget(entry.name);
    usage.renewed(entry.name);
    if (code) throw new LoginError(`not saved (${code}); live until restart`, 500);
  }

  async function runDevice(id, entry, flow) {
    const end = (state, error) => {
      Object.assign(entry, { state, expires: now() + RESULT_MS, ...(error && { error }) });
      record(entry, state);
    };
    try {
      const login = await flow.wait(ctx, entry, () => pending.get(id) === entry);
      if (!login || pending.get(id) !== entry) return;
      await commit(entry, login);
      entry.check = await check(entry.name);
      end("done");
    } catch (error) {
      end("failed", error instanceof LoginError ? error.message : "the login failed");
    }
  }

  async function exchangeAndCommit(entry, flow, code) {
    try {
      await commit(entry, await flow.exchange(ctx, entry, code));
    } catch (error) {
      record(entry, "failed");
      throw error;
    }
    record(entry, "done");
  }

  return {
    async start(args) {
      for (const id of [...pending.keys()]) live(id);
      const { name, issuer } = args;
      if (!Object.hasOwn(FLOWS, issuer)) throw new LoginError(`issuer ${issuer}: no OAuth login for it`);
      if (issuer === "google" && !store.get().googleClient) throw new LoginError("Configure the Google OAuth client first");
      const flow = FLOWS[issuer];
      try {
        const trial = { kind: "oauth", issuer, access: "x", refresh: "x", expires: 0 };
        validate(place(store.get(), name, trial));
      } catch (error) {
        throw new LoginError(error.message);
      }
      const { view, keep } = await flow.begin(ctx);
      const id = base64url(randomBytes(16));
      const entry = { name, issuer, mode: flow.mode, expires: now() + ttlMs, state: "waiting", ...keep };
      pending.set(id, entry);
      if (flow.mode === "device") runDevice(id, entry, flow).catch(() => {});
      return { id, mode: flow.mode, ...(flow.hint && { hint: flow.hint }), ...view, expiresIn: Math.round(ttlMs / 1000) };
    },

    /** Ends a pasted login and answers a function that checks the new credential. A paste that cannot be read leaves it pending; once the exchange is tried it is used up, win or lose. */
    async complete(id, pasted) {
      const entry = live(id);
      if (!entry || entry.mode !== "paste") throw new LoginError("that login has expired or was already used; start again");
      const flow = FLOWS[entry.issuer];
      const code = flow.code(entry, pasted);
      pending.delete(id);
      await exchangeAndCommit(entry, flow, code);
      return () => check(entry.name);
    },

    async callback(state, code, providerError) {
      for (const id of [...pending.keys()]) live(id);
      const matches = [...pending].filter(([, entry]) => entry.mode === "callback" && entry.state === state);
      if (matches.length !== 1) throw new LoginError("that login has expired or was already used; start again");
      const [id, entry] = matches[0];
      pending.delete(id);
      if (providerError) {
        record(entry, "failed");
        throw new LoginError("Google refused the consent");
      }
      if (typeof code !== "string" || code === "") {
        record(entry, "failed");
        throw new LoginError("Google returned no authorization code");
      }
      await exchangeAndCommit(entry, FLOWS.google, code);
      await check(entry.name);
      return entry.name;
    },

    /** `{ state: "waiting" | "done" | "failed" | "gone", error?, check? }` (`check` once done); `gone` once the login expired or was used. */
    status(id) {
      const entry = live(id);
      return entry ? { state: entry.state, ...(entry.error && { error: entry.error }), ...(entry.check && { check: entry.check }) } : { state: "gone" };
    },

    /** Drops every pending login for credential `name`; a device poll for it stops and saves nothing. */
    cancel(name) {
      for (const [id, entry] of pending) if (entry.name === name) pending.delete(id);
    },

    /** Stops every device poll and forgets every pending login. */
    close() {
      closing.abort();
      pending.clear();
    },
  };
}
