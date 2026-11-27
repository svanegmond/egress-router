import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const VERSION = 3;
const KEEP_DAYS = 90;
const SAVE_EVERY_MS = 10 * 60_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const pad = (value) => String(value).padStart(2, "0");
/** The calendar day of `date` in the host's local time zone (compose sets `TZ`). */
const dayOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

const number = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function validRow(row) {
  return (
    row !== null &&
    typeof row === "object" &&
    DAY.test(row.day) &&
    ["egressor", "upstream", "model"].every((field) => typeof row[field] === "string") &&
    ["requests", "input", "cached", "output"].every((field) => number(row[field])) &&
    (row.cost === null || number(row.cost))
  );
}

const isoTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function validCredential(record) {
  return (
    plainObject(record) &&
    Object.keys(record).every((field) => ["credential", "status", "at", "renewed", "windows", "windowsAt"].includes(field)) &&
    typeof record.credential === "string" &&
    (record.status === undefined) === (record.at === undefined) &&
    (record.status === undefined || (Number.isInteger(record.status) && record.status >= 100 && record.status <= 599)) &&
    (record.at === undefined || isoTime(record.at)) &&
    (record.renewed === undefined || isoTime(record.renewed)) &&
    (record.windows === undefined) === (record.windowsAt === undefined) &&
    (record.windowsAt === undefined || isoTime(record.windowsAt)) &&
    (record.windows === undefined ||
      (plainObject(record.windows) && Object.keys(record.windows).length > 0 && Object.values(record.windows).every((value) => typeof value === "number" && Number.isFinite(value))))
  );
}

const keyOf = (row) => JSON.stringify([row.day, row.egressor, row.upstream, row.model]);

/** `headers` is a bag of lower-case header names; returns the percent used of each window `headroom.headers` maps to a header with a finite number, times `headroom.scale`. */
function readWindows(headers, { headers: names = {}, scale = 1 } = {}) {
  const windows = {};
  for (const [window, header] of Object.entries(names)) {
    const raw = headers[header];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const value = Number(raw) * scale;
    if (Number.isFinite(value) && value >= 0) windows[window] = Math.round(value * 1e6) / 1e6;
  }
  return windows;
}

/**
 * What the router has counted: one row per (day, egressor, upstream, model), and what it has seen of each credential
 * (`{ credential, status?, at?, renewed?, windows?, windowsAt? }`, times ISO): the status and time of the latest reply forwarded
 * with it, the time of its last renewal and its latest subscription headroom, dated by `windowsAt` (the last reply that carried any). A field is absent until observed.
 * Both are kept in memory and saved to `file` (when there is one) every ten minutes by an unref'd timer and on
 * `save()`; usage is disposable, so a bad or foreign file starts empty. Neither ever holds a prompt, a reply or a
 * credential.
 */
