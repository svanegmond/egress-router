const TAIL_MAX = 64 * 1024;
const HEAD_MAX = 4 * 1024;
const MODEL_MAX = 128;
const PREFILTER = ["usage", "response.completed", "response.done"].map((word) => Buffer.from(word));
const FINAL_MARKS = ["response.completed", "response.done"].map((word) => Buffer.from(word));
const USAGE_KEY = Buffer.from('"usage":');

const count = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const modelName = (value) => (typeof value === "string" && value !== "" ? value.slice(0, MODEL_MAX) : "unknown");

/** Cost the reply reports: OpenCode Go's allowance when present, else OpenRouter's `cost`, else null. */
function cost(usage) {
  if (usage.opencode !== undefined && usage.opencode !== null) return count(usage.opencode.allowance) ?? null;
  return count(usage.cost) ?? null;
}

/** OpenAI-style usage (chat completions and Responses): input counts every input token, cached included. */
function openai(usage, model) {
  if (usage === null || typeof usage !== "object") return null;
  const input = count(usage.prompt_tokens ?? usage.input_tokens);
  const output = count(usage.completion_tokens ?? usage.output_tokens);
  if (input === undefined || output === undefined) return null;
  const cached = count(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens) ?? 0;
  return { done: { model: modelName(model), input, cached, output, cost: cost(usage) } };
}

/** The counts an Anthropic-shaped usage object carries; absent ones stay undefined so a cumulative delta can override a start. */
function anthropicCounts(usage) {
  if (usage === null || typeof usage !== "object") return null;
  return {
    input: count(usage.input_tokens),
    read: count(usage.cache_read_input_tokens),
    creation: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
    cost: cost(usage),
  };
}

/** Anthropic counts as a result: `input_tokens` excludes cache reads and writes, which are added back. Null while input or output is missing. */
function anthropicResult(model, counts) {
  if (counts.input === undefined || counts.output === undefined) return null;
  return { model: modelName(model), input: counts.input + (counts.read ?? 0) + (counts.creation ?? 0), cached: counts.read ?? 0, output: counts.output, cost: counts.cost ?? null };
}

const present = (counts) => Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== undefined && value !== null));

/**
 * What one parsed JSON value says about usage: `{ done }` for a complete result, `{ start }` for an Anthropic
 * `message_start`, `{ delta }` for its cumulative `message_delta`, or null when it carries no usage.
 */
function facts(value) {
  if (value === null || typeof value !== "object") return null;
  if (value.type === "message_start") {
    const counts = anthropicCounts(value.message?.usage);
    return counts && { start: { model: value.message.model, counts } };
  }
  if (value.type === "message_delta") {
    const counts = anthropicCounts(value.usage);
    return counts && Object.keys(present(counts)).length > 0 ? { delta: present(counts) } : null;
  }
  if (value.type === "response.completed" || value.type === "response.done") return openai(value.response?.usage, value.response?.model);
  if (value.type === "message") {
    const counts = anthropicCounts(value.usage);
    const whole = counts && anthropicResult(value.model, counts);
    return whole && { done: whole };
  }
  return openai(value.usage, value.model);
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
 * tail. The model is the one an earlier `response.created` named (Codex puts long `instructions` before `model`), else
 * the head's. Returns facts, null when the frame is not a final one, or throws when it is and cannot be read.
 */
function largeFrame(head, tail, known) {
  if (!FINAL_MARKS.some((mark) => head.includes(mark))) return null;
  const at = tail.lastIndexOf(USAGE_KEY);
  if (at < 0) throw new Error("no usage in an oversized final frame");
  const after = tail.subarray(at + USAGE_KEY.length).toString("utf8");
  if (!after.trimStart().startsWith("{")) throw new Error("no usage object in an oversized final frame");
  const usage = JSON.parse(objectAt(after));
  const quoted = /"model"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head.toString("utf8"))?.[1];
  const found = openai(usage, known ?? (quoted === undefined ? undefined : JSON.parse(quoted)));
  if (!found) throw new Error("unreadable usage in an oversized final frame");
  return found;
}

/**
 * Reads the usage out of one upstream reply and keeps none of its text. The reply is scanned as server-sent events
 * through a bounded tail with frames carried across chunks; a body that never forms a frame is parsed as one JSON
 * value at the end. `finish()` returns `{ model, input, cached, output, cost }`, or null when usage is unknown, never
 * zeros. A parse failure on any frame that mentions usage makes the whole reply unknown. `push` never throws.
 */
export function createScanner() {
  let carry = Buffer.alloc(0);
  let head = null;
  let matched = false;
  let bad = false;
  let done = null;
  let start = null;
  let delta = {};
  let model;

  function note(found) {
    matched = true;
    if (found.done) done = found.done;
    else if (found.start) start = found.start;
    else delta = { ...delta, ...found.delta };
  }

  function frame(bytes) {
    if (!PREFILTER.some((word) => bytes.includes(word))) return;
    const data = dataOf(bytes.toString("utf8"));
    if (data === "" || data === "[DONE]") return;
    try {
      const value = JSON.parse(data);
      if (typeof value?.response?.model === "string") model = value.response.model;
      const found = facts(value);
      if (found) note(found);
    } catch {
      bad = true;
    }
  }

  function large(first, last) {
    try {
      const found = largeFrame(first, last, model);
      if (found) note(found);
    } catch {
      bad = true;
    }
  }

  return {
    push(chunk) {
      try {
        let rest = Buffer.concat([carry, chunk]);
        carry = Buffer.alloc(0);
        for (let hit = boundary(rest); hit; hit = boundary(rest)) {
          const body = rest.subarray(0, hit.at);
          if (head) {
            large(head, body.subarray(-TAIL_MAX));
            head = null;
          } else frame(body);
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
        if (head) large(head, carry);
        else if (carry.length > 0) {
          frame(carry);
          if (!matched && !bad) {
            const found = facts(JSON.parse(carry.toString("utf8")));
            if (found?.done) note(found);
          }
        }
      } catch {
        return null;
      }
      if (bad) return null;
      if (done) return done;
      if (!start) return null;
      return anthropicResult(start.model, { ...present(start.counts), ...delta });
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
