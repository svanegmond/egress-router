import { deflateRawSync, inflateRawSync } from "node:zlib";

const MAX_LIMIT = 500;
const BODY_MAX = 1024 * 1024;
const COMPRESS_MIN = 1024;

const REDACTED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
  "chatgpt-account-id",
]);

function roundMs(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec)) return null;
  return Math.round(sec * 1000 * 10) / 10;
}

function extractRequestedModel(text) {
  if (!text) return null;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.model === "string" && parsed.model.trim()) return parsed.model.trim().slice(0, 128);
  } catch {
    const m = /^\s*\{[\s\S]{0,4096}?"model"\s*:\s*"([^"\\]{1,128})"/.exec(trimmed);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

const SEARCH_TEXT_MAX = 512;

function extractTextSnippet(content, max = 140) {
  if (typeof content === "string") return content.replace(/\s+/g, " ").trim().slice(0, max);
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === "string") parts.push(part);
      else if (typeof part?.text === "string") parts.push(part.text);
      if (parts.join(" ").length >= max) break;
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, max);
  }
  return "";
}

const CORRELATION_HEADERS = ["x-session-id", "x-generation-id", "cf-ray"];
const TRIAGE_HEADERS = ["retry-after", "retry-after-ms", "x-ratelimit-remaining", "x-ratelimit-reset"];
const SSE_TERMINAL_RE = /(?:^|\n)event:\s*message_stop\b|"type"\s*:\s*"(?:message_stop|response\.completed|response\.incomplete|response\.failed)"|(?:^|\n)data:\s*\[DONE\]\s*(?:$|\r?\n)/m;

function detectIncompleteStream(status, headers, receivedSnap, error) {
  if (typeof status !== "number" || status < 200 || status >= 300) return null;
  const ct = String(headers?.["content-type"] ?? "").toLowerCase();
  if (!ct.includes("text/event-stream")) return null;
  if (receivedSnap.bytes === 0) {
    return error ? `Aborted SSE · ${error} (0 B received)` : "Aborted SSE · 0 B received before first event";
  }
  if (!receivedSnap.truncated && !SSE_TERMINAL_RE.test(receivedSnap.body)) {
    return "Incomplete SSE · ended before stream end";
  }
  return null;
}

/**
 * Extracts bounded searchable tokens/snippets prioritizing correlation headers, target URL,
 * received SSE/JSON tool calls & error codes, and finally asked body snippets (never credentials).
 */
function extractSearchText(status, askedBody, receivedBody, sentUrl, askedHeaders, receivedHeaders) {
  const parts = [];
  const push = (s) => {
    if (typeof s !== "string") return;
    const clean = s.replace(/\s+/g, " ").trim();
    if (clean && !parts.includes(clean)) parts.push(clean);
  };

  for (const hdrs of [askedHeaders, receivedHeaders]) {
    if (!hdrs || typeof hdrs !== "object") continue;
    for (const k of CORRELATION_HEADERS) {
      const v = hdrs[k];
      if (typeof v === "string" && v && v !== "[redacted]") push(v);
    }
    for (const k of TRIAGE_HEADERS) {
      const v = hdrs[k];
      if (typeof v === "string" && v && v !== "[redacted]") push(`${k} ${v}`);
    }
  }

  if (typeof sentUrl === "string" && sentUrl) {
    try {
      const u = new URL(sentUrl);
      push(`${u.host}${u.pathname}`);
    } catch {
      push(sentUrl.slice(0, 128));
    }
  }

  // Index received body BEFORE asked body so 64 KB prompts never crowd out response tools/errors.
  if (receivedBody) {
    const trimmed = receivedBody.trimStart();
    if (trimmed.startsWith("{")) {
      try {
        const res = JSON.parse(trimmed);
        push(res?.error?.type);
        push(res?.error?.code);
        push(res?.stop_reason);
        if (Array.isArray(res?.content)) {
          for (const b of res.content) {
            if (b?.type === "tool_use") push(b.name);
            else if (b?.type === "text") push(extractTextSnippet(b.text, 120));
          }
        }
        if (Array.isArray(res?.choices)) {
          const msg = res.choices[0]?.message;
          if (Array.isArray(msg?.tool_calls)) {
            for (const tc of msg.tool_calls) push(tc?.function?.name ?? tc?.name);
          }
          push(extractTextSnippet(msg?.content, 120));
        }
      } catch {}
    } else if (/^(?:event:|data:)/m.test(trimmed)) {
      for (const m of trimmed.matchAll(/"name"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/g)) {
        push(m[1]);
        if (parts.length >= 24) break;
      }
      for (const m of trimmed.slice(0, 16384).matchAll(/"type"\s*:\s*"([a-z0-9_]*error[a-z0-9_]*)"/gi)) {
        push(m[1]);
      }
      let sseText = "";
      for (const m of trimmed.slice(0, 16384).matchAll(/"(?:text|content|delta)"\s*:\s*"((?:\\.|[^"\\]){1,120})"/g)) {
        try { sseText += JSON.parse(`"${m[1]}"`); } catch {}
        if (sseText.length >= 120) break;
      }
      push(sseText.slice(0, 120));
    } else if (typeof status === "number" && status >= 400) {
      push(trimmed.slice(0, 120));
    }
  }

  if (askedBody && askedBody.trimStart().startsWith("{")) {
    try {
      const req = JSON.parse(askedBody);
      if (Array.isArray(req.tools)) {
        for (const t of req.tools.slice(0, 16)) push(t?.name ?? t?.function?.name);
      }
      const turns = Array.isArray(req.messages) ? req.messages : Array.isArray(req.input) ? req.input : null;
      if (turns) {
        for (let i = turns.length - 1; i >= 0; i--) {
          if (turns[i]?.role === "user") {
            push(extractTextSnippet(turns[i].content, 120));
            break;
          }
        }
      } else if (typeof req.input === "string") {
        push(req.input.slice(0, 120));
      }
    } catch {
      for (const m of askedBody.slice(0, 8192).matchAll(/"name"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/g)) {
        push(m[1]);
        if (parts.length >= 30) break;
      }
    }
  }

  const joined = parts.join(" ").trim();
  if (!joined) return null;
  return joined.length > SEARCH_TEXT_MAX ? joined.slice(0, SEARCH_TEXT_MAX) : joined;
}

