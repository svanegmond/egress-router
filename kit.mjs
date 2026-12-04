import { secretsEqual } from "./auth.mjs";

/** One allowed request shape: a method list (null for any) and a pattern for the path after the upstream's prefix. */
export const rule = (methods, path) => Object.freeze({ methods, path });
export const ID = "[A-Za-z0-9_-]+";
export const at = (source) => new RegExp(`^${source}(\\?.*)?$`);

/** A rule as a person reads it: `GET gmail/v1/users/me/messages/{id}`, `any api/v1/...`. A trailing optional query is dropped. */
export function describeRule({ methods, path }) {
  const shown = path.source
    .replaceAll("\\/", "/")
    .replace(/^\^/, "")
    .replace(/(\(\\\?\.\*\)\?|\(\\\?\|\$\))?\$$/, "")
    .replaceAll(ID, "{id}")
    .replaceAll("[^?/]+", "{range}")
    .replaceAll("\\?", "?")
    .replace(/\/$/, "/…");
  return `${methods === null ? "ANY" : methods.join(" ")} ${shown}`;
}

export function permitted(rules, method, rest) {
  return rules.some((entry) => (entry.methods === null || entry.methods.includes(method)) && entry.path.test(rest));
}

/** Throws naming the first two labels whose values are equal, never a value. `pairs` is `[label, value][]`. */
export function assertDistinct(pairs) {
  for (let i = 0; i < pairs.length; i++) {
    for (let j = i + 1; j < pairs.length; j++) {
      if (secretsEqual(pairs[i][1], pairs[j][1])) throw new Error(`${pairs[i][0]} and ${pairs[j][0]} hold the same value`);
    }
  }
}

/** A short code for a thrown error, safe to log and return: its (or its cause's) `code`, else "upstream". */
export function errorCode(err) {
  const code = err?.cause?.code || err?.code;
  return typeof code === "string" && code.length > 0 ? code : "upstream";
}
