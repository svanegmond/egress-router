import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listen } from "./server.mjs";
import { createUsage, openUsage } from "./usage.mjs";
import { METRICS_KEY, EGRESSOR_KEYS, fixtureState, fixtureStore, stateFile } from "./test/support/egress-state.mjs";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const encoder = new TextEncoder();

async function until(check, what = "condition") {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sse = (...frames) => frames.map((frame) => `${frame}\n\n`).join("");
const data = (value) => `data: ${JSON.stringify(value)}`;

/** An upstream reply streaming `pieces`, then ending (or failing with `fail`, or never ending with `hang`). */
function streamed(pieces, { status = 200, headers = {}, fail = false, hang = false } = {}) {
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (sent < pieces.length) {
        controller.enqueue(typeof pieces[sent] === "string" ? encoder.encode(pieces[sent]) : pieces[sent]);
        sent += 1;
      } else if (fail) {
        controller.error(new Error("upstream broke"));
      } else if (!hang) {
        controller.close();
      } else {
        return new Promise(() => {});
      }
    },
  });
  return new Response(body, { status, headers });
}

async function start(upstream, options = {}) {
  const { store } = await fixtureStore();
  const usage = options.usage ?? createUsage({ now: () => new Date(2026, 0, 15, 12) });
  const router = await listen(store, { port: 0, host: "127.0.0.1", log: () => {}, usage, fetch: async (url, init) => upstream(String(url), init) });
  const base = `http://127.0.0.1:${router.port}`;
  const call = (egressor, method, path, body) =>
    fetch(base + path, { method, headers: { authorization: `Bearer ${EGRESSOR_KEYS[egressor]}` }, ...(body !== undefined && { body }) });
  const metrics = async () => (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text();
  return { router, usage, call, metrics, stop: () => router.close() };
}

const row = (fields) => ({ day: "2026-01-15", input: 0, cached: 0, credit: 0, byok: 0, allowance: 0, ...fields });
const result = (fields) => ({ input: 0, cached: 0, output: 0, credit: 0, byok: 0, allowance: 0, ...fields });
/** How many tapped replies to `upstream` the router could not read, from /metrics. */
const unknowns = async (metrics, upstream = "openrouter") => Number(new RegExp(`^egress_usage_unknown_total\\{upstream="${upstream}"\\} (\\d+)$`, "m").exec(await metrics())?.[1] ?? 0);

const SHAPES = [
  {
    name: "OpenRouter chat completions (usage chunk, cost, cached)",
    egressor: "pi",
    path: "/openrouter/api/v1/chat/completions",
    reply: () =>
      streamed([
        sse(data({ model: "a/b", choices: [{ delta: { content: "hi" } }], usage: null })),
        sse(data({ model: "a/b", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0123, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 5 } } }), "data: [DONE]"),
      ], { headers: { "content-type": "text/event-stream" } }),
    want: row({ egressor: "pi", upstream: "openrouter", input: 100, cached: 40, credit: 0.0123 }),
  },
  {
    name: "OpenRouter BYOK (cost is the fee, the provider's charge is byok)",
    egressor: "pi",
    path: "/openrouter/api/v1/chat/completions",
    reply: () =>
      new Response(JSON.stringify({ model: "a/b", choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } } }), { headers: { "content-type": "application/json" } }),
    want: row({ egressor: "pi", upstream: "openrouter", input: 50, credit: 0.001, byok: 0.02 }),
  },
  {
    name: "OpenCode Go chat completions (allowance, not credit)",
    egressor: "pi",
    path: "/opencode-go/zen/go/v1/chat/completions",
    reply: () =>
      streamed([sse(data({ model: "glm-5", usage: { prompt_tokens: 10, completion_tokens: 3, cost: 9, opencode: { allowance: 0.004 } } }))], { headers: { "content-type": "text/event-stream" } }),
    want: row({ egressor: "pi", upstream: "opencode-go", input: 10, allowance: 0.004 }),
  },
  {
    name: "Codex responses with no content-type",
    egressor: "main",
    path: "/openai-codex/codex/responses",
    reply: () =>
      streamed([
        sse("event: response.created\n" + data({ type: "response.created", response: { model: "gpt-x" } })),
        sse("event: response.completed\n" + data({ type: "response.completed", response: { model: "gpt-x", usage: { input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 30 } } } })),
      ]),
    want: row({ egressor: "main", upstream: "openai-codex", input: 50, cached: 30 }),
  },
  {
    name: "Anthropic message_start plus cumulative message_delta",
    egressor: "unlimiter",
    path: "/anthropic/v1/messages",
    reply: () =>
      streamed([
        sse("event: message_start\n" + data({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 1 } } })),
        sse("event: message_delta\n" + data({ type: "message_delta", usage: { output_tokens: 8 } }), "event: message_delta\n" + data({ type: "message_delta", usage: { output_tokens: 42 } })),
      ], { headers: { "content-type": "text/event-stream" } }),
    want: row({ egressor: "unlimiter", upstream: "anthropic", input: 35, cached: 20 }),
  },
  {
    name: "a non-streamed chat completion",
    egressor: "steve",
    path: "/openrouter/api/v1/chat/completions",
    reply: () => new Response(JSON.stringify({ model: "c/d", choices: [], usage: { prompt_tokens: 9, completion_tokens: 2, cost: 0.5 } }), { headers: { "content-type": "application/json" } }),
    want: row({ egressor: "steve", upstream: "openrouter", input: 9, credit: 0.5 }),
  },
  {
    name: "a non-streamed Anthropic message",
    egressor: "main",
    path: "/anthropic/v1/messages",
    reply: () => new Response(JSON.stringify({ type: "message", model: "claude-y", usage: { input_tokens: 4, cache_read_input_tokens: 6, output_tokens: 3 } })),
    want: row({ egressor: "main", upstream: "anthropic", input: 10, cached: 6 }),
  },
  {
    name: "a non-streamed Responses object",
    egressor: "pi",
    path: "/openrouter/api/v1/responses",
    reply: () => new Response(JSON.stringify({ object: "response", model: "e/f", usage: { input_tokens: 8, output_tokens: 1 } })),
    want: row({ egressor: "pi", upstream: "openrouter", input: 8 }),
  },
];

