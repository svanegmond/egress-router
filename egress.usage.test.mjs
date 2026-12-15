import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openUsage } from "./usage.mjs";
import { freePort, sse, sseData, startRouter, streamed, tempDir, until } from "./test/support/egress-helpers.mjs";
import { EGRESSOR_KEYS, fixtureState, stateFile } from "./test/support/egress-state.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const NOW = () => new Date(2026, 0, 15, 12);

async function usageRouter(t, upstream, options = {}) {
  let usage = options.usage;
  if (!usage) {
    const dir = await tempDir(t, "egress-usage-");
    usage = await openUsage(join(dir, "usage.json"), { now: NOW, warn: () => {} });
  }
  const r = await startRouter(t, {
    usage,
    upstream,
  });
  const entries = () => r.logs.map((line) => JSON.parse(line));
  const unknowns = async (upstreamId = "openrouter") =>
    Number(new RegExp(`^egress_usage_unknown_total\\{upstream="${upstreamId}"\\} (\\d+)$`, "m").exec((await r.metrics()).text)?.[1] ?? 0);
  return { ...r, entries, unknowns };
}

const row = (fields) => ({ day: "2026-01-15", hour: 12, model: "", input: 0, cached: 0, credit: 0, byok: 0, allowance: 0, ...fields });
const result = (fields) => ({ model: "", input: 0, cached: 0, output: 0, credit: 0, byok: 0, allowance: 0, ...fields });

const SHAPES = [
  {
    name: "OpenRouter chat completions (usage chunk, cost, cached)",
    egressor: "pi",
    path: "/openrouter/api/v1/chat/completions",
    reply: () =>
      streamed([
        sse(sseData({ model: "a/b", choices: [{ delta: { content: "hi" } }], usage: null })),
        sse(sseData({ model: "a/b", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0123, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 } } }), "data: [DONE]"),
      ], { headers: { "content-type": "text/event-stream" } }),
    want: row({ egressor: "pi", upstream: "openrouter", model: "a/b", input: 100, cached: 40, credit: 0.0123 }),
  },
  {
    name: "OpenRouter BYOK (cost is the fee, the provider's charge is byok)",
    egressor: "pi",
    path: "/openrouter/api/v1/chat/completions",
    reply: () =>
      new Response(JSON.stringify({ model: "a/b", choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } } }), { headers: { "content-type": "application/json" } }),
    want: row({ egressor: "pi", upstream: "openrouter", model: "a/b", input: 50, credit: 0.001, byok: 0.02 }),
  },
  {
    name: "OpenCode Go chat completions (allowance, not credit)",
    egressor: "pi",
    path: "/opencode-go/zen/go/v1/chat/completions",
    reply: () =>
      streamed([sse(sseData({ model: "glm-5", usage: { prompt_tokens: 10, completion_tokens: 3, cost: 9, opencode: { allowance: 0.004 } } }))], { headers: { "content-type": "text/event-stream" } }),
    want: row({ egressor: "pi", upstream: "opencode-go", model: "glm-5", input: 10, allowance: 0.004 }),
  },
  {
    name: "Codex responses with no content-type",
    egressor: "main",
    path: "/openai-codex/codex/responses",
    reply: () =>
      streamed([
        sse("event: response.created\n" + sseData({ type: "response.created", response: { model: "gpt-x" } })),
        sse("event: response.completed\n" + sseData({ type: "response.completed", response: { model: "gpt-x", usage: { input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 30 } } } })),
      ]),
    want: row({ egressor: "main", upstream: "openai-codex", model: "gpt-x", input: 50, cached: 30 }),
  },
  {
    name: "Anthropic message_start plus cumulative message_delta",
    egressor: "unlimiter",
    path: "/anthropic/v1/messages",
    reply: () =>
      streamed([
        sse("event: message_start\n" + sseData({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 1 } } })),
        sse("event: message_delta\n" + sseData({ type: "message_delta", usage: { output_tokens: 8 } }), "event: message_delta\n" + sseData({ type: "message_delta", usage: { output_tokens: 42 } })),
      ], { headers: { "content-type": "text/event-stream" } }),
    want: row({ egressor: "unlimiter", upstream: "anthropic", model: "claude-x", input: 35, cached: 20 }),
  },
  {
    name: "a non-streamed chat completion",
    egressor: "steve",
    path: "/openrouter/api/v1/chat/completions",
    reply: () => new Response(JSON.stringify({ model: "c/d", choices: [], usage: { prompt_tokens: 9, completion_tokens: 2, cost: 0.5 } }), { headers: { "content-type": "application/json" } }),
    want: row({ egressor: "steve", upstream: "openrouter", model: "c/d", input: 9, credit: 0.5 }),
  },
  {
    name: "a non-streamed Anthropic message",
    egressor: "main",
    path: "/anthropic/v1/messages",
    reply: () => new Response(JSON.stringify({ type: "message", model: "claude-y", usage: { input_tokens: 4, cache_read_input_tokens: 6, output_tokens: 3 } })),
    want: row({ egressor: "main", upstream: "anthropic", model: "claude-y", input: 10, cached: 6 }),
  },
  {
    name: "a non-streamed Responses object",
    egressor: "pi",
    path: "/openrouter/api/v1/responses",
    reply: () => new Response(JSON.stringify({ object: "response", model: "e/f", usage: { input_tokens: 8, output_tokens: 1 } })),
    want: row({ egressor: "pi", upstream: "openrouter", model: "e/f", input: 8 }),
  },
];

