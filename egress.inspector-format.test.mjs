import assert from "node:assert/strict";
import test from "node:test";
import {
  barSegments,
  buildCurl,
  extractExchange,
  fmtBytes,
  fmtClock,
  fmtCompactNum,
  fmtCost,
  fmtMs,
  fmtShortId,
  formatRetryAfter,
  highlightJson,
  isSse,
  parseInferenceRequest,
  parseInferenceResponse,
  phasesOf,
  reassembleStream,
  renderHeadersTable,
  renderRequestInsight,
  renderResponseInsight,
  renderSseFrames,
  statusTone,
  tryParseJson,
  tryPrettyJson,
} from "./console/inspector-format.js";

test("reassembleStream reconstructs Anthropic thinking, tool_use, text, and stop_reason", () => {
  const sse = [
    "event: message_start",
    'data: {"type":"message_start","message":{"model":"claude-sonnet-4-5"}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Check metrics "}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"first."}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"query_metrics"}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"service\\":"}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"api\\"}"}}',
    "",
    "event: content_block_start",
    'data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"All clear."}}',
    "",
    "event: message_delta",
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}',
    "",
  ].join("\n");

  const res = reassembleStream(sse);
  assert.equal(res.protocol, "anthropic-messages");
  assert.equal(res.model, "claude-sonnet-4-5");
  assert.equal(res.stopReason, "tool_use");
  assert.equal(res.blocks.length, 3);
  assert.deepEqual(res.blocks[0], { kind: "thinking", text: "Check metrics first." });
  assert.equal(res.blocks[1].kind, "tool_use");
  assert.equal(res.blocks[1].name, "query_metrics");
  assert.deepEqual(JSON.parse(res.blocks[1].inputJson), { service: "api" });
  assert.deepEqual(res.blocks[2], { kind: "text", text: "All clear." });

  const framesHtml = renderSseFrames(res.frames);
  assert.ok(framesHtml.includes('<span class="sse-frame-sum">claude-sonnet-4-5</span>'));
  assert.ok(framesHtml.includes('<span class="sse-frame-sum">tool_use · query_metrics</span>'));

  const insightHtml = renderResponseInsight(res);
  assert.ok(insightHtml.includes("Check metrics first."));
  assert.ok(insightHtml.includes('<b class="mono">query_metrics</b>'));
  assert.ok(insightHtml.includes("All clear."));
  assert.ok(insightHtml.includes('stop: <b class="mono">tool_use</b>'));
});

test("reassembleStream reconstructs OpenAI Chat delta.content and tool_calls", () => {
  const sse = [
    'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","content":"Checking "}}]}',
    "",
    'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"index":0,"delta":{"content":"now."}}]}',
    "",
    'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\\"city\\":"}}]}}]}',
    "",
    'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Ottawa\\"}"}}]}}]}',
    "",
    'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");

  const res = reassembleStream(sse);
  assert.equal(res.protocol, "openai-chat");
  assert.equal(res.model, "gpt-4o");
  assert.equal(res.stopReason, "tool_calls");
  assert.deepEqual(res.blocks[0], { kind: "text", text: "Checking now." });
  assert.equal(res.blocks[1].kind, "tool_use");
  assert.equal(res.blocks[1].name, "get_weather");
  assert.deepEqual(JSON.parse(res.blocks[1].inputJson), { city: "Ottawa" });
  assert.ok(renderSseFrames(res.frames).includes('<span class="sse-frame-sum">[DONE]</span>'));
});

test("reassembleStream reconstructs OpenAI Responses output_text.delta and function_call", () => {
  const sse = [
    "event: response.output_text.delta",
    'data: {"type":"response.output_text.delta","delta":"Hello "}',
    "",
    "event: response.output_text.delta",
    'data: {"type":"response.output_text.delta","delta":"Responses!"}',
    "",
    "event: response.output_item.added",
    'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_9","name":"run_sql","arguments":""}}',
    "",
    "event: response.function_call_arguments.delta",
    'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"q\\":\\"SELECT 1\\"}"}',
    "",
    "event: response.completed",
    'data: {"type":"response.completed","response":{"model":"gpt-5","status":"completed"}}',
    "",
  ].join("\n");

  const res = reassembleStream(sse);
  assert.equal(res.protocol, "openai-responses");
  assert.equal(res.model, "gpt-5");
  assert.equal(res.stopReason, "completed");
  assert.deepEqual(res.blocks[0], { kind: "text", text: "Hello Responses!" });
  assert.equal(res.blocks[1].name, "run_sql");
  assert.deepEqual(JSON.parse(res.blocks[1].inputJson), { q: "SELECT 1" });
});

test("extractExchange handles multi-turn (16-turn) conversations cleanly", () => {
  const messages = [];
  for (let i = 0; i < 16; i++) {
    messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `Turn ${i + 1}` });
  }
  const ex = extractExchange({
    url: "/openrouter/api/v1/chat/completions",
    upstream: "openrouter",
    asked: {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "vendor/model", messages, tools: [{ type: "function", function: { name: "lookup", description: "Lookup" } }] }),
    },
    received: {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "vendor/model", choices: [{ message: { role: "assistant", content: "Turn 17 reply" }, finish_reason: "stop" }] }),
    },
  });

  assert.equal(ex.isInference, true);
  assert.equal(ex.request.protocol, "openai-chat");
  assert.equal(ex.request.turns.length, 16);
  assert.equal(ex.request.tools[0].name, "lookup");
  assert.equal(ex.response.protocol, "openai-chat");
  assert.equal(ex.response.stopReason, "stop");
  assert.deepEqual(ex.response.blocks, [{ kind: "text", text: "Turn 17 reply" }]);

  const reqHtml = renderRequestInsight(ex.request, { collapseSystem: true, compactHistory: true });
  assert.ok(reqHtml.includes("Earlier turns (15)"));
  assert.ok(reqHtml.includes("Turn 16"));
});