for (const shape of SHAPES) {
  test(`${shape.name}: one row, and the client gets the upstream's bytes unchanged`, async () => {
    const expected = await shape.reply().text();
    const { usage, call, stop } = await start(() => shape.reply());
    try {
      const res = await call(shape.egressor, "POST", shape.path, "{}");
      assert.equal(res.status, 200);
      assert.equal(await res.text(), expected);
      await until(() => usage.rows().length === 1, "a row");
      assert.deepEqual(usage.rows(), [shape.want]);
    } finally {
      await stop();
    }
  });
}

test("frames split across chunks, in LF and CRLF, still count once", async () => {
  const text = sse(data({ model: "a/b", choices: [{ delta: { content: "usage" } }] }), data({ model: "a/b", usage: { prompt_tokens: 11, completion_tokens: 4 } })).replace(/\n/g, "\r\n");
  const pieces = text.match(/[\s\S]{1,7}/g);
  const { usage, call, stop } = await start(() => streamed(pieces));
  try {
    assert.equal(await (await call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text(), text);
    await until(() => usage.rows().length === 1, "a row");
    assert.deepEqual(usage.rows(), [row({ egressor: "pi", upstream: "openrouter", input: 11 })]);
  } finally {
    await stop();
  }
});

test("a multi-byte character split across chunks does not lose the usage", async () => {
  const bytes = Buffer.from(sse(data({ model: "é/ü", usage: { prompt_tokens: 3, completion_tokens: 2 } })));
  const cut = bytes.indexOf(0xc3) + 1;
  const { usage, call, stop } = await start(() => streamed([bytes.subarray(0, cut), bytes.subarray(cut)]));
  try {
    await (await call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).arrayBuffer();
    await until(() => usage.rows().length === 1, "a row");
    assert.equal(usage.rows()[0].input, 3);
  } finally {
    await stop();
  }
});

test("model lists, count_tokens and failed replies record nothing", async () => {
  let reply;
  const { usage, call, stop } = await start(() => reply);
  try {
    reply = () => new Response('{"data":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
    for (const [egressor, method, path] of [
      ["pi", "GET", "/openrouter/api/v1/models"],
      ["pi", "GET", "/opencode-go/zen/go/v1/usage"],
      ["main", "POST", "/anthropic/v1/messages/count_tokens"],
      ["main", "GET", "/openai-codex/codex/models"],
    ]) {
      const res = await call(egressor, method, path, method === "POST" ? "{}" : undefined);
      await res.text();
    }
    reply = () => new Response('{"error":"nope"}', { status: 500 });
    await (await call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(usage.rows(), []);
  } finally {
    await stop();
  }
});

test("Google upstreams record nothing", async () => {
  const { usage, call, stop } = await start(() => new Response('{"usage":{"prompt_tokens":1,"completion_tokens":1}}'));
  try {
    assert.equal((await call("work", "GET", "/google-gmail/gmail/v1/users/me/labels")).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(usage.rows(), []);
  } finally {
    await stop();
  }
});

test("a reply that breaks, a client that leaves, or a garbage final frame records nothing and counts as unknown", async () => {
  const good = sse(data({ model: "a/b", usage: { prompt_tokens: 1, completion_tokens: 1 } }));

  const broken = await start(() => streamed([good, sse(data({ choices: [] }))], { fail: true }));
  try {
    await broken.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}").then((res) => res.text()).catch(() => {});
    await until(async () => (await unknowns(broken.metrics)) === 1, "an unknown");
    assert.deepEqual(broken.usage.rows(), []);
  } finally {
    await broken.stop();
  }

  const garbage = await start(() => streamed([good, sse('data: {"usage": {oops')]));
  try {
    await (await garbage.call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
    await until(async () => (await unknowns(garbage.metrics)) === 1, "an unknown");
    assert.deepEqual(garbage.usage.rows(), []);
  } finally {
    await garbage.stop();
  }

  const left = await start(() => streamed([sse(data({ choices: [] }))], { hang: true }));
  try {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${left.router.port}/openrouter/api/v1/chat/completions`, {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${EGRESSOR_KEYS.steve}` },
      signal: controller.signal,
    });
    await res.body.getReader().read();
    controller.abort();
    await until(async () => (await unknowns(left.metrics)) === 1, "an unknown");
    assert.deepEqual(left.usage.rows(), []);
  } finally {
    await left.stop();
  }
});

test("an Anthropic-shaped reply through OpenRouter takes its cost, and a cumulative delta overrides the start's counts", async () => {
  const { usage, call, stop } = await start(() =>
    streamed([
      sse("event: message_start\n" + data({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 1, cost: 0.01 } } })),
      sse("event: message_delta\n" + data({ type: "message_delta", usage: { input_tokens: 7, cache_creation_input_tokens: 3, output_tokens: 9, cost: 0.05 } })),
    ]),
  );
  try {
    await (await call("pi", "POST", "/openrouter/api/v1/messages", "{}")).text();
    await until(() => usage.rows().length === 1, "a row");
    assert.deepEqual(usage.rows(), [row({ egressor: "pi", upstream: "openrouter", input: 30, cached: 20, credit: 0.05 })]);
  } finally {
    await stop();
  }
});