function extractReplySignals(receivedBody) {
  const tools = [];
  const addTool = (name) => {
    if (typeof name !== "string") return;
    const clean = name.trim();
    if (clean && !tools.includes(clean) && tools.length < 6) tools.push(clean);
  };
  let textOut = "";
  const addText = (chunk) => {
    if (typeof chunk !== "string" || !chunk || textOut.length >= 200) return;
    textOut += chunk;
  };

  if (receivedBody) {
    const trimmed = receivedBody.trimStart();
    if (trimmed.startsWith("{")) {
      try {
        const res = JSON.parse(trimmed);
        if (Array.isArray(res?.content)) {
          for (const b of res.content) {
            if (b?.type === "tool_use") addTool(b.name);
            else if (b?.type === "text") addText(b.text);
          }
        } else if (Array.isArray(res?.choices)) {
          const msg = res.choices[0]?.message;
          if (Array.isArray(msg?.tool_calls)) {
            for (const tc of msg.tool_calls) addTool(tc?.function?.name ?? tc?.name);
          }
          addText(extractTextSnippet(msg?.content, 200));
        } else if (Array.isArray(res?.output)) {
          for (const item of res.output) {
            if (item?.type === "function_call") addTool(item.name);
            else if (item?.content) addText(extractTextSnippet(item.content, 200));
          }
        }
      } catch {}
    } else if (/^(?:event:|data:)/m.test(trimmed)) {
      for (const line of trimmed.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let p;
        try { p = JSON.parse(data); } catch { continue; }
        if (!p || typeof p !== "object") continue;
        if (p.type === "content_block_start" && p.content_block?.type === "tool_use") {
          addTool(p.content_block.name);
        } else if (p.type === "content_block_delta" && p.delta?.type === "text_delta") {
          addText(p.delta.text);
        } else if (p.type === "response.output_item.added" && p.item?.type === "function_call") {
          addTool(p.item.name);
        } else if (p.type === "response.output_text.delta") {
          addText(p.delta);
        } else if (Array.isArray(p.choices)) {
          const delta = p.choices[0]?.delta;
          if (delta) {
            if (typeof delta.content === "string") addText(delta.content);
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) addTool(tc?.function?.name);
            }
          }
        }
      }
    }
  }

  const cleanText = textOut.replace(/\s+/g, " ").trim();
  const replyPreview = cleanText ? (cleanText.length > 120 ? `${cleanText.slice(0, 119)}…` : cleanText) : null;
  return { tools, replyPreview };
}

function extractErrorSummary(status, text) {
  if (typeof status !== "number" || status < 400 || !text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const raw =
      (typeof parsed?.error?.message === "string" && parsed.error.message) ||
      (typeof parsed?.message === "string" && parsed.message) ||
      (typeof parsed?.error === "string" && parsed.error) ||
      (typeof parsed?.detail === "string" && parsed.detail) ||
      (typeof parsed?.error_description === "string" && parsed.error_description) ||
      null;
    if (!raw) return null;
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) return null;
    return clean.length > 200 ? `${clean.slice(0, 197)}…` : clean;
  } catch {
    return null;
  }
}

