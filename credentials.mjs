import { OAuthUnavailable } from "./oauth.mjs";
import { errorCode } from "./kit.mjs";

export class CredentialMissing extends Error {
  constructor(name) {
    super(`credential ${name} is missing`);
    this.code = "no-credential";
  }
}

/**
 * The read side over the router's in-memory state, and the only place a credential's value is read. `value(name)` is what
 * to send upstream, `{ token, accountId? }`: a key as stored, an OAuth login as `oauth` keeps it fresh. A name the
 * state does not hold throws `CredentialMissing`, so only the grants naming it fail.
 */
export function credentialSource(store, oauth) {
  const entry = (name) => {
    const { credentials } = store.get();
    return Object.hasOwn(credentials, name) ? credentials[name] : undefined;
  };
  return {
    async value(name) {
      const found = entry(name);
      if (!found) throw new CredentialMissing(name);
      if (found.kind === "key") return { token: found.key };
      const { access, accountId } = await oauth.credential(name);
      return { token: access, accountId };
    },
  };
}

/** The token a stored credential sends: a key's key, a login's access token. */
export const tokenOf = (entry) => (entry.kind === "key" ? entry.key : entry.access);

/** Why a credential's value could not be had, safe to log and return: the message for the two fixed-text failures, else a code. */
export const reason = (err) => (err instanceof OAuthUnavailable || err instanceof CredentialMissing ? err.message : errorCode(err));
