import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { listen } from "./server.mjs";
import { createUsage } from "./usage.mjs";
import { EGRESSOR_KEYS, fixtureStore } from "./test/support/egress-state.mjs";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((path) => path && existsSync(path));

const NOW = new Date(2026, 10, 21, 12);
const USAGE_ROWS = [
  { day: "2026-11-21", egressor: "pi", upstream: "openrouter", input: 1000, cached: 500, credit: 0.5, byok: 0.25, allowance: 0 },
  { day: "2026-11-18", egressor: "main", upstream: "openrouter", input: 1000, cached: 0, credit: 2, byok: 0, allowance: 0 },
  { day: "2026-11-21", egressor: "main", upstream: "opencode-go", input: 0, cached: 0, credit: 0, byok: 0, allowance: 0.7 },
];

/** A headless Chrome driven over its DevTools socket. */
async function launchChrome() {
  const profile = await mkdtemp(join(tmpdir(), "egress-console-chrome-"));
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1600,1000", "--no-first-run", "--no-sandbox", "about:blank"], { stdio: "ignore" });
  let endpoint;
  for (let i = 0; i < 100 && !endpoint; i++) {
    await sleep(100);
    endpoint = await readFile(join(profile, "DevToolsActivePort"), "utf8").then((text) => `ws://127.0.0.1:${text.split("\n")[0]}${text.split("\n")[1]}`, () => undefined);
  }
  assert.ok(endpoint, "Chrome did not start");
  const ws = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("Chrome DevTools socket failed")), { once: true });
  });
  let id = 0;
  const waiting = new Map();
  const listeners = new Set();
  const settle = (error) => {
    for (const [key, entry] of waiting) {
      waiting.delete(key);
      entry.resolve({ error: { message: error.message } });
    }
  };
  ws.addEventListener("close", () => settle(new Error("Chrome closed")));
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && waiting.has(message.id)) {
      waiting.get(message.id).resolve(message);
      waiting.delete(message.id);
    } else for (const listener of listeners) listener(message);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve) => {
      if (ws.readyState !== WebSocket.OPEN) {
        resolve({ error: { message: "Chrome closed" } });
        return;
      }
      const n = ++id;
      waiting.set(n, { resolve, sessionId });
      ws.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
  const dropSession = (sessionId) => {
    for (const [key, entry] of waiting) {
      if (entry.sessionId === sessionId) {
        waiting.delete(key);
        entry.resolve({ error: { message: "target destroyed" } });
      }
    }
  };
  return {
    send,
    listeners,
    dropSession,
    async close() {
      ws.close();
      chrome.kill();
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}

const SEEN = [{ credential: "codex", status: 200, at: "2026-11-21T12:00:00.000Z", windowsAt: "2026-11-21T12:00:00.000Z", windows: { "5h": { used: 42, seconds: 18_000 }, "7d": { used: 10, seconds: 604_800, resetsAt: new Date(Date.now() + 86_400_000).toISOString() } } }];

const ROW_EGRESSORS = [...Object.keys(EGRESSOR_KEYS), "atlas", "beacon", "courier", "dispatch", "ember"];

/** Opens `url` (with `cookie` when given), evaluates `probe` on the loaded page, presses every control, and returns what went wrong. Every POST to the console API is answered with an error, so no press changes the router. */
async function visit(browser, base, url, cookie, probe = "null", width = 1600) {
  const { send, listeners, dropSession } = browser;
  const { result: { targetId } } = await send("Target.createTarget", { url: "about:blank" });
  const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
  const problems = [];
  const fulfillments = [];
  const listener = (message) => {
    if (message.sessionId !== sessionId) return;
    const { method, params } = message;
    if (method === "Runtime.exceptionThrown") problems.push(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
    if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type)) problems.push(`console.${params.type}: ${params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (method === "Log.entryAdded" && ["error", "warning"].includes(params.entry.level) && !String(params.entry.url ?? "").endsWith("/favicon.ico")) problems.push(`log: ${params.entry.text}`);
    if (method === "Network.requestWillBeSent" && !params.request.url.startsWith(base) && !params.request.url.startsWith("data:") && !params.request.url.startsWith("blob:")) problems.push(`external request: ${params.request.url}`);
    if (method === "Fetch.requestPaused") {
      fulfillments.push(send("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from('{"error":"smoke test"}').toString("base64") }, sessionId));
    }
  };
  listeners.add(listener);
  for (const domain of ["Runtime", "Log", "Network", "Page"]) await send(`${domain}.enable`, {}, sessionId);
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/console/api" }] }, sessionId);
  await send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
  if (cookie) {
    const [name, value] = cookie.split("=");
    await send("Network.setCookie", { name, value, url: base }, sessionId);
  }
  await send("Page.navigate", { url }, sessionId);
  await sleep(700);
  const { result: { result: { value: probed } } } = await send("Runtime.evaluate", { expression: probe, awaitPromise: true, returnByValue: true }, sessionId);
  const { result: { result: { value: pressed } } } = await send("Runtime.evaluate", {
    awaitPromise: true,
    expression: `(async () => {
      const pressed = new Set();
      for (let round = 0; round < 3; round++) {
        for (const b of document.querySelectorAll("button:not(:disabled)")) {
          if (pressed.has(b) || b.hasAttribute("data-reload") || b.hasAttribute("data-close") || !b.checkVisibility()) continue;
          pressed.add(b);
          b.click();
          await new Promise((r) => setTimeout(r, 30));
          if (!document.querySelector("#modal.open, #drawer.open")) continue;
          for (const inner of document.querySelectorAll("#modal.open button:not(:disabled), #drawer.open button:not(:disabled)")) {
            if (inner.hasAttribute("data-close")) continue;
            inner.click();
            await new Promise((r) => setTimeout(r, 30));
          }
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        }
      }
      return pressed.size;
    })()`,
  }, sessionId);
  const { result: { result: { value: rendered } } } = await send("Runtime.evaluate", { expression: `document.body.innerText.trim().length`, awaitPromise: false }, sessionId);
  await sleep(200);
  try {
    await send("Fetch.disable", {}, sessionId);
    await Promise.all(fulfillments);
    const closed = await send("Target.closeTarget", { targetId });
    if (closed.error) throw new Error(closed.error.message);
    assert.equal(closed.result?.success, true, `closeTarget ${url}`);
  } finally {
    dropSession(sessionId);
    listeners.delete(listener);
  }
  return { problems, pressed, rendered, probed };
}

test("every console page renders from the live snapshot and every control works without an error", { skip: CHROME || process.env.CI ? false : "no Chrome found (set CHROME)" }, async () => {
  assert.ok(CHROME, "no Chrome found, and CI must run this test (install chromium)");
  const { store } = await fixtureStore((state) => {
    delete state.credentials["opencode-pi"];
    for (const id of ROW_EGRESSORS.slice(Object.keys(EGRESSOR_KEYS).length)) state.egressors[id] = { key: `key${id}egressor01` };
  });
  const server = await listen(store, {
    usage: createUsage({ rows: USAGE_ROWS, credentials: SEEN, now: () => NOW }),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    fetch: async (url) => new Response("{}", { status: String(url).includes("/oauth/token") ? 400 : 200 }),
  });
  const base = `http://127.0.0.1:${server.port}`;
  const browser = await launchChrome();
  try {
    const unsigned = await visit(browser, base, `${base}/console/`);
    assert.deepEqual(unsigned.problems, [], "set-password page");
    assert.ok(unsigned.pressed >= 1);

    const res = await fetch(`${base}/console/api`, { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1" }, body: JSON.stringify({ op: "password", password: "smoke-test-password" }) });
    const cookie = res.headers.get("set-cookie").split(";")[0];
    const signedOut = await visit(browser, base, `${base}/console/`);
    assert.deepEqual(signedOut.problems, [], "sign-in page");

    const pages = (await readdir(new URL("./console/", import.meta.url))).filter((name) => name.endsWith(".html") && name !== "login.html");
    assert.deepEqual(pages.sort(), ["access.html", "credentials.html", "settings.html"]);
    for (const page of pages) {
      const { problems, rendered, pressed } = await visit(browser, base, `${base}/console/${page}`, cookie);
      assert.deepEqual(problems, [], page);
      assert.ok(rendered > 100, `${page} rendered`);
      assert.ok(pressed > 0, `${page} has controls`);
    }

    const access = await visit(browser, base, `${base}/console/`, cookie, `(async () => {
      const text = (el) => el?.innerText.replace(/\\s+/g, " ").trim();
      const figure = (name) => text(document.querySelector(\`[data-figure="\${name}"]\`));
      const select = (e, i) => document.querySelector(\`select.cred[data-e="\${e}"][data-i="\${i}"]\`);
      const perm = (e, u, p) => document.querySelector(\`.perm[data-e="\${e}"][data-u="\${u}"][data-p="\${p}"]\`);
      const pick = (button) => button.click();
      const shown = {};
      for (const key of ["1d", "7d"]) {
        pick(document.querySelector(\`[data-window="\${key}"]\`));
        shown[key] = { credit: figure("credit"), byok: figure("byok") ?? null, cache: figure("cache"), main: text(document.querySelector('[data-spend="main"]')) };
      }
      const rows = [...document.querySelectorAll(".grid tbody tr")].map((tr) => tr.dataset.egressor);
      const mark = (e, i) => document.querySelector(\`tr[data-egressor="\${e}"] .mark[data-open="\${i}"]\`);
      const closed = { columns: document.querySelectorAll(".grid thead tr:first-child th").length, simple: text(mark("pi", "openrouter")), partial: text(mark("work", "google")), none: mark("steve", "google").classList.contains("none"), missing: mark("pi", "opencode").dataset.tone };
      pick(mark("work", "google"));
      const openedOne = document.querySelector('[data-toggle="google"]').getAttribute("aria-expanded");
      for (const id of ["openrouter", "openai", "anthropic", "opencode"]) pick(document.querySelector(\`[data-toggle="\${id}"]\`));
      const tones = { missing: select("pi", "opencode").dataset.tone, ok: select("main", "openai").dataset.tone, none: select("steve", "google").value };
      const fits = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const wrap = document.querySelector(".grid-wrap");
      const gridOverflow = wrap.scrollWidth - wrap.clientWidth;
      pick(perm("work", "google-gmail", "send"));
      const steve = select("steve", "anthropic");
      steve.value = "claude";
      steve.dispatchEvent(new Event("change"));
      const staged = text(document.querySelector(".staged"));
      pick(document.querySelector("[data-review]"));
      const review = text(document.querySelector("#drawer .body"));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      pick(document.querySelector("[data-discard]"));
      return { shown, closed, openedOne, rows, tones, fits, gridOverflow, staged, review, after: document.querySelector(".staged") === null, grantedSend: perm("work", "google-gmail", "send").getAttribute("aria-pressed") };
    })()`, 1440);
    assert.deepEqual(access.problems, [], "access probe");
    const a = access.probed;
    assert.deepEqual(a.shown["1d"], { credit: "$0.50", byok: "+ $0.25 on your own keys (BYOK)", cache: "50%", main: "—" }, "a day: credit only, BYOK aside, no allowance in spend");
    assert.deepEqual(a.shown["7d"], { credit: "$2.50", byok: "+ $0.25 on your own keys (BYOK)", cache: "25%", main: "$2.00" });
    assert.deepEqual(a.rows, ROW_EGRESSORS, "one row per egressor");
    assert.deepEqual(a.closed, { columns: 8, simple: "✓", partial: "12/13", none: true, missing: "danger" }, "closed issuers are one column of marks each");
    assert.equal(a.openedOne, "true", "a mark opens its issuer");
    assert.deepEqual([a.tones.missing, a.tones.ok, a.tones.none], ["danger", "ok", ""]);
    assert.equal(a.fits, 0, "the page does not scroll sideways at 1440");
    assert.equal(a.gridOverflow, 0, "the grid fits at 1440");
    assert.match(a.staged, /^2 staged changes/);
    assert.match(a.review, /work change google · google-work \+ google-gmail: send POST gmail\/v1\/users\/me\/messages\/send/);
    assert.match(a.review, /steve grant anthropic · claude \+ anthropic: use ANY v1\//);
    assert.equal(a.after, true, "discard clears the staged changes");
    assert.equal(a.grantedSend, "false");

    const credentials = await visit(browser, base, `${base}/console/credentials.html`, cookie, `(async () => {
      const text = (el) => el?.innerText.replace(/\\s+/g, " ").trim();
      const quota = [...document.querySelectorAll('[data-quota="codex"] .gauge')].map((g) => ({ label: text(g), title: g.title, left: g.querySelector(".track i").style.width }));
      const ticks = document.querySelectorAll('[data-quota="codex"] .tick').length;
      const missing = text(document.querySelector("#c-opencode-pi"));
      const missingActions = [...document.querySelectorAll("#c-opencode-pi .acts button")].map((b) => b.getAttribute("aria-label"));
      const client = text(document.querySelector("[data-google-client]").closest("header"));
      document.querySelector('[data-delete="claude"]').click();
      const del = text(document.querySelector("#modal"));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      document.querySelector('[data-new-for="openrouter"]').click();
      const modal = document.querySelector("#modal");
      const forms = {};
      for (const issuer of ["openrouter", "anthropic", "google"]) {
        const select = modal.querySelector("[data-issuer]");
        select.value = issuer;
        select.dispatchEvent(new Event("change"));
        forms[issuer] = { button: modal.querySelector("[data-save]").textContent, key: Boolean(modal.querySelector("[data-key]")) };
      }
      return { quota, ticks, missing, missingActions, client, del, forms, relogin: document.querySelector('[data-add="google-work"]').getAttribute("aria-label") };
    })()`);
    assert.deepEqual(credentials.problems, [], "credentials probe");
    const c = credentials.probed;
    assert.deepEqual(c.quota.map(({ label, left }) => [label, left]), [["5h", "58%"], ["7d", "90%"]], "each window is its name and a bar of what is left");
    assert.equal(c.quota[0].title, "5h: 58% left, reset unknown");
    assert.match(c.quota[1].title, /^7d: 90% left, resets in \d+h \d+m \(.+\)$/, "the numbers and the reset are on hover");
    assert.equal(c.ticks, 1, "only a window with a known reset has a time tick");
    assert.match(c.missing, /^opencode-pi missing/, "a missing credential has no reply line, only its health");
    assert.deepEqual(c.missingActions, ["Add key: opencode-pi"], "a missing key credential offers only adding its key");
    assert.match(c.client, /OAuth client configured Change client/);
    assert.match(c.del, /^Delete claude\? unlimiter on anthropic, main on anthropic, pi on anthropic answer 503 until a credential named claude is added again\./);
    assert.deepEqual(c.forms, { openrouter: { button: "Save", key: true }, anthropic: { button: "Start login", key: false }, google: { button: "Start login", key: false } });
    assert.equal(c.relogin, "Log in again: google-work");
  } finally {
    await browser.close();
    await server.close();
  }
});
