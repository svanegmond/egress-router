const TAIL_MAX = 64 * 1024;
const HEAD_MAX = 4 * 1024;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const PREFILTER = ["usage", "response.completed", "response.done"].map((word) => Buffer.from(word));
const FINAL_MARKS = ["response.completed", "response.done"].map((word) => Buffer.from(word));
const USAGE_KEY = Buffer.from('"usage":');

const count = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
/**
 * What a reply says it charged, each undefined when it says nothing: `allowance` is OpenCode Go's subscription allowance;
 * `credit` is OpenRouter's `cost`, what its credits paid (on a BYOK request only its fee); `byok` is OpenRouter's
 * `cost_details.upstream_inference_cost` on a BYOK request, what the provider charged the operator's own key.
 */
function charges(usage) {
  if (usage.opencode != null) return { allowance: count(usage.opencode.allowance) };
  return { credit: count(usage.cost), byok: usage.is_byok === true ? count(usage.cost_details?.upstream_inference_cost) : undefined };
}

/** A result's charges, 0 where nothing was reported. */
const charged = ({ credit, byok, allowance }) => ({ credit: credit ?? 0, byok: byok ?? 0, allowance: allowance ?? 0 });

/** OpenAI-style usage (chat completions and Responses): input counts every input token, cached included. */
function openai(usage) {
  if (usage === null || typeof usage !== "object") return null;
  const input = count(usage.prompt_tokens ?? usage.input_tokens);
  const output = count(usage.completion_tokens ?? usage.output_tokens);
  if (input === undefined || output === undefined) return null;
  const cached = count(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens) ?? 0;
  return { done: { input, cached, output, ...charged(charges(usage)) } };
}

/** The counts an Anthropic-shaped usage object carries; absent ones stay undefined so a cumulative delta can override a start. */
function anthropicCounts(usage) {
  if (usage === null || typeof usage !== "object") return null;
  return {
    input: count(usage.input_tokens),
    read: count(usage.cache_read_input_tokens),
    creation: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
    ...charges(usage),
  };
}

/** Anthropic counts as a result: `input_tokens` excludes cache reads and writes, which are added back. Null while input or output is missing. */
function anthropicResult(counts) {
  if (counts.input === undefined || counts.output === undefined) return null;
  return { input: counts.input + (counts.read ?? 0) + (counts.creation ?? 0), cached: counts.read ?? 0, output: counts.output, ...charged(counts) };
}

const present = (counts) => Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== undefined));

/**
 * What one parsed JSON value says about usage: `{ done }` for a complete result, `{ start }` for an Anthropic
 * `message_start`, `{ delta }` for its cumulative `message_delta`, or null when it carries no usage.
 */
function rawModel(value) {
  if (value === null || typeof value !== "object") return undefined;
  if (value.type === "message_start") return value.message?.model;
  if (value.type === "response.created" || value.type === "response.completed" || value.type === "response.done") return value.response?.model;
  return value.model;
}

function facts(value) {
  if (value === null || typeof value !== "object") return null;
  if (value.type === "message_start") {
    const counts = anthropicCounts(value.message?.usage);
    return counts && { start: counts };
  }
  if (value.type === "message_delta") {
    const counts = anthropicCounts(value.usage);
    const delta = counts && present(counts);
    return delta && Object.keys(delta).length > 0 ? { delta } : null;
  }
  if (value.type === "response.completed" || value.type === "response.done") return openai(value.response?.usage);
  if (value.type === "message") {
    const counts = anthropicCounts(value.usage);
    const whole = counts && anthropicResult(counts);
    return whole && { done: whole };
  }
  return openai(value.usage);
}

function dataOf(frame) {
  return frame
    .split(/\r\n|\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
}

/** Index and length of the first blank line (LF or CRLF) in `bytes`, or null. One pass: it stops at the first boundary. */
function boundary(bytes) {
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
    if (bytes[at + 1] === 10) return { at, length: 2 };
    if (bytes[at - 1] === 13 && bytes[at + 1] === 13 && bytes[at + 2] === 10) return { at: at - 1, length: 4 };
  }
  return null;
}

/** The JSON object starting at the first `{` of `text`, found by matching braces outside strings, or undefined. */
function objectAt(text) {
  const open = text.indexOf("{");
  if (open < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return text.slice(open, i + 1);
  }
  return undefined;
}

/**
 * A final frame over the tail bound (Codex's `response.completed` carries the whole output). Only its first bytes and its
 * last `TAIL_MAX` survive: when the head shows a final frame, the usage is the object after the last `"usage":` in the
 * tail. Returns facts, `undefined` when the frame is not a final one, or `null` when it is and cannot be read.
 */