for (const shape of SHAPES) {
  test(`${shape.name}: one row, and the client gets the upstream's bytes unchanged`, async (t) => {
    const expected = await shape.reply().text();
    const r = await usageRouter(t, () => shape.reply());
    const res = await r.call(shape.egressor, "POST", shape.path, "{}");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), expected);
    await until(() => r.usage.rows().length === 1, "a row", 3000);
    assert.deepEqual(r.usage.rows(), [shape.want]);
  });
}

test("frames split across chunks, in LF and CRLF, still count once", async (t) => {
  const text = sse(sseData({ model: "a/b", choices: [{ delta: { content: "usage" } }] }), sseData({ model: "a/b", usage: { prompt_tokens: 11, completion_tokens: 4 } })).replace(/\n/g, "\r\n");
  const r = await usageRouter(t, () => streamed(text.match(/[\s\S]{1,7}/g)));
  assert.equal(await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text(), text);
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "pi", upstream: "openrouter", model: "a/b", input: 11 })]);
});

test("a multi-byte character split across chunks does not lose the usage", async (t) => {
  const bytes = Buffer.from(sse(sseData({ model: "é/ü", usage: { prompt_tokens: 3, completion_tokens: 2 } })));
  const cut = bytes.indexOf(0xc3) + 1;
  const r = await usageRouter(t, () => streamed([bytes.subarray(0, cut), bytes.subarray(cut)]));
  await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).arrayBuffer();
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.equal(r.usage.rows()[0].input, 3);
});

