import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openState } from "../../state.mjs";

export const EGRESSOR_KEYS = { steve: "steveegressorkey1", unlimiter: "unlimiteregressors", main: "mainegressorkey123", pi: "piegressorkeyxxxx", laneway: "lanewayegressorkey" };
export const METRICS_KEY = "metricsreaderkey1234567";
export const KEYS = {
  "openrouter-steve": "sk-or-v1-steve-test-key",
  "openrouter-unlimiter": "sk-or-v1-unlimiter-test",
  "openrouter-main": "sk-or-v1-main-test",
  "openrouter-pi": "sk-or-v1-pi-test-key",
  "openrouter-laneway": "sk-or-v1-laneway-test-key",
  "opencode-pi": "oc-test-opencode-go-key",
};
export const GOOGLE_CLIENT = { clientId: "client-id", clientSecret: "client-secret-value" };

const use = (credential) => ({ permissions: ["use"], credential });

/** An unexpired OAuth login: `login("anthropic", { access: "x" })`. */
export function login(issuer, fields = {}) {
  return {
    kind: "oauth",
    issuer,
    access: `${issuer}-access-token`,
    refresh: `${issuer}-refresh-token`,
    expires: Date.now() + 86_400_000,
    ...fields,
  };
}

/**
 * A state shaped like the host's: the five egressors and their grants, a key per OpenRouter and OpenCode Go
 * credential, and a login each for Codex, Claude and Google. `edit(state)` changes it before it is returned.
 */
export function fixtureState(edit = () => {}) {
  const state = {
    metricsKey: METRICS_KEY,
    googleClient: { ...GOOGLE_CLIENT },
    egressors: Object.fromEntries(Object.entries(EGRESSOR_KEYS).map(([id, key]) => [id, { key }])),
    credentials: {
      ...Object.fromEntries(Object.entries(KEYS).map(([name, key]) => [name, { kind: "key", issuer: name.startsWith("opencode") ? "opencode" : "openrouter", key }])),
      codex: login("openai"),
      claude: login("anthropic"),
      "google-laneway": login("google"),
    },
    grants: {
      steve: { openrouter: use("openrouter-steve") },
      unlimiter: { openrouter: use("openrouter-unlimiter"), "openai-codex": use("codex"), anthropic: use("claude") },
      main: { openrouter: use("openrouter-main"), "openai-codex": use("codex"), anthropic: use("claude") },
      pi: { openrouter: use("openrouter-pi"), "openai-codex": use("codex"), anthropic: use("claude"), "opencode-go": use("opencode-pi") },
      laneway: {
        openrouter: use("openrouter-laneway"),
        "google-gmail": { permissions: ["read", "label", "drafts"], credential: "google-laneway" },
        "google-drive": { permissions: ["read", "write", "share"], credential: "google-laneway" },
        "google-docs": { permissions: ["read", "write"], credential: "google-laneway" },
        "google-sheets": { permissions: ["read", "write"], credential: "google-laneway" },
        "google-calendar": { permissions: ["read", "write"], credential: "google-laneway" },
      },
    },
  };
  edit(state);
  return state;
}

/** Writes `state` to a fresh state file and returns its path. */
export async function stateFile(state = fixtureState()) {
  const file = join(await mkdtemp(join(tmpdir(), "egress-state-")), "state.json");
  await writeFile(file, JSON.stringify(state), { mode: 0o600 });
  return file;
}

/** The state store the router starts from, opened the way the router opens it: `{ store, file }`. */
export async function fixtureStore(edit) {
  const file = await stateFile(fixtureState(edit));
  return { store: await openState(file), file };
}
