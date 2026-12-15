import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openUsage } from "./usage.mjs";
import { httpReq, startRouter, tempDir } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS } from "./test/support/egress-state.mjs";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((path) => path && existsSync(path));

const NOW = new Date(2026, 10, 21, 12);
const USAGE_ROWS = [
  // Credit 10 and 9: sorted as text "9" would come after "10"; sorted as numbers 10 comes first. No tokens, so the cache figures stay as they were.
  { day: "2026-11-20", hour: 9, egressor: "pi", upstream: "openrouter", model: "vendor/zz10", input: 0, cached: 0, credit: 10, byok: 0, allowance: 0 },
  { day: "2026-11-20", hour: 9, egressor: "pi", upstream: "openrouter", model: "vendor/zz9", input: 0, cached: 0, credit: 9, byok: 0, allowance: 0 },
  { day: "2026-11-21", hour: 8, egressor: "pi", upstream: "openrouter", model: "vendor/pi", input: 1000, cached: 500, credit: 0.5, byok: 0.25, allowance: 0 },
  { day: "2026-11-18", hour: 22, egressor: "main", upstream: "openrouter", model: "vendor/main", input: 1000, cached: 0, credit: 2, byok: 0, allowance: 0 },
  { day: "2026-11-21", hour: 10, egressor: "main", upstream: "opencode-go", model: "", input: 0, cached: 0, credit: 0, byok: 0, allowance: 0.7 },
  // A day past thirty days, its hours already summed: it counts in no window and has no hour to draw.
  { day: "2026-09-01", hour: null, egressor: "pi", upstream: "openrouter", model: "vendor/old", input: 0, cached: 0, credit: 100, byok: 100, allowance: 0 },
];

