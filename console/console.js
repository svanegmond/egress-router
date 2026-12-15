// Shared console chrome, model helpers and the one way a page changes the router. Every page renders from window.SNAPSHOT
// (GET /console/snapshot.js: the router's snapshot plus its grant versions); a change is POST /console/api and the page reloads.
"use strict";

const S = window.SNAPSHOT;

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ---- the router's answers ---- */
function post(op, args = {}) {
  return fetch("/console/api", { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1" }, body: JSON.stringify({ op, ...args }) });
}
/** Runs an op; resolves to the reply, or throws the router's error string as is. */
async function api(op, args) {
  const body = await (await post(op, args)).json();
  if (body.error !== undefined) throw new Error(body.error);
  return body;
}
/** Runs `job` and shows its error in the box's [data-err]; true when it succeeded. */
async function attempt(root, job) {
  $("[data-err]", root).textContent = "";
  try {
    await job();
    return true;
  } catch (error) {
    $("[data-err]", root).textContent = error.message;
    return false;
  }
}

/* ---- model ---- */
const Model = {
  upstream: (id) => S.upstreams.find((u) => u.id === id),
  credential: (name) => S.credentials.find((c) => c.name === name),
  /** The issuers in upstream table order, each with its upstreams. */
  issuers() {
    const out = [];
    for (const upstream of S.upstreams) {
      const last = out.find((i) => i.id === upstream.issuer);
      if (last) last.upstreams.push(upstream);
      else out.push({ id: upstream.issuer, upstreams: [upstream] });
    }
    return out;
  },
  /** Every grant naming credential `name`, as `{ egressor, issuer }`. */
  grantsUsing: (name) => Object.entries(S.grants).flatMap(([egressor, held]) => Object.entries(held).filter(([, g]) => g.credential === name).map(([issuer]) => ({ egressor, issuer }))),
};

/**
 * The one health reading of a credential, `{ tone, text }`: `danger` when it cannot serve (missing, refresh failing, its
 * last reply refused it, or a quota window nearly spent), `warn` when it may not (rate limited, upstream error, quota low),
 * `ok` after a 2xx, `idle` before anything was seen. With `{ quota: false }` the subscription windows are left out, for
 * views where the quota gauges already say it.
 */
function health(credential, { quota = true } = {}) {
  if (credential.status === "missing") return { tone: "danger", text: "missing" };
  if (credential.status === "failing") return { tone: "danger", text: "refresh failing" };
  const status = credential.seen?.status;
  if (status === 400 || status === 401 || status === 403) return { tone: "danger", text: `refused · ${status}` };
  const windows = quota ? quotaLeft(credential) : [];
  const empty = windows.find((w) => leftTone(w) === "danger");
  if (empty) return { tone: "danger", text: `${empty.window} ${empty.left}% left` };
  if (status === 429) return { tone: "warn", text: "rate limited · 429" };
  if (status >= 500) return { tone: "warn", text: `upstream error · ${status}` };
  const fast = windows.find((w) => leftTone(w) === "warn");
  if (fast) return { tone: "warn", text: fast.time === null ? `${fast.window} ${fast.left}% left` : `${fast.window} burning fast · ${fast.left}% left` };
  if (status === undefined) return { tone: "idle", text: "not used yet" };
  return { tone: "ok", text: "ok" };
}

/**
 * Each quota window as the console reads it: `left`, percent of the allowance left (the router reports percent used), and
 * `time`, percent of the period left when the provider said when it resets, else null.
 */
function quotaLeft(credential) {
  return Object.entries(credential.seen?.windows ?? {}).map(([window, { used, seconds, resetsAt }]) => {
    const remaining = resetsAt === undefined ? null : Date.parse(resetsAt) - Date.now();
    return {
      window,
      left: Math.max(0, Math.round(100 - used)),
      time: remaining === null || remaining < 0 ? null : Math.min(100, (remaining / (seconds * 1000)) * 100),
      resetsAt: remaining === null || remaining < 0 ? null : resetsAt,
    };
  });
}
/** Nearly empty is danger; burning faster than the period (less left than time left) is a warning. */
const leftTone = ({ left, time }) => (left < 10 ? "danger" : time !== null ? (left < time ? "warn" : "") : left < 25 ? "warn" : "");

/** `2h 10m`, `3d 4h`, `40m` until `iso`. */
function until(iso) {
  const mins = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const healthTag = (credential) => {
  const { tone, text } = health(credential);
  return `<span class="health" data-tone="${tone}"><span class="dot"></span>${esc(text)}</span>`;
};

/**
 * One gauge per window. The bar is the allowance left and the tick is the time left in the period; both run down to the
 * left, so a bar reaching past its tick is spending slower than the clock.
 */
function quota(credential) {
  const windows = quotaLeft(credential);
  if (!windows.length) return '<span class="faint">—</span>';
  return `<div class="quota">${windows.map((w) => {
    const tick = w.time === null ? "" : `<b class="tick" style="left:${w.time.toFixed(1)}%"></b>`;
    const reset = w.resetsAt === null ? "reset unknown" : `resets in ${until(w.resetsAt)} (${clock(w.resetsAt)})`;
    const tone = leftTone(w);
    const alert = tone === "danger" ? `<span class="alert-mark" aria-hidden="true">!</span>` : "";
    return `<div class="gauge" data-tone="${tone}" data-window="${esc(w.window)}" title="${esc(`${w.window}: ${w.left}% left, ${reset}`)}"><span class="win">${esc(w.window)}</span><span class="track"><i style="width:${Math.max(w.left, 0)}%"></i>${tick}</span>${alert}</div>`;
  }).join("")}</div>`;
}

/** Health readings that leave the subscription windows out, for views that draw no quota gauges of their own or draw them beside the reading. */
const WITHOUT_QUOTA = { quota: false };

/** Usage rows within the last `days` of the router's local days, summed. */
function usageOver(days, keep = () => true) {
  const back = (day) => (Date.parse(`${S.today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000;
  const rows = S.usage.filter((row) => back(row.day) < days && keep(row));
  const sum = (field) => rows.reduce((total, row) => total + row[field], 0);
  return { input: sum("input"), cached: sum("cached"), credit: sum("credit"), byok: sum("byok") };
}

/** Named models in the last `days`, summed per (model, upstream); the empty model bucket stays out. */
function modelBreakdown(days) {
  const back = (day) => (Date.parse(`${S.today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000;
  const rows = S.usage.filter((row) => back(row.day) < days && row.model);
  const table = new Map();
  for (const row of rows) {
    const key = `${row.model}\0${row.upstream}`;
    const entry = table.get(key) ?? { model: row.model, upstream: row.upstream, input: 0, cached: 0, credit: 0, byok: 0 };
    table.set(key, entry);
    for (const field of ["input", "cached", "credit", "byok"]) entry[field] += row[field];
  }
  return [...table.values()].sort((a, b) => b.credit - a.credit || a.model.localeCompare(b.model) || a.upstream.localeCompare(b.upstream));
}

/** Per egressor over the last `days`, one row for every egressor (zeros when it sent nothing). */
function egressorBreakdown(days) {
  return S.egressors.map(({ id }) => ({ egressor: id, ...usageOver(days, (row) => row.egressor === id) }));
}

/** Credit and BYOK spend for each of the last `hours` router hours, ending with the current one, oldest first; an hour with no rows is zeros. An hour with no rows is zero, so it draws on the baseline; a day older than thirty days is summed into one row (hour null) that no hourly key matches. */
function hourlySpend(hours) {
  const byHour = new Map();
  for (const row of S.usage) {
    const key = `${row.day}:${row.hour}`;
    const total = byHour.get(key) ?? { credit: 0, byok: 0 };
    byHour.set(key, total);
    total.credit += row.credit;
    total.byok += row.byok;
  }
  const last = Date.parse(`${S.today}T00:00:00Z`) / 3_600_000 + S.hour;
  return Array.from({ length: hours }, (_, i) => {
    const at = new Date((last - (hours - 1 - i)) * 3_600_000);
    const day = at.toISOString().slice(0, 10);
    const hour = at.getUTCHours();
    return { day, hour, ...(byHour.get(`${day}:${hour}`) ?? { credit: 0, byok: 0 }) };
  });
}

const fmt = {
  usd: (n) => (n > 0 && n < 0.01 ? "<$0.01" : `$${n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`),
  pct: (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : "—"),
};

/** `20:24` for a time today, `Nov 21 20:24` for another day, in local time. */
function clock(iso) {
  const at = new Date(iso);
  const time = at.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString("en-CA", { month: "short", day: "numeric" })} ${time}`;
}

/** `just now`, `N min ago`, `N h ago`, then the short date. Computed at render; it does not tick. */
function ago(iso) {
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)} h ago`;
  return new Date(iso).toLocaleDateString("en-CA", { month: "short", day: "numeric" });
}

/* ---- sortable tables ---- */
/** A header cell that sorts its column: `col` names the cells carrying the column's value in `data-v`; `first` is the direction of the first click (numbers: "desc"). */
const sortHead = (col, label, { cls = "", first = "asc" } = {}) =>
  `<th class="${cls}" data-sort="${esc(col)}" data-first="${first}" aria-sort="none"><button type="button" class="sort">${label}<span class="arrow" aria-hidden="true"></span></button></th>`;

/**
 * Click-to-sort for the tables inside `root`. A row is a `tr[data-row]`; its cells with `data-col` carry the value to sort by in
 * `data-v` (a number sorts as a number, anything else as text). The chosen column and direction live in sessionStorage under
 * `key`, so a redraw or a reload keeps them; with no choice the rows stay in the order they were drawn. Returns `apply`, which
 * sorts again (after a value changed).
 */
function sortable(root, key) {
  const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
  const state = saved ?? { col: null, dir: "asc" };
  const value = (tr, col) => {
    const raw = $(`[data-col="${col}"]`, tr)?.dataset.v ?? "";
    return raw !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
  };
  const apply = () => {
    $$("table", root).forEach((table) => {
      const body = $("tbody", table);
      const rows = $$("tr[data-row]", body);
      rows.forEach((tr, i) => (tr.dataset.at ??= i));
      const order = state.col === null
        ? rows.toSorted((a, b) => a.dataset.at - b.dataset.at)
        : rows.toSorted((a, b) => {
            const [x, y] = [value(a, state.col), value(b, state.col)];
            const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
            return (state.dir === "asc" ? cmp : -cmp) || a.dataset.at - b.dataset.at;
          });
      order.forEach((tr) => body.insertBefore(tr, $("tr:not([data-row])", body)));
      $$("th[data-sort]", table).forEach((th) => {
        const on = th.dataset.sort === state.col;
        th.setAttribute("aria-sort", on ? (state.dir === "asc" ? "ascending" : "descending") : "none");
        $(".arrow", th).textContent = on ? (state.dir === "asc" ? "▲" : "▼") : "";
      });
    });
  };
  $$("th[data-sort] button", root).forEach((button) => button.addEventListener("click", () => {
    const col = button.closest("th").dataset.sort;
    state.dir = state.col === col ? (state.dir === "asc" ? "desc" : "asc") : button.closest("th").dataset.first;
    state.col = col;
    sessionStorage.setItem(key, JSON.stringify(state));
    apply();
  }));
  apply();
  return apply;
}

const ICONS = {
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  check: '<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/>',
  trash: '<path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.7-8.7"/><path d="m17 6 3 3"/><path d="m15 8 2 2"/>',
  login: '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/><path d="m10 16 4-4-4-4"/><path d="M14 12H4"/>',
};
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
const btn = (label, { cls = "", attrs = "" } = {}) => `<button type="button" class="btn ${cls}" ${attrs}>${label}</button>`;
const closeBtn = `<button type="button" class="btn ghost" data-close aria-label="Close">${icon("x")}</button>`;
/** A button that is only an icon; `label` is its accessible name and its tooltip. */
const iconBtn = (name, label, { cls = "", attrs = "" } = {}) => `<button type="button" class="btn icon-btn ${cls}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${icon(name)}</button>`;

/* ---- chrome ---- */
const NAV = [
  ["usage", "usage.html", "Usage"],
  ["access", "access.html", "Access"],
  ["credentials", "credentials.html", "Credentials"],
  ["inspector", "inspector.html", "Inspector"],
  ["settings", "settings.html", "Settings"],
];

function mountChrome(page, title) {
  document.title = `${title} · egress router`;
  if (!$('link[rel="icon"]')) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#f0668c"/><path d="M4 12h10m-4-6 6 6-6 6m10-14v16" fill="none" stroke="#1a0b12" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    document.head.insertAdjacentHTML("beforeend", `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(svg)}">`);
  }
  const attention = S.credentials.some((c) => health(c).tone === "danger");
  const recording = (S.inspector?.limit ?? 0) > 0;
  const nav = NAV.map(([key, href, label]) =>
    `<a href="${href}"${key === page ? ' aria-current="page"' : ""}>${label}${key === "credentials" && attention ? '<span class="alert-dot" title="a credential cannot serve"></span>' : ""}${key === "inspector" && recording ? `<span class="rec-dot" title="inspector recording (window ${S.inspector.limit})"></span>` : ""}</a>`).join("");
  document.body.insertAdjacentHTML("afterbegin", `<header class="bar">
      <div class="brand"><span class="logo"><svg viewBox="0 0 24 24"><path d="M4 12h10"/><path d="m10 6 6 6-6 6"/><path d="M20 4v16"/></svg></span><b>egress router</b></div>
      <nav class="nav" aria-label="Console">${nav}</nav></header>`);
  document.body.insertAdjacentHTML("beforeend", `<div class="scrim" id="scrim"></div><aside class="drawer" id="drawer" aria-hidden="true" role="dialog" aria-modal="true" aria-labelledby="drawer-title"></aside>
    <div class="modal" id="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"></div><div class="toast" id="toast" role="status"></div>`);
  $("#scrim").addEventListener("click", closeOverlays);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeOverlays(); });
  const done = sessionStorage.getItem(DONE_KEY);
  if (done) {
    sessionStorage.removeItem(DONE_KEY);
    toast(done);
  }
}

/** Every change reloads the page; this carries a line saying what was done across the reload. */
const DONE_KEY = "egress-console-done";
function reloadDone(text) {
  sessionStorage.setItem(DONE_KEY, text);
  location.reload();
}

/* ---- overlays ---- */
let returnFocus = null;
function openDrawer(html) {
  returnFocus = document.activeElement;
  const d = $("#drawer");
  d.innerHTML = html;
  d.classList.add("open");
  d.setAttribute("aria-hidden", "false");
  $("#scrim").classList.add("open");
  $$("[data-close]", d).forEach((b) => b.addEventListener("click", closeOverlays));
  ($("[data-close]", d) ?? d).focus();
  return d;
}
function openModal(html) {
  returnFocus = document.activeElement;
  const m = $("#modal");
  m.innerHTML = html;
  m.classList.add("open");
  $("#scrim").classList.add("open");
  $$("[data-close]", m).forEach((b) => b.addEventListener("click", closeOverlays));
  ($("input:not([readonly]), button.primary, button", m) ?? m).focus();
  return m;
}
function closeOverlays() {
  $("#drawer")?.classList.remove("open");
  $("#drawer")?.setAttribute("aria-hidden", "true");
  $("#modal")?.classList.remove("open");
  $("#scrim")?.classList.remove("open");
  $(".menu")?.remove();
  returnFocus?.focus?.();
}
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("open");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("open"), 3200);
}

