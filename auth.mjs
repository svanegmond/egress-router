import { createHash, timingSafeEqual } from "node:crypto";

export function secretsEqual(a, b) {
  const left = createHash("sha256").update(String(a), "utf8").digest();
  const right = createHash("sha256").update(String(b), "utf8").digest();
  return timingSafeEqual(left, right);
}

function bearerToken(value) {
  if (typeof value !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match ? match[1] : null;
}

function apiKeyToken(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^\S+$/.test(trimmed) ? trimmed : null;
}

/**
 * A route-shaped token `<header>.<payload>.<key>` carries the egressor key in its last segment. Clients that
 * parse their key as a JWT (Codex) or sniff its shape (Claude OAuth) need that shape. It is honored only with three non-empty segments. Egressor keys never contain a dot.
 * `egressors` is the state's `{ <id>: { key } }`.
 *
 * Origin egressors present their key as `Authorization: Bearer` (OpenAI-style clients) or as `x-api-key`
 * (the Anthropic Messages client). When Authorization is present it alone decides: a bad Bearer never falls
 * back to x-api-key.
 */
export function authenticate(headers, egressors) {
  let presented;
  if (headers.authorization !== undefined) presented = bearerToken(headers.authorization);
  else presented = apiKeyToken(headers.xApiKey);
  if (presented == null || presented === "") return null;
  const segments = presented.split(".");
  const shaped = segments.length === 3 && segments.every((segment) => segment !== "");
  const candidate = shaped ? segments[2] : presented;
  let id = null;
  for (const [egressor, { key }] of Object.entries(egressors)) {
    if (!secretsEqual(candidate, key)) continue;
    id = egressor;
  }
  return id;
}
