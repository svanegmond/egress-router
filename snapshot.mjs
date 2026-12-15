import { describeRule } from "./kit.mjs";
import { OAUTH_ISSUERS } from "./oauth.mjs";
import { holding, missingCredentials } from "./state.mjs";
import { KEY_ISSUERS, UPSTREAMS } from "./upstreams.mjs";

/**
 * The router's view of itself, computed on request from its state, counters and usage record. It carries no secret or
 * credential value; `/routes`, the console and the tests read it and nothing keeps a copy. A credential's `status` is
 * `present`, `failing` (its last OAuth refresh failed) or `missing` (a grant names it and the state lacks it, so its
 * `kind` is null and its issuer is the one its upstream needs). `seen` is what the router has seen of it (`{ status?, at?, renewed?, windows?, windowsAt? }`, see `usage.mjs`), absent before anything. `fresh` is true while there are no egressors and no
 * credentials, which is when an import is accepted. `keyIssuers` are the upstream issuers a pasted key may be for;
 * `oauthIssuers` are the ones with a console login.
 * The grant `versions` are not here: they are files, so the console adds them when it serves the snapshot.
 */
export function snapshot(state, { usage, oauth }) {
  const issuerNeeded = (name) => Object.values(state.grants).flatMap((held) => Object.entries(held)).find(([, grant]) => grant.credential === name)[0];
  return {
    googleClientConfigured: state.googleClient !== undefined,
    keyIssuers: Object.keys(KEY_ISSUERS),
    oauthIssuers: Object.keys(OAUTH_ISSUERS).map((id) => ({ id })),
    quotaIssuers: Object.entries({ ...KEY_ISSUERS, ...OAUTH_ISSUERS }).filter(([, spec]) => spec.windows).map(([id]) => id),
    fresh: Object.keys(state.egressors).length === 0 && Object.keys(state.credentials).length === 0,
    egressors: Object.keys(state.egressors).map((id) => ({ id })),
    upstreams: UPSTREAMS.map(({ id, prefix, issuer, permissions }) => ({
      id,
      prefix,
      issuer,
      permissions: Object.fromEntries(Object.entries(permissions).map(([name, rules]) => [name, rules.map(describeRule)])),
    })),
    credentials: [
      ...Object.entries(state.credentials).map(([name, { kind, issuer }]) => ({ name, kind, issuer, status: oauth.outcome(name) === "failure" ? "failing" : "present", ...(usage.seen(name) && { seen: usage.seen(name) }) })),
      ...missingCredentials(state).map((name) => ({ name, kind: null, issuer: issuerNeeded(name), status: "missing", ...(usage.seen(name) && { seen: usage.seen(name) }) })),
    ],
    grants: structuredClone(state.grants),
    today: usage.today(),
    hour: usage.hour(),
    usage: usage.rows(),
  };
}

/** The `GET /routes` reply for one egressor: each upstream it holds, in table order, with its prefix and the permissions held. */
export function routesFor(state, egressor) {
  return UPSTREAMS.flatMap((upstream) => {
    const held = holding(state, egressor, upstream);
    return held ? [{ id: upstream.id, prefix: upstream.prefix, permissions: [...held.permissions] }] : [];
  });
}