test("a garbage usage frame mid-stream makes the reply unknown even when the final frame is good", async () => {
  const { usage, call, metrics, stop } = await start(() =>
    streamed([sse('data: {"usage": {oops'), sse(data({ model: "a/b", usage: { prompt_tokens: 4, completion_tokens: 1 } }))]),
  );
  try {
    await (await call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
    await until(async () => (await unknowns(metrics)) === 1, "an unknown");
    assert.deepEqual(usage.rows(), []);
  } finally {
    await stop();
  }
});

test("a 200 KB Codex final frame in 16 KB chunks still counts its usage", async () => {
  const frameOf = (usage) =>
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r", model: "gpt-x", output: [{ type: "reasoning", encrypted_content: "A".repeat(200_000) }], usage } })}\n\n`;
  const pieces = (text) => text.match(/[\s\S]{1,16384}/g);
  let reply = streamed(pieces(frameOf({ input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 30 } })));
  const { usage, call, metrics, stop } = await start(() => reply);
  try {
    await (await call("main", "POST", "/openai-codex/codex/responses", "{}")).text();
    await until(() => usage.rows().length === 1, "a row");
    assert.deepEqual(usage.rows(), [row({ egressor: "main", upstream: "openai-codex", input: 50, cached: 30 })]);

    reply = streamed(pieces(frameOf(null)));
    await (await call("main", "POST", "/openai-codex/codex/responses", "{}")).text();
    await until(async () => (await unknowns(metrics, "openai-codex")) === 1, "an unknown");
    assert.deepEqual(usage.rows(), [row({ egressor: "main", upstream: "openai-codex", input: 50, cached: 30 })]);
  } finally {
    await stop();
  }
});

