/**
 * Subscription windows, the one shape every provider's quota report becomes: `{ <name>: { used, seconds, resetsAt? } }`.
 * `used` is percent used, 0 to 100; `seconds` is the window's length; `resetsAt` is when it resets, epoch ms, present only
 * when the provider says. A window is named by its length (`5h`, `7d`, `30d`) unless its reader names it.
 */
export const HOUR = 3600;
export const DAY = 86_400;

/** The length a provider's window token names, `5h` or `7d`, in seconds; NaN for any other token. */
export const tokenSeconds = (token) => {
  const found = /^(\d+)(h|d)$/.exec(token);
  return found ? Number(found[1]) * (found[2] === "h" ? HOUR : DAY) : Number.NaN;
};

const nameOf = (seconds) => (seconds % DAY === 0 ? `${seconds / DAY}d` : seconds % HOUR === 0 ? `${seconds / HOUR}h` : `${Math.round(seconds / 60)}m`);

/** A header's value as a number; an absent or empty header is NaN. */
export const numberOf = (raw) => (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN);
/** A JSON body field that must be a number; anything else is NaN. */
export const numeric = (value) => (typeof value === "number" ? value : Number.NaN);
/** A JSON body field that must be an ISO time, as epoch ms; anything else is NaN. */
export const timeOf = (value) => (typeof value === "string" ? Date.parse(value) : Number.NaN);

/**
 * The windows of one report: `list` holds `{ used, seconds, resetsAt?, name?, slot? }` as read. A window whose `used` is
 * not a non-negative number or whose `seconds` is not positive is not a window (Codex reports an absent secondary window
 * with length 0); a `resetsAt` that is not a positive number is left out. Two windows of one length are told apart by the
 * provider's own name for the second one's slot: `5h`, then `5h <slot>`.
 */
export function windowsOf(list) {
  const out = {};
  for (const { used, seconds, resetsAt, name, slot } of list) {
    if (!(Number.isFinite(used) && used >= 0 && Number.isFinite(seconds) && seconds > 0)) continue;
    const base = name ?? nameOf(seconds);
    out[Object.hasOwn(out, base) && slot ? `${base} ${slot}` : base] = { used: Math.round(used * 1e6) / 1e6, seconds, ...(Number.isFinite(resetsAt) && resetsAt > 0 && { resetsAt }) };
  }
  return out;
}
