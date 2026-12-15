import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertDistinct } from "./kit.mjs";
import { OAUTH_ISSUERS } from "./oauth.mjs";
import { KEY_ISSUERS, UPSTREAMS, upstreamById } from "./upstreams.mjs";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KEY = /^[A-Za-z0-9_-]{16,}$/;
const OPAQUE = /^\S+$/;

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function object(value, where, allowed) {
  if (!plain(value)) throw new Error(`${where}: must be an object`);
  for (const field of Object.keys(value)) if (!allowed.includes(field)) throw new Error(`${where}.${field}: unknown field`);
  return value;
}

function text(value, where, pattern, rule) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${where}: ${rule}`);
  return value;
}

const present = (value, where) => text(value, where, /\S/, "must be a non-empty string");

function named(map, where, entry) {
  if (!plain(map)) throw new Error(`${where}: must be an object`);
  return Object.fromEntries(
    Object.entries(map).map(([name, value]) => {
      if (!NAME.test(name)) throw new Error(`${where}.${name}: name must be lowercase letters, digits and single dashes`);
      return [name, entry(value, `${where}.${name}`)];
    }),
  );
}

function credential(value, where) {
  if (!plain(value)) throw new Error(`${where}: must be an object`);
  if (value.kind === "key") {
    object(value, where, ["kind", "issuer", "key"]);
    if (!Object.hasOwn(KEY_ISSUERS, value.issuer)) throw new Error(`${where}.issuer: unknown issuer`);
    return { kind: "key", issuer: value.issuer, key: text(value.key, `${where}.key`, OPAQUE, "must be a non-empty string without whitespace") };
  }
  if (value.kind === "oauth") {
    if (!Object.hasOwn(OAUTH_ISSUERS, value.issuer)) throw new Error(`${where}.issuer: no OAuth login for this issuer`);
    object(value, where, ["kind", "issuer", "access", "refresh", "expires", "accountId"]);
    if (typeof value.expires !== "number" || !Number.isFinite(value.expires)) throw new Error(`${where}.expires: must be a number`);
    return {
      kind: "oauth",
      issuer: value.issuer,
      access: present(value.access, `${where}.access`),
      refresh: present(value.refresh, `${where}.refresh`),
      expires: value.expires,
      ...(value.accountId !== undefined && { accountId: present(value.accountId, `${where}.accountId`) }),
    };
  }
  throw new Error(`${where}.kind: must be "key" or "oauth"`);
}

/** The issuers some upstream declares; a grant is keyed by one. */
const ISSUERS = new Set(UPSTREAMS.map((upstream) => upstream.issuer));

/**
 * One grant: an egressor's access through one issuer, `{ credential, upstreams: { <upstream id>: [permission, ...] } }`.
 * Every upstream it lists must be that issuer's, and each holds at least one of its declared permissions (kept in
 * declared order). A grant holds at least one upstream, so revoking the last one removes the grant.
 */
function grant(value, where, issuer) {
  if (!ISSUERS.has(issuer)) throw new Error(`${where}: unknown issuer`);
  object(value, where, ["credential", "upstreams"]);
  const credential = text(value.credential, `${where}.credential`, NAME, "must be a credential name");
  if (!plain(value.upstreams) || Object.keys(value.upstreams).length === 0) throw new Error(`${where}.upstreams: needs at least one upstream`);
  const upstreams = Object.fromEntries(Object.entries(value.upstreams).map(([upstreamId, permissions]) => {
    const at = `${where}.upstreams.${upstreamId}`;
    const upstream = upstreamById(upstreamId);
    if (!upstream) throw new Error(`${at}: unknown upstream`);
    if (upstream.issuer !== issuer) throw new Error(`${at}: ${upstreamId} is reached with ${upstream.issuer}, not ${issuer}`);
    if (!Array.isArray(permissions) || permissions.length === 0) throw new Error(`${at}: needs at least one permission`);
    for (const permission of permissions) {
      if (!Object.hasOwn(upstream.permissions, permission)) {
        throw new Error(`${at}: unknown permission "${permission}" (expected ${Object.keys(upstream.permissions).join(", ")})`);
      }
    }
    return [upstreamId, Object.keys(upstream.permissions).filter((name) => permissions.includes(name))];
  }));
  return { credential, upstreams };
}

/**
 * The router's whole state, checked. Pure: returns the parsed state (permissions in each upstream's declared order) or
 * throws one error naming the field, never a value. A fresh router has no `metricsKey`, and `/metrics` then answers
 * 407 to everyone. A grant may name a credential that is not there; that grant
 * answers 503 until it is (see `missingCredentials`).
 */
export function validate(state) {
  object(state, "state", ["metricsKey", "googleClient", "egressors", "credentials", "grants"]);
  const metricsKey = state.metricsKey === undefined ? undefined : text(state.metricsKey, "metricsKey", OPAQUE, "must be a non-empty string without whitespace");
  const rawGoogleClient = state.googleClient;
  if (rawGoogleClient !== undefined) object(rawGoogleClient, "googleClient", ["clientId", "clientSecret"]);
  const googleClient = rawGoogleClient === undefined
    ? undefined
    : { clientId: present(rawGoogleClient.clientId, "googleClient.clientId"), clientSecret: present(rawGoogleClient.clientSecret, "googleClient.clientSecret") };
  const egressors = named(state.egressors, "egressors", (value, where) => {
    object(value, where, ["key"]);
    return { key: text(value.key, `${where}.key`, KEY, "must be 16 or more letters, digits, - or _") };
  });
  const credentials = named(state.credentials, "credentials", credential);
  for (const [name, entry] of Object.entries(credentials)) {
    if (entry.kind === "oauth" && entry.issuer === "google" && googleClient === undefined) throw new Error(`credentials.${name}.issuer: issuer google is not configured`);
  }
  const grants = named(state.grants, "grants", (value, where) => {
    if (!plain(value)) throw new Error(`${where}: must be an object`);
    return Object.fromEntries(Object.entries(value).map(([issuer, spec]) => [issuer, grant(spec, `${where}.${issuer}`, issuer)]));
  });
  for (const [egressor, held] of Object.entries(grants)) {
    if (!Object.hasOwn(egressors, egressor)) throw new Error(`grants.${egressor}: no such egressor`);
    for (const [issuer, { credential: name }] of Object.entries(held)) {
      const found = Object.hasOwn(credentials, name) ? credentials[name] : undefined;
      if (found && found.issuer !== issuer) throw new Error(`grants.${egressor}.${issuer}.credential: ${name} is for ${found.issuer}`);
    }
  }
  assertDistinct(Object.entries(credentials).flatMap(([name, entry]) => (entry.kind === "key" ? [[`credential ${name}`, entry.key]] : [])));
  assertDistinct([...(metricsKey === undefined ? [] : [["the metrics key", metricsKey]]), ...Object.entries(egressors).map(([id, { key }]) => [`egressor ${id}`, key])]);
  return { ...(metricsKey !== undefined && { metricsKey }), ...(googleClient !== undefined && { googleClient }), egressors, credentials, grants };
}

/** What an egressor holds on one upstream, `{ permissions, credential }`, or undefined. */
export function holding(state, egressor, upstream) {
  const grant = state.grants[egressor]?.[upstream.issuer];
  const permissions = grant?.upstreams[upstream.id];
  return permissions && { permissions, credential: grant.credential };
}

/** The credential names some grant names that the state does not hold, once each. */
export function missingCredentials(state) {
  const granted = new Set(Object.values(state.grants).flatMap((held) => Object.values(held).map((spec) => spec.credential)));
  return [...granted].filter((name) => !Object.hasOwn(state.credentials, name)).sort();
}

/**
 * The state in memory is the truth; requests read `get()`. `update(change)` validates the next state, swaps it into
 * memory, then saves the whole state to a temp file beside `file` and renames it. Saves run one at a time. A failed
 * save is logged and counted, and the next save writes the whole state again; the promise `update` returns settles
 * once its save has been tried, with null when it landed or the failure's error code. `dir` is the state directory.
 */
function createStateStore({ file, state, warn = (line) => console.error(line) }) {
  let current = state;
  let failed = 0;
  let sequence = 0;
  let tail = Promise.resolve();

  async function write() {
    const temp = join(dirname(file), `.state-${process.pid}-${++sequence}.tmp`);
    try {
      await writeFile(temp, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
      await rename(temp, file);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  return {
    dir: dirname(file),
    get: () => current,
    failedSaves: () => failed,
    update(change) {
      current = validate(change(current));
      tail = tail.then(write).then(
        () => null,
        (error) => {
          failed += 1;
          const code = error?.code ?? "error";
          warn(`state save failed (${code}); serving from memory, the next save writes the whole state`);
          return code;
        },
      );
      return tail;
    },
  };
}

/** Reads and validates the state file, or throws saying why, without quoting its content. */
export async function openState(file, { warn } = {}) {
  let source;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    throw new Error(`state file ${file} unreadable (${error?.code ?? "error"})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`state file ${file} is not JSON`);
  }
  try {
    return createStateStore({ file, state: validate(parsed), warn });
  } catch (error) {
    throw new Error(`state file ${file}: ${error.message}`);
  }
}