async function sentinel(r, setReply) {
  setReply(() => new Response(JSON.stringify({ model: "sentinel/m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } })));
  await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.usage.rows().some((entry) => entry.model === "sentinel/m"), "the sentinel row", 3000);
  return row({ egressor: "pi", upstream: "openrouter", model: "sentinel/m", input: 1 });
}

test("model lists, count_tokens and failed replies record nothing", async (t) => {
  let reply = () => new Response('{"data":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
  const r = await usageRouter(t, () => reply());
  for (const [egressor, method, path] of [
    ["pi", "GET", "/openrouter/api/v1/models"],
    ["pi", "GET", "/opencode-go/zen/go/v1/usage"],
    ["main", "POST", "/anthropic/v1/messages/count_tokens"],
    ["main", "GET", "/openai-codex/codex/models"],
  ]) {
    const res = await r.call(egressor, method, path, method === "POST" ? "{}" : undefined);
    assert.equal(res.status, 200, `${method} ${path}`);
    await res.text();
  }
  for (const status of [400, 429, 500]) {
    reply = () => new Response(JSON.stringify({ model: "failed/m", error: "nope", usage: { prompt_tokens: 7, completion_tokens: 7, cost: 1 } }), { status });
    const res = await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}");
    assert.equal(res.status, status);
    await res.text();
  }
  const want = await sentinel(r, (next) => (reply = next));
  assert.deepEqual(r.usage.rows(), [want]);
});

test("Google upstreams record nothing, a POST included", async (t) => {
  let reply = () => new Response(JSON.stringify({ id: "d1", model: "google/m", usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  const r = await usageRouter(t, () => reply());
  assert.equal((await r.call("work", "GET", "/google-gmail/gmail/v1/users/me/labels")).status, 200);
  const posted = await r.call("work", "POST", "/google-gmail/gmail/v1/users/me/drafts", "{}");
  assert.equal(posted.status, 200);
  await posted.text();
  const want = await sentinel(r, (next) => (reply = next));
  assert.deepEqual(r.usage.rows(), [want]);
});

test("a reply that breaks, a client that leaves, or a garbage final frame records nothing and counts as unknown", async (t) => {
  const good = sse(sseData({ model: "a/b", usage: { prompt_tokens: 1, completion_tokens: 1 } }));

  const broken = await usageRouter(t, () => streamed([good, sse(sseData({ choices: [] }))], { fail: true }));
  await broken.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}").then((res) => res.text()).catch(() => {});
  await until(async () => (await broken.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(broken.usage.rows(), []);

  const garbage = await usageRouter(t, () => streamed([good, sse('data: {"usage": {oops')]));
  await (await garbage.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(async () => (await garbage.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(garbage.usage.rows(), []);

  const left = await usageRouter(t, () => streamed([sse(sseData({ choices: [] }))], { hang: true }));
  const controller = new AbortController();
  const res = await fetch(`${left.base}/openrouter/api/v1/chat/completions`, {
    method: "POST",
    body: "{}",
    headers: { authorization: `Bearer ${EGRESSOR_KEYS.steve}` },
    signal: controller.signal,
  });
  await res.body.getReader().read();
  controller.abort();
  await until(async () => (await left.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(left.usage.rows(), []);
});

test("an Anthropic start with no output stays unknown and does not open a usage row", async (t) => {
  const r = await usageRouter(t, () =>
    streamed([sse("event: message_start\n" + sseData({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 5, cache_read_input_tokens: 20 } } }))]),
  );
  await (await r.call("pi", "POST", "/openrouter/api/v1/messages", "{}")).text();
  await until(async () => (await r.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(r.usage.rows(), []);
});

test("an Anthropic-shaped reply through OpenRouter takes its cost, and a cumulative delta overrides the start's counts", async (t) => {
  const r = await usageRouter(t, () =>
    streamed([
      sse("event: message_start\n" + sseData({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 1, cost: 0.01 } } })),
      sse("event: message_delta\n" + sseData({ type: "message_delta", usage: { input_tokens: 7, cache_creation_input_tokens: 3, output_tokens: 9, cost: 0.05 } })),
    ]),
  );
  await (await r.call("pi", "POST", "/openrouter/api/v1/messages", "{}")).text();
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "pi", upstream: "openrouter", model: "claude-x", input: 30, cached: 20, credit: 0.05 })]);
});

test("a garbage usage frame mid-stream makes the reply unknown even when the final frame is good", async (t) => {
  const r = await usageRouter(t, () =>
    streamed([sse('data: {"usage": {oops'), sse(sseData({ model: "a/b", usage: { prompt_tokens: 4, completion_tokens: 1 } }))]),
  );
  await (await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(async () => (await r.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(r.usage.rows(), []);
});

test("a 200 KB Codex final frame in 16 KB chunks still counts its usage", async (t) => {
  const frameOf = (usage) =>
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r", model: "gpt-x", output: [{ type: "reasoning", encrypted_content: "A".repeat(200_000) }], usage } })}\n\n`;
  const pieces = (text) => text.match(/[\s\S]{1,16384}/g);
  let reply = streamed(pieces(frameOf({ input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 30 } })));
  const r = await usageRouter(t, () => reply);
  await (await r.call("main", "POST", "/openai-codex/codex/responses", "{}")).text();
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "main", upstream: "openai-codex", model: "gpt-x", input: 50, cached: 30 })]);

  reply = streamed(pieces(frameOf(null)));
  await (await r.call("main", "POST", "/openai-codex/codex/responses", "{}")).text();
  await until(async () => (await r.unknowns("openai-codex")) === 1, "an unknown", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "main", upstream: "openai-codex", model: "gpt-x", input: 50, cached: 30 })]);
});

test("an oversized Codex final frame after a long response.created still counts its usage", async (t) => {
  const response = { id: "r", instructions: "I".repeat(20_000), model: "gpt-x" };
  const created = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...response, usage: null } })}\n\n`;
  const usage = { input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 30 } };
  const completed = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { ...response, output: [{ type: "reasoning", encrypted_content: "A".repeat(200_000) }], usage } })}\n\n`;
  const r = await usageRouter(t, () => streamed((created + completed).match(/[\s\S]{1,16384}/g)));
  await (await r.call("main", "POST", "/openai-codex/codex/responses", "{}")).text();
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "main", upstream: "openai-codex", model: "gpt-x", input: 50, cached: 30 })]);
});

