import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./migrate-state.mjs", import.meta.url));

const oldState = () => ({
  egressors: { pi: { key: "pi-key-0123456789" } },
  credentials: {
    openrouter: { kind: "key", issuer: "openrouter", key: "sk-openrouter-test" },
    opencode: { kind: "key", issuer: "opencode", key: "sk-opencode-test-1" },
    gmail: { kind: "oauth", issuer: "google", access: "access-token", refresh: "refresh-token", expires: 1 },
    drive: { kind: "oauth", issuer: "google", access: "other-access", refresh: "other-refresh", expires: 1 },
  },
  googleClient: { clientId: "client-id", clientSecret: "client-secret" },
  grants: {
    pi: {
      openrouter: { permissions: ["use"], credential: "openrouter" },
      "opencode-go": { permissions: ["use"], credential: "opencode" },
      "google-gmail": { permissions: ["read"], credential: "gmail" },
      "google-drive": { permissions: ["read"], credential: "gmail" },
    },
  },
});

async function withFile(state, run) {
  const dir = await mkdtemp(join(tmpdir(), "egress-migrate-"));
  const file = join(dir, "state.json");
  await writeFile(file, JSON.stringify(state));
  try {
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function migrate(file, write = false) {
  return spawnSync(process.execPath, [SCRIPT, file, ...(write ? ["--write"] : [])], { encoding: "utf8" });
}

test("a 1.2.1 grant map becomes one credential per issuer, and a dry run does not write", async () => {
  await withFile(oldState(), async (file) => {
    const before = await readFile(file, "utf8");
    const result = migrate(file);
    assert.equal(result.status, 0, result.stderr);
    const next = JSON.parse(result.stdout);
    assert.deepEqual(next.grants.pi.google, {
      credential: "gmail",
      upstreams: { "google-gmail": ["read"], "google-drive": ["read"] },
    });
    assert.deepEqual(next.grants.pi.openrouter.upstreams, { openrouter: ["use"] });
    assert.equal(await readFile(file, "utf8"), before);
  });
});

test("two credentials for one issuer stop the migration", async () => {
  const state = oldState();
  state.grants.pi["google-drive"].credential = "drive";
  await withFile(state, async (file) => {
    const result = migrate(file);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /issuer "google"/);
  });
});

test("--write replaces the file and keeps a backup that still validates as the old bytes", async () => {
  await withFile(oldState(), async (file) => {
    const before = await readFile(file, "utf8");
    const result = migrate(file, true);
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(await readFile(file, "utf8"));
    assert.equal(written.grants.pi.google.credential, "gmail");
    const backup = (await readdir(join(file, ".."))).find((name) => name.startsWith("state.json.bak-"));
    assert.equal(await readFile(join(file, "..", backup), "utf8"), before);
  });
});
