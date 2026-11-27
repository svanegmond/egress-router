// Gives every test process a clean SWF_* environment, so the suite never depends on
// the operator's shell (SWF_DB, SWF_TELEMETRY, SWF_KEY, SWF_ROOT, provider keys, ...).
// A test that needs a value sets it with vi.stubEnv; a test that spawns a child process
// inherits the scrub through `...process.env`.
// Loaded by vitest (setupFiles) and `node --import` for node:test runs, before any
// product or test module reads process.env.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("SWF_")) delete process.env[key];
}
