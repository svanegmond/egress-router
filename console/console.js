// Shared console chrome, model helpers and the one way a page changes the router. Every page renders from window.SNAPSHOT
// (GET /console/snapshot.js, the router's snapshot plus the grant version file names); a change is POST /console/api and the page reloads.
"use strict";

const S = window.SNAPSHOT;

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ---- the router's answers ---- */
async function post(op, args = {}) {
  return fetch("/console/api", { method: "POST", headers: { "content-type": "application/json", "x-egress-console": "1" }, body: JSON.stringify({ op, ...args }) });
}
/** Runs an op; resolves to the reply, or throws the router's error string as is. */
async function api(op, args) {
  const res = await post(op, args);
  const body = await res.json();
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
  grant: (egressor, upstream) => S.grants.find((g) => g.egressor === egressor && g.upstream === upstream),
  grantsOf: (egressor) => S.grants.filter((g) => g.egressor === egressor),
  grantsUsing: (name) => S.grants.filter((g) => g.credential === name),
  holders: (upstream) => S.grants.filter((g) => g.upstream === upstream),
  credential: (name) => S.credentials.find((c) => c.name === name),
  /** A grant is as healthy as the credential it names; a missing credential answers 503. */
  grantStatus: (grant) => Model.credential(grant.credential).status,
  credentialsFor: (upstream) => S.credentials.filter((c) => c.issuer === upstream.issuer),
  /** The grants section as the state holds it, for the `before` of a grants change. */
  grantsSection() {
    const section = {};
    for (const { egressor, upstream, permissions, credential } of S.grants) (section[egressor] ??= {})[upstream] = { permissions: [...permissions], credential };
    return section;
  },
  slot: (upstreamId) => `var(--slot-${(S.upstreams.findIndex((u) => u.id === upstreamId) % 9) + 1})`,
  requests(filter = {}) {
    return S.requests.filter((row) => Object.entries(filter).every(([k, v]) => row[k] === v));
  },
  sum: (rows) => rows.reduce((total, row) => total + row.count, 0),
  degraded: () => S.credentials.filter((c) => c.status !== "present"),
};

const fmt = {
  n: (value) => (value ?? 0).toLocaleString("en-CA"),
  compact: (value) => (value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : fmt.n(value)),
  version(file) {
    const at = new Date(file.replace(/\.json$/, ""));
    return `${at.toLocaleDateString("en-CA", { month: "short", day: "numeric" })} ${at.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`;
  },
};

/* ---- small renderers ---- */
const ICONS = {
  alert: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.7-8.7"/><path d="m17 6 3 3"/><path d="m15 8 2 2"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  download: '<path d="M12 4v12"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/>',
  upload: '<path d="M12 20V8"/><path d="m7 13 5-5 5 5"/><path d="M5 4h14"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
};
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

const upstreamTag = (id) => `<span class="upstream-tag" style="--u:${Model.slot(id)}">${esc(id)}</span>`;
const egressorTag = (id) => `<span class="egressor-tag"><span class="mono-badge" aria-hidden="true">${esc(id.slice(0, 2))}</span>${esc(id)}</span>`;
const perms = (names) => names.map((p) => `<span class="chip perm">${esc(p)}</span>`).join(" ");
const STATUS = { present: "ok", failing: "warn", missing: "danger" };
/** Only a credential that needs attention gets a chip; a present one shows nothing. */
const statusChip = (status) => (status === "present" ? "" : `<span class="chip" data-tone="${STATUS[status]}"><span class="dot"></span>${status}</span>`);
const credentialTag = (name) => `<span class="cred-tag" title="credential ${esc(name)}">${icon("key")}<span>${esc(name).replace(/-/g, "-<wbr>")}</span></span>`;
const btn = (label, { cls = "", attrs = "" } = {}) => `<button type="button" class="btn ${cls}" ${attrs}>${label}</button>`;
const kindName = (c) => (c.kind === "oauth" ? "OAuth login" : c.kind === "key" ? "API key" : "not in state");

/** `20:24` for a time today, `Nov 21 20:24` for another day, in local time: the exact time a relative one stands for. */
function clock(iso) {
  const at = new Date(iso);
  const time = at.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString("en-CA", { month: "short", day: "numeric" })} ${time}`;
}

/** `just now` under a minute, `N min ago` under an hour, `N h ago` under a day, then the short date (`Nov 21`). Computed at render; it does not tick. */
function ago(iso, now = Date.now()) {
  const mins = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)} h ago`;
  return new Date(iso).toLocaleDateString("en-CA", { month: "short", day: "numeric" });
}