test("truncated >64KB JSON and malformed SSE frames degrade gracefully without throwing", () => {
  const truncatedJson = `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"${"a".repeat(65 * 1024)}`;
  assert.equal(tryParseJson(truncatedJson), null);
  const recovered = parseInferenceRequest(truncatedJson);
  assert.equal(recovered?.protocol, "truncated-request");
  assert.deepEqual(recovered?.meta, [{ label: "model", value: "claude-sonnet-4-5" }]);
  assert.equal(parseInferenceResponse(truncatedJson), null);
  assert.equal(tryPrettyJson(truncatedJson), null);
  const ex = extractExchange({ asked: { body: truncatedJson }, received: { body: "not-json" } });
  assert.equal(ex.isInference, false);
  assert.equal(ex.request?.protocol, "truncated-request");

  const malformedSse = "event: weird\ndata: {broken json\n\ndata: plain text\n\n";
  assert.equal(isSse({}, malformedSse), true);
  const stream = reassembleStream(malformedSse);
  assert.equal(stream.protocol, "generic-sse");
  assert.equal(stream.frames.length, 2);
  assert.equal(stream.frames[0].parsed, null);
  assert.deepEqual(stream.blocks, []);

  const fallbackHtml = renderResponseInsight(stream);
  assert.ok(fallbackHtml.includes("2 SSE frames (no structured text/tool/thinking deltas detected)."));
  assert.ok(fallbackHtml.includes('<span class="sse-frame-sum">{broken json</span>'));
  assert.ok(fallbackHtml.includes('<span class="sse-frame-sum">plain text</span>'));
});

test("tryPrettyJson, highlightJson, and multimodal insight rendering handle base64, HTML escaping, and WAV metadata", () => {
  const longB64 = Buffer.alloc(300, 0x41).toString("base64");
  const pretty = tryPrettyJson({
    img: `data:image/png;base64,${longB64}`,
    raw: longB64,
    short: "hello",
  });
  assert.deepEqual(JSON.parse(pretty), {
    img: "[base64 · 300 B]",
    raw: "[base64 · 300 B]",
    short: "hello",
  });

  assert.equal(
    highlightJson('{"a<b":"x&\'y","ok":true,"n":-4.2e1,"empty":null}'),
    '{<span class="jk">&quot;a&lt;b&quot;</span>:<span class="js">&quot;x&amp;&#39;y&quot;</span>,<span class="jk">&quot;ok&quot;</span>:<span class="jb">true</span>,<span class="jk">&quot;n&quot;</span>:<span class="jn">-4.2e1</span>,<span class="jk">&quot;empty&quot;</span>:<span class="jb">null</span>}',
  );

  // Build valid 44-byte RIFF/WAVE header + 2400 bytes of 8kHz 8-bit mono PCM (0.3s)
  const wav = Buffer.alloc(2444);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(2436, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2400, 40);
  const wavB64 = wav.toString("base64");

  const req = parseInferenceRequest({
    model: "claude-sonnet-4-5",
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
          { type: "input_audio", input_audio: { data: wavB64, format: "wav" } },
        ],
      },
    ],
  }, { upstream: "anthropic" });

  assert.equal(req.turns[0].blocks.length, 2);
  assert.equal(req.turns[0].blocks[0].kind, "image");
  assert.equal(req.turns[0].blocks[0].mime, "image/png");
  assert.equal(req.turns[0].blocks[1].kind, "audio");
  assert.equal(req.turns[0].blocks[1].wavMeta, "0.3s · 8 kHz · mono");

  const html = renderRequestInsight(req);
  assert.ok(html.includes('<img src="data:image/png;base64,iVBORw0KGgo="'));
  assert.ok(html.includes('<audio controls preload="metadata" src="data:audio/wav;base64,'));
  assert.ok(html.includes("audio/wav · 0.3s · 8 kHz · mono · 2.4 KB"));
});

