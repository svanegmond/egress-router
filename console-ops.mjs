import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LoginError } from "./logins.mjs";
import { OAUTH_ISSUERS } from "./oauth.mjs";
import { COOKIE, MIN_LENGTH } from "./console-password.mjs";
import { validate } from "./state.mjs";

const KEEP_VERSIONS = 10;
const VERSION_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.json$/;
const COOKIE_AGE = 315_360_000;

/** A reason the operator can act on; the console shows `message` as is. Anything else thrown is a 500 with no detail. */
export class Refusal extends Error {
  constructor(message, status = 400, body = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function string(args, field) {
  if (typeof args[field] !== "string" || args[field] === "") throw new Refusal(`${field}: must be a non-empty string`);
  return args[field];
}

const canonical = (value) =>
  JSON.stringify(value, (_key, inner) => (plain(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner));

/** Grants without the egressors that hold none, so a stale `{ pi: {} }` and a missing `pi` count as the same grants. */
const held = (grants) => Object.fromEntries(Object.entries(grants).filter(([, upstreams]) => Object.keys(upstreams).length > 0));

/** A login's fixed-text failure is a refusal the console shows; anything else stays a 500 with no detail. */
async function asRefusal(job) {
  try {
    return await job();
  } catch (error) {
    throw error instanceof LoginError ? new Refusal(error.message, error.status) : error;
  }
}

/** `after`, when given, runs once the op has left the one-at-a-time queue; its answer becomes `body.check`. */
const ok = (fields = {}, headers = {}, after) => ({ body: { ok: true, ...fields }, headers, after });
const withoutKeys = (map, ...names) => Object.fromEntries(Object.entries(map).filter(([name]) => !names.includes(name)));

/** The last 10 versions of the grants section, as files named by the ISO time they were replaced, in `<state dir>/grants/`. */
export function openGrantVersions(dir) {
  const folder = join(dir, "grants");
  let last = 0;
  const list = () =>
    readdir(folder).then(
      (names) => names.filter((name) => VERSION_FILE.test(name)).sort().reverse(),
      (error) => (error?.code === "ENOENT" ? [] : Promise.reject(error)),
    );
  return {
    list,
    async write(grants) {
      await mkdir(folder, { recursive: true });
      last = Math.max(Date.now(), last + 1);
      await writeFile(join(folder, `${new Date(last).toISOString()}.json`), `${JSON.stringify(grants, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      for (const old of (await list()).slice(KEEP_VERSIONS)) await unlink(join(folder, old));
    },
    async read(name) {
      if (!(await list()).includes(name)) throw new Refusal(`version ${name}: no such version`);
      return JSON.parse(await readFile(join(folder, name), "utf8"));
    },
  };
}

/** Applies `change` to the latest state through the store's one save, answering a refusal the console can show. */
async function save({ store }, change, extra = {}) {
  let code;
  try {
    code = await store.update(change);
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal(error.message);
  }
  if (code) throw new Refusal(`not saved (${code}); live until restart`, 500, extra);
}

/** Keeps the grants about to be replaced as a version; nothing changes if it cannot be written. */
async function keepVersion({ versions }, grants) {
  try {
    await versions.write(grants);
  } catch (error) {
    throw new Refusal(`not saved (${error?.code ?? "error"}); grants unchanged`, 500);
  }
}

/** Records the grants about to be replaced as a version, then replaces them. `next` is validated before anything is written. */
async function replaceGrants(ctx, next) {
  const state = ctx.store.get();
  try {
    validate({ ...state, grants: next });
  } catch (error) {
    throw new Refusal(error.message);
  }
  await keepVersion(ctx, state.grants);
  await save(ctx, (current) => ({ ...current, grants: next }));
}

const cookie = (value) => ({ "set-cookie": `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/console; Max-Age=${COOKIE_AGE}` });

/**
 * Every console action, by `op`. A handler is `(ctx, args) => { body, headers }` with `ctx = { store, oauth, usage, check, logins,
 * versions, passwords, log }`; a state change is a function of the latest state handed to `store.update`. `password` and `login`
 * are the only ops open to a signed-out browser (see `OPEN_OPS`).
 */
export const OPS = {
  async password({ passwords }, args) {
    const password = string(args, "password");
    if (password.length < MIN_LENGTH) throw new Refusal(`password must be at least ${MIN_LENGTH} characters`);
    const contents = await passwords.create(password);
    if (contents === null) throw new Refusal("a password is already set", 409);
    return ok({}, cookie(passwords.cookieFor(contents)));
  },

  async login({ passwords }, args) {
    const password = string(args, "password");
    const contents = await passwords.stored();
    if (contents === null) throw new Refusal("no password is set yet", 409);
    if (!(await passwords.matches(contents, password))) throw new Refusal("wrong password", 401);
    return ok({}, cookie(passwords.cookieFor(contents)));
  },

  async grants(ctx, args) {
    if (!plain(args.grants)) throw new Refusal("grants: must be an object");
    if (!plain(args.before) || canonical(held(args.before)) !== canonical(held(ctx.store.get().grants))) throw new Refusal("changed since loaded; Refresh");
    await replaceGrants(ctx, args.grants);
    return ok();
  },

  async restore(ctx, args) {
    const version = await ctx.versions.read(string(args, "version"));
    const { egressors } = ctx.store.get();
    // A version may name an egressor deleted since; its grants are not restored.
    await replaceGrants(ctx, Object.fromEntries(Object.entries(version).filter(([id]) => Object.hasOwn(egressors, id))));
    return ok();
  },

  async "egressor-create"(ctx, args) {
    const id = string(args, "id");
    if (Object.hasOwn(ctx.store.get().egressors, id)) throw new Refusal(`egressor ${id} already exists`);
    const key = randomBytes(32).toString("base64url");
    await save(ctx, (state) => ({ ...state, egressors: { ...state.egressors, [id]: { key } } }), { key });
    return ok({ key });
  },

  async "egressor-rotate-key"(ctx, args) {
    const id = string(args, "id");
    if (!Object.hasOwn(ctx.store.get().egressors, id)) throw new Refusal(`egressor ${id} does not exist`);
    const key = randomBytes(32).toString("base64url");
    await save(ctx, (state) => ({ ...state, egressors: { ...state.egressors, [id]: { key } } }), { key });
    return ok({ key });
  },

  async "egressor-delete"(ctx, args) {
    const id = string(args, "id");
    if (!Object.hasOwn(ctx.store.get().egressors, id)) throw new Refusal(`egressor ${id} does not exist`);
    await keepVersion(ctx, ctx.store.get().grants);
    await save(ctx, (state) => ({ ...state, egressors: withoutKeys(state.egressors, id), grants: withoutKeys(state.grants, id) }));
    return ok();
  },

  async "credential-create"(ctx, args) {
    const name = string(args, "name");
    if (Object.hasOwn(ctx.store.get().credentials, name)) throw new Refusal(`credential ${name} already exists`);
    const issuer = string(args, "issuer");
    if (Object.hasOwn(OAUTH_ISSUERS, issuer)) throw new Refusal(`issuer ${issuer} is an OAuth login, not a key`);
    const entry = { kind: "key", issuer, key: string(args, "key") };
    await save(ctx, (state) => ({ ...state, credentials: { ...state.credentials, [name]: entry } }));
    return ok({}, {}, () => ctx.check(name));
  },

  async "credential-replace"(ctx, args) {
    const name = string(args, "name");
    if (ctx.store.get().credentials[name]?.kind !== "key") throw new Refusal(`credential ${name} is not a key credential`);
    const key = string(args, "key");
    try {
      await save(ctx, (state) => ({ ...state, credentials: { ...state.credentials, [name]: { ...state.credentials[name], key } } }));
    } finally {
      // Memory swaps before the write, so a failed write still leaves the new key live; the old key's last reply goes either way.
      if (ctx.store.get().credentials[name]?.key === key) ctx.usage.forget(name);
    }
    return ok({}, {}, () => ctx.check(name));
  },

  async "google-client-set"(ctx, args) {
    const clientId = string(args, "clientId");
    const clientSecret = string(args, "clientSecret");
    const current = ctx.store.get();
    const previous = current.googleClient?.clientId;
    const googleLogin = Object.values(current.credentials).some((entry) => entry.kind === "oauth" && entry.issuer === "google");
    if (previous !== undefined && previous !== clientId && googleLogin) {
      throw new Refusal("remove Google logins before changing the OAuth client");
    }
    const googleClient = { clientId, clientSecret };
    await save(ctx, (state) => validate({ ...state, googleClient }));
    return ok();
  },

  async "credential-delete"(ctx, args) {
    const name = string(args, "name");
    if (!Object.hasOwn(ctx.store.get().credentials, name)) throw new Refusal(`credential ${name} does not exist`);
    ctx.logins.cancel(name);
    try {
      await save(ctx, (state) => ({ ...state, credentials: withoutKeys(state.credentials, name) }));
    } finally {
      ctx.oauth.forget(name);
      ctx.usage.forget(name);
    }
    return ok();
  },

  async "credential-check"(ctx, args) {
    const name = string(args, "name");
    if (!Object.hasOwn(ctx.store.get().credentials, name)) throw new Refusal(`credential ${name} does not exist`);
    return ok({}, {}, () => ctx.check(name));
  },

  async "login-start"({ logins }, args) {
    const { id, ...shown } = await asRefusal(() => logins.start({ name: string(args, "name"), issuer: string(args, "issuer") }));
    return ok({ login: id, ...shown });
  },

  async "login-complete"({ logins }, args) {
    return ok({}, {}, await asRefusal(() => logins.complete(string(args, "login"), args.pasted)));
  },

  async "login-status"({ logins }, args) {
    return ok(logins.status(string(args, "login")));
  },

  async export({ store, passwords, log }, args) {
    const password = string(args, "password");
    if (!(await passwords.matches((await passwords.stored()) ?? "", password))) throw new Refusal("wrong password", 401);
    const state = store.get();
    log(JSON.stringify({ ts: new Date().toISOString(), event: "console-export", egressors: Object.keys(state.egressors).length, credentials: Object.keys(state.credentials).length }));
    return { body: state, headers: { "content-disposition": 'attachment; filename="egress-state.json"', "cache-control": "no-store" } };
  },

  async import(ctx, args) {
    const { egressors, credentials } = ctx.store.get();
    if (Object.keys(egressors).length > 0 || Object.keys(credentials).length > 0) throw new Refusal("this router is not fresh; import needs no egressors and no credentials", 409);
    if (!plain(args.state)) throw new Refusal("state: must be an object");
    await save(ctx, () => args.state);
    return ok();
  },

  async "inspector-list"({ inspector }) {
    if (!inspector) throw new Refusal("inspector unavailable", 503);
    return ok({ limit: inspector.limit(), maxLimit: inspector.maxLimit, count: inspector.count(), stats: inspector.stats(), entries: inspector.list() });
  },

  async "inspector-entry"({ inspector }, args) {
    if (!inspector) throw new Refusal("inspector unavailable", 503);
    if (!Number.isInteger(args.seq) || args.seq < 1) throw new Refusal("seq: must be a positive integer");
    const entry = inspector.get(args.seq);
    if (!entry) throw new Refusal("entry not found", 404);
    return ok({ entry });
  },

  async "inspector-config"({ inspector }, args) {
    if (!inspector) throw new Refusal("inspector unavailable", 503);
    if (!Number.isInteger(args.limit) || args.limit < 0 || args.limit > inspector.maxLimit) {
      throw new Refusal(`limit: must be an integer between 0 and ${inspector.maxLimit}`);
    }
    return ok({ ...inspector.setLimit(args.limit), maxLimit: inspector.maxLimit });
  },

  async "inspector-clear"({ inspector }) {
    if (!inspector) throw new Refusal("inspector unavailable", 503);
    return ok({ ...inspector.clear(), maxLimit: inspector.maxLimit });
  },
};

export const OPEN_OPS = new Set(["password", "login"]);