/** The status of the latest reply forwarded with a credential and when, with the time it was last renewed under it. */
function lastReply(credential) {
  const { status, at } = credential.seen ?? {};
  const ok = status >= 200 && status < 300;
  const tone = ok ? "ok" : status === 400 || status === 401 || status === 403 ? "danger" : status === 429 || status >= 500 ? "warn" : "";
  const reply = status === undefined ? '<span class="faint">—</span>' : `<span class="reply"${tone ? ` data-tone="${tone}"` : ""} title="${esc(clock(at))}">${ok ? "✓" : status} ${ok ? "" : "· "}${esc(ago(at))}</span>`;
  return `${reply}${renewedLine(credential)}`;
}

const renewedLine = ({ seen }) => (seen?.renewed === undefined ? "" : `<span class="sub faint" title="${esc(clock(seen.renewed))}">renewed ${esc(ago(seen.renewed))}</span>`);

/** The one health reading of a credential: `missing` (a grant names it, the state lacks it), then `failing` (its last refresh failed), else its last reply. */
const health = (credential) => (credential.status === "present" ? lastReply(credential) : `${statusChip(credential.status)}${renewedLine(credential)}`);

/** What a check found, for a confirmation line: `ok` for a 2xx, the status otherwise, or why it could not be made. */
const checkText = ({ status, error }) => (error !== undefined ? `check failed (${error})` : status >= 200 && status < 300 ? "ok" : `${status} from the upstream`);

/** Latest subscription headroom a credential's replies reported. */
function headroom(credential) {
  const { windows, windowsAt } = credential.seen ?? {};
  if (!windows) return "";
  return `<div class="stack" style="gap:4px;min-width:200px">${Object.entries(windows).map(([window, value]) => {
    const used = Math.round(value);
    const tone = used >= 90 ? "danger" : used >= 75 ? "warn" : "";
    return `<div class="gauge" data-tone="${tone}" title="seen ${esc(clock(windowsAt))} (${esc(ago(windowsAt))})"><span>${esc(window)}</span><span class="track"><i style="width:${Math.min(used, 100)}%"></i></span><b>${used}%</b></div>`;
  }).join("")}</div>`;
}

/* ---- chrome ---- */
const NAV = [
  ["overview", "overview.html", "Overview"],
  ["egressors", "egressors.html", "Egressors", () => S.egressors.length],
  ["upstreams", "upstreams.html", "Upstream services", () => S.upstreams.length],
  ["credentials", "credentials.html", "Credentials", () => (Model.degraded().length ? "alert" : S.credentials.length)],
  ["usage", "usage.html", "Usage"],
  ["config", "config.html", "Config"],
];

function mountChrome(page, title) {
  document.title = `${title} · egress router`;
  const nav = NAV.map(([key, href, label, count]) => {
    const c = count?.();
    const badge = c === "alert" ? '<span class="alert-dot" title="a credential needs attention"></span>' : c != null ? `<span class="count">${c}</span>` : "";
    return `<a href="${href}"${key === page ? ' aria-current="page"' : ""}>${label}${badge}</a>`;
  }).join("");
  const content = $("#content");
  document.body.insertAdjacentHTML("afterbegin", `<div class="shell"><aside class="side" aria-label="Console">
      <div class="brand"><span class="logo"><svg viewBox="0 0 24 24"><path d="M4 12h10"/><path d="m10 6 6 6-6 6"/><path d="M20 4v16"/></svg></span><b>egress router</b></div>
      <nav class="nav">${nav}</nav>
    </aside><div class="main"><header class="top"><span class="grow"></span>${btn("Refresh", { cls: "sm", attrs: "data-reload" })}</header></div></div>
    <div class="scrim" id="scrim"></div><aside class="drawer" id="drawer" aria-hidden="true" role="dialog" aria-modal="true" aria-labelledby="drawer-title"></aside>
    <div class="modal" id="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"></div><div class="toast" id="toast" role="status"></div>`);
  $(".main").appendChild(content);
  $("[data-reload]").addEventListener("click", () => location.reload());
  $("#scrim").addEventListener("click", closeOverlays);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeOverlays(); });
  const done = sessionStorage.getItem(DONE_KEY);
  if (done) { sessionStorage.removeItem(DONE_KEY); toast(done); }
}

/** Every change reloads the page; this carries a line saying what was done across the reload, so the change is confirmed even when the page looks the same. */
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
  (d.querySelector("[data-close]") ?? d).focus();
  return d;
}
function openModal(html) {
  returnFocus = document.activeElement;
  const m = $("#modal");
  m.innerHTML = html;
  m.classList.add("open");
  $("#scrim").classList.add("open");
  $$("[data-close]", m).forEach((b) => b.addEventListener("click", closeOverlays));
  (m.querySelector("input, button.primary, button") ?? m).focus();
  return m;
}
function closeOverlays() {
  $("#drawer")?.classList.remove("open");
  $("#drawer")?.setAttribute("aria-hidden", "true");
  $("#modal")?.classList.remove("open");
  $("#scrim")?.classList.remove("open");
  returnFocus?.focus?.();
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const box = $("#modal.open") ?? $("#drawer.open");
  if (!box) return;
  const items = $$("button:not(:disabled), input, select, a[href], [tabindex='0']", box);
  if (!items.length) return;
  const [first, last] = [items[0], items[items.length - 1]];
  if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); }
  else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
});
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("open");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("open"), 3200);
}
const closeBtn = '<button type="button" class="btn ghost" data-close aria-label="Close">' + icon("x") + "</button>";

