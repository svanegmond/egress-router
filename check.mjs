import { reason, tokenOf } from "./credentials.mjs";
import { OAUTH_ISSUERS } from "./oauth.mjs";
import { KEY_ISSUERS } from "./upstreams.mjs";

const CHECK_TIMEOUT_MS = 10_000;
const BODY_CAP = 256 * 1024;

const specOf = (issuer) => (Object.hasOwn(OAUTH_ISSUERS, issuer) ? OAUTH_ISSUERS : KEY_ISSUERS)[issuer];

/** The JSON in a reply body read up to `BODY_CAP` bytes, or undefined when it is longer, unreadable or not JSON. The rest of the body is cancelled. */
async function readJson(res) {
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > BODY_CAP) return undefined;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * `checkCredential(name)` sends the credential's issuer check (see `KEY_ISSUERS` and `OAUTH_ISSUERS`) with the value
 * forwarding would send, and records the reply status as the credential's last reply. It answers `{ status, seen? }` (`seen` is the credential's record now: status, times and window numbers), or
 * `{ error }` when the value could not be had or the request threw (nothing is recorded then). It is not a router
 * request, so it is not counted. When the issuer declares `windows(body)` a 2xx reply body is read (capped) for subscription
 * windows in percent used, kept like the ones headers carry; nothing else of the body, the value and the request ever leaves it.
 */
export function createCheck({ store, values, usage, fetch = globalThis.fetch }) {
  return async function checkCredential(name) {
    const sent = store.get().credentials[name];
    let value;
    try {
      value = await values.value(name);
    } catch (error) {
      return { error: reason(error) };
    }
    const spec = specOf(sent.issuer);
    const { url, method = "GET", headers, body } = spec.check(value);
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    } catch (error) {
      return { error: error?.name === "TimeoutError" ? "timed out" : "upstream unreachable" };
    }
    let windows;
    if (spec.windows && res.ok) windows = spec.windows(await readJson(res));
    else await res.body?.cancel().catch(() => {});
    // A reply to a token since replaced, refreshed or deleted says nothing about the credential as it is now.
    const held = store.get().credentials[name];
    if (held && tokenOf(held) === value.token) usage.reply(name, res.status, res.headers, undefined, windows);
    return { status: res.status, seen: usage.seen(name) };
  };
}