test("a tapped reply with no body records nothing and counts as unknown", async (t) => {
  const r = await usageRouter(t, () => new Response(null, { status: 200 }));
  await (await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(async () => (await r.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(r.usage.rows(), []);
});

test("a non-streamed reply over 64 KB is unknown", async (t) => {
  const big = JSON.stringify({ model: "a/b", pad: "x".repeat(70_000), usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const r = await usageRouter(t, () => new Response(big));
  assert.equal((await (await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text()).length, big.length);
  await until(async () => (await r.unknowns()) === 1, "an unknown", 3000);
  assert.deepEqual(r.usage.rows(), []);
});

test("a stream with a frame over 64 KB still finds the usage after it", async (t) => {
  const huge = sse(sseData({ choices: [{ delta: { content: "x".repeat(70_000) } }] }));
  const final = sse(sseData({ model: "a/b", usage: { prompt_tokens: 6, completion_tokens: 1 } }));
  const r = await usageRouter(t, () => streamed([huge.slice(0, 40_000), huge.slice(40_000), final]));
  await (await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.equal(r.usage.rows()[0].input, 6);
});

test("rows add up per day, egressor and upstream", async (t) => {
  const r = await usageRouter(t, () => streamed([sse(sseData({ model: "a/b", usage: { prompt_tokens: 10, completion_tokens: 1, cached_tokens: 0 } }))]));
  for (let i = 0; i < 2; i += 1) await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.usage.rows()[0]?.input === 20, "two replies", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "pi", upstream: "openrouter", model: "a/b", input: 20 })]);
});

test("rows survive a restart, and a file of another version starts empty with one log line", async (t) => {
  const dir = await tempDir(t, "egress-usage-");
  const file = join(dir, "usage.json");
  const lines = [];
  const at = new Date(2026, 0, 15, 12);
  const atIso = at.toISOString();
  const expectedRows = [{ day: "2026-01-15", hour: 12, egressor: "pi", upstream: "openrouter", model: "a/b", input: 5, cached: 1, credit: 0.25, byok: 1, allowance: 0 }];
  const expectedCredentials = [{ credential: "codex", status: 200, at: atIso, renewed: atIso, windows: { "5h": { used: 42.5, seconds: 18_000, resetsAt: "2026-01-15T14:00:00.000Z" } }, windowsAt: atIso }];
  const first = await openUsage(file, { now: () => at, warn: (line) => lines.push(line) });
  assert.equal(lines.length, 1, "a missing file starts empty with one line");
  first.record("pi", "openrouter", result({ model: "a/b", input: 5, cached: 1, output: 2, credit: 0.25, byok: 1 }));
  first.reply("codex", 200, { "5h": { used: 42.5, seconds: 18_000, resetsAt: Date.parse("2026-01-15T14:00:00.000Z") } });
  first.renewed("codex");
  assert.equal(await first.save(), true);
  first.close();

  const second = await openUsage(file, { warn: (line) => lines.push(line) });
  assert.equal(lines.length, 1);
  assert.deepEqual(second.rows(), expectedRows);
  assert.deepEqual(second.credentials(), expectedCredentials);
  second.close();

  await writeFile(file, JSON.stringify({ version: 6, rows: expectedRows.map(({ hour, ...day }) => day), credentials: expectedCredentials }));
  const third = await openUsage(file, { warn: (line) => lines.push(line) });
  assert.deepEqual(third.rows(), [], "a version-6 file, whose rows are days, starts empty");
  assert.deepEqual(third.credentials(), []);
  assert.equal(lines.length, 2);
  third.close();

  await writeFile(file, JSON.stringify({ version: 6, rows: [], credentials: expectedCredentials }));
  const fourth = await openUsage(file, { warn: (line) => lines.push(line) });
  assert.deepEqual(fourth.credentials(), [], "the credential records of a version-6 file go too");
  assert.equal(lines.length, 3);
  fourth.close();
});

test("a row or credential record that is not strictly shaped makes the file foreign, and so does a version before 7", async (t) => {
  const dir = await tempDir(t, "egress-usage-");
  const file = join(dir, "usage.json");
  const good = { credential: "codex", status: 200, at: "2026-01-15T11:00:00.000Z", renewed: "2026-01-15T10:00:00.000Z", windows: { "5h": { used: 1, seconds: 18_000, resetsAt: "2026-01-15T12:00:00.000Z" } }, windowsAt: "2026-01-15T10:30:00.000Z" };
  const bad = [
    { ...good, at: 1768474800000 },
    { ...good, at: "not a time" },
    { ...good, at: undefined },
    { ...good, status: undefined },
    { ...good, status: "200" },
    { ...good, status: 99 },
    { ...good, renewed: "not a time" },
    { ...good, windows: [1] },
    { ...good, windows: null },
    { ...good, windows: { "5h": 1 } },
    { ...good, windows: { "5h": { used: "1", seconds: 18_000 } } },
    { ...good, windows: { "5h": { used: 1 } } },
    { ...good, windows: { "5h": { used: 1, seconds: 18_000, resetsAt: "soon" } } },
    { ...good, windows: { "5h": { used: 1, seconds: 18_000, extra: 1 } } },
    { ...good, credential: 7 },
    { ...good, extra: true },
    { ...good, at: "2026-01-15T11:00:00Z" },
    { ...good, renewed: "2026-01-15" },
    { ...good, windows: {} },
    { ...good, windowsAt: undefined },
    { ...good, windows: undefined },
    { ...good, windowsAt: "yesterday" },
  ];
  for (const [credentials, kept] of [[[good], 1], [[{ credential: "claude", renewed: good.renewed }], 1], [[good, { credential: "codex", renewed: good.renewed }], 0], [[], 0], ...bad.map((record) => [[good, record], 0])]) {
    await writeFile(file, JSON.stringify({ version: 7, rows: [], credentials }));
    const lines = [];
    const usage = await openUsage(file, { warn: (line) => lines.push(line) });
    assert.equal(usage.credentials().length, kept, JSON.stringify(credentials));
    assert.equal(lines.length, kept === 0 && credentials.length > 0 ? 1 : 0);
    usage.close();
  }
  const plain = row({ egressor: "pi", upstream: "openrouter", model: "a/b", input: 1 });
  const { hour: _missing, ...noHour } = plain;
  for (const rows of [[{ ...plain, extra: true }], [row({ egressor: "pi", upstream: "openrouter", credit: null })], [noHour], [{ ...plain, hour: 24 }], [{ ...plain, hour: -1 }], [{ ...plain, hour: "3" }], [{ ...plain, hour: 1.5 }]]) {
    await writeFile(file, JSON.stringify({ version: 7, rows, credentials: [] }));
    const usage = await openUsage(file, { warn: () => {} });
    assert.deepEqual(usage.rows(), [], JSON.stringify(rows));
    usage.close();
  }
});

test("a failed write is counted and logged, keeps the rows, and the next write lands", async (t) => {
  const dir = await tempDir(t, "egress-usage-");
  const place = join(dir, "gone");
  const file = join(place, "usage.json");
  const lines = [];
  const usage = await openUsage(file, { warn: (line) => lines.push(line) });
  t.after(() => usage.close());
  assert.equal(lines.length, 1);
  usage.record("pi", "openrouter", result({ input: 1 }));
  assert.equal(await usage.save(), false);
  assert.equal(usage.failedSaves(), 1);
  assert.match(lines[1], /ENOENT/);
  assert.equal(usage.rows().length, 1);

  const r = await startRouter(t, { usage });
  assert.match((await r.metrics()).text, /^egress_usage_save_failures_total 1$/m);

  await mkdir(place);
  assert.equal(await usage.save(), true);
  assert.equal(JSON.parse(await readFile(file, "utf8")).rows.length, 1);
});

test("the timer saves on its own and close() stops it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  const dir = await tempDir(t, "egress-usage-");
  const file = join(dir, "usage.json");
  const usage = await openUsage(file, { warn: () => {} });
  usage.record("pi", "openrouter", result({ input: 1 }));
  t.mock.timers.tick(10 * 60_000);
  await until(() => readFile(file, "utf8").then(() => true, () => false), "the first timed save", 3000);
  usage.close();
  await rm(file);
  usage.record("pi", "openrouter", result({ input: 1 }));
  t.mock.timers.tick(30 * 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await readdir(dir), []);
});

test("headroom headers on any status, even a 429, set the gauge by credential and window, in percent", async (t) => {
  let reply;
  const r = await usageRouter(t, () => reply);
  reply = new Response("{}", {
    status: 429,
    headers: {
      "x-codex-plan-type": "free",
      "x-codex-primary-used-percent": "6",
      "x-codex-primary-window-minutes": "43200",
      "x-codex-primary-reset-after-seconds": "2299720",
      "x-codex-primary-reset-at": "1798525728",
      "x-codex-secondary-used-percent": "0",
      "x-codex-secondary-window-minutes": "0",
      "x-codex-secondary-reset-after-seconds": "0",
      "x-codex-secondary-reset-at": "",
    },
  });
  assert.equal((await r.call("main", "POST", "/openai-codex/codex/responses", "{}")).status, 429);
  reply = new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.37", "anthropic-ratelimit-unified-7d-utilization": "0.9" } });
  assert.equal((await r.call("main", "POST", "/anthropic/v1/messages", "{}")).status, 429);
  const body = (await r.metrics()).text;
  assert.match(body, /^# TYPE egress_credential_headroom gauge$/m);
  assert.match(body, /^egress_credential_headroom\{credential="codex",window="30d"\} 6$/m);
  assert.deepEqual(r.usage.seen("codex").windows, { "30d": { used: 6, seconds: 2_592_000, resetsAt: "2026-12-29T06:28:48.000Z" } }, "a window of length 0 is no window");
  assert.match(body, /^egress_credential_headroom\{credential="claude",window="5h"\} 37$/m);
  assert.match(body, /^egress_credential_headroom\{credential="claude",window="7d"\} 90$/m);
  assert.equal(r.usage.rows().length, 0, "a 429 is not usage");

  reply = new Response("{}", { status: 200, headers: { "x-codex-primary-used-percent": "50", "x-codex-primary-window-minutes": "43200", "x-codex-primary-reset-at": "1798525728" } });
  await r.call("main", "POST", "/openai-codex/codex/responses", "{}");
  assert.match((await r.metrics()).text, /^egress_credential_headroom\{credential="codex",window="30d"\} 50$/m);
});

test("every Codex slot the headers name is a window, named by its length, the second of one length by its slot", async (t) => {
  const slot = (name, used, minutes) => ({ [`x-codex-${name}-used-percent`]: String(used), [`x-codex-${name}-window-minutes`]: String(minutes), [`x-codex-${name}-reset-at`]: "1798525728" });
  const r = await usageRouter(t, () => new Response("{}", { status: 200, headers: { ...slot("primary", 20, 300), ...slot("secondary", 55, 10080), ...slot("tertiary", 5, 300) } }));
  await r.call("main", "GET", "/openai-codex/codex/models");
  assert.deepEqual(Object.keys(r.usage.seen("codex").windows), ["5h", "7d", "5h tertiary"]);
  assert.equal(r.usage.seen("codex").windows["5h tertiary"].used, 5);
});

test("onOrigin echoes x-request-id on every response and on each note line", async (t) => {
  const r = await usageRouter(t, () => new Response("{}", { status: 200 }));
  const trusted = "trace-fixed-id-01";
  const ok = await r.call("pi", "GET", "/openrouter/api/v1/models", undefined, { "x-request-id": trusted });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-request-id"), trusted);
  assert.deepEqual(r.entries().map((line) => line.id), [trusted]);

  const bad = await r.call("pi", "GET", "/openrouter/api/v1/a%00b");
  assert.equal(bad.status, 400);
  const generated = bad.headers.get("x-request-id");
  assert.match(generated, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(r.entries().at(-1).id, generated);

  const rejected = await r.call("pi", "GET", "/openrouter/api/v1/a%00b", undefined, { "x-request-id": "not valid spaces" });
  assert.notEqual(rejected.headers.get("x-request-id"), "not valid spaces");
  assert.match(rejected.headers.get("x-request-id"), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
});

test("a forward replaces the upstream x-request-id with the router's", async (t) => {
  const r = await usageRouter(t, () => new Response("{}", { status: 200, headers: { "x-request-id": "upstream-only" } }));
  const res = await r.call("pi", "GET", "/openrouter/api/v1/models", undefined, { "x-request-id": "client-id" });
  assert.equal(res.headers.get("x-request-id"), "client-id");
});

test("a tapped reply logs a usage completion line that does not count as another request", async (t) => {
  const r = await usageRouter(t, () => streamed([sse(sseData({ model: "a/b", usage: { prompt_tokens: 4, completion_tokens: 1, cost: 0.01 } }))]));
  await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.entries().some((line) => line.outcome === "usage"), "completion line", 3000);
  const forward = r.entries().find((line) => line.outcome === "forward");
  const usage = r.entries().find((line) => line.outcome === "usage");
  assert.equal(usage.id, forward.id);
  assert.equal(usage.model, "a/b");
  assert.equal(usage.input, 4);
  assert.equal(r.entries().filter((line) => line.outcome === "forward").length, 1);
  const body = (await r.metrics()).text;
  assert.match(body, /^egress_requests_total\{egressor="pi",upstream="openrouter",outcome="forward",status="200"\} 1$/m);
  assert.doesNotMatch(body, /outcome="usage"/);
});

test("an unknown tap writes usage unknown on the completion line without token fields", async (t) => {
  const r = await usageRouter(t, () => new Response(null, { status: 200 }));
  await (await r.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.entries().some((line) => line.outcome === "usage"), "completion line", 3000);
  const usage = r.entries().find((line) => line.outcome === "usage");
  assert.equal(usage.usage, "unknown");
  assert.equal(usage.input, undefined);
});

test("different models are different usage rows for the same egressor and upstream", async (t) => {
  let model = "a/b";
  const r = await usageRouter(t, () => streamed([sse(sseData({ model, usage: { prompt_tokens: 2, completion_tokens: 1 } }))]));
  await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  model = "c/d";
  await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.usage.rows().length === 2, "two rows", 3000);
  assert.deepEqual(
    r.usage.rows().sort((a, b) => a.model.localeCompare(b.model)),
    [row({ egressor: "pi", upstream: "openrouter", model: "a/b", input: 2 }), row({ egressor: "pi", upstream: "openrouter", model: "c/d", input: 2 })],
  );
});

test("rows are counted per local hour, and a row older than thirty days is summed into its day at save", async (t) => {
  const dir = await tempDir(t, "egress-usage-");
  const file = join(dir, "usage.json");
  let at = new Date(2026, 0, 15, 12, 59);
  const usage = await openUsage(file, { now: () => at, warn: () => {} });
  const pi = (fields) => ["pi", "openrouter", result({ model: "a/b", ...fields })];
  usage.record(...pi({ credit: 1 }));
  usage.record(...pi({ credit: 2, input: 5 }));
  at = new Date(2026, 0, 15, 13, 0);
  assert.equal(usage.hour(), 13);
  usage.record(...pi({ credit: 4 }));
  assert.deepEqual(
    usage.rows().map(({ hour, credit, input }) => ({ hour, credit, input })),
    [{ hour: 12, credit: 3, input: 5 }, { hour: 13, credit: 4, input: 0 }],
    "the hour is part of the row: two replies in one hour add, the next hour opens a new row",
  );

  // Thirty days on, the 12:00 and 13:00 rows are 30 days old (kept by the hour); a day later they are summed.
  at = new Date(2026, 1, 14, 9);
  const oldDaily = row({ day: "2025-12-01", hour: null, egressor: "pi", upstream: "openrouter", model: "a/b", credit: 10 });
  usage.record(...pi({ credit: 8 }));
  assert.equal(await usage.save(), true);
  assert.deepEqual(usage.rows().filter((entry) => entry.day === "2026-01-15").map((entry) => entry.hour), [12, 13], "thirty days back still keeps its hours");
  at = new Date(2026, 1, 15, 9);
  assert.equal(await usage.save(), true);
  assert.deepEqual(
    usage.rows().sort((a, b) => a.day.localeCompare(b.day)).map(({ day, hour, credit, input }) => ({ day, hour, credit, input })),
    [{ day: "2026-01-15", hour: null, credit: 7, input: 5 }, { day: "2026-02-14", hour: 9, credit: 8, input: 0 }],
    "the day older than thirty days is one row with no hour, its counts added; a recent hour keeps its row",
  );
  usage.close();

  // A rolled-up day lands on a daily row that is already there.
  await writeFile(file, JSON.stringify({ version: 7, rows: [oldDaily, { ...oldDaily, hour: 3, credit: 1 }, { ...oldDaily, hour: 4, credit: 2 }], credentials: [] }));
  const reopened = await openUsage(file, { now: () => at, warn: () => {} });
  assert.equal(await reopened.save(), true);
  assert.deepEqual(reopened.rows().map(({ hour, credit }) => ({ hour, credit })), [{ hour: null, credit: 13 }]);
  reopened.close();
});

test("an unusable model name still counts tokens in the empty model bucket", async (t) => {
  const r = await usageRouter(t, () => new Response(JSON.stringify({ model: "é/ü", usage: { prompt_tokens: 3, completion_tokens: 2 } }), { headers: { "content-type": "application/json" } }));
  await (await r.call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
  await until(() => r.usage.rows().length === 1, "a row", 3000);
  assert.deepEqual(r.usage.rows(), [row({ egressor: "pi", upstream: "openrouter", input: 3 })]);
  assert.equal(r.entries().find((line) => line.outcome === "usage").model, "");
});

test("SIGTERM writes usage.json beside the state file and exits 0", async (t) => {
  const state = await stateFile(fixtureState());
  const dir = join(state, "..");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "usage.json");
  const seeded = row({ day: "2999-01-01", egressor: "pi", upstream: "openrouter", input: 9 });
  const stale = row({ day: "2000-01-01", egressor: "pi", upstream: "openrouter" });
  await writeFile(file, JSON.stringify({ version: 7, rows: [stale, seeded], credentials: [] }), { mode: 0o644 });
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, EGRESS_PORT: String(port), EGRESS_HOST: "127.0.0.1", EGRESS_STATE_FILE: state },
    stdio: "ignore",
  });
  t.after(() => child.kill("SIGKILL"));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  await until(
    () => new Promise((resolve) => connect(port, "127.0.0.1").on("connect", function () { this.destroy(); resolve(true); }).on("error", () => resolve(false))),
    "the router to listen",
    3000,
  );
  child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 7, rows: [seeded], credentials: [] });
  assert.equal((statSync(file).mode & 0o777).toString(8), "600");
  assert.deepEqual((await readdir(dir)).sort(), ["state.json", "usage.json"], "no temp file is left");
});