function openCredential({ name = "", issuer } = {}) {
  const issuers = [...S.keyIssuers, ...S.oauthIssuers.map((o) => o.id)];
  const held = Model.credential(name)?.kind;
  const replace = held === "key";
  const locked = Boolean(name);
  const title = held === "oauth" ? `Log in ${esc(name)} again` : replace ? `Replace the key for ${esc(name)}` : locked ? `Add ${esc(name)}` : "New credential";
  const m = openModal(`<div class="row"><h2 id="modal-title" style="flex:1">${title}</h2>${closeBtn}</div>
    <div class="row" style="align-items:end"><label class="field" style="flex:1"><span>Name</span><input class="input mono" data-name value="${esc(name)}"${locked ? " readonly" : ""} autocomplete="off" spellcheck="false"></label>
      <label class="field"><span>Issuer</span><select class="input" data-issuer${locked ? " disabled" : ""}>${issuers.map((i) => `<option${i === issuer ? " selected" : ""}>${esc(i)}</option>`).join("")}</select></label></div>
    <div data-form></div>
    <p class="err" data-err role="alert"></p>
    <div class="actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="button" class="btn primary" data-save>Save</button></div>`);
  const form = $("[data-form]", m);
  const save = $("[data-save]", m);
  const chosen = () => $("[data-issuer]", m).value;
  const isLogin = () => S.oauthIssuers.some((o) => o.id === chosen());

  function draw() {
    if (!isLogin()) {
      form.innerHTML = '<label class="field"><span>Key</span><input class="input mono" data-key type="password" autocomplete="off" spellcheck="false"></label>';
      save.textContent = "Save";
      return;
    }
    form.innerHTML = '<p class="faint">The router opens a login with the provider; you approve it as the account to use.</p>';
    save.textContent = "Start login";
  }
  draw();
  $("[data-issuer]", m).addEventListener("change", draw);

  async function begin() {
    const fields = { name: $("[data-name]", m).value.trim(), issuer: chosen() };
    if (fields.issuer === "google" && !S.googleClientConfigured) throw new Error("Configure the Google OAuth client first");
    const login = await api("login-start", fields);
    if (login.mode === "callback") {
      location.assign(login.url);
      return;
    }
    const open = `<p>Open <a href="${esc(login.url)}" target="_blank" rel="noopener noreferrer">the provider's login page</a> and approve as the account to use.</p>`;
    if (login.mode === "device") {
      form.innerHTML = `${open}<p>Enter this code there:</p><p class="login-code" data-code>${esc(login.userCode)}</p>
        <p class="faint">The router finishes the login itself once you approve. Check, or Refresh the page, then.</p>`;
      save.textContent = "Check";
      save.onclick = () => attempt(m, async () => {
        const seen = await api("login-status", { login: login.login });
        if (seen.state === "done") return reloadDone(`Logged in ${fields.name}: ${checkText(seen.check)}`);
        throw new Error(seen.state === "failed" ? seen.error : seen.state === "gone" ? "this login expired; start again" : "still waiting for approval");
      });
    } else {
      form.innerHTML = `${open}<p class="faint">${esc(login.hint)}</p>
        <label class="field"><span>Pasted</span><input class="input mono" data-pasted type="password" autocomplete="off" spellcheck="false"></label>`;
      save.textContent = "Finish login";
      save.onclick = async () => {
        let done;
        await attempt(m, async () => { done = await api("login-complete", { login: login.login, pasted: $("[data-pasted]", m).value }); });
        if (done) reloadDone(`Logged in ${fields.name}: ${checkText(done.check)}`);
      };
    }
  }

  save.onclick = async () => {
    if (isLogin()) return void (await attempt(m, begin));
    const named = $("[data-name]", m).value.trim();
    const key = $("[data-key]", m).value;
    let saved;
    await attempt(m, async () => { saved = await (replace ? api("credential-replace", { name: named, key }) : api("credential-create", { name: named, issuer: chosen(), key })); });
    if (saved) reloadDone(`${replace ? `Replaced the key for ${named}` : `Saved ${named}`}: ${checkText(saved.check)}`);
  };
}