test("buildCurl produces redacted curl commands without leaking secrets or hop-by-hop headers", () => {
  const hit = {
    method: "POST",
    url: "/anthropic/v1/messages",
    asked: {
      headers: {
        host: "127.0.0.1:8888",
        connection: "keep-alive",
        "content-length": "20",
        authorization: "[redacted]",
        "content-type": "application/json",
      },
      body: '{"model":"claude"}',
    },
    sent: {
      url: "https://api.anthropic.com/v1/messages",
      headers: {
        host: "api.anthropic.com",
        "x-api-key": "[redacted]",
        "content-type": "application/json",
      },
    },
  };

  assert.equal(
    buildCurl(hit, { origin: "http://127.0.0.1:8888" }),
    [
      "curl",
      "-X POST",
      "'http://127.0.0.1:8888/anthropic/v1/messages'",
      "-H 'authorization: Bearer $EGRESS_KEY'",
      "-H 'content-type: application/json'",
      "--data-raw '{\"model\":\"claude\"}'",
    ].join(" \\\n  "),
  );

  assert.equal(
    buildCurl(hit, { useUpstream: true }),
    [
      "curl",
      "-X POST",
      "'https://api.anthropic.com/v1/messages'",
      "-H 'x-api-key: $UPSTREAM_KEY'",
      "-H 'content-type: application/json'",
      "--data-raw '{\"model\":\"claude\"}'",
    ].join(" \\\n  "),
  );
});

test("formatters, phase calculations, barSegments, and header diffs produce exact output", () => {
  assert.equal(fmtMs(null), "—");
  assert.equal(fmtMs(4.25), "4.3ms");
  assert.equal(fmtMs(1250), "1.25s");
  assert.equal(fmtBytes(0), "0 B");
  assert.equal(fmtBytes(1536), "1.5 KB");
  assert.equal(fmtCost(0.0049), "$0.0049");
  assert.equal(fmtCost(0.00004), "<$0.0001");
  assert.equal(fmtCost(1.5), "$1.50");
  assert.equal(fmtClock(new Date(2026, 11, 10, 14, 44, 14).toISOString()), "14:44:14");
  assert.equal(fmtCompactNum(100300), "100.3k");
  assert.equal(fmtCompactNum(118), "118");
  assert.equal(fmtShortId("91bf7c78-1234-5678-9abc"), "91bf7c78…");
  assert.equal(fmtShortId("short-id"), "short-id");
  assert.equal(formatRetryAfter({ "retry-after": "120" }), "120s");
  assert.equal(formatRetryAfter({ "retry-after-ms": "1500" }), "1.50s");

  const local = phasesOf({ credential: null, upstream: null, ttft: null, total: 0.4 });
  assert.equal(local.forwarded, false);
  assert.equal(barSegments(local), '<i class="seg-router" style="width:100.00%"></i>');

  const fwd = phasesOf({ credential: 1, upstream: 20, ttft: 50, total: 100 });
  assert.equal(fwd.forwarded, true);
  assert.equal(fwd.body, 29);
  assert.equal(
    barSegments(fwd, 0.5),
    '<i class="seg-cred" style="width:0.50%"></i><i class="seg-up" style="width:10.00%"></i><i class="seg-ttft" style="width:25.00%"></i><i class="seg-body" style="width:14.50%"></i>',
  );

  const diffHtml = renderHeadersTable(
    { authorization: "[redacted]", host: "api.anthropic.com", "x-api-key": "[redacted]" },
    { authorization: "[redacted]", connection: "keep-alive", host: "127.0.0.1:8888" },
  );
  assert.ok(diffHtml.includes('<span class="hv-old">127.0.0.1:8888</span> <span class="faint">→</span> <span class="hv-new">api.anthropic.com</span> <span class="hdr-badge router">router</span>'));
  assert.ok(diffHtml.includes('<tr class="hdr-stripped"><td class="hk">connection</td>'));
  assert.ok(diffHtml.includes('<td class="hk">x-api-key</td><td class="hv redacted">[redacted] <span class="hdr-badge router">router</span></td>'));
});