/** Copies a header map while redacting any credential or session header. */
function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [name, raw] of Object.entries(headers)) {
    if (raw === undefined) continue;
    const lower = name.toLowerCase();
    out[lower] = REDACTED_HEADERS.has(lower)
      ? "[redacted]"
      : Array.isArray(raw)
        ? raw.join(", ")
        : String(raw);
  }
  return out;
}

/** Accumulates up to `BODY_MAX` bytes; seals with fast deflate on finish and decompresses lazily on detail read. */
function createBodyCapture(maxBytes = BODY_MAX) {
  let chunks = [];
  let rawBuf = null;
  let compressed = null;
  let kept = 0;
  let total = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0 || rawBuf !== null || compressed !== null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (kept >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - kept;
      if (buf.length <= room) {
        chunks.push(buf);
        kept += buf.length;
      } else {
        chunks.push(buf.subarray(0, room));
        kept += room;
        truncated = true;
      }
    },
    seal() {
      if (rawBuf !== null || compressed !== null) return;
      const full = kept === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, kept);
      chunks = null;
      if (full.length >= COMPRESS_MIN) {
        const z = deflateRawSync(full, { level: 3 });
        if (z.length < full.length) {
          compressed = z;
          return;
        }
      }
      rawBuf = full;
    },
    snapshot() {
      let body = "";
      if (compressed !== null) body = inflateRawSync(compressed).toString("utf8");
      else if (rawBuf !== null) body = rawBuf.toString("utf8");
      else if (kept > 0 && chunks) body = Buffer.concat(chunks, kept).toString("utf8");
      return {
        body,
        bytes: total,
        truncated,
      };
    },
    bytes() {
      return total;
    },
    keptBytes() {
      return kept;
    },
    storedBytes() {
      if (compressed !== null) return compressed.length;
      if (rawBuf !== null) return rawBuf.length;
      return kept;
    },
    isTruncated() {
      return truncated;
    },
  };
}

/**
 * In-memory ring buffer of recent router hits for live console inspection.
 * Default limit is 0 (capture nothing, allocate nothing). Nothing is ever written to disk.
 */