export function createUsage({ file, rows = [], credentials: held = [], now = () => new Date(), warn = (line) => console.error(line), every = SAVE_EVERY_MS } = {}) {
  const table = new Map(rows.map((row) => [keyOf(row), { ...row }]));
  const seen = new Map(
    held.map(({ credential, status, at, renewed, windows, windowsAt }) => [
      credential,
      { ...(status !== undefined && { status, at: Date.parse(at) }), ...(renewed !== undefined && { renewed: Date.parse(renewed) }), ...(windows && { windows: { ...windows }, windowsAt: Date.parse(windowsAt) }) },
    ]),
  );
  const iso = ({ status, at, renewed, windows, windowsAt }) => ({
    ...(status !== undefined && { status, at: new Date(at).toISOString() }),
    ...(renewed !== undefined && { renewed: new Date(renewed).toISOString() }),
    ...(windows && { windows: { ...windows }, windowsAt: new Date(windowsAt).toISOString() }),
  });
  let failed = 0;
  let sequence = 0;
  let tail = Promise.resolve();

  function prune() {
    const cutoff = new Date(now());
    cutoff.setDate(cutoff.getDate() - KEEP_DAYS);
    const oldest = dayOf(cutoff);
    for (const [key, row] of table) if (row.day < oldest) table.delete(key);
  }

  async function write() {
    prune();
    const temp = join(dirname(file), `.usage-${process.pid}-${++sequence}.tmp`);
    try {
      await writeFile(temp, `${JSON.stringify({ version: VERSION, rows: [...table.values()], credentials: usage.credentials() })}\n`, { mode: 0o600 });
      await rename(temp, file);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  const timer = file ? setInterval(() => void usage.save(), every) : undefined;
  timer?.unref();

  const usage = {
    rows: () => [...table.values()].map((row) => ({ ...row })),
    failedSaves: () => failed,

    /** Counts one inference reply: `result` is the tap's `{ model, input, cached, output, cost }`, or null when unknown. */
    record(egressor, upstream, result) {
      const model = result?.model ?? "unknown";
      const row = { day: dayOf(now()), egressor, upstream, model, requests: 0, input: 0, cached: 0, output: 0, cost: null };
      const key = keyOf(row);
      const entry = table.get(key) ?? row;
      table.set(key, entry);
      entry.requests += 1;
      if (!result) return;
      entry.input += result.input;
      entry.cached += result.cached;
      entry.output += result.output;
      if (result.cost !== null) entry.cost = (entry.cost ?? 0) + result.cost;
    },

    /** Keeps what a reply showed of its credential: its status and time, and its windows in percent used: the `headroom` headers read, then `body` (windows a check read from its reply body) over them. */
    reply(credential, status, headers, headroom, body = {}) {
      const windows = { ...readWindows(headers, headroom), ...body };
      const held = seen.get(credential) ?? {};
      const at = now().getTime();
      seen.set(credential, { ...held, status, at, ...(Object.keys(windows).length > 0 && { windows: { ...held.windows, ...windows }, windowsAt: at }) });
    },

    /** Keeps the time a credential was last renewed: an OAuth refresh that succeeded or a console login that completed. */
    renewed(credential) {
      seen.set(credential, { ...seen.get(credential), renewed: now().getTime() });
    },

    /** Drops what a deleted credential showed, so a credential added later under its name starts clean. */
    forget(credential) {
      seen.delete(credential);
    },

    /** What the router has seen of `credential` (its record without the name), or undefined before anything. */
    seen: (credential) => (seen.has(credential) ? iso(seen.get(credential)) : undefined),

    credentials: () => [...seen].map(([credential, record]) => ({ credential, ...iso(record) })),

    /** Writes the file; resolves once this write has been tried, with whether it landed. Without a file there is nothing to write. */
    save() {
      if (!file) return Promise.resolve(true);
      tail = tail.then(write).then(
        () => true,
        (error) => {
          failed += 1;
          warn(`usage save failed (${error?.code ?? "error"}); keeping rows in memory, the next save writes them again`);
          return false;
        },
      );
      return tail;
    },

    close() {
      clearInterval(timer);
    },
  };
  return usage;
}

/** Loads `file` and starts counting from it. A missing, unreadable or foreign file starts empty with one log line. */
export async function openUsage(file, options = {}) {
  const warn = options.warn ?? ((line) => console.error(line));
  let rows = [];
  let credentials = [];
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (parsed?.version !== VERSION || !Array.isArray(parsed.rows) || !parsed.rows.every(validRow) || !Array.isArray(parsed.credentials) || !parsed.credentials.every(validCredential) || new Set(parsed.credentials.map((record) => record.credential)).size !== parsed.credentials.length) throw Object.assign(new Error("foreign"), { code: "version" });
    ({ rows, credentials } = parsed);
  } catch (error) {
    warn(`usage file ${file} starts empty (${error?.code ?? "invalid"})`);
  }
  return createUsage({ ...options, file, rows, credentials, warn });
}
