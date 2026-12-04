#!/usr/bin/env node
/**
 * One-shot migration of a 1.2.x `state.json` to the 1.3.0 grant shape.
 *
 * 1.2.x grants were keyed per upstream:  grants: { <egressor>: { <upstreamId>: { permissions, credential } } }
 * 1.3.0 grants are keyed per issuer:     grants: { <egressor>: { <issuer>: { credential, upstreams: { <upstreamId>: [permission] } } } }
 *
 * One egressor can hold only one credential per issuer in 1.3.0. If a 1.2.x state gives one egressor
 * different credentials for two upstreams of the same issuer, this script stops and names them.
 *
 * Usage: node migrate-state.mjs /path/to/state.json [--write]
 * Without --write the new state is printed and nothing changes. With --write the old file is kept as
 * state.json.bak-<timestamp> and the migrated one replaces it after it validates.
 */
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { upstreamById } from "./upstreams.mjs";
import { validate } from "./state.mjs";

const [file, flag] = process.argv.slice(2);
if (!file || (flag !== undefined && flag !== "--write")) {
  console.error("usage: node migrate-state.mjs /path/to/state.json [--write]");
  process.exit(2);
}

const state = JSON.parse(await readFile(file, "utf8"));
if (state === null || typeof state !== "object" || Array.isArray(state)) throw new Error("state: must be an object");

const grants = state.grants ?? {};
const entries = Object.entries(grants);
const already = entries.every(([, perIssuer]) => perIssuer && typeof perIssuer === "object"
  && Object.values(perIssuer).every((spec) => spec && typeof spec === "object" && "upstreams" in spec));
if (already) {
  console.log("grants are already in the 1.3.0 shape; nothing to do");
  process.exit(0);
}

const migrated = {};
for (const [egressor, perUpstream] of entries) {
  const byIssuer = new Map();
  for (const [upstreamId, spec] of Object.entries(perUpstream ?? {})) {
    const upstream = upstreamById(upstreamId);
    if (!upstream) throw new Error(`grants.${egressor}.${upstreamId}: unknown upstream`);
    const issuer = upstream.issuer;
    const current = byIssuer.get(issuer);
    if (current && current.credential !== spec.credential) {
      throw new Error(`grants.${egressor}: credential for issuer "${issuer}" differs between upstreams (${current.credential} vs ${spec.credential}); reconcile by hand first`);
    }
    const bucket = current ?? { credential: spec.credential, upstreams: {} };
    bucket.upstreams[upstreamId] = spec.permissions;
    byIssuer.set(issuer, bucket);
  }
  migrated[egressor] = Object.fromEntries(byIssuer);
}

const next = { ...state, grants: migrated };
validate(structuredClone(next));

if (flag !== "--write") {
  console.log(JSON.stringify(next, null, 2));
  console.error("\ndry run; re-run with --write to replace the file (a .bak copy is kept)");
} else {
  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await copyFile(file, backup);
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  console.log(`migrated; previous state kept at ${backup}`);
}