export function createInspector({ maxLimit = MAX_LIMIT, bodyMax = BODY_MAX } = {}) {
  let limit = 0;
  let nextSeq = 1;
  /** Oldest to newest. */
  const entries = [];

  function trim() {
    if (limit <= 0) {
      entries.length = 0;
      return;
    }
    if (entries.length > limit) {
      entries.splice(0, entries.length - limit);
    }
  }

  function summarize(record) {
    return {
      seq: record.seq,
      id: record.id,
      at: record.at,
      egressor: record.egressor,
      method: record.method,
      url: record.url,
      upstream: record.upstream,
      credential: record.credential,
      outcome: record.outcome,
      status: record.status,
      error: record.error,
      denyReason: record.denyReason,
      errorSummary: record.errorSummary,
      incompleteStream: record.incompleteStream,
      requestedModel: record.requestedModel ?? (record.inFlight ? extractRequestedModel(record.asked.snapshot().body) : null),
      tools: record.tools,
      replyPreview: record.replyPreview,
      searchText: record.searchText,
      inFlight: record.inFlight,
      timings: { ...record.timings },
      usage: record.usage ? { ...record.usage } : null,
      askedBytes: record.asked.bytes(),
      receivedBytes: record.received.bytes(),
    };
  }

  function detail(record) {
    return {
      seq: record.seq,
      id: record.id,
      at: record.at,
      egressor: record.egressor,
      method: record.method,
      url: record.url,
      upstream: record.upstream,
      credential: record.credential,
      outcome: record.outcome,
      status: record.status,
      error: record.error,
      denyReason: record.denyReason,
      errorSummary: record.errorSummary,
      incompleteStream: record.incompleteStream,
      requestedModel: record.requestedModel ?? (record.inFlight ? extractRequestedModel(record.asked.snapshot().body) : null),
      tools: record.tools,
      replyPreview: record.replyPreview,
      searchText: record.searchText,
      inFlight: record.inFlight,
      timings: { ...record.timings },
      usage: record.usage ? { ...record.usage } : null,
      headroom: record.headroom ? structuredClone(record.headroom) : null,
      asked: {
        headers: record.askedHeaders,
        ...record.asked.snapshot(),
      },
      sent: record.sent,
      received: {
        status: record.status,
        headers: record.receivedHeaders,
        ...record.received.snapshot(),
      },
    };
  }

  return {
    maxLimit,
    bodyMax,
    limit: () => limit,
    count: () => entries.length,
    enabled: () => limit > 0,
    stats() {
      let rawBytes = 0;
      let storedBytes = 0;
      let truncatedCount = 0;
      for (const r of entries) {
        rawBytes += r.asked.keptBytes() + r.received.keptBytes();
        storedBytes += r.asked.storedBytes() + r.received.storedBytes();
        if (r.asked.isTruncated() || r.received.isTruncated()) truncatedCount++;
      }
      return { rawBytes, storedBytes, truncatedCount, bodyMax };
    },

    setLimit(next) {
      if (!Number.isInteger(next) || next < 0 || next > maxLimit) {
        throw new RangeError(`limit must be an integer between 0 and ${maxLimit}`);
      }
      limit = next;
      trim();
      return { limit, count: entries.length };
    },

    clear() {
      entries.length = 0;
      return { limit, count: 0 };
    },

    list() {
      // Newest first for direct display.
      const out = [];
      for (let i = entries.length - 1; i >= 0; i--) out.push(summarize(entries[i]));
      return out;
    },

    get(seq) {
      const record = entries.find((item) => item.seq === seq);
      return record ? detail(record) : null;
    },

    /** Starts capturing a router hit, or returns null when `limit === 0`. */
    begin({ id, method, url, headers, startedAt = process.hrtime.bigint() }) {
      if (limit <= 0) return null;
      const record = {
        seq: nextSeq++,
        id,
        at: new Date().toISOString(),
        egressor: null,
        method: method ?? "GET",
        url: url ?? "/",
        upstream: null,
        credential: null,
        outcome: null,
        status: null,
        error: null,
        denyReason: null,
        errorSummary: null,
        incompleteStream: null,
        requestedModel: null,
        tools: [],
        replyPreview: null,
        searchText: null,
        inFlight: true,
        timings: { credential: null, upstream: null, ttft: null, total: null },
        usage: null,
        headroom: null,
        askedHeaders: sanitizeHeaders(headers),
        asked: createBodyCapture(bodyMax),
        sent: null,
        receivedHeaders: {},
        received: createBodyCapture(bodyMax),
      };
      entries.push(record);
      trim();
      return {
        setContext({ egressor, upstream, credential }) {
          if (egressor !== undefined) record.egressor = egressor;
          if (upstream !== undefined) record.upstream = upstream;
          if (credential !== undefined) record.credential = credential;
        },
        note({ egressor, upstream, credential, outcome, status, error, ms_credential, ms_upstream }) {
          if (egressor !== undefined) record.egressor = egressor;
          if (upstream !== undefined) record.upstream = upstream;
          if (credential !== undefined) record.credential = credential;
          if (outcome !== undefined) record.outcome = outcome;
          if (status !== undefined) record.status = status;
          if (error !== undefined) record.error = error;
          if (ms_credential !== undefined) record.timings.credential = ms_credential;
          if (ms_upstream !== undefined) record.timings.upstream = ms_upstream;
        },
        setSent({ url: targetUrl, headers: sentHeaders }) {
          record.sent = { url: targetUrl, headers: sanitizeHeaders(sentHeaders) };
        },
        onRequestChunk(chunk) {
          record.asked.push(chunk);
        },
        setResponse({ status, headers: resHeaders, headroom }) {
          record.status = status;
          record.receivedHeaders = sanitizeHeaders(resHeaders);
          if (headroom && Object.keys(headroom).length > 0) record.headroom = headroom;
        },
        onFirstByte(sec) {
          record.timings.ttft = roundMs(sec);
        },
        onResponseChunk(chunk) {
          record.received.push(chunk);
        },
        setDenyReason(reasonText) {
          if (reasonText) record.denyReason = reasonText;
        },
        setUsage(usageResult) {
          if (usageResult) record.usage = { ...usageResult };
        },
        finish(finalError) {
          if (!record.inFlight) return;
          record.inFlight = false;
          if (finalError && !record.error) record.error = finalError;
          const askedBody = record.asked.snapshot().body;
          const receivedSnap = record.received.snapshot();
          record.requestedModel = extractRequestedModel(askedBody);
          record.errorSummary = extractErrorSummary(record.status, receivedSnap.body);
          record.incompleteStream = detectIncompleteStream(record.status, record.receivedHeaders, receivedSnap, record.error);
          const signals = extractReplySignals(receivedSnap.body);
          record.tools = signals.tools;
          record.replyPreview = signals.replyPreview;
          record.searchText = extractSearchText(record.status, askedBody, receivedSnap.body, record.sent?.url, record.askedHeaders, record.receivedHeaders);
          record.asked.seal();
          record.received.seal();
          record.timings.total = roundMs(Number(process.hrtime.bigint() - startedAt) / 1e9);
        },
      };
    },
  };
}
