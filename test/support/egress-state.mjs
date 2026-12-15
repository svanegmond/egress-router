import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openState } from "../../state.mjs";

export const EGRESSOR_KEYS = { steve: "steveegressorkey1", unlimiter: "unlimiteregressors", main: "mainegressorkey123", pi: "piegressorkeyxxxx", work: "sampleegressorkey" };
export const METRICS_KEY = "metricsreaderkey1234567";
export const KEYS = {
  "openrouter-steve": "sk-or-v1-steve-test-key",
  "openrouter-unlimiter": "sk-or-v1-unlimiter-test",
  "openrouter-main": "sk-or-v1-main-test",
  "openrouter-pi": "sk-or-v1-pi-test-key",
  "openrouter-work": "sk-or-v1-work-test-key",
  "opencode-pi": "oc-test-opencode-go-key",
};
export const GOOGLE_CLIENT = { clientId: "client-id", clientSecret: "client-secret-value" };

/** A grant on an issuer whose upstreams each hold `use`: `use("claude", "anthropic")`. */
const use = (credential, ...upstreams) => ({ credential, upstreams: Object.fromEntries(upstreams.map((id) => [id, ["use"]])) });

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
      "google-work": login("google"),
    },
    grants: {
      steve: { openrouter: use("openrouter-steve", "openrouter") },
      unlimiter: { openrouter: use("openrouter-unlimiter", "openrouter"), openai: use("codex", "openai-codex"), anthropic: use("claude", "anthropic") },
      main: { openrouter: use("openrouter-main", "openrouter"), openai: use("codex", "openai-codex"), anthropic: use("claude", "anthropic") },
      pi: { openrouter: use("openrouter-pi", "openrouter"), openai: use("codex", "openai-codex"), anthropic: use("claude", "anthropic"), opencode: use("opencode-pi", "opencode-go") },
      work: {
        openrouter: use("openrouter-work", "openrouter"),
        google: {
          credential: "google-work",
          upstreams: {
            "google-gmail": ["read", "label", "drafts"],
            "google-drive": ["read", "write", "share"],
            "google-docs": ["read", "write"],
            "google-sheets": ["read", "write"],
            "google-calendar": ["read", "write"],
          },
        },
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
