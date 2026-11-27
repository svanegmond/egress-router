import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { listen } from "./server.mjs";
import { UPSTREAMS } from "./upstreams.mjs";
import { createUsage } from "./usage.mjs";
import { EGRESSOR_KEYS, fixtureStore, login } from "./test/support/egress-state.mjs";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((path) => path && existsSync(path));

const USAGE_ROWS = [
  { day: "2026-11-20", egressor: "pi", upstream: "openrouter", model: "vendor/model-a", requests: 3, input: 1000, cached: 500, output: 100, cost: 0.5 },
  { day: "2026-11-21", egressor: "main", upstream: "opencode-go", model: "vendor/model-b", requests: 2, input: 400, cached: 0, output: 50, cost: 0.7 },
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

const SEEN = [{ credential: "codex", status: 200, at: "2026-11-21T12:00:00.000Z", windowsAt: "2026-11-21T12:00:00.000Z", windows: { "5h": 42, "7d": 10 } }];

const COLUMN_EGRESSORS = [...Object.keys(EGRESSOR_KEYS), "atlas", "beacon", "courier", "dispatch", "ember", "forge", "harbor"];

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
  });
  const server = await listen(store, {
    usage: createUsage({ rows: USAGE_ROWS, credentials: SEEN }),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    fetch: async (url) => new Response("{}", { status: String(url).includes("/oauth/token") ? 400 : 200 }),
  });
  const base = `http://127.0.0.1:${server.port}`;
  let browser = await launchChrome();
  try {
    await fetch(`${base}/openrouter/api/v1/models`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}` } });
    const unsigned = await visit(browser, base, `${base}/console/`);
    assert.deepEqual(unsigned.problems, [], "set-password page");
    assert.ok(unsigned.pressed >= 1);

    const res = await fetch(`${base}/console/api`, { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1" }, body: JSON.stringify({ op: "password", password: "smoke-test-password" }) });
    const cookie = res.headers.get("set-cookie").split(";")[0];
    const signedOut = await visit(browser, base, `${base}/console/`);
    assert.deepEqual(signedOut.problems, [], "sign-in page");

    const pages = (await readdir(new URL("./console/", import.meta.url))).filter((name) => name.endsWith(".html") && name !== "login.html");
    assert.deepEqual(pages.sort(), ["config.html", "credentials.html", "egressors.html", "overview.html", "upstreams.html", "usage.html"]);
    for (const page of pages) {
      const { problems, rendered } = await visit(browser, base, `${base}/console/${page}`, cookie);
      assert.deepEqual(problems, [], page);
      assert.ok(rendered > 100, `${page} rendered`);
    }

    const credentials = await visit(browser, base, `${base}/console/credentials.html`, cookie, `(async () => {
      document.querySelector("[data-delete]").click();
      await new Promise((r) => setTimeout(r, 30));
      const modal = document.querySelector("#modal");
      return { title: modal.querySelector("h2").innerHTML, lines: [...modal.querySelectorAll("p")].map((p) => p.innerText).filter(Boolean) };
    })()`);
    assert.match(credentials.probed.title, /^Delete [\w-]+\?$/, "plain heading, no nested element");
    const [sentence, ...grants] = credentials.probed.lines;
    assert.match(sentence, /^Grants that use it stop working until a credential named [\w-]+ is added again\.$/);
    assert.ok(grants.length > 0 && grants.every((line) => /^[\w-]+: [\w-]+(, [\w-]+)*$/.test(line)), `one line per upstream: ${grants}`);

    const creating = await visit(browser, base, `${base}/console/credentials.html`, cookie, `(async () => {
      document.querySelector("[data-new-cred]").click();
      const modal = document.querySelector("#modal");
      const shown = {};
      for (const issuer of ["openrouter", "anthropic", "openai", "google"]) {
        const select = modal.querySelector("[data-issuer]");
        select.value = issuer;
        select.dispatchEvent(new Event("change"));
        shown[issuer] = { button: modal.querySelector("[data-save]").textContent, key: Boolean(modal.querySelector("[data-key]")), client: Boolean(modal.querySelector("[data-client-id]")) };
      }
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      document.querySelector("[data-add][data-issuer=google]")?.click();
      const again = document.querySelector("#modal").querySelector("h2").innerText;
      return { shown, again, relogin: [...document.querySelectorAll("button")].some((b) => b.textContent === "Log in again") };
    })()`);
    assert.deepEqual(creating.probed.shown, {
      openrouter: { button: "Save", key: true, client: false },
      anthropic: { button: "Start login", key: false, client: false },
      openai: { button: "Start login", key: false, client: false },
      google: { button: "Start login", key: false, client: false },
    }, "one create flow: a key or a login");
    assert.equal(creating.probed.relogin, true, "an OAuth credential offers Log in again");
    assert.match(creating.probed.again, /^Log in google-laneway again$/);

    const googleClient = await visit(browser, base, `${base}/console/credentials.html`, cookie, `(() => {
      const row = document.querySelector("[data-google-client]");
      return { line: row?.closest("section")?.innerText.replace(/\\s+/g, " ").trim(), button: row?.textContent };
    })()`);
    assert.match(googleClient.probed.line, /Google OAuth client: configured/);
    assert.equal(googleClient.probed.button, "Change client");

    const present = await visit(browser, base, `${base}/console/credentials.html`, cookie, `[...document.querySelectorAll(".chip")].map((c) => c.innerText.trim())`);
    assert.equal(present.probed.includes("present"), false, "a present credential shows no chip");
    assert.ok(present.probed.includes("missing"), "a missing one does");

    const usagePage = await visit(browser, base, `${base}/console/usage.html`, cookie, `document.body.innerText`);
    assert.match(usagePage.probed, /Subscriptions/);
    assert.match(usagePage.probed, /codex\s+5h 42% · 7d 10% used/);
    assert.match(usagePage.probed, /opencode-go\s+0\.7 allowance spent/);
    assert.equal(usagePage.probed.includes("$1.20"), false, "allowance is not summed into spend");
    assert.match(usagePage.probed, /\$0\.50/);
    assert.equal(usagePage.probed.includes("$0.70"), false, "an allowance row shows no dollars");
    assert.match(usagePage.probed, /model\s+upstream\s+requests\s+input\s+cached\s+cache hit\s+output\s+spend/i, "the by-model column is Spend");
    assert.equal(/cost \/ allowance/i.test(usagePage.probed), false);

    await store.update((current) => {
      const state = structuredClone(current);
      state.credentials["google-pi"] = login("google");
      state.grants.pi["google-gmail"] = { permissions: ["read"], credential: "google-pi" };
      state.grants.pi["google-drive"] = { permissions: ["read"], credential: "google-laneway" };
      state.grants.pi["google-docs"] = { permissions: ["read"], credential: "google-laneway" };
      state.credentials.claude = login("anthropic", { expires: 0 });
      for (const id of COLUMN_EGRESSORS.slice(Object.keys(EGRESSOR_KEYS).length)) state.egressors[id] = { key: `key${id}egressor01` };
      return state;
    });
    await browser.close();
    browser = await launchChrome();
    await fetch(`${base}/anthropic/v1/models`, { headers: { authorization: `Bearer ${EGRESSOR_KEYS.main}` } });
    const overview = await visit(browser, base, `${base}/console/overview.html`, cookie, `(async () => {
      const text = (el) => el.innerText.replace(/\\s+/g, " ").trim();
      const cell = (egressor, upstream) => document.querySelector(\`.cell[data-e="\${egressor}"][data-u="\${upstream}"]\`);
      const rows = () => [...document.querySelectorAll(".matrix tbody th")].map(text);
      const wrap = document.querySelector(".matrix-wrap");
      const fits = (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
      const steve = cell("steve", "openrouter");
      const steveH = steve.getBoundingClientRect().height;
      const before = rows();
      cell("steve", "anthropic").click();
      const title = document.querySelector("#drawer h2").innerText;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      document.querySelector('[data-group="google"]').click();
      const headers = [...document.querySelectorAll(".matrix thead th")].slice(1).map((th) => {
        const tag = th.querySelector(".egressor-tag");
        const node = [...tag.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
        const range = document.createRange();
        range.selectNodeContents(node);
        const name = range.getBoundingClientRect();
        const box = th.getBoundingClientRect();
        const clipped = name.width === 0 || name.left < box.left - 1 || name.right > box.right + 1 || name.top < box.top - 1 || name.bottom > box.bottom + 1;
        return clipped ? node.textContent : null;
      }).filter(Boolean);
      return {
        cols: [...document.querySelectorAll(".matrix thead th")].slice(1).map(text),
        before,
        after: rows(),
        upstreams: [...document.querySelectorAll(".matrix .upstream-tag")].map(text),
        steve: text(steve),
        steveH,
        plus: text(cell("steve", "anthropic")),
        missing: text(cell("pi", "opencode-go")),
        missingStatus: cell("pi", "opencode-go").dataset.status,
        failingStatus: cell("main", "anthropic").dataset.status,
        failingBg: getComputedStyle(cell("main", "anthropic")).backgroundColor,
        missingBg: getComputedStyle(cell("pi", "opencode-go")).backgroundColor,
        okBg: getComputedStyle(steve).backgroundColor,
        gmail: text(cell("laneway", "google-gmail")),
        gmailFits: fits(cell("laneway", "google-gmail")),
        piGmail: text(cell("pi", "google-gmail")),
        piGmailName: cell("pi", "google-gmail").querySelector(".exc").getBoundingClientRect().width,
        piDrive: text(cell("pi", "google-drive")),
        overflow: wrap.scrollWidth - wrap.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        width: window.innerWidth,
        headers,
        title,
      };
    })()`, 1440);
    assert.deepEqual(overview.problems, [], "overview grid");
    const grid = overview.probed;
    assert.deepEqual(grid.cols.map((label) => label.split(/\s+/).pop()), COLUMN_EGRESSORS);
    assert.deepEqual(grid.upstreams, UPSTREAMS.map((upstream) => upstream.id));
    assert.equal(grid.width, 1440);
    assert.deepEqual(grid.headers, []);
    assert.equal(grid.before.some((label) => label.includes("google-gmail")), false, "a multi-upstream issuer starts collapsed");
    assert.equal(grid.after.some((label) => label.includes("google-gmail")), true, "opening the issuer shows its upstreams");
    assert.equal(grid.steve, "U", "a usual credential is not repeated in the cell");
    assert.ok(grid.steveH <= 30, `cell height ${grid.steveH}`);
    assert.equal(grid.plus, "+");
    assert.match(grid.title, /^steve → anthropic$/);
    assert.equal(grid.missingStatus, "missing");
    assert.equal(grid.missing, "U 503");
    assert.equal(grid.failingStatus, "failing");
    assert.notEqual(grid.failingBg, grid.okBg);
    assert.notEqual(grid.missingBg, grid.okBg);
    assert.notEqual(grid.missingBg, grid.failingBg);
    assert.equal(grid.gmail, "R L D", "the usual credential for that issuer stays off the cell");
    assert.equal(grid.gmailFits, true, "permission initials stay inside the cell");
    assert.equal(grid.piGmail, "R google-pi", "a credential that is not the usual one is named");
    assert.ok(grid.piGmailName >= 8, "the unusual credential name is on screen");
    assert.equal(grid.piDrive, "R");
    assert.equal(grid.overflow, 0);
    assert.equal(grid.pageOverflow, 0);
  } finally {
    await browser.close();
    await server.close();
  }
});