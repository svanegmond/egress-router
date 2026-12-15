import { Readable, Transform } from "node:stream";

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

function connectionNames(connection) {
  const extra = new Set();
  for (const name of String(connection ?? "").split(",")) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) extra.add(trimmed);
  }
  return extra;
}

function forwardHeaders(headers, host, credentialHeaders) {
  const named = connectionNames(headers.connection);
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
  const named = connectionNames(headers.get("connection"));
  const out = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!HOP.has(lower) && !named.has(lower)) out[name] = value;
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
export async function forward(target, request, fetchImpl = globalThis.fetch, inspect) {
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
  } else if (inspect?.onRequestChunk) {
    const tee = new Transform({
      transform(chunk, _encoding, done) {
        inspect.onRequestChunk(chunk);
        done(null, chunk);
      },
    });
    request.body.on("error", (err) => tee.destroy(err));
    request.body.pipe(tee);
    init.body = Readable.toWeb(tee);
    init.duplex = "half";
  } else {
    init.body = Readable.toWeb(request.body);
    init.duplex = "half";
  }
  inspect?.onSent?.({ url: upstream.href, headers: init.headers });
  const res = await fetchImpl(upstream.href, init);
  return {
    status: res.status,
    headers: responseHeaders(res.headers),
    body: res.body,
  };
}
