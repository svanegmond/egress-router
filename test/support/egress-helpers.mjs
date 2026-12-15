import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { connect as connectTcp, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listen } from "../../server.mjs";
import { openUsage } from "../../usage.mjs";
import { start as startConsoleServer } from "./egress-console.mjs";
import { EGRESSOR_KEYS, METRICS_KEY, fixtureStore } from "./egress-state.mjs";

const encoder = new TextEncoder();

/** Starts a router on an ephemeral loopback port and registers `t.after(() => server.close())`. */
export async function startRouter(
  t,
  { edit, store: givenStore, usage, upstream, fetch: customFetch, options = {} } = {},
) {
  const opened = givenStore ? { store: givenStore, file: undefined } : await fixtureStore(edit);
  const { store, file } = opened;
  const dir = file ? dirname(file) : store.dir;
  const resolvedUsage = usage ?? await openUsage(join(dir, "usage.json"), { warn: () => {} });
  const logs = [];
  const seen = [];
  const server = await listen(store, {
    usage: resolvedUsage,
    port: 0,
    host: "127.0.0.1",
    log: (line) => logs.push(line),
    ...options,
    fetch:
      customFetch ??
      (async (url, init = {}) => {
        const body =
          init.body == null || typeof init.body === "string" || Buffer.isBuffer(init.body)
            ? init.body
            : Buffer.from(await new Response(init.body).arrayBuffer());
        const entry = {
          url: String(url),
          method: init.method,
          headers: Object.fromEntries(new Headers(init.headers)),
          redirect: init.redirect,
          body,
        };
        seen.push(entry);
        return (
          (await upstream?.(String(url), init, entry)) ??
          new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
        );
      }),
  });
  t?.after?.(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const call = (egressor, method, path, body, headers = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${EGRESSOR_KEYS[egressor] ?? egressor}`, ...headers },
      ...(body !== undefined && { body }),
    });
  const metrics = async (key = METRICS_KEY) => {
    const res = await fetch(`${base}/metrics`, key === undefined ? {} : { headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, text: await res.text() };
  };
  return { store, file, dir, usage: resolvedUsage, logs, seen, server, port: server.port, base, call, metrics, close: () => server.close() };
}

/** Starts a console-equipped router (via `egress-console.mjs`) and registers `t.after(() => r.server.close())`. */
export async function startConsole(t, opts = {}) {
  const router = await startConsoleServer(opts);
  t?.after?.(() => router.server.close());
  return router;
}

/** Creates a temp directory and removes it on `t.after`. */
export async function tempDir(t, prefix = "egress-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t?.after?.(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Sends a raw HTTP wire payload over TCP and resolves to the numeric HTTP status (or `0` on EOF without headers). */
export function rawStatus(port, text) {
  return new Promise((resolve, reject) => {
    const sock = connectTcp(port, "127.0.0.1", () => sock.write(text));
    let data = "";
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(code);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error("raw status timeout"));
    }, 3000);
    sock.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\r\n\r\n")) {
        finish(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0));
      }
    });
    sock.on("close", () => finish(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
    sock.on("error", (err) => {
      if (err.code === "ECONNRESET" || err.code === "EPIPE") return finish(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0));
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Sends an HTTP request via `node:http` without fetch's URL normalization or 407 proxy-auth error throwing. */
export function httpReq(baseOrPort, path, { method = "GET", headers = {}, body } = {}) {
  const port = typeof baseOrPort === "number" ? baseOrPort : Number(new URL(baseOrPort).port);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function until(check, what = "condition", ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function deferred() {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  return { held, release };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

export const sseData = (value) => `data: ${JSON.stringify(value)}`;
export const sse = (...frames) => frames.map((frame) => `${frame}\n\n`).join("");

/** An upstream reply streaming `pieces`, then ending (or failing with `fail`, or never ending with `hang`). */
export function streamed(pieces, { status = 200, headers = {}, fail = false, hang = false } = {}) {
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent < pieces.length) {
        controller.enqueue(typeof pieces[sent] === "string" ? encoder.encode(pieces[sent]) : pieces[sent]);
        sent += 1;
      } else if (fail) {
        controller.error(new Error("upstream broke"));
      } else if (!hang) {
        controller.close();
      } else {
        return new Promise(() => {});
      }
    },
  });
  return new Response(body, { status, headers });
}

/** Parses Prometheus text exposition into `{ metric, labels, value }` rows, skipping HELP/TYPE comments. */
export function parseMetrics(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)$/.exec(line);
    if (!match) throw new Error(`unparseable metrics line: ${line}`);
    const labels = {};
    if (match[2]) {
      for (const entry of match[2].slice(1, -1).matchAll(/([a-zA-Z0-9_]+)="((?:[^"\\]|\\.)*)"/g)) {
        labels[entry[1]] = entry[2].replace(/\\"/g, '"');
      }
    }
    rows.push({ metric: match[1], labels, value: Number(match[3]) });
  }
  return rows;
}

export function findMetric(rows, metric, labels) {
  return rows.find((row) => row.metric === metric && Object.entries(labels).every(([key, value]) => row.labels[key] === value));
}
