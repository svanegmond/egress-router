import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const VERSION = 7;
const KEEP_DAYS = 90;
/** Rows keep their hour for this many local days back; older ones are summed into their day. */
const HOURLY_DAYS = 30;
const SAVE_EVERY_MS = 10 * 60_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COUNTS = ["input", "cached", "credit", "byok", "allowance"];
const FIELDS = ["day", "hour", "egressor", "upstream", "model", ...COUNTS];

const pad = (value) => String(value).padStart(2, "0");
/** The calendar day of `date` in the host's local time zone (compose sets `TZ`). */
const dayOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

const number = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isoTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function validRow(row) {
  return (
    plainObject(row) &&
    DAY.test(row.day) &&
    (row.hour === null || (Number.isInteger(row.hour) && row.hour >= 0 && row.hour <= 23)) &&
    Object.keys(row).length === FIELDS.length &&
    ["egressor", "upstream", "model"].every((field) => typeof row[field] === "string") &&
    COUNTS.every((field) => number(row[field]))
  );
}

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
    (record.windows === undefined || (plainObject(record.windows) && Object.keys(record.windows).length > 0 && Object.values(record.windows).every(validWindow)))
  );
}

function validWindow(entry) {
  return (
    plainObject(entry) &&
    Object.keys(entry).every((field) => ["used", "seconds", "resetsAt"].includes(field)) &&
    number(entry.used) &&
    number(entry.seconds) &&
    entry.seconds > 0 &&
    (entry.resetsAt === undefined || isoTime(entry.resetsAt))
  );
}

/** A window map with each `resetsAt` passed through `convert` (ISO in the file, epoch ms in memory). */
const mapWindows = (windows, convert) =>
  Object.fromEntries(Object.entries(windows).map(([name, { resetsAt, ...entry }]) => [name, { ...entry, ...(resetsAt !== undefined && { resetsAt: convert(resetsAt) }) }]));

const mapRecord = ({ status, at, renewed, windows, windowsAt }, convert) => ({
  ...(status !== undefined && { status, at: convert(at) }),
  ...(renewed !== undefined && { renewed: convert(renewed) }),
  ...(windows && { windows: mapWindows(windows, convert), windowsAt: convert(windowsAt) }),
});

const toIso = (ms) => new Date(ms).toISOString();
const defaultWarn = (line) => console.error(line);
const keyOf = (row) => JSON.stringify([row.day, row.hour, row.egressor, row.upstream, row.model]);

/**
 * What the router has counted: one row per (day, hour, egressor, upstream, model) of input and cached tokens and what was charged
 * (`credit`, `byok` and `allowance`, see `usage-tap.mjs`; `hour` is the local hour 0 to 23, or null once the hours of a day older than thirty days are summed into one row), and what it has seen of each credential
 * (`{ credential, status?, at?, renewed?, windows?, windowsAt? }`, times ISO): the status and time of the latest reply forwarded
 * with it, the time of its last renewal and its latest subscription windows (`{ <name>: { used, seconds, resetsAt? } }`, see `windows.mjs`), dated by `windowsAt` (the last reply that carried any). A field is absent until observed.
 * Both are kept in memory and saved to `file` (when there is one) every ten minutes by an unref'd timer and on
 * `save()`; usage is disposable, so a bad or foreign file starts empty. Neither ever holds a prompt, a reply or a
 * credential.
 */
function createUsage({ file, rows = [], credentials: held = [], now = () => new Date(), warn = defaultWarn, every = SAVE_EVERY_MS } = {}) {
  const table = new Map(rows.map((row) => [keyOf(row), { ...row }]));
  const seen = new Map(held.map((record) => [record.credential, mapRecord(record, Date.parse)]));
  let failed = 0;
  let sequence = 0;
  let tail = Promise.resolve();

  const daysBack = (days) => {
    const date = new Date(now());
    date.setDate(date.getDate() - days);
    return dayOf(date);
  };

  /** Drops rows past `KEEP_DAYS` and sums the hours of days past `HOURLY_DAYS` into their day's row (hour null). */
  function prune() {
    const oldest = daysBack(KEEP_DAYS);
    const hourly = daysBack(HOURLY_DAYS);
    for (const [key, row] of [...table]) {
      if (row.day < oldest) table.delete(key);
      else if (row.hour !== null && row.day < hourly) {
        table.delete(key);
        const daily = { ...row, hour: null };
        const held = table.get(keyOf(daily));
        if (held) for (const field of COUNTS) held[field] += row[field];
        else table.set(keyOf(daily), daily);
      }
    }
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
    /** The router's local calendar day, the `day` today's rows carry. */
    today: () => dayOf(now()),
    /** The router's local hour 0 to 23, the `hour` of the rows being counted now. */
    hour: () => now().getHours(),
    failedSaves: () => failed,

    /** Adds one tapped inference reply, the tap's `{ model, input, cached, output, credit, byok, allowance }`, to the row of this hour. */
    record(egressor, upstream, result) {
      const model = typeof result.model === "string" ? result.model : "";
      const at = now();
      const day = dayOf(at);
      const hour = at.getHours();
      const key = keyOf({ day, hour, egressor, upstream, model });
      let entry = table.get(key);
      if (!entry) {
        entry = { day, hour, egressor, upstream, model, ...Object.fromEntries(COUNTS.map((field) => [field, 0])) };
        table.set(key, entry);
      }
      for (const field of COUNTS) entry[field] += result[field];
    },

    /**
     * Keeps what a reply showed of its credential: its status and time, and the subscription windows it reported (see
     * `windows.mjs`, resets in epoch ms). A window reported without a reset keeps the reset held for it while that reset is
     * still ahead: the period it names has not ended.
     */
    reply(credential, status, windows = {}) {
      const held = seen.get(credential) ?? {};
      const at = now().getTime();
      if (Object.keys(windows).length === 0) return void seen.set(credential, { ...held, status, at });
      const merged = { ...held.windows };
      for (const [name, entry] of Object.entries(windows)) {
        const kept = held.windows?.[name]?.resetsAt;
        merged[name] = entry.resetsAt === undefined && kept > at ? { ...entry, resetsAt: kept } : entry;
      }
      seen.set(credential, { ...held, status, at, windows: merged, windowsAt: at });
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
    seen: (credential) => (seen.has(credential) ? mapRecord(seen.get(credential), toIso) : undefined),

    credentials: () => [...seen].map(([credential, record]) => ({ credential, ...mapRecord(record, toIso) })),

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
  const warn = options.warn ?? defaultWarn;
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
