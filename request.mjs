import { permitted } from "./kit.mjs";
import { holding } from "./state.mjs";
import { UPSTREAMS } from "./upstreams.mjs";

const UNSAFE = /\s|\\|\.\.|%2e|%2f|%5c|%00/i;
const BAD = Object.freeze({ kind: "bad" });

/**
 * Decides one inbound request, the same way for every upstream: the prefix picks the upstream, the egressor's grant
 * must hold a permission with a rule for the method and path. `bad` is malformed or leaves `origin + base`
 * (400); `deny` is well-formed but not this egressor's, and carries the upstream when one matched (403); `forward` says
 * which upstream to call, with which credential, and the path after the prefix.
 */
export function authorize(state, egressor, method, url) {
  if (typeof url !== "string" || url.length === 0) return BAD;
  if (UNSAFE.test(url.split("?", 1)[0])) return BAD;
  const upstream = UPSTREAMS.find((entry) => url.startsWith(`${entry.prefix}/`));
  if (!upstream) return BAD;
  const rest = url.slice(upstream.prefix.length + 1);
  if (rest === "" || rest.startsWith("?") || rest.startsWith("/")) return BAD;
  const resolved = new URL(rest, upstream.origin + upstream.base);
  if (resolved.origin !== upstream.origin || !resolved.pathname.startsWith(upstream.base)) return BAD;
  const grant = holding(state, egressor, upstream);
  if (!grant) return { kind: "deny", upstream, reason: `no grant for upstream ${upstream.id}` };
  const allowed = grant.permissions.some((name) => permitted(upstream.permissions[name], method, rest));
  if (!allowed) {
    const granted = grant.permissions.length ? grant.permissions.join(", ") : "none";
    return { kind: "deny", upstream, reason: `${method} ${rest} not allowed by granted permissions [${granted}]` };
  }
  return { kind: "forward", upstream, credential: grant.credential, path: upstream.normalize?.(rest) ?? rest };
}

/**
 * The fetch coordinates for a `forward` decision: where the request goes, the base path it must stay inside
 * (checked again by `forward`, in case the caller bypassed `authorize()`), and the credential headers to add.
 * `value` is `{ token, accountId? }`.
 */
export function target(decision, value) {
  const { upstream } = decision;
  return {
    origin: upstream.origin,
    path: upstream.base + decision.path,
    base: upstream.base,
    credentialHeaders: upstream.headers(value),
  };
}
