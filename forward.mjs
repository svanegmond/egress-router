import { Readable } from "node:stream";

const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
  "x-api-key",
  "content-length",
  "chatgpt-account-id",
]);

function headerValue(value) {
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "string") return value;
  return undefined;
}

function connectionNames(headers) {
  const extra = new Set();
  for (const name of String(headers.connection ?? "").split(",")) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) extra.add(trimmed);
  }
  return extra;
}

function forwardHeaders(headers, host, credentialHeaders) {
  const named = connectionNames(headers);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (HOP.has(lower) || named.has(lower)) continue;
    const text = headerValue(value);
    if (text == null || text === "") continue;
    out[lower] = text;
  }
  out.host = host;
  out["accept-encoding"] = "identity";
  for (const [name, value] of Object.entries(credentialHeaders)) out[name.toLowerCase()] = value;
  return out;
}

function responseHeaders(headers) {
  const out = {};
  headers.forEach((value, name) => {
    if (!HOP.has(name.toLowerCase())) out[name] = value;
  });
  return out;
}

/**
 * One request pipeline for every granted upstream: copy the caller's headers minus hop-by-hop headers and any
 * credential the caller presented, add the target's own credential headers, stream the body up and the
 * response back. `target` (from `request.mjs`'s `target()`) says where and how: `origin`+`path` resolve the
 * upstream URL and the resolved path must stay inside `base`; `credentialHeaders` is what proves the request
 * to upstream (Authorization, and for Codex, chatgpt-account-id).
 */
export async function forward(target, request, fetchImpl = globalThis.fetch) {
  const upstream = new URL(target.path, target.origin);
  if (upstream.origin !== target.origin || !upstream.pathname.startsWith(target.base)) {
    throw new Error("upstream origin mismatch");
  }
  const init = {
    method: request.method,
    headers: forwardHeaders(request.headers, upstream.host, target.credentialHeaders),
    redirect: "manual",
  };
  if (request.method === "GET" || request.method === "HEAD") {
    request.body?.resume?.();
  } else {
    init.body = Readable.toWeb(request.body);
    init.duplex = "half";
  }
  const res = await fetchImpl(upstream.href, init);
  return {
    status: res.status,
    headers: responseHeaders(res.headers),
    body: res.body,
  };
}
