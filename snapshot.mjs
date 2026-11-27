import { OAUTH_ISSUERS } from "./oauth.mjs";
import { missingCredentials } from "./state.mjs";
import { KEY_ISSUERS, UPSTREAMS, upstreamById } from "./upstreams.mjs";

/**
 * The router's view of itself, computed on request from its state, counters and usage record. It carries no secret or
 * credential value; `/routes`, the console and the tests read it and nothing keeps a copy. A credential's `status` is
 * `present`, `failing` (its last OAuth refresh failed) or `missing` (a grant names it and the state lacks it, so its
 * `kind` is null and its issuer is the one its upstream needs). `seen` is what the router has seen of it (`{ status?, at?, renewed?, windows?, windowsAt? }`, see `usage.mjs`), absent before anything. `fresh` is true while there are no egressors and no
 * credentials, which is when an import is accepted. `keyIssuers` are the upstream issuers a pasted key may be for;
 * `oauthIssuers` are the ones with a console login.
 * The grant `versions` are not here: they are files, so the console adds them when it serves the snapshot.
 */
export function snapshot(state, { metrics, usage, oauth }) {
  const issuerNeeded = (name) => {
    const [upstream] = Object.values(state.grants).flatMap((held) => Object.entries(held).filter(([, spec]) => spec.credential === name).map(([id]) => id));
    return upstreamById(upstream).issuer;
  };
  return {
    googleClientConfigured: state.googleClient !== undefined,
    keyIssuers: Object.keys(KEY_ISSUERS),
    oauthIssuers: Object.keys(OAUTH_ISSUERS).map((id) => ({ id })),
    fresh: Object.keys(state.egressors).length === 0 && Object.keys(state.credentials).length === 0,
    egressors: Object.keys(state.egressors).map((id) => ({ id })),
    upstreams: UPSTREAMS.map(({ id, prefix, issuer, charge, permissions }) => ({ id, prefix, issuer, charge, permissions: Object.keys(permissions) })),
    credentials: [
      ...Object.entries(state.credentials).map(([name, { kind, issuer }]) => ({ name, kind, issuer, status: oauth.outcome(name) === "failure" ? "failing" : "present", ...(usage.seen(name) && { seen: usage.seen(name) }) })),
      ...missingCredentials(state).map((name) => ({ name, kind: null, issuer: issuerNeeded(name), status: "missing", ...(usage.seen(name) && { seen: usage.seen(name) }) })),
    ],
    grants: Object.entries(state.grants).flatMap(([egressor, held]) =>
      Object.entries(held).map(([upstream, { permissions, credential }]) => ({ egressor, upstream, permissions: [...permissions], credential })),
    ),
    requests: metrics.read("egress_requests_total").map(({ labels, value }) => ({ ...labels, count: value })),
    usage: usage.rows(),
  };
}

/** The `GET /routes` reply for one egressor: each upstream it holds, in table order, with its prefix and the permissions held. */
export function routesFor(view, egressor) {
  const held = new Map(view.grants.filter((grant) => grant.egressor === egressor).map((grant) => [grant.upstream, grant.permissions]));
  return view.upstreams.filter(({ id }) => held.has(id)).map(({ id, prefix }) => ({ id, prefix, permissions: held.get(id) }));
}
