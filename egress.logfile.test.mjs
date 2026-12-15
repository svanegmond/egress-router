import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freePort, httpReq, tempDir, until } from "./test/support/egress-helpers.mjs";
import { fixtureState } from "./test/support/egress-state.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));

function accepting(port) {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function withRouter(t, extraEnv, body) {
  const dir = await tempDir(t, "egress-log-");
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(fixtureState()), { mode: 0o600 });
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, EGRESS_PORT: String(port), EGRESS_HOST: "127.0.0.1", EGRESS_STATE_FILE: state, ...extraEnv(dir) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.on("data", (chunk) => (stdout += chunk));
  t.after(() => child.kill("SIGKILL"));
  await until(() => accepting(port));
  await body({ dir, port, child, stderr: () => stderr, stdout: () => stdout });
}

const rows = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const routesStatus = async (port) => (await httpReq(port, "/routes")).status;

test("SIGHUP reopens the log file after rotation", async (t) => {
  await withRouter(t, (dir) => ({ EGRESS_LOG_FILE: join(dir, "router.log") }), async ({ dir, port, child }) => {
    const log = join(dir, "router.log");
    assert.equal(await routesStatus(port), 407);
    await until(() => rows(log).length >= 1);
    const before = rows(log);
    assert.equal(before.length, 1);
    assert.deepEqual(Object.keys(before[0]), ["ts", "id", "egressor", "via", "outcome", "status"]);
    assert.equal(new Date(before[0].ts).toISOString(), before[0].ts);
    assert.equal(before[0].egressor, null);
    assert.equal(before[0].outcome, "unauthenticated");

    renameSync(log, `${log}.1`);
    child.kill("SIGHUP");
    await until(() => existsSync(log));
    assert.equal(await routesStatus(port), 407);
    await until(() => rows(log).length >= 1);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const fresh = rows(log);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].outcome, "unauthenticated");
    assert.deepEqual(rows(`${log}.1`), before);
  });
});

test("router without a log file survives SIGHUP", async (t) => {
  await withRouter(t, () => ({}), async ({ port, child, stderr, stdout }) => {
    assert.equal(await routesStatus(port), 407);
    await until(() => stdout().split("\n").filter(Boolean).length === 1);
    const startupStderr = stderr();
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    child.kill("SIGHUP");
    assert.equal(await routesStatus(port), 407, "the router still answers after SIGHUP");
    await until(() => stdout().split("\n").filter(Boolean).length === 2);
    assert.equal(await routesStatus(port), 407, "the router still answers on subsequent ticks after SIGHUP");
    await until(() => stdout().split("\n").filter(Boolean).length === 3);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.equal(stderr(), startupStderr);
  });
});

test("unwritable log file does not stop the router, and the request log falls back to stdout", async (t) => {
  await withRouter(t, (dir) => ({ EGRESS_LOG_FILE: join(dir, "missing", "router.log") }), async ({ port, child, stderr, stdout }) => {
    assert.equal(await routesStatus(port), 407);
    assert.equal(await routesStatus(port), 407);
    assert.equal(child.exitCode, null);
    const complaints = stderr().split("\n").filter((line) => line.includes("log sink"));
    assert.equal(complaints.length, 1);
    await until(() => stdout().split("\n").filter((line) => line.includes('"unauthenticated"')).length >= 2);
    const lines = stdout().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.deepEqual([line.egressor, line.outcome, line.status], [null, "unauthenticated", 407]);
  });
});
