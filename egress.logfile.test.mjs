import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureState } from "./test/support/egress-state.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function accepting(port) {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function status(port) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/routes", agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    req.end();
  });
}

async function until(pred, ms = 5000) {
  const start = Date.now();
  for (;;) {
    try {
      const value = await pred();
      if (value) return value;
    } catch {}
    if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function withRouter(extraEnv, body) {
  const dir = mkdtempSync(join(tmpdir(), "egress-log-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(fixtureState()), { mode: 0o600 });
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH,
      EGRESS_PORT: String(port),
      EGRESS_HOST: "127.0.0.1",
      EGRESS_STATE_FILE: state,
      ...extraEnv(dir),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.on("data", (chunk) => (stdout += chunk));
  try {
    await until(() => accepting(port));
    await body({ dir, port, child, stderr: () => stderr, stdout: () => stdout });
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

function rows(file) {
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("SIGHUP reopens the log file after rotation", async () => {
  await withRouter((dir) => ({ EGRESS_LOG_FILE: join(dir, "router.log") }), async ({ dir, port, child }) => {
    const log = join(dir, "router.log");
    assert.equal(await status(port), 407);
    await until(() => rows(log).length >= 1);
    const before = rows(log);
    assert.equal(before.length, 1);
    assert.deepEqual(Object.keys(before[0]), ["ts", "egressor", "via", "outcome", "status"]);
    assert.equal(new Date(before[0].ts).toISOString(), before[0].ts);
    assert.equal(before[0].egressor, null);
    assert.equal(before[0].outcome, "unauthenticated");

    renameSync(log, `${log}.1`);
    child.kill("SIGHUP");
    await until(() => existsSync(log));
    assert.equal(await status(port), 407);
    await until(() => rows(log).length >= 1);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const fresh = rows(log);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].outcome, "unauthenticated");
    assert.deepEqual(rows(`${log}.1`), before);
  });
});

test("router without a log file survives SIGHUP", async () => {
  await withRouter(() => ({}), async ({ port, child }) => {
    assert.equal(await status(port), 407);
    child.kill("SIGHUP");
    assert.equal(await status(port), 407, "the router still answers after SIGHUP");
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  });
});

test("unwritable log file does not stop the router, and the request log falls back to stdout", async () => {
  await withRouter((dir) => ({ EGRESS_LOG_FILE: join(dir, "missing", "router.log") }), async ({ port, child, stderr, stdout }) => {
    assert.equal(await status(port), 407);
    assert.equal(await status(port), 407);
    assert.equal(child.exitCode, null);
    const complaints = stderr().split("\n").filter((line) => line.includes("log sink"));
    assert.equal(complaints.length, 1);
    await until(() => stdout().split("\n").filter((line) => line.includes('"unauthenticated"')).length >= 2);
    const lines = stdout().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.deepEqual([line.egressor, line.outcome, line.status], [null, "unauthenticated", 407]);
  });
});