test("an oversized Codex final frame after a long response.created still counts its usage", async () => {
  const response = { id: "r", instructions: "I".repeat(20_000), model: "gpt-x" };
  const created = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...response, usage: null } })}\n\n`;
  const usage = { input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 30 } };
  const completed = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { ...response, output: [{ type: "reasoning", encrypted_content: "A".repeat(200_000) }], usage } })}\n\n`;
  const { usage: record, call, stop } = await start(() => streamed((created + completed).match(/[\s\S]{1,16384}/g)));
  try {
    await (await call("main", "POST", "/openai-codex/codex/responses", "{}")).text();
    await until(() => record.rows().length === 1, "a row");
    assert.deepEqual(record.rows(), [row({ egressor: "main", upstream: "openai-codex", input: 50, cached: 30 })]);
  } finally {
    await stop();
  }
});

test("a tapped reply with no body records nothing and counts as unknown", async () => {
  const { usage, call, metrics, stop } = await start(() => new Response(null, { status: 200 }));
  try {
    await (await call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
    await until(async () => (await unknowns(metrics)) === 1, "an unknown");
    assert.deepEqual(usage.rows(), []);
  } finally {
    await stop();
  }
});

test("a non-streamed reply over 64 KB is unknown", async () => {
  const big = JSON.stringify({ model: "a/b", pad: "x".repeat(70_000), usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const { usage, call, metrics, stop } = await start(() => new Response(big));
  try {
    assert.equal((await (await call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text()).length, big.length);
    await until(async () => (await unknowns(metrics)) === 1, "an unknown");
    assert.deepEqual(usage.rows(), []);
  } finally {
    await stop();
  }
});

test("a stream with a frame over 64 KB still finds the usage after it", async () => {
  const huge = sse(data({ choices: [{ delta: { content: "x".repeat(70_000) } }] }));
  const final = sse(data({ model: "a/b", usage: { prompt_tokens: 6, completion_tokens: 1 } }));
  const { usage, call, stop } = await start(() => streamed([huge.slice(0, 40_000), huge.slice(40_000), final]));
  try {
    await (await call("steve", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
    await until(() => usage.rows().length === 1, "a row");
    assert.equal(usage.rows()[0].input, 6);
  } finally {
    await stop();
  }
});

test("rows add up per day, egressor and upstream", async () => {
  const { usage, call, stop } = await start(() =>
    streamed([sse(data({ model: "a/b", usage: { prompt_tokens: 10, completion_tokens: 1, cached_tokens: 0 } }))]),
  );
  try {
    for (let i = 0; i < 2; i += 1) await (await call("pi", "POST", "/openrouter/api/v1/chat/completions", "{}")).text();
    await until(() => usage.rows()[0]?.input === 20, "two replies");
    assert.deepEqual(usage.rows(), [row({ egressor: "pi", upstream: "openrouter", input: 20 })]);
  } finally {
    await stop();
  }
});

test("rows survive a restart, and a file of another version starts empty with one log line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-usage-"));
  const file = join(dir, "usage.json");
  const lines = [];
  try {
    const first = await openUsage(file, { now: () => new Date(2026, 0, 15, 12), warn: (line) => lines.push(line) });
    assert.equal(lines.length, 1, "a missing file starts empty with one line");
    first.record("pi", "openrouter", result({ input: 5, cached: 1, output: 2, credit: 0.25, byok: 1 }));
    first.reply("codex", 200, { "5h": { used: 42.5, seconds: 18_000, resetsAt: Date.parse("2026-01-15T14:00:00.000Z") } });
    first.renewed("codex");
    assert.equal(await first.save(), true);
    first.close();

    const second = await openUsage(file, { warn: (line) => lines.push(line) });
    assert.equal(lines.length, 1);
    assert.deepEqual(second.rows(), first.rows());
    assert.deepEqual(second.credentials(), first.credentials());
    assert.equal(second.credentials().length, 1);
    second.close();

    await writeFile(file, JSON.stringify({ version: 1, rows: first.rows() }));
    const third = await openUsage(file, { warn: (line) => lines.push(line) });
    assert.deepEqual(third.rows(), []);
    assert.equal(lines.length, 2);
    third.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a row or credential record that is not strictly shaped makes the file foreign, and so does a version 4 file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-usage-"));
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
  try {
    for (const [credentials, kept] of [[[good], 1], [[{ credential: "claude", renewed: good.renewed }], 1], [[good, { credential: "codex", renewed: good.renewed }], 0], [[], 0], ...bad.map((record) => [[good, record], 0])]) {
      await writeFile(file, JSON.stringify({ version: 5, rows: [], credentials }));
      const lines = [];
      const usage = await openUsage(file, { warn: (line) => lines.push(line) });
      assert.equal(usage.credentials().length, kept, JSON.stringify(credentials));
      assert.equal(lines.length, kept === 0 && credentials.length > 0 ? 1 : 0);
      usage.close();
    }
    for (const rows of [[row({ egressor: "pi", upstream: "openrouter", model: "a/b" })], [row({ egressor: "pi", upstream: "openrouter", credit: null })]]) {
      await writeFile(file, JSON.stringify({ version: 5, rows, credentials: [] }));
      const usage = await openUsage(file, { warn: () => {} });
      assert.deepEqual(usage.rows(), [], JSON.stringify(rows));
      usage.close();
    }
    await writeFile(file, JSON.stringify({ version: 4, rows: [], credentials: [] }));
    const lines = [];
    const usage = await openUsage(file, { warn: (line) => lines.push(line) });
    assert.deepEqual(lines, [`usage file ${file} starts empty (version)`]);
    usage.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rows older than 90 days are pruned from memory and the file at each write; the file is 0600", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-usage-"));
  const file = join(dir, "usage.json");
  try {
    let today = new Date(2026, 5, 1, 12);
    const usage = createUsage({ file, now: () => today });
    usage.record("pi", "openrouter", result({ input: 1 }));
    today = new Date(2026, 8, 1, 12);
    usage.record("pi", "openrouter", result({ input: 1 }));
    assert.equal(usage.rows().length, 2);
    await usage.save();
    usage.close();
    assert.deepEqual(usage.rows().map((entry) => entry.day), ["2026-09-01"]);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).rows.map((entry) => entry.day), ["2026-09-01"]);
    assert.equal(((await import("node:fs")).statSync(file).mode & 0o777).toString(8), "600");
    assert.deepEqual((await readdir(dir)).sort(), ["usage.json"], "no temp file is left");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed write is counted and logged, keeps the rows, and the next write lands", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-usage-"));
  const place = join(dir, "gone");
  const file = join(place, "usage.json");
  const lines = [];
  try {
    const usage = createUsage({ file, warn: (line) => lines.push(line) });
    usage.record("pi", "openrouter", result({ input: 1 }));
    assert.equal(await usage.save(), false);
    assert.equal(usage.failedSaves(), 1);
    assert.match(lines[0], /ENOENT/);
    assert.equal(usage.rows().length, 1);

    const { store } = await fixtureStore();
    const router = await listen(store, { port: 0, host: "127.0.0.1", log: () => {}, usage });
    const body = await (await fetch(`http://127.0.0.1:${router.port}/metrics`, { headers: { authorization: `Bearer ${METRICS_KEY}` } })).text();
    assert.match(body, /^egress_usage_save_failures_total 1$/m);
    await router.close();

    await mkdir(place);
    assert.equal(await usage.save(), true);
    assert.equal(JSON.parse(await readFile(file, "utf8")).rows.length, 1);
    usage.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the timer saves on its own and close() stops it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "egress-usage-"));
  const file = join(dir, "usage.json");
  try {
    const usage = createUsage({ file, every: 20 });
    usage.record("pi", "openrouter", result({ input: 1 }));
    await until(() => readFile(file, "utf8").then(() => true, () => false), "the first timed save");
    usage.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await rm(file);
    usage.record("pi", "openrouter", result({ input: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("headroom headers on any status, even a 429, set the gauge by credential and window, in percent", async () => {
  let reply;
  const { usage, call, metrics, stop } = await start(() => reply);
  try {
    // A free plan's headers as Codex sent them on 2026-12-02: one 30-day primary window, the secondary reported with length 0.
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
    assert.equal((await call("main", "POST", "/openai-codex/codex/responses", "{}")).status, 429);
    reply = new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.37", "anthropic-ratelimit-unified-7d-utilization": "0.9" } });
    assert.equal((await call("main", "POST", "/anthropic/v1/messages", "{}")).status, 429);
    const body = await metrics();
    assert.match(body, /^# TYPE egress_credential_headroom gauge$/m);
    assert.match(body, /^egress_credential_headroom\{credential="codex",window="30d"\} 6$/m);
    assert.deepEqual(usage.seen("codex").windows, { "30d": { used: 6, seconds: 2_592_000, resetsAt: "2026-12-29T06:28:48.000Z" } }, "a window of length 0 is no window");
    assert.match(body, /^egress_credential_headroom\{credential="claude",window="5h"\} 37$/m);
    assert.match(body, /^egress_credential_headroom\{credential="claude",window="7d"\} 90$/m);
    assert.equal(usage.rows().length, 0, "a 429 is not usage");

    reply = new Response("{}", { status: 200, headers: { "x-codex-primary-used-percent": "50", "x-codex-primary-window-minutes": "43200", "x-codex-primary-reset-at": "1798525728" } });
    await call("main", "POST", "/openai-codex/codex/responses", "{}");
    assert.match(await metrics(), /^egress_credential_headroom\{credential="codex",window="30d"\} 50$/m);
  } finally {
    await stop();
  }
});

test("every Codex slot the headers name is a window, named by its length, the second of one length by its slot", async () => {
  const slot = (name, used, minutes) => ({ [`x-codex-${name}-used-percent`]: String(used), [`x-codex-${name}-window-minutes`]: String(minutes), [`x-codex-${name}-reset-at`]: "1798525728" });
  const { usage, call, stop } = await start(() => new Response("{}", { status: 200, headers: { ...slot("primary", 20, 300), ...slot("secondary", 55, 10080), ...slot("tertiary", 5, 300) } }));
  try {
    await call("main", "GET", "/openai-codex/codex/models");
    assert.deepEqual(Object.keys(usage.seen("codex").windows), ["5h", "7d", "5h tertiary"]);
    assert.equal(usage.seen("codex").windows["5h tertiary"].used, 5);
  } finally {
    await stop();
  }
});

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("SIGTERM writes usage.json beside the state file and exits 0", async () => {
  const state = await stateFile(fixtureState());
  const dir = join(state, "..");
  const file = join(dir, "usage.json");
  const seeded = row({ day: "2999-01-01", egressor: "pi", upstream: "openrouter", input: 9 });
  const stale = row({ day: "2000-01-01", egressor: "pi", upstream: "openrouter" });
  await writeFile(file, JSON.stringify({ version: 5, rows: [stale, seeded], credentials: [] }));
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, EGRESS_PORT: String(port), EGRESS_HOST: "127.0.0.1", EGRESS_STATE_FILE: state },
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  try {
    await until(
      () => new Promise((resolve) => connect(port, "127.0.0.1").on("connect", function () { this.destroy(); resolve(true); }).on("error", () => resolve(false))),
      "the router to listen",
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 5, rows: [seeded], credentials: [] });
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});
