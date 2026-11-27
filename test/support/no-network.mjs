// Test egress guard: refuses any TCP connect to a non-loopback address, at the layer fetch/undici, node:http(s) and SDK clients all share (net.Socket.prototype.connect).
// Loaded by vitest (setupFiles) and `node --import` for node:test runs. SWF_TEST_ALLOW_NETWORK=1 disables it for deliberate live runs.
import net from "node:net";

const MARK = Symbol.for("swf.testNoNetworkGuard");

function isLoopback(host) {
  if (host === undefined || host === null || host === "") return true; // net defaults to localhost
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost") return true;
  if (h === "::1") return true;
  const v4 = h.startsWith("::ffff:") ? h.slice(7) : h;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

// net.Socket#connect accepts (options[, cb]), (path[, cb]) and (port[, host][, cb]).
function target(args) {
  // net.connect() pre-normalizes its arguments into [options, cb] and passes that array as the only argument.
  if (Array.isArray(args[0])) return target(args[0]);
  const first = args[0];
  if (first !== null && typeof first === "object") {
    if (typeof first.path === "string") return { ipc: true };
    return { host: first.host, port: first.port };
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) return { ipc: true };
  return { host: typeof args[1] === "string" ? args[1] : undefined, port: first };
}

if (process.env.SWF_TEST_ALLOW_NETWORK !== "1" && !net.Socket.prototype.connect[MARK]) {
  const original = net.Socket.prototype.connect;
  const guarded = function connect(...args) {
    const t = target(args);
    if (!t.ipc && !isLoopback(t.host)) {
      const err = new Error(
        `Test egress blocked: refused TCP connection to ${t.host}:${t.port}. Tests must not reach the network or spend model tokens; use an injected fetch or a local fake (loopback server). Set SWF_TEST_ALLOW_NETWORK=1 only for a deliberate live run.`,
      );
      err.code = "ESWFNOEGRESS";
      // Deferred: tls.connect keeps configuring the socket (setServername) right after connect() returns; an immediate destroy nulls its handle (Node 22).
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return original.apply(this, args);
  };
  guarded[MARK] = true;
  net.Socket.prototype.connect = guarded;
}
