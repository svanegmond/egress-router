import assert from "node:assert/strict";
import { dirname } from "node:path";
import { listen } from "../../server.mjs";
import { createUsage } from "../../usage.mjs";
import { fixtureStore } from "./egress-state.mjs";

export const PASSWORD = "console-test-password-1";

/** A router on a fixture state, an upstream stub that answers 200, and helpers that talk to it over HTTP. */
export async function start({ edit, upstream, usage = createUsage(), options = {} } = {}) {
  const { store, file } = await fixtureStore(edit);
  const logs = [];
  const seen = [];
  const server = await listen(store, {
    usage,
    ...options,
    port: 0,
    host: "127.0.0.1",
    log: (line) => logs.push(line),
    fetch: async (url, init) => {
      seen.push(String(url));
      return (await upstream?.(String(url), init)) ?? new Response("{}", { status: 200 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const dir = dirname(file);
  const raw = (path, { method = "GET", headers = {}, body, redirect } = {}) =>
    fetch(`${base}${path}`, { method, headers, body, ...(redirect !== undefined && { redirect }) });
  const op = (body, { cookie, headers = {} } = {}) =>
    fetch(`${base}/console/api`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-egress-console": "1", ...(cookie && { cookie }), ...headers },
      body: JSON.stringify(body),
    });
  const signIn = async () => {
    const res = await op({ op: "password", password: PASSWORD });
    assert.equal(res.status, 200);
    return res.headers.get("set-cookie").split(";")[0];
  };
  const act = async (cookie, body) => {
    const res = await op(body, { cookie });
    return { status: res.status, body: await res.json() };
  };
  const snapshot = async (cookie) => {
    const res = await raw("/console/snapshot.js", { headers: { cookie } });
    assert.equal(res.status, 200);
    return JSON.parse((await res.text()).replace(/^window\.SNAPSHOT=/, "").replace(/;\s*$/, ""));
  };
  const egress = (key, path) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
  return { store, file, dir, logs, seen, server, base, raw, op, act, signIn, snapshot, egress };
}
