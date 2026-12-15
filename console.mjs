import { readFile, readdir } from "node:fs/promises";
import { extname } from "node:path";
import { OPEN_OPS, OPS, Refusal, openGrantVersions } from "./console-ops.mjs";
import { createCheck } from "./check.mjs";
import { LoginError, createLogins } from "./logins.mjs";
import { createPasswords } from "./console-password.mjs";
import { snapshot } from "./snapshot.mjs";

const MAX_BODY = 1_000_000;
const PAGES = new URL("./console/", import.meta.url);
const HOME = "usage.html";
const LOGIN = "login.html";
const SNAPSHOT = "snapshot.js";
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

function write(res, status, headers, body) {
  const bytes = Buffer.from(body);
  res.writeHead(status, {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cross-origin-resource-policy": "same-origin",
    "content-length": bytes.length,
    ...headers,
  });
  res.end(bytes);
}

const writeJson = (res, status, value, headers = {}) => write(res, status, { "content-type": "application/json", ...headers }, `${JSON.stringify(value)}\n`);

/** Reads the whole body, keeping at most `MAX_BODY` bytes; null when it was longer (the rest is drained, so the reply reaches the client). */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on("end", () => resolve(size <= MAX_BODY ? Buffer.concat(chunks) : null));
    req.on("error", () => resolve(null));
  });
}

/** The pages the console may serve: every file in `egress/console/` at start, by name. A URL is only ever looked up here, never joined to a path. */
async function loadPages() {
  const names = await readdir(PAGES);
  return new Map(await Promise.all(names.map(async (name) => [name, { type: TYPES[extname(name)] ?? "application/octet-stream", body: await readFile(new URL(name, PAGES), "utf8") }])));
}

/**
 * The operator console under `/console` (see `egress/AGENTS.md`). `createConsole` returns `{ onConsole(req, res), close() }`; the
 * listener hands it every URL starting with `/console`, and it never touches egressor auth or the request counters.
 * Pages and `POST /console/api` need the cookie, except the login page, its two assets and the `password` and `login` ops.
 */
export async function createConsole({ store, oauth, values, usage, inspector, log, fetch, publicOrigin, logins: loginOptions }) {
  const pages = await loadPages();
  const passwords = createPasswords(store.dir);
  const versions = openGrantVersions(store.dir);
  const check = createCheck({ store, values, usage, fetch });
  const logins = createLogins({ store, oauth, usage, check, fetch, log, publicOrigin, now: loginOptions?.now, ttlMs: loginOptions?.ttlMs, sleeper: loginOptions?.sleeper });
  const ctx = { store, oauth, usage, inspector, check, logins, versions, passwords, log };
  let queue = Promise.resolve();
  const oneAtATime = (job) => {
    const run = queue.then(job);
    queue = run.catch(() => {});
    return run;
  };

  async function runOp(req, res, signedIn) {
    if (req.headers["x-egress-console"] !== "1") {
      req.resume();
      return writeJson(res, 403, { error: "x-egress-console header required" });
    }
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      req.resume();
      return writeJson(res, 415, { error: "content-type must be application/json" });
    }
    const raw = await readBody(req);
    if (raw === null) return writeJson(res, 413, { error: "body too large" });
    let args;
    try {
      args = JSON.parse(raw.toString("utf8"));
    } catch {
      return writeJson(res, 400, { error: "body is not JSON" });
    }
    const handler = typeof args?.op === "string" && Object.hasOwn(OPS, args.op) ? OPS[args.op] : undefined;
    if (!handler) return writeJson(res, 400, { error: "unknown op" });
    if (!OPEN_OPS.has(args.op) && !signedIn) return writeJson(res, 401, { error: "not signed in" });
    try {
      const { body, headers, after } = await oneAtATime(() => handler(ctx, args));
      if (after) body.check = await after();
      writeJson(res, 200, body, headers);
    } catch (error) {
      if (error instanceof Refusal) return writeJson(res, error.status, { ...error.body, error: error.message });
      log(JSON.stringify({ ts: new Date().toISOString(), event: "console-error", op: args.op, error: error?.code ?? "error" }));
      writeJson(res, 500, { error: "internal error" });
    }
  }

  async function snapshotScript() {
    const files = await versions.list();
    const view = {
      ...snapshot(store.get(), { usage, oauth }),
      inspector: inspector ? { limit: inspector.limit(), maxLimit: inspector.maxLimit, count: inspector.count() } : { limit: 0, maxLimit: 500, count: 0 },
      versions: await Promise.all(files.map(async (file) => ({ file, grants: await versions.read(file) }))),
    };
    return `window.SNAPSHOT=${JSON.stringify(view)};\n`;
  }

  async function onConsole(req, res) {
    const url = new URL(req.url ?? "/", "http://console");
    const { pathname } = url;
    if (pathname === "/console") return write(res, 308, { location: "/console/" }, "");
    const name = pathname === "/console/" ? HOME : pathname.startsWith("/console/") ? pathname.slice("/console/".length) : "";
    const contents = await passwords.stored();
    const signedIn = passwords.signedIn(req.headers.cookie, contents);
    if (req.method === "POST") {
      if (name !== "api") return writeJson(res, 404, { error: "not found" });
      return runOp(req, res, signedIn);
    }
    if (req.method !== "GET") return write(res, 405, { allow: "GET, POST", "content-type": "text/plain" }, "Method Not Allowed\n");
    if (name === "oauth/callback") {
      if (!signedIn) return write(res, 401, { "content-type": "text/plain" }, "not signed in\n");
      const result = new URLSearchParams();
      try {
        const credential = await logins.callback(url.searchParams.get("state"), url.searchParams.get("code"), url.searchParams.get("error"));
        result.set("login", "success");
        result.set("name", credential);
      } catch (error) {
        result.set("login", "error");
        result.set("error", error instanceof LoginError ? error.message : "Google login failed; start again");
        if (!(error instanceof LoginError)) log(JSON.stringify({ ts: new Date().toISOString(), event: "console-error", op: "oauth-callback", error: error?.code ?? "error" }));
      }
      return write(res, 303, { location: `/console/credentials.html?${result}`, "cache-control": "no-store" }, "");
    }
    if (name === SNAPSHOT) {
      if (!signedIn) return write(res, 401, { "content-type": "text/plain" }, "not signed in\n");
      return write(res, 200, { "content-type": TYPES[".js"], "cache-control": "no-store" }, await snapshotScript());
    }
    const page = pages.get(name);
    if (!page || name === LOGIN) return write(res, 404, { "content-type": "text/plain" }, "Not Found\n");
    const html = page.type === TYPES[".html"];
    if (html && !signedIn) {
      const mode = contents === null ? "set" : "login";
      return write(res, 200, { "content-type": page.type, "cache-control": "no-store" }, pages.get(LOGIN).body.replace("{{mode}}", mode));
    }
    write(res, 200, { "content-type": page.type, "cache-control": "no-cache" }, page.body);
  }

  return { onConsole, close: logins.close };
}