test("parseInferenceRequest recovers model, system, complete tools and messages from truncated >64KB JSON", () => {
  const full = JSON.stringify({
    model: "claude-sonnet-4-5",
    max_tokens: 4096,
    stream: true,
    system: "You are a helpful SRE assistant.",
    tools: [
      { name: "team_send", description: "Send a message", input_schema: { type: "object" } },
      { name: "bash", description: "Run shell", input_schema: { type: "object" } },
    ],
    messages: [
      { role: "user", content: "Check the router logs." },
      { role: "assistant", content: "Checking now." },
      { role: "user", content: "x".repeat(70 * 1024) },
    ],
  });
  const truncatedBody = full.slice(0, 64 * 1024);

  const ir = parseInferenceRequest(truncatedBody, { bytes: full.length, truncated: true });
  assert.ok(ir);
  assert.equal(ir.protocol, "truncated-request");
  assert.deepEqual(ir.meta.find((m) => m.label === "model"), { label: "model", value: "claude-sonnet-4-5" });
  assert.deepEqual(ir.system, ["You are a helpful SRE assistant."]);
  assert.deepEqual(ir.tools.map((t) => t.name), ["team_send", "bash"]);
  assert.equal(ir.turns.length, 2);
  assert.equal(ir.truncated.total, full.length);

  const html = renderRequestInsight(ir);
  assert.match(html, /truncated · 64\.0 KB of /);

  const ex = extractExchange({
    url: "/anthropic/v1/messages",
    upstream: "anthropic",
    asked: { body: truncatedBody, bytes: full.length, truncated: true, headers: { "content-type": "application/json" } },
    received: {
      body: 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Done."}}\n\n',
      headers: { "content-type": "text/event-stream" },
    },
  });
  assert.equal(ex.isInference, true);
  assert.equal(ex.request.protocol, "truncated-request");

  // Also recovers partial/malformed JSON even when truncated flag is false
  const exUntruncated = extractExchange({
    url: "/anthropic/v1/messages",
    upstream: "anthropic",
    asked: { body: truncatedBody, bytes: truncatedBody.length, truncated: false, headers: { "content-type": "application/json" } },
    received: { body: '{"type":"message","content":[{"type":"text","text":"ok"}]}', headers: { "content-type": "application/json" } },
  });
  assert.equal(exUntruncated.isInference, true);
  assert.equal(exUntruncated.request.protocol, "truncated-request");
  assert.equal(exUntruncated.request.turns.length, 2);
});

test("signature_delta and signature blobs fold cleanly, and incomplete streams/tool_use are flagged", () => {
  const sig = "S".repeat(2400);
  const sse = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"${sig}"}}\n\n`;
  const stream = reassembleStream(sse);
  const frameHtml = renderSseFrames(stream.frames, { allOpen: true });
  assert.ok(frameHtml.includes('<span class="sse-frame-sum">signature_delta · 2.3 KB</span>'));
  assert.ok(frameHtml.includes("[signature · 2.3 KB]"));
  assert.ok(!frameHtml.includes("S".repeat(200)));

  assert.deepEqual(
    JSON.parse(tryPrettyJson({ signature: sig, keep: "short" })),
    { signature: "[signature · 2.3 KB]", keep: "short" },
  );

  assert.equal(statusTone({ status: 200, inFlight: false, incompleteStream: "Aborted SSE · 0 B received before first event" }), "warn");

  const partialToolSse = [
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"bash"}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\":\\"ls"}}',
    "",
  ].join("\n");
  const partialHtml = renderResponseInsight(reassembleStream(partialToolSse));
  assert.ok(partialHtml.includes('<b class="mono">bash</b><span class="faint mono small">t1</span><span class="chip" data-tone="warn">incomplete</span>'));
});