function largeFrame(head, tail) {
  if (!FINAL_MARKS.some((mark) => head.includes(mark))) return undefined;
  const at = tail.lastIndexOf(USAGE_KEY);
  if (at < 0) return null;
  const after = tail.subarray(at + USAGE_KEY.length).toString("utf8").trimStart();
  const raw = after.startsWith("{") ? objectAt(after) : undefined;
  if (!raw) return null;
  try {
    return openai(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Reads the usage out of one upstream reply and keeps none of its text. The reply is scanned as server-sent events
 * through a bounded tail with frames carried across chunks; a body that never forms a frame is parsed as one JSON
 * value at the end. `finish()` returns `{ model, input, cached, output, credit, byok, allowance }`, or null when usage is unknown, never
 * zeros. A parse failure on any frame that mentions usage makes the whole reply unknown. `push` never throws.
 */
function createScanner() {
  let carry = Buffer.alloc(0);
  let head = null;
  let matched = false;
  let bad = false;
  let done = null;
  let start = null;
  let delta = {};
  let model = "";

  function rememberModel(value) {
    const named = rawModel(value);
    if (typeof named === "string" && MODEL_RE.test(named)) model = named;
  }

  function note(found) {
    matched = true;
    if (found.done) done = found.done;
    else if (found.start) start = found.start;
    else delta = { ...delta, ...found.delta };
  }

  function modelFrom(bytes) {
    if (!bytes.includes('"model"')) return;
    const text = bytes.toString("utf8");
    const data = dataOf(text);
    if (data !== "" && data !== "[DONE]") {
      try {
        rememberModel(JSON.parse(data));
        return;
      } catch {}
    }
    const named = /"model"\s*:\s*"([^"]*)"/.exec(text)?.[1];
    if (named !== undefined) rememberModel({ model: named });
  }

  function scan(bytes) {
    const hasUsage = PREFILTER.some((word) => bytes.includes(word));
    if (!hasUsage && !bytes.includes('"model"')) return;
    const data = dataOf(bytes.toString("utf8"));
    if (data === "" || data === "[DONE]") return;
    try {
      const value = JSON.parse(data);
      rememberModel(value);
      const found = facts(value);
      if (found) note(found);
    } catch {
      if (hasUsage) bad = true;
    }
  }

  function large(first, last) {
    const found = largeFrame(first, last);
    if (found === undefined) return;
    if (found) note(found);
    else bad = true;
  }

  return {
    push(chunk) {
      try {
        let rest = Buffer.concat([carry, chunk]);
        carry = Buffer.alloc(0);
        for (let hit = boundary(rest); hit; hit = boundary(rest)) {
          const body = rest.subarray(0, hit.at);
          if (head) {
            modelFrom(head);
            modelFrom(body.subarray(0, HEAD_MAX));
            large(head, body.subarray(-TAIL_MAX));
            head = null;
          } else scan(body);
          rest = rest.subarray(hit.at + hit.length);
        }
        if (rest.length > TAIL_MAX) {
          head ??= Buffer.from(rest.subarray(0, HEAD_MAX));
          carry = Buffer.from(rest.subarray(-TAIL_MAX));
        } else carry = rest;
      } catch {
        bad = true;
      }
    },
    finish() {
      try {
        if (head) {
          modelFrom(head);
          large(head, carry);
        } else if (carry.length > 0) {
          scan(carry);
          if (!matched && !bad) {
            const value = JSON.parse(carry.toString("utf8"));
            rememberModel(value);
            const found = facts(value);
            if (found?.done) note(found);
          }
        }
      } catch {
        return null;
      }
      if (bad) return null;
      if (done) return { ...done, model };
      const counts = start && anthropicResult({ ...start, ...delta });
      if (!counts) return null;
      return { ...counts, model };
    },
  };
}

/**
 * Taps a piped reply stream after the client has its bytes: `pipe` registered its `data` listener first, so this one
 * runs second and the stream itself is unchanged. `onResult` is called once with the scan result, or null when the
 * reply ended badly (an error, or closed before its end).
 */
export function tap(stream, onResult) {
  const scanner = createScanner();
  let settled = false;
  const settle = (result) => {
    if (settled) return;
    settled = true;
    onResult(result);
  };
  stream.on("data", (chunk) => scanner.push(chunk));
  stream.on("end", () => settle(scanner.finish()));
  stream.on("error", () => settle(null));
  stream.on("close", () => settle(null));
}