/** A headless Chrome driven over its DevTools socket. */
async function launchChrome() {
  const profile = await mkdtemp(join(tmpdir(), "egress-console-chrome-"));
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1600,1000", "--no-first-run", "--no-sandbox", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome did not print DevTools endpoint: ${stderr}`)), 10_000);
    chrome.once("error", (err) => { clearTimeout(timer); reject(err); });
    chrome.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${stderr}`)); });
    chrome.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match) {
        clearTimeout(timer);
        chrome.stderr.destroy();
        resolve(match[1]);
      }
    });
  });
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
      chrome.stderr?.destroy();
      chrome.kill();
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}

const SEEN = [{ credential: "codex", status: 200, at: "2026-11-21T12:00:00.000Z", windowsAt: "2026-11-21T12:00:00.000Z", windows: { "5h": { used: 42, seconds: 18_000 }, "7d": { used: 10, seconds: 604_800, resetsAt: new Date(NOW.getTime() + 86_400_000).toISOString() } } },
  // The openrouter table's health, quota and use differ row by row, so a sort has an order to get right: steve ok (40% left), unlimiter unseen, main warn (10% left), pi refused, work ok (70% left), spare unused.
  { credential: "openrouter-steve", status: 200, at: "2026-11-21T12:00:00.000Z", windowsAt: "2026-11-21T12:00:00.000Z", windows: { month: { used: 60, seconds: 2_592_000 } } },
  { credential: "openrouter-main", status: 200, at: "2026-11-21T12:00:00.000Z", windowsAt: "2026-11-21T12:00:00.000Z", windows: { month: { used: 90, seconds: 2_592_000 } } },
  { credential: "openrouter-pi", status: 401, at: "2026-11-21T12:00:00.000Z" },
  { credential: "openrouter-work", status: 200, at: "2026-11-21T12:00:00.000Z", windowsAt: "2026-11-21T12:00:00.000Z", windows: { month: { used: 30, seconds: 2_592_000 } } },
];

const ROW_EGRESSORS = [...Object.keys(EGRESSOR_KEYS), "atlas", "beacon", "courier", "dispatch", "ember"];

/** Opens `url` (with `cookie` when given), evaluates `probe` on the loaded page, presses every control, and returns what went wrong. Every POST to the console API is answered with an error, so no press changes the router. */
async function visit(browser, base, url, cookie, probe = "null", width = 1600, { interceptApi = true, pressControls = true, before = "" } = {}) {
  const { send, listeners, dropSession } = browser;
  const { result: { targetId } } = await send("Target.createTarget", { url: "about:blank" });
  const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
  const problems = [];
  const fulfillments = [];
  const inflight = new Set();
  let idleWaiters = [];
  let loadedResolve;
  const loaded = new Promise((resolve) => { loadedResolve = resolve; });
  const checkIdle = () => {
    if (inflight.size === 0) while (idleWaiters.length) idleWaiters.shift()();
  };
  const waitIdle = () =>
    inflight.size === 0
      ? Promise.resolve()
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`timed out waiting for ${inflight.size} network request(s) on ${url}`)), 5000);
          idleWaiters.push(() => { clearTimeout(timer); resolve(); });
        });
  const listener = (message) => {
    if (message.sessionId !== sessionId) return;
    const { method, params } = message;
    if (method === "Page.loadEventFired") loadedResolve();
    if (method === "Runtime.exceptionThrown") problems.push(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
    if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type)) problems.push(`console.${params.type}: ${params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (method === "Log.entryAdded" && ["error", "warning"].includes(params.entry.level) && !String(params.entry.url ?? "").endsWith("/favicon.ico")) problems.push(`log: ${params.entry.text}`);
    if (method === "Network.requestWillBeSent") {
      if (!params.request.url.startsWith(base) && !params.request.url.startsWith("data:") && !params.request.url.startsWith("blob:")) problems.push(`external request: ${params.request.url}`);
      inflight.add(params.requestId);
    }
    if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      inflight.delete(params.requestId);
      checkIdle();
    }
    if (method === "Fetch.requestPaused") {
      fulfillments.push(send("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from('{"error":"smoke test"}').toString("base64") }, sessionId));
    }
  };
  listeners.add(listener);
  for (const domain of ["Runtime", "Log", "Network", "Page"]) await send(`${domain}.enable`, {}, sessionId);
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const RealDate = Date;
      const fixed = ${NOW.getTime()};
      class FixedDate extends RealDate {
        constructor(...args) { super(...(args.length === 0 ? [fixed] : args)); }
        static now() { return fixed; }
      }
      globalThis.Date = FixedDate;

      let pendingFetches = 0;
      const fetchWaiters = [];
      const origFetch = window.fetch.bind(window);
      window.fetch = (...args) => {
        pendingFetches += 1;
        return origFetch(...args).finally(() => {
          pendingFetches -= 1;
          if (pendingFetches === 0) while (fetchWaiters.length) fetchWaiters.shift()();
        });
      };
      window.__waitFetches = () =>
        pendingFetches === 0 ? Promise.resolve() : new Promise((resolve) => fetchWaiters.push(resolve));
      window.__waitUntil = (pred, label = "condition", ms = 5000) =>
        new Promise((resolve, reject) => {
          const check = () => {
            const val = pred();
            if (val) { obs.disconnect(); clearTimeout(timer); resolve(val); return true; }
            return false;
          };
          const obs = new MutationObserver(check);
          const timer = setTimeout(() => { obs.disconnect(); reject(new Error("timed out waiting for " + label)); }, ms);
          if (!check()) obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
        });
    })();`,
  }, sessionId);
  if (before) await send("Page.addScriptToEvaluateOnNewDocument", { source: before }, sessionId);
  if (interceptApi) await send("Fetch.enable", { patterns: [{ urlPattern: "*/console/api" }] }, sessionId);
  await send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
  if (cookie) {
    const [name, value] = cookie.split("=");
    await send("Network.setCookie", { name, value, url: base }, sessionId);
  }
  await send("Page.navigate", { url }, sessionId);
  let loadTimer;
  try {
    await Promise.race([
      loaded,
      new Promise((_, reject) => {
        loadTimer = setTimeout(() => reject(new Error(`timed out waiting for loadEventFired on ${url}`)), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(loadTimer);
  }
  await send("Runtime.evaluate", {
    awaitPromise: true,
    expression: `window.__waitUntil(() => document.readyState === "complete" && document.body && document.body.innerText.trim().length > 0, "page render")`,
  }, sessionId);
  await waitIdle();
  const { result: { result: { value: probed } } } = await send("Runtime.evaluate", { expression: probe, awaitPromise: true, returnByValue: true }, sessionId);
  let pressed = 0;
  if (pressControls) {
    ({ result: { result: { value: pressed } } } = await send("Runtime.evaluate", {
      awaitPromise: true,
      expression: `(async () => {
        const pressed = new Set();
        for (let round = 0; round < 3; round++) {
          for (const b of document.querySelectorAll("button:not(:disabled)")) {
            if (pressed.has(b) || b.hasAttribute("data-reload") || b.hasAttribute("data-close") || !b.checkVisibility()) continue;
            pressed.add(b);
            b.click();
            await window.__waitFetches();
            if (!document.querySelector("#modal.open, #drawer.open")) continue;
            for (const inner of document.querySelectorAll("#modal.open button:not(:disabled), #drawer.open button:not(:disabled)")) {
              if (inner.hasAttribute("data-close")) continue;
              inner.click();
              await window.__waitFetches();
            }
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          }
        }
        await window.__waitFetches();
        return pressed.size;
      })()`,
    }, sessionId));
  }
  const { result: { result: { value: heading } } } = await send("Runtime.evaluate", { expression: `([...document.querySelectorAll("h1")].find((el) => el.checkVisibility())?.textContent ?? "").trim()`, awaitPromise: false }, sessionId);
  await waitIdle();
  try {
    await Promise.all(fulfillments);
    if (interceptApi) await send("Fetch.disable", {}, sessionId);
    const closed = await send("Target.closeTarget", { targetId });
    if (closed.error) throw new Error(closed.error.message);
    assert.equal(closed.result?.success, true, `closeTarget ${url}`);
  } finally {
    dropSession(sessionId);
    listeners.delete(listener);
  }
  return { problems, pressed, heading, probed };
}

test("every console page renders from the live snapshot and every control works without an error", { skip: CHROME || process.env.CI ? false : "no Chrome found (set CHROME)" }, async (t) => {
  assert.ok(CHROME, "no Chrome found, and CI must run this test (install chromium)");
  const dir = await tempDir(t, "egress-pages-");
  const usageFile = join(dir, "usage.json");
  await writeFile(usageFile, JSON.stringify({ version: 7, rows: USAGE_ROWS, credentials: SEEN }));
  let answerChecks = false; // earlier visits leave checks in flight when they end; only the resort visit may have them answered
  const { base } = await startRouter(t, {
    edit: (state) => {
      delete state.credentials["opencode-pi"];
      state.credentials["openrouter-spare"] = { kind: "key", issuer: "openrouter", key: "sk-or-v1-spare-test-key" };
      for (const id of ROW_EGRESSORS.slice(Object.keys(EGRESSOR_KEYS).length)) state.egressors[id] = { key: `key${id}egressor01` };
    },
    usage: await openUsage(usageFile, { now: () => NOW }),
    fetch: async (url) => {
      if (String(url) === "https://openrouter.ai/api/v1/chat/completions") {
        return Response.json({
          id: "chatcmpl-test-1",
          model: "vendor/pi",
          choices: [{ index: 0, message: { role: "assistant", content: "pong from openrouter" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, cost: 0.002 },
        });
      }
      if (answerChecks && String(url) === "https://openrouter.ai/api/v1/key") return Response.json({ data: {} }); // a credential check: any 2xx
      throw new Error(`unexpected upstream URL: ${url}`);
    },
  });
  const browser = await launchChrome();
  t.after(() => browser.close());

  const unsigned = await visit(browser, base, `${base}/console/`);
  assert.deepEqual(unsigned.problems, [], "set-password page");
  assert.equal(unsigned.heading, "Set the console password");

  const res = await fetch(`${base}/console/api`, { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1" }, body: JSON.stringify({ op: "password", password: "smoke-test-password" }) });
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const signedOut = await visit(browser, base, `${base}/console/`);
  assert.deepEqual(signedOut.problems, [], "sign-in page");
  assert.equal(signedOut.heading, "Sign in");

  const pages = (await readdir(new URL("./console/", import.meta.url))).filter((name) => name.endsWith(".html") && name !== "login.html");
  assert.deepEqual(pages.sort(), ["access.html", "credentials.html", "inspector.html", "settings.html", "usage.html"]);
  const expectedHeadings = { "access.html": "Access", "credentials.html": "Credentials", "inspector.html": "Inspector", "settings.html": "Settings", "usage.html": "Usage" };
  for (const page of pages) {
    const { problems, heading } = await visit(browser, base, `${base}/console/${page}`, cookie);
    assert.deepEqual(problems, [], page);
    assert.equal(heading, expectedHeadings[page], `${page} heading`);
  }

  const home = await visit(browser, base, `${base}/console/`, cookie);
  assert.deepEqual(home.problems, [], "home");
  assert.equal(home.heading, "Usage", "the console opens on Usage");

  const access = await visit(browser, base, `${base}/console/access.html`, cookie, `(async () => {
    const text = (el) => el?.innerText.replace(/\\s+/g, " ").trim();
    const select = (e, i) => document.querySelector(\`select.cred[data-e="\${e}"][data-i="\${i}"]\`);
    const perm = (e, u, p) => document.querySelector(\`.perm[data-e="\${e}"][data-u="\${u}"][data-p="\${p}"]\`);
    const pick = (button) => button.click();
    // The earlier visits pressed every control and the page remembers which issuers were left open; start from all closed.
    for (const toggle of document.querySelectorAll('[data-toggle][aria-expanded="true"]')) pick(toggle);
    const rows = [...document.querySelectorAll(".grid tbody tr")].map((tr) => tr.dataset.egressor);
    const mark = (e, i) => document.querySelector(\`tr[data-egressor="\${e}"] .mark[data-open="\${i}"]\`);
    const stats = document.querySelectorAll("[data-figure], .subs, .models, [data-window]").length;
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
    return { stats, closed, openedOne, rows, tones, fits, gridOverflow, staged, review, after: document.querySelector(".staged") === null, grantedSend: perm("work", "google-gmail", "send").getAttribute("aria-pressed") };
  })()`, 1440);
  assert.deepEqual(access.problems, [], "access probe");
  const a = access.probed;
  assert.deepEqual(a.rows, ROW_EGRESSORS, "one row per egressor");
  assert.deepEqual(a.closed, { columns: 6, simple: "✓", partial: "12/13", none: true, missing: "danger" }, "closed issuers are one column of marks each");
  assert.equal(a.openedOne, "true", "a mark opens its issuer");
  assert.deepEqual([a.tones.missing, a.tones.ok, a.tones.none], ["danger", "ok", ""]);
  assert.equal(a.fits, 0, "the page does not scroll sideways at 1440");
  assert.equal(a.gridOverflow, 0, "the grid fits at 1440");
  assert.match(a.staged, /^2 staged changes/);
  assert.match(a.review, /work change google · google-work \+ google-gmail: send POST gmail\/v1\/users\/me\/messages\/send/);
  assert.match(a.review, /steve grant anthropic · claude \+ anthropic: use ANY v1\//);
  assert.equal(a.after, true, "discard clears the staged changes");
  assert.equal(a.grantedSend, "false");
  assert.equal(a.stats, 0, "the stats moved to the Usage page: no figures, quota or model table on Access");

  const usage = await visit(browser, base, `${base}/console/usage.html`, cookie, `(async () => {
    const text = (el) => el?.innerText.replace(/\\s+/g, " ").trim();
    const figure = (name) => text(document.querySelector(\`[data-figure="\${name}"]\`));
    const cells = (selector) => [...document.querySelectorAll(selector + " tbody tr")].map((tr) => [...tr.cells].map((td) => text(td)));
    const pick = (button) => button.click();
    const sortBy = (table, col) => pick(document.querySelector(\`\${table} th[data-sort="\${col}"] button\`));
    const shown = {};
    for (const key of ["1d", "7d"]) {
      pick(document.querySelector(\`[data-window="\${key}"]\`));
      shown[key] = { credit: figure("credit"), byok: figure("byok") ?? null, cache: figure("cache"), main: text(document.querySelector('.by-egressor [data-egressor="main"] [data-col="credit"]')), lanes: document.querySelectorAll(".daily .lane").length, points: document.querySelector(".daily .edge.byok")?.getAttribute("d").split(" L").length ?? 0 };
    }
    pick(document.querySelector('[data-window="1d"]'));
    const models1d = cells(".by-model");
    pick(document.querySelector('[data-window="7d"]'));
    const models7d = cells(".by-model");
    const egressors = [...document.querySelectorAll(".by-egressor tbody tr")].map((tr) => tr.dataset.egressor);
    const order = () => [...document.querySelectorAll(".by-model tbody tr td:first-child")].map((td) => td.textContent);
    const unsorted = order();
    sortBy(".by-model", "model");
    const byModel = { name: { order: order(), arrow: document.querySelector('.by-model th[data-sort="model"]').getAttribute("aria-sort") } };
    sortBy(".by-model", "model");
    byModel.reversed = order();
    sortBy(".by-model", "credit");
    byModel.credit = { order: order(), sort: document.querySelector('.by-model th[data-sort="credit"]').getAttribute("aria-sort") };
    sortBy(".by-model", "cache");
    byModel.cache = order();
    sortBy(".by-egressor", "credit");
    const topEgressor = document.querySelector(".by-egressor tbody tr").dataset.egressor;
    pick(document.querySelector('[data-window="1d"]'));
    const kept = document.querySelector('.by-egressor th[data-sort="credit"]').getAttribute("aria-sort");
    pick(document.querySelector('[data-window="7d"]'));
    const lane = (field) => {
      const d = document.querySelector(\`.daily .edge.\${field}\`).getAttribute("d");
      const points = d.slice(1).split(" L").map((pair) => pair.split(" ").map(Number));
      return { count: points.length, drawn: Object.fromEntries(points.filter(([, y]) => y < 100).map(([x, y]) => [x, y])) };
    };
    const area = document.querySelector(".daily .area");
    const readout = () => text(document.querySelector("[data-readout]"));
    const pointAt = (i) => {
      const box = area.getBoundingClientRect();
      area.dispatchEvent(new PointerEvent("pointermove", { clientX: box.left + (i / 167) * box.width, clientY: box.top + 5, bubbles: true }));
    };
    const hover = { before: readout() };
    pointAt(140);
    hover.at140 = readout();
    hover.cursors = [...document.querySelectorAll(".daily .cursor")].map((c) => !c.hidden);
    pointAt(140.6);
    hover.nearest = readout();
    pointAt(163);
    hover.at163 = readout();
    area.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    hover.after = readout();
    hover.hidden = [...document.querySelectorAll(".daily .cursor")].every((c) => c.hidden);
    const bars = { credit: lane("credit"), total: lane("byok"), paintOrder: [...document.querySelectorAll(".daily svg path.fill")].map((path) => path.classList[1]) };
    pick(document.querySelector('[data-window="30d"]'));
    const month = { credit: lane("credit").count, byok: lane("byok").count, figure: figure("credit") };
    return { shown, models1d, models7d, egressors, unsorted, byModel, topEgressor, kept, bars, hover, month, fits: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  })()`, 1440);
  assert.deepEqual(usage.problems, [], "usage probe");
  const u = usage.probed;
  assert.deepEqual(u.shown["1d"], { credit: "$0.50", byok: "+ $0.25 on your own keys (BYOK)", cache: "50%", main: "—", lanes: 1, points: 24 }, "a day: credit only, BYOK aside, no allowance in spend; the chart is 24 hourly points");
  assert.deepEqual(u.shown["7d"], { credit: "$21.50", byok: "+ $0.25 on your own keys (BYOK)", cache: "25%", main: "$2.00", lanes: 1, points: 168 }, "a week: one stacked chart of 168 hourly points");
  assert.deepEqual(u.models1d, [["vendor/pi", "openrouter", "$0.50", "$0.25", "50%"]], "named models in the window, not the empty bucket");
  assert.deepEqual(u.models7d.map((cells) => cells[0]).sort(), ["vendor/main", "vendor/pi", "vendor/zz10", "vendor/zz9"], "the model breakdown lists each named model in the window");
  assert.deepEqual(u.egressors, ROW_EGRESSORS, "one row per egressor, sent anything or not");
  assert.deepEqual(u.unsorted, ["vendor/zz10", "vendor/zz9", "vendor/main", "vendor/pi"], "no sort chosen: highest credit first, as the router lists it");
  assert.deepEqual(u.byModel.name, { order: ["vendor/main", "vendor/pi", "vendor/zz10", "vendor/zz9"], arrow: "ascending" }, "a header sorts its column");
  assert.deepEqual(u.byModel.reversed, ["vendor/zz9", "vendor/zz10", "vendor/pi", "vendor/main"], "a second click reverses it");
  assert.deepEqual(u.byModel.credit, { order: ["vendor/zz10", "vendor/zz9", "vendor/main", "vendor/pi"], sort: "descending" }, "a number column sorts as numbers (10 before 9) and starts with the largest");
  assert.deepEqual(u.byModel.cache, ["vendor/pi", "vendor/main", "vendor/zz10", "vendor/zz9"], "cache sorts by the ratio, largest first, and a model with no input tokens goes last");
  assert.equal(u.topEgressor, "pi", "the egressor table sorts by credit, largest first");
  assert.deepEqual(u.bars, {
    credit: { count: 168, drawn: { 105: 89.47, 140: 0, 163: 97.37 } },
    total: { count: 168, drawn: { 105: 89.47, 140: 0, 163: 96.05 } },
    paintOrder: ["byok", "credit"],
  }, "an hour is one point (x); one scale for the stack, so its largest hour is 19 (y = 0 is the top). The credit edge is credit alone (19 at 2026-11-20 09:00, which sums two models; 2 at 11-18 22:00; 0.5 at 11-21 08:00); the top edge adds BYOK (0.25 more at 11-21 08:00). An hour with no rows sits on the baseline (the y = 100 points are not in `drawn`)");
  assert.deepEqual(u.hover, {
    before: "",
    at140: "2026-11-20 09:00 · Credit $19.00 · BYOK $0.00",
    cursors: [true],
    nearest: "2026-11-20 10:00 · Credit $0.00 · BYOK $0.00",
    at163: "2026-11-21 08:00 · Credit $0.50 · BYOK $0.25",
    after: "",
    hidden: true,
  }, "pointing at the chart names the nearest hour and its dollars with a cursor on the chart; leaving clears it");
  assert.deepEqual(u.month, { credit: 720, byok: 720, figure: "$21.50" }, "30 days is 720 points; a day summed past thirty days draws nothing and counts in no window");
  assert.equal(u.kept, "descending", "the sort survives a redraw");
  assert.equal(u.fits, 0, "the page does not scroll sideways at 1440");

  const credentials = await visit(browser, base, `${base}/console/credentials.html`, cookie, `(async () => {
    const text = (el) => el?.innerText.replace(/\\s+/g, " ").trim();
    const quota = [...document.querySelectorAll('[data-quota="codex"] .gauge')].map((g) => ({ label: text(g), title: g.title, left: g.querySelector(".track i").style.width, tick: g.querySelector(".tick")?.style.left ?? null }));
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
    const heads = [...document.querySelectorAll("#i-openrouter thead th[data-sort]")].map((th) => th.textContent.trim());
    const names = () => [...document.querySelectorAll('#i-openrouter tbody tr[data-row] [data-col="name"]')].map((td) => td.dataset.v);
    const sorted = (col) => {
      const sort = document.querySelector(\`#i-openrouter th[data-sort="\${col}"] button\`);
      sort.click();
      const ascending = names();
      sort.click();
      return { ascending, descending: names() };
    };
    const drawn = names();
    const byName = sorted("name");
    const byHealth = sorted("health");
    const byQuota = sorted("quota");
    const byUse = sorted("used");
    const summary = text(document.querySelector("[data-summary]"));
    return { quota, missing, missingActions, client, del, forms, relogin: document.querySelector('[data-add="google-work"]').getAttribute("aria-label"), heads, drawn, byName, byHealth, byQuota, byUse, summary };
  })()`);
  assert.deepEqual(credentials.problems, [], "credentials probe");
  const c = credentials.probed;
  assert.deepEqual(c.quota.map(({ label, left, tick }) => [label, left, tick]), [["5h", "58%", null], ["7d", "90%", "14.3%"]], "each window is its name, allowance left, and deterministic tick");
  assert.equal(c.quota[0].title, "5h: 58% left, reset unknown");
  assert.match(c.quota[1].title, /^7d: 90% left, resets in 24h 0m \(Nov\.? 22,? 12:00\)$/, "deterministic reset delta and local timestamp on hover");
  assert.match(c.missing, /^opencode-pi missing/, "a missing credential has no reply line, only its health");
  assert.deepEqual(c.missingActions, ["Add key: opencode-pi"], "a missing key credential offers only adding its key");
  assert.match(c.client, /OAuth client configured Change client/);
  assert.match(c.del, /^Delete claude\? unlimiter on anthropic, main on anthropic, pi on anthropic answer 503 until a credential named claude is added again\./);
  assert.deepEqual(c.forms, { openrouter: { button: "Save", key: true }, anthropic: { button: "Start login", key: false }, google: { button: "Start login", key: false } });
  assert.equal(c.relogin, "Log in again: google-work");
  assert.deepEqual(c.heads, ["Credential", "Health", "Quota", "Used by"], "each provider table names its columns");
  assert.ok(c.drawn.length > 1, "the openrouter table has rows to sort");
  const OR = (...names) => names.map((name) => `openrouter-${name}`);
  assert.deepEqual(c.drawn, OR("steve", "unlimiter", "main", "pi", "work", "spare"), "drawn in the router's order");
  assert.deepEqual(c.byName.ascending, c.drawn.toSorted((a, b) => a.localeCompare(b)), "a header click sorts the table's rows by that column");
  assert.deepEqual(c.byName.descending, c.byName.ascending.toReversed(), "a second click reverses it");
  assert.deepEqual(c.byHealth.ascending, OR("pi", "main", "unlimiter", "spare", "steve", "work"), "health sorts worst first: refused, then warn, then not seen, then ok; equals keep their order");
  assert.deepEqual(c.byHealth.descending, OR("steve", "work", "unlimiter", "spare", "main", "pi"), "health descending is best first, equals still in the drawn order");
  assert.deepEqual(c.byQuota.ascending, OR("main", "steve", "work", "unlimiter", "pi", "spare"), "quota sorts least left first (10, 40, 70); a credential with no windows, used or not, goes last");
  assert.deepEqual(c.byUse.ascending, OR("main", "pi", "steve", "unlimiter", "work", "spare"), "used by sorts by who uses it; a credential no grant uses goes last");
  assert.match(c.summary, /^\d+ credentials \d+ cannot serve \d+ may not \d+ unused$/);

  // A sort chosen before the checks come back has to follow them: the page opens sorted by health on what it was told, then the openrouter checks answer 200 and the rows must re-sort on the new health.
  answerChecks = true;
  const resorted = await visit(browser, base, `${base}/console/credentials.html`, cookie, `(async () => {
    const names = () => [...document.querySelectorAll('#i-openrouter tbody tr[data-row] [data-col="name"]')].map((td) => td.dataset.v);
    await window.__waitFetches();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { names: names(), health: [...document.querySelectorAll('#i-openrouter tbody tr[data-row] [data-col="health"]')].map((td) => td.dataset.v) };
  })()`, 1440, { interceptApi: false, pressControls: false, before: `sessionStorage.setItem("egress-sort-credentials", JSON.stringify({ col: "health", dir: "asc" }));` });
  assert.deepEqual(resorted.problems, [], "resort probe");
  assert.deepEqual(resorted.probed.health, ["1", "3", "3", "3", "3", "3"], "the checks answered 200: only openrouter-main, whose quota is nearly spent, still warns");
  assert.deepEqual(resorted.probed.names, ["openrouter-main", "openrouter-steve", "openrouter-unlimiter", "openrouter-pi", "openrouter-work", "openrouter-spare"], "the rows re-sort on the checked health once the checks are done (before them, refused openrouter-pi sorted first)");

  const settings = await visit(browser, base, `${base}/console/settings.html`, cookie, `(async () => {
    const text = (el) => el?.innerText.replace(/\\s+/g, " ").trim();
    const cards = [...document.querySelectorAll(".setting")].map((s) => text(s));
    const importDisabled = document.querySelector("[data-import]").disabled;
    let downloaded = null;
    const origCreate = document.createElement.bind(document);
    document.createElement = (tag, ...rest) => {
      const el = origCreate(tag, ...rest);
      if (tag === "a") el.click = () => { downloaded = { download: el.download, href: el.href }; };
      return el;
    };
    document.querySelector("[data-export]").click();
    const modal = document.querySelector("#modal.open");
    const modalTitle = text(modal.querySelector("#modal-title"));
    modal.querySelector("[data-pw]").value = "smoke-test-password";
    modal.querySelector("[data-go]").click();
    await window.__waitUntil(() => !modal.classList.contains("open"), "export modal close");
    document.createElement = origCreate;
    return { cards, importDisabled, modalTitle, downloaded };
  })()`, 1440, { interceptApi: false, pressControls: false });
  assert.deepEqual(settings.problems, [], "settings probe");
  assert.equal(settings.probed.cards[0], "Export The whole state.json, secrets included: 10 egressors · 9 credentials · 13 grants. Export");
  assert.equal(settings.probed.importDisabled, true);
  assert.match(settings.probed.cards[1], /Needs a fresh router, with no egressors and no credentials\./);
  assert.equal(settings.probed.modalTitle, "Export state.json");
  assert.equal(settings.probed.downloaded?.download, "egress-state.json");
  assert.match(settings.probed.downloaded?.href ?? "", /^blob:/);

  // Live Inspector probe: enable window, send unauthenticated 407 + denied 403 + forwarded 200 chat completion, and verify workbench + tabs + UX at 1440px.
  await fetch(`${base}/console/api`, { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1", cookie }, body: JSON.stringify({ op: "inspector-config", limit: 25 }) });
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const wavBuf = Buffer.alloc(244);
  wavBuf.write("RIFF", 0);
  wavBuf.writeUInt32LE(236, 4);
  wavBuf.write("WAVEfmt ", 8);
  wavBuf.writeUInt32LE(16, 16);
  wavBuf.writeUInt16LE(1, 20);
  wavBuf.writeUInt16LE(1, 22);
  wavBuf.writeUInt32LE(8000, 24);
  wavBuf.writeUInt32LE(8000, 28);
  wavBuf.writeUInt16LE(1, 32);
  wavBuf.writeUInt16LE(8, 34);
  wavBuf.write("data", 36);
  wavBuf.writeUInt32LE(200, 40);
  const tinyWavB64 = wavBuf.toString("base64");
  const unauth = await httpReq(base, "/openrouter/api/v1/models", {
    headers: { authorization: "Bearer bad-egressor-key" },
  });
  assert.equal(unauth.status, 407);
  await (await fetch(`${base}/google-gmail/gmail/v1/users/me/messages/send`, {
    method: "POST",
    headers: { authorization: `Bearer ${EGRESSOR_KEYS.steve}`, "content-type": "application/json" },
    body: "{}",
  })).text();
  await (await fetch(`${base}/openrouter/api/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${EGRESSOR_KEYS.pi}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "vendor/pi",
      system: "You are helpful.",
      tools: [{ type: "function", function: { name: "ping_tool", description: "Ping" } }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "ping" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${tinyPng}` } },
            { type: "input_audio", input_audio: { data: tinyWavB64, format: "wav" } },
          ],
        },
      ],
    }),
  })).text();
  const inspector = await visit(browser, base, `${base}/console/inspector.html`, cookie, `(async () => {
    const hit = await window.__waitUntil(() => document.querySelector(".hit"), "first hit");
    const detail = await window.__waitUntil(() => document.querySelector("[data-detail-pane] .wf-bar"), "detail waterfall");
    const fits = document.documentElement.scrollWidth - document.documentElement.clientWidth;

    const tabContentText = () => {
      const wrap = document.querySelector(".detail-wrap");
      if (!wrap) return "";
      const tabsBar = wrap.querySelector(".tabs-bar");
      const pieces = [];
      for (let el = tabsBar?.nextElementSibling; el; el = el.nextElementSibling) pieces.push(el.innerText);
      return pieces.join("\\n");
    };

    // Hide 407 toggle hides/restores the 407 hit
    const btn407 = document.querySelector("[data-toggle-407]");
    const before407 = {
      count: document.querySelectorAll(".hit").length,
      label: btn407.innerText,
      pressed: btn407.getAttribute("aria-pressed"),
      statuses: [...document.querySelectorAll(".hit .status")].map((s) => s.innerText.trim()),
    };
    btn407.click();
    const hidden407 = {
      count: document.querySelectorAll(".hit").length,
      pressed: btn407.getAttribute("aria-pressed"),
      statuses: [...document.querySelectorAll(".hit .status")].map((s) => s.innerText.trim()),
    };
    btn407.click();
    const restored407Count = document.querySelectorAll(".hit").length;

    // Realistic inference hit defaults to Exchange tab showing parsed request & response, media, and tools
    const defaultTab = document.querySelector('.tabs-bar [aria-selected="true"]')?.dataset.tab;
    const defaultExchangeText = tabContentText();
    const exchangeSelected = document.querySelector('[data-tab="exchange"]')?.getAttribute("aria-selected");
    const askedInsightImg = Boolean(document.querySelector('[data-detail-pane] .media-card img'));
    const askedInsightAudio = Boolean(document.querySelector('[data-detail-pane] .media-card audio'));
    const askedAudioMeta = document.querySelector('[data-detail-pane] .audio-card')?.innerText ?? "";
    const askedHasTools = defaultExchangeText.includes("ping_tool");
    document.querySelector('[data-lightbox-uri]')?.click();
    const lightboxOpen = Boolean(document.querySelector('#modal.open .lightbox-stage img'));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    // Hotkey "2" switches to Wire tab: headers & Request body start collapsed; expanding reveals wire diff and Pretty folding
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
    const wireSelected = document.querySelector('[data-tab="wire"]')?.getAttribute("aria-selected");
    const hashAfterTab = location.hash;
    const reqHdrCollapsed = document.querySelector('[data-toggle-headers="request"]')?.getAttribute("aria-expanded");
    const recHdrCollapsed = document.querySelector('[data-toggle-headers="response"]')?.getAttribute("aria-expanded");
    const reqBodyCollapsed = document.querySelector('[data-toggle-body="request"]')?.getAttribute("aria-expanded");
    document.querySelector('[data-toggle-headers="request"]')?.click();
    const sentText = tabContentText();
    const sentHasStripped = Boolean(document.querySelector('[data-detail-pane] .hdr-stripped'));
    const sentHasOldNew = Boolean(document.querySelector('[data-detail-pane] .hv-old') && document.querySelector('[data-detail-pane] .hv-new'));
    const sentHasForwardedBody = sentText.includes("body unchanged");
    document.querySelector('[data-toggle-body="request"]')?.click();
    const wireReqInsightActive = document.querySelector('[data-body-mode="request:insight"]')?.getAttribute("aria-pressed");
    document.querySelector('[data-body-mode="request:pretty"]')?.click();
    const askedPrettyFolded = document.querySelector('[data-detail-pane] .codebox')?.innerText.includes("[base64 ·") ?? false;
    document.querySelector('[data-body-mode="request:insight"]')?.click();

    const hasCopyCurl = Boolean(document.querySelector("[data-copy-curl]"));
    const hasCopyJson = Boolean(document.querySelector("[data-copy-json]"));

    // Tab-specific content checks for Exchange and Wire tabs
    const hitSeqText = document.querySelector(".hit .hit-seq")?.innerText ?? "";
    const pinnedSeq = document.querySelector('.hit[aria-selected="true"]')?.dataset.seq;
    document.querySelector('.hit[aria-selected="true"]')?.click();
    const tabTexts = {};
    for (const tab of ["exchange", "wire"]) {
      document.querySelector(\`[data-tab="\${tab}"]\`)?.click();
      tabTexts[tab] = tabContentText();
    }

    // Payload-deep search finds hit by tool name "ping_tool"
    const search = document.querySelector("[data-q]");
    search.value = "ping_tool";
    search.dispatchEvent(new Event("input"));
    const toolSearchCount = document.querySelectorAll(".hit").length;

    // Search by status "403" finds denied hit, opens directly on Wire (no Exchange tab), shows triage banner, Router phase, and non-expandable empty headers
    search.value = "403";
    search.dispatchEvent(new Event("input"));
    const bannerEl = await window.__waitUntil(() => {
      const b = document.querySelector("[data-detail-pane] .triage-banner");
      return b && b.innerText.includes("Denied (403)") ? b : null;
    }, "403 triage banner");
    const denyBanner = bannerEl.innerText;
    const denyLegend = document.querySelector("[data-detail-pane] .wf-legend")?.innerText ?? "";
    const denyHasTabsBar = Boolean(document.querySelector("[data-detail-pane] .tabs-bar"));
    const denyEmptyHeaders = Boolean(document.querySelector("[data-detail-pane] .hdr-empty"));

    // 0-match filter shows Reset filters button + clears stale detail pane, then Reset restores pinned hit
    search.value = "no-such-hit-xyz";
    search.dispatchEvent(new Event("input"));
    const zeroDetailText = document.querySelector("[data-detail-pane]")?.innerText ?? "";
    const hasResetBtn = Boolean(document.querySelector("[data-reset-filters]"));
    document.querySelector("[data-reset-filters]")?.click();
    await window.__waitUntil(() => document.querySelector('.hit[aria-selected="true"]')?.dataset.seq === pinnedSeq, "restored pinned hit");
    const restoredSeq = document.querySelector('.hit[aria-selected="true"]')?.dataset.seq;

    const egressorOptions = [...document.querySelectorAll('[data-f-egressor] option')].map((o) => o.value).filter(Boolean);
    return {
      hasHit: Boolean(hit),
      hasWaterfall: Boolean(detail),
      fits,
      before407,
      hidden407,
      restored407Count,
      defaultTab,
      defaultExchangeText,
      tabTexts,
      reqHdrCollapsed,
      recHdrCollapsed,
      reqBodyCollapsed,
      wireReqInsightActive,
      askedInsightImg,
      askedInsightAudio,
      askedAudioMeta,
      askedHasTools,
      lightboxOpen,
      askedPrettyFolded,
      sentHasStripped,
      sentHasOldNew,
      sentHasForwardedBody,
      exchangeSelected,
      wireSelected,
      hashAfterTab,
      hasCopyCurl,
      hasCopyJson,
      toolSearchCount,
      hitSeqText,
      denyBanner,
      denyLegend,
      denyHasTabsBar,
      denyEmptyHeaders,
      zeroDetailText,
      hasResetBtn,
      restoredPinned: pinnedSeq === restoredSeq,
      egressorOptions,
      recordingDot: Boolean(document.querySelector('nav.nav a[href="inspector.html"] .rec-dot')),
    };
  })()`, 1440, { interceptApi: false });
  assert.deepEqual(inspector.problems, [], "inspector probe");
  assert.equal(inspector.probed.hasHit, true, "captured hit renders in list");
  assert.equal(inspector.probed.hasWaterfall, true, "timing waterfall renders in detail pane");
  assert.equal(inspector.probed.fits, 0, "inspector does not scroll sideways at 1440");
  assert.equal(inspector.probed.recordingDot, true, "nav shows live recording dot when window > 0");
  assert.deepEqual(inspector.probed.before407, { count: 3, label: "Hide 407 (1)", pressed: "false", statuses: ["200", "403", "407"] });
  assert.deepEqual(inspector.probed.hidden407, { count: 2, pressed: "true", statuses: ["200", "403"] });
  assert.equal(inspector.probed.restored407Count, 3);
  assert.equal(inspector.probed.defaultTab, "exchange");
  assert.ok(inspector.probed.defaultExchangeText.includes("pong from openrouter"));
  assert.equal(inspector.probed.reqHdrCollapsed, "false", "request headers start collapsed on Wire");
  assert.equal(inspector.probed.recHdrCollapsed, "false", "response headers start collapsed on Wire");
  assert.equal(inspector.probed.reqBodyCollapsed, "false", "request body starts collapsed on Wire");
  assert.equal(inspector.probed.wireReqInsightActive, "true", "Wire Request body defaults to Insight on inference hits");
  assert.equal(inspector.probed.askedInsightImg, true, "Exchange renders inline image preview");
  assert.equal(inspector.probed.askedInsightAudio, true, "Exchange renders inline audio player");
  assert.match(inspector.probed.askedAudioMeta, /8 kHz · mono/, "WAV audio card parses sample rate and channels");
  assert.equal(inspector.probed.askedHasTools, true, "Exchange renders tool declarations");
  assert.equal(inspector.probed.lightboxOpen, true, "clicking inline image opens Lightbox modal");
  assert.equal(inspector.probed.askedPrettyFolded, true, "Wire Pretty JSON folds long base64 strings");
  assert.equal(inspector.probed.sentHasStripped, true, "Wire header diff lists stripped headers");
  assert.equal(inspector.probed.sentHasOldNew, true, "Wire header diff shows old -> new router rewrites");
  assert.equal(inspector.probed.sentHasForwardedBody, true, "Wire shows body unchanged badge");
  assert.equal(inspector.probed.exchangeSelected, "true", "inference hit defaults to Exchange view");
  assert.equal(inspector.probed.wireSelected, "true", "hotkey 2 switches to Wire view");
  assert.match(inspector.probed.hashAfterTab, /^#hit=.+&tab=wire$/, "URL hash tracks selected hit and tab");
  assert.equal(inspector.probed.hasCopyCurl, true, "Copy cURL button is present");
  assert.equal(inspector.probed.hasCopyJson, true, "Copy JSON button is present");
  assert.equal(inspector.probed.toolSearchCount, 1, "payload-deep search matches tool name");
  assert.match(inspector.probed.hitSeqText, /^#\d+$/, "hit row shows #seq index");
  assert.match(inspector.probed.denyBanner, /Denied \(403\).*no grant for upstream google-gmail/, "403 triage banner explains deny reason");
  assert.match(inspector.probed.denyLegend, /^Router /, "non-forwarded hit uses neutral Router phase instead of Body");
  assert.equal(inspector.probed.denyHasTabsBar, false, "non-inference 403 hit opens directly on Wire with no redundant Exchange tab");
  assert.equal(inspector.probed.denyEmptyHeaders, true, "empty headers render muted label instead of expandable toggle");
  assert.equal(inspector.probed.hasResetBtn, true, "0-match filter shows Reset filters button");
  assert.match(inspector.probed.zeroDetailText, /No matching hit selected/, "0-match filter clears stale detail pane");
  assert.equal(inspector.probed.restoredPinned, true, "Reset filters restores pinned hit selection");
  assert.ok(inspector.probed.egressorOptions.includes("pi") && !inspector.probed.egressorOptions.includes("[object Object]"), "egressor filter lists ids, not objects");

  const { tabTexts } = inspector.probed;
  assert.ok(tabTexts.exchange.includes("pong from openrouter") && tabTexts.exchange.includes("ping"), "Exchange tab renders request + response");
  assert.ok(tabTexts.wire.includes("https://openrouter.ai/api/v1/chat/completions") && tabTexts.wire.includes("body unchanged") && tabTexts.wire.includes("pong from openrouter"), "Wire tab renders target URL, wire diff, and response");
});