/** A small menu under `anchor`: `items` is `[label, onClick, cls?]`. Closes on any outside click. */
function openMenu(anchor, items) {
  $(".menu")?.remove();
  const box = anchor.getBoundingClientRect();
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.style.left = `${box.left + window.scrollX}px`;
  menu.style.top = `${box.bottom + window.scrollY + 4}px`;
  menu.innerHTML = items.map(([label, , cls = ""], i) => `<button type="button" class="${cls}" data-i="${i}">${esc(label)}</button>`).join("");
  document.body.appendChild(menu);
  $$("button", menu).forEach((b) => b.addEventListener("click", () => { menu.remove(); items[Number(b.dataset.i)][1](); }));
  setTimeout(() => document.addEventListener("click", function away(e) {
    if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener("click", away); }
  }));
  $("button", menu).focus();
}

/** Shows a key once, with a selection copy (the console is served over plain http, where browsers withhold navigator.clipboard). */
function showKeyOnce(title, key, warning = "") {
  const m = openModal(`<h2 id="modal-title" class="mono">${esc(title)}</h2>${warning ? `<p class="err" role="alert">${esc(warning)}</p>` : ""}<p class="dim">The key is shown once. Give it to the egressor now.</p><div class="key-once" tabindex="0">${esc(key)}</div>
    <div class="actions"><button type="button" class="btn" data-copy>Copy</button><button type="button" class="btn primary" data-done>Done</button></div>`);
  $("[data-copy]", m).addEventListener("click", () => {
    const range = document.createRange();
    range.selectNodeContents($(".key-once", m));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    toast(document.execCommand("copy") ? "Copied" : "Selected; press Ctrl+C to copy");
  });
  $("[data-done]", m).addEventListener("click", () => location.reload());
}
