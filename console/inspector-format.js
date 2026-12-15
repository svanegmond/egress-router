/**
 * Pure ES module for Inspector protocol parsing, media extraction, and formatting.
 * Zero dependencies: imported directly by `inspector.html`.
 */

const DATA_URI_B64_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]{200,})$/i;
const RAW_B64_RE = /^[A-Za-z0-9+/\r\n]+={0,2}$/;
const CURL_SKIP_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "keep-alive", "accept-encoding"]);

function escHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function fmtMs(ms) {
  if (ms === null || ms === undefined) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)}ms`;
}

export function fmtBytes(n) {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function fmtCost(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "$0.00";
  if (n < 0.0001) return "<$0.0001";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtClock(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtCompactNum(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function fmtShortId(id) {
  const s = String(id ?? "");
  return s.length > 12 ? `${s.slice(0, 8)}…` : s;
}

export function formatRetryAfter(headers) {
  if (!headers || typeof headers !== "object") return null;
  const msRaw = headers["retry-after-ms"];
  if (msRaw !== undefined) {
    const ms = Number(msRaw);
    if (Number.isFinite(ms) && ms > 0) return fmtMs(ms);
  }
  const raw = headers["retry-after"];
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed}s`;
  return trimmed;
}

export function statusTone(entry) {
  if (entry.inFlight) return "live";
  if (entry.status >= 200 && entry.status < 300) return entry.incompleteStream || entry.error ? "warn" : "ok";
  if (entry.status === 429 || (entry.status >= 400 && entry.status < 500 && entry.outcome !== "deny" && entry.outcome !== "unauthenticated")) return "warn";
  return "danger";
}

export function phasesOf(t = {}) {
  const forwarded = t.upstream !== null && t.upstream !== undefined;
  if (!forwarded) {
    const total = Math.max(0, t.total ?? 0);
    return {
      cred: 0,
      up: 0,
      ttft: 0,
      body: 0,
      router: total,
      forwarded: false,
      total,
      ratio: (v) => (total > 0 ? v / total : 0),
    };
  }
  const cred = Math.max(0, t.credential ?? 0);
  const up = Math.max(0, t.upstream ?? 0);
  const ttft = Math.max(0, t.ttft ?? 0);
  const accounted = cred + up + ttft;
  const total = Math.max(accounted, t.total ?? accounted);
  const body = Math.max(0, total - accounted);
  return {
    cred,
    up,
    ttft,
    body,
    router: 0,
    forwarded: true,
    total,
    ratio: (v) => (total > 0 ? v / total : 0),
  };
}

export function barSegments(p, scale = 1) {
  const segs = p.forwarded
    ? [
        ["seg-cred", p.cred],
        ["seg-up", p.up],
        ["seg-ttft", p.ttft],
        ["seg-body", p.body],
      ]
    : [["seg-router", p.router]];
  return segs
    .filter(([, v]) => v > 0)
    .map(([cls, v]) => `<i class="${cls}" style="width:${(p.ratio(v) * scale * 100).toFixed(2)}%"></i>`)
    .join("");
}

function base64ByteLength(b64) {
  const clean = String(b64 ?? "").replace(/\s+/g, "");
  if (!clean) return 0;
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

function foldBase64(val, key = "") {
  if (typeof val === "string") {
    if (key === "signature" && val.length > 120) return `[signature · ${fmtBytes(val.length)}]`;
    const dataMatch = DATA_URI_B64_RE.exec(val);
    if (dataMatch) return `[base64 · ${fmtBytes(base64ByteLength(dataMatch[2]))}]`;
    if (val.length > 200 && RAW_B64_RE.test(val)) return `[base64 · ${fmtBytes(base64ByteLength(val))}]`;
    return val;
  }
  if (Array.isArray(val)) return val.map((item) => foldBase64(item, ""));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = foldBase64(v, k);
    return out;
  }
  return val;
}

export function tryParseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function tryPrettyJson(text, { fold = true } = {}) {
  const parsed = typeof text === "string" ? tryParseJson(text) : text;
  if (parsed === null || parsed === undefined) return null;
  return JSON.stringify(fold ? foldBase64(parsed) : parsed, null, 2);
}

export function highlightJson(text) {
  const escaped = escHtml(text);
  return escaped.replace(
    /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (match, str, colon, bool, num) => {
      if (str) return colon ? `<span class="jk">${str}</span>${colon}` : `<span class="js">${str}</span>`;
      if (bool) return `<span class="jb">${bool}</span>`;
      if (num) return `<span class="jn">${num}</span>`;
      return match;
    },
  );
}

/* ---- multimodal media helpers ---- */

function audioMimeFromFormat(format) {
  const f = String(format ?? "wav").toLowerCase().replace(/^audio\//, "");
  const map = { wav: "audio/wav", mp3: "audio/mpeg", mpeg: "audio/mpeg", ogg: "audio/ogg", flac: "audio/flac", webm: "audio/webm", m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", pcm16: "audio/wav" };
  return map[f] ?? `audio/${f.replace(/[^a-z0-9.+-]/g, "") || "wav"}`;
}

function extractImageDataUri(str) {
  if (typeof str !== "string") return null;
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/\s]+={0,2})$/i.exec(str.trim());
  if (!m) return null;
  return { kind: "image", mime: m[1].toLowerCase(), uri: str.trim(), bytes: base64ByteLength(m[2]) };
}

function extractAudioDataUri(str) {
  if (typeof str !== "string") return null;
  const m = /^data:(audio\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/\s]+={0,2})$/i.exec(str.trim());
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const bytes = base64ByteLength(m[2]);
  return { kind: "audio", mime, uri: str.trim(), bytes, wavMeta: mime === "audio/wav" ? parseWavMeta(m[2], bytes) : null };
}

function parseWavMeta(b64, totalBytes = 0) {
  try {
    const clean = String(b64 ?? "").replace(/\s+/g, "");
    if (clean.length < 60) return null;
    const raw = atob(clean.slice(0, 128));
    if (raw.length < 44) return null;
    if (raw.slice(0, 4) !== "RIFF" || raw.slice(8, 12) !== "WAVE") return null;
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const dv = new DataView(bytes.buffer);
    let offset = 12;
    let channels = null;
    let sampleRate = null;
    let byteRate = null;
    let dataSize = null;
    while (offset + 8 <= bytes.length) {
      const id = raw.slice(offset, offset + 4);
      const size = dv.getUint32(offset + 4, true);
      if (id === "fmt " && offset + 24 <= bytes.length) {
        channels = dv.getUint16(offset + 10, true);
        sampleRate = dv.getUint32(offset + 12, true);
        byteRate = dv.getUint32(offset + 16, true);
      } else if (id === "data") {
        dataSize = size;
        break;
      }
      offset += 8 + size + (size % 2);
    }
    if (!sampleRate || !byteRate) return null;
    const effectiveData = dataSize ?? Math.max(0, totalBytes - 44);
    const dur = effectiveData / byteRate;
    const durText = dur < 10 ? `${dur.toFixed(1)}s` : `${Math.round(dur)}s`;
    const khz = sampleRate >= 1000 ? `${+(sampleRate / 1000).toFixed(1)} kHz` : `${sampleRate} Hz`;
    const ch = channels === 1 ? "mono" : channels === 2 ? "stereo" : channels ? `${channels}ch` : "";
    return [durText, khz, ch].filter(Boolean).join(" · ");
  } catch {
    return null;
  }
}

function extractMedia(val, out = [], depth = 0) {
  if (depth > 8 || !val) return out;
  if (typeof val === "string") {
    const img = extractImageDataUri(val);
    if (img) out.push(img);
    const aud = extractAudioDataUri(val);
    if (aud) out.push(aud);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) extractMedia(item, out, depth + 1);
    return out;
  }
  if (typeof val === "object") {
    if (val.type === "image" && val.source?.type === "base64" && typeof val.source.data === "string") {
      const mime = /^image\/[a-z0-9.+-]+$/i.test(val.source.media_type ?? "") ? val.source.media_type.toLowerCase() : "image/png";
      out.push({ kind: "image", mime, uri: `data:${mime};base64,${val.source.data}`, bytes: base64ByteLength(val.source.data) });
      return out;
    }
    if (val.type === "input_audio" && typeof val.input_audio?.data === "string") {
      const mime = audioMimeFromFormat(val.input_audio.format);
      const bytes = base64ByteLength(val.input_audio.data);
      out.push({ kind: "audio", mime, uri: `data:${mime};base64,${val.input_audio.data}`, bytes, wavMeta: mime === "audio/wav" ? parseWavMeta(val.input_audio.data, bytes) : null });
      return out;
    }
    if (val.audio && typeof val.audio.data === "string") {
      const mime = audioMimeFromFormat(val.audio.format);
      const bytes = base64ByteLength(val.audio.data);
      out.push({ kind: "audio", mime, uri: `data:${mime};base64,${val.audio.data}`, bytes, wavMeta: mime === "audio/wav" ? parseWavMeta(val.audio.data, bytes) : null, transcript: val.audio.transcript });
      return out;
    }
    for (const v of Object.values(val)) extractMedia(v, out, depth + 1);
  }
  return out;
}

/* ---- SSE parsing & frame summary ---- */

export function isSse(headers, body) {
  const ct = String(headers?.["content-type"] ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) return true;
  return /^(?:event:|data:)/m.test(body ?? "");
}

function snippet(text, max = 52) {
  if (typeof text !== "string" || !text) return "";
  const one = text.replace(/\s+/g, " ").trim();
  if (!one) return "";
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function parseSse(body) {
  const frames = [];
  for (const rawBlock of String(body ?? "").split(/\r?\n\r?\n/)) {
    const block = rawBlock.trim();
    if (!block) continue;
    let event = null;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    const data = dataLines.join("\n");
    let parsed = null;
    if (data && data !== "[DONE]") {
      try { parsed = JSON.parse(data); } catch {}
    }
    frames.push({ event, data, parsed });
  }
  return frames;
}

function summarizeSseFrame(f) {
  if (f.data === "[DONE]") return "[DONE]";
  const p = f.parsed;
  if (!p || typeof p !== "object") return snippet(f.data, 72);
  if (p.type === "message_start") return p.message?.model ?? "start";
  if (p.type === "content_block_start") {
    const b = p.content_block ?? {};
    return `${b.type ?? "block"}${b.name ? ` · ${b.name}` : ""}`;
  }
  if (p.type === "content_block_delta") {
    const d = p.delta ?? {};
    if (d.type === "signature_delta" || typeof d.signature === "string") {
      return `signature_delta · ${fmtBytes(String(d.signature ?? "").length)}`;
    }
    const s = snippet(d.text ?? d.thinking ?? d.partial_json ?? "");
    return `${d.type ?? "delta"}${s ? ` · ${s}` : ""}`;
  }
  if (p.type === "content_block_stop") return `index ${p.index ?? ""}`;
  if (p.type === "message_delta") {
    const parts = [];
    if (p.delta?.stop_reason) parts.push(p.delta.stop_reason);
    if (p.usage?.output_tokens != null) parts.push(`${p.usage.output_tokens} out`);
    return parts.join(" · ") || "delta";
  }
  if (p.type === "message_stop") return "end";
  if (p.type === "response.output_text.delta") return snippet(p.delta);
  if (p.type === "response.reasoning_summary_text.delta" || p.type === "response.reasoning_text.delta") return snippet(p.delta);
  if (p.type === "response.output_item.added") return `${p.item?.type ?? "item"}${p.item?.name ? ` · ${p.item.name}` : ""}`;
  if (p.type === "response.function_call_arguments.delta") return snippet(p.delta);
  if (p.type === "response.completed") return p.response?.model ? `${p.response.model} · ${p.response.status ?? "completed"}` : (p.response?.status ?? "completed");
  if (Array.isArray(p.choices)) {
    const c = p.choices[0] ?? {};
    const d = c.delta ?? {};
    if (Array.isArray(d.tool_calls) && d.tool_calls[0]) {
      const tc = d.tool_calls[0];
      return `tool_call · ${tc.function?.name || snippet(tc.function?.arguments) || `#${tc.index ?? 0}`}`;
    }
    if (typeof d.reasoning_content === "string" && d.reasoning_content) return `thinking · ${snippet(d.reasoning_content)}`;
    if (typeof d.content === "string" && d.content) return `text · ${snippet(d.content)}`;
    if (c.finish_reason) return `finish · ${c.finish_reason}`;
    if (d.role) return `role · ${d.role}`;
    return p.model ?? "chunk";
  }
  return p.type ?? p.model ?? snippet(f.data, 64);
}

/* ---- normalized block helpers shared by protocol parsers ---- */

function normalizeStringBlock(str) {
  const img = extractImageDataUri(str);
  if (img) return img;
  const aud = extractAudioDataUri(str);
  if (aud) return aud;
  return { kind: "text", text: str };
}

function normalizeContentParts(content) {
  if (typeof content === "string") return [normalizeStringBlock(content)];
  if (!Array.isArray(content)) return [{ kind: "raw", value: content }];
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") {
      blocks.push(normalizeStringBlock(part));
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      blocks.push(normalizeStringBlock(String(part.text ?? "")));
    } else if (part.type === "thinking") {
      const text = part.thinking ?? part.text ?? "";
      if (text) blocks.push({ kind: "thinking", text });
    } else if (part.type === "tool_use") {
      blocks.push({ kind: "tool_use", id: part.id ?? "", name: part.name ?? "tool", input: part.input });
    } else if (part.type === "tool_result") {
      blocks.push({ kind: "tool_result", id: part.tool_use_id ?? "", content: part.content ?? "", isError: Boolean(part.is_error) });
    } else if (part.type === "image" && part.source?.type === "base64" && typeof part.source.data === "string") {
      const mime = /^image\/[a-z0-9.+-]+$/i.test(part.source.media_type ?? "") ? part.source.media_type.toLowerCase() : "image/png";
      blocks.push({ kind: "image", mime, uri: `data:${mime};base64,${part.source.data}`, bytes: base64ByteLength(part.source.data) });
    } else if ((part.type === "image_url" || part.type === "input_image") && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
      const img = extractImageDataUri(url);
      if (img) blocks.push(img);
      else blocks.push({ kind: "text", text: `image_url: ${String(url ?? "")}`, dim: true });
    } else if (part.type === "input_audio" && typeof part.input_audio?.data === "string") {
      const mime = audioMimeFromFormat(part.input_audio.format);
      const bytes = base64ByteLength(part.input_audio.data);
      blocks.push({ kind: "audio", mime, uri: `data:${mime};base64,${part.input_audio.data}`, bytes, wavMeta: mime === "audio/wav" ? parseWavMeta(part.input_audio.data, bytes) : null });
    } else {
      blocks.push({ kind: "raw", value: part });
    }
  }
  return blocks;
}

function commonMeta(obj) {
  const meta = [];
  if (typeof obj.model === "string") meta.push({ label: "model", value: obj.model });
  if (typeof obj.stream === "boolean") meta.push({ label: "stream", value: String(obj.stream) });
  const maxTok = obj.max_tokens ?? obj.max_completion_tokens ?? obj.max_output_tokens;
  if (typeof maxTok === "number") meta.push({ label: "max_tokens", value: maxTok.toLocaleString() });
  if (typeof obj.temperature === "number") meta.push({ label: "temp", value: String(obj.temperature) });
  if (obj.thinking && typeof obj.thinking === "object") {
    meta.push({ label: "thinking", value: `${obj.thinking.type ?? "on"}${obj.thinking.budget_tokens ? ` · ${obj.thinking.budget_tokens}` : ""}` });
  }
  return meta;
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => {
    const fn = t?.function ?? t;
    return {
      name: fn?.name ?? t?.type ?? "tool",
      description: fn?.description ?? "",
      schema: fn?.parameters ?? fn?.input_schema ?? null,
    };
  });
}

function normalizeSystem(obj) {
  const out = [];
  if (typeof obj.system === "string" && obj.system) out.push(obj.system);
  else if (Array.isArray(obj.system)) out.push(...obj.system.map((s) => (typeof s === "string" ? s : s?.text ?? "")).filter(Boolean));
  if (typeof obj.instructions === "string" && obj.instructions) out.push(obj.instructions);
  return out;
}

function normalizeTurns(list) {
  if (!Array.isArray(list)) return [];
  const turns = [];
  for (const msg of list) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role ?? msg.type ?? "message");
    const blocks = [];
    if (msg.content !== undefined && msg.content !== null && msg.content !== "") blocks.push(...normalizeContentParts(msg.content));
    else if (Array.isArray(msg.parts)) blocks.push(...normalizeContentParts(msg.parts));
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        blocks.push({ kind: "tool_use", id: tc.id ?? "", name: tc.function?.name ?? tc.name ?? "tool", inputJson: typeof tc.function?.arguments === "string" ? tc.function.arguments : undefined, input: typeof tc.function?.arguments === "string" ? undefined : (tc.function?.arguments ?? tc.input) });
      }
    }
    if (msg.audio && typeof msg.audio.data === "string") {
      const mime = audioMimeFromFormat(msg.audio.format);
      const bytes = base64ByteLength(msg.audio.data);
      blocks.push({ kind: "audio", mime, uri: `data:${mime};base64,${msg.audio.data}`, bytes, wavMeta: mime === "audio/wav" ? parseWavMeta(msg.audio.data, bytes) : null, transcript: msg.audio.transcript });
    }
    if (!blocks.length) blocks.push({ kind: "raw", value: msg });
    turns.push({ role, extra: msg.tool_call_id || msg.name || "", blocks });
  }
  return turns;
}

function appendTextBlock(blocks, kind, text) {
  if (!text) return;
  const last = blocks[blocks.length - 1];
  if (last && last.kind === kind) last.text += text;
  else blocks.push({ kind, text });
}

/* ---- extensible protocol parser registry ---- */

const PROTOCOLS = [
  {
    id: "anthropic-messages",
    matchRequest(obj, ctx) {
      if (!Array.isArray(obj.messages)) return false;
      return (
        ctx?.upstream === "anthropic" ||
        String(ctx?.url ?? "").includes("/anthropic/") ||
        typeof obj.system === "string" ||
        Array.isArray(obj.system) ||
        (Array.isArray(obj.tools) && obj.tools.some((t) => t?.input_schema))
      );
    },
    parseRequest(obj) {
      return {
        protocol: "anthropic-messages",
        meta: commonMeta(obj),
        system: normalizeSystem(obj),
        tools: normalizeTools(obj.tools),
        turns: normalizeTurns(obj.messages),
      };
    },
    matchResponse(obj) {
      return obj.type === "message" && Array.isArray(obj.content);
    },
    parseResponse(obj) {
      return {
        protocol: "anthropic-messages",
        model: obj.model ?? null,
        stopReason: obj.stop_reason ?? null,
        blocks: normalizeContentParts(obj.content),
      };
    },
    matchStream(frames) {
      return frames.some((f) => {
        const t = f.parsed?.type;
        return t === "message_start" || t === "content_block_start" || t === "content_block_delta" || t === "message_delta";
      });
    },
    reassembleStream(frames) {
      const blocks = [];
      const indexed = new Map();
      let model = null;
      let stopReason = null;
      for (const f of frames) {
        const p = f.parsed;
        if (!p || typeof p !== "object") continue;
        if (p.type === "message_start") {
          if (p.message?.model) model = p.message.model;
        } else if (p.type === "content_block_start" && p.content_block) {
          const cb = p.content_block;
          let item = null;
          if (cb.type === "thinking") item = { kind: "thinking", text: cb.thinking ?? "" };
          else if (cb.type === "tool_use") item = { kind: "tool_use", id: cb.id ?? "", name: cb.name ?? "tool", inputJson: "", input: cb.input };
          else if (cb.type === "text") item = { kind: "text", text: cb.text ?? "" };
          if (item) {
            blocks.push(item);
            if (p.index !== undefined) indexed.set(p.index, item);
          }
        } else if (p.type === "content_block_delta" && p.delta) {
          const d = p.delta;
          const target = p.index !== undefined ? indexed.get(p.index) : null;
          if (d.type === "thinking_delta" && typeof d.thinking === "string") {
            if (target && target.kind === "thinking") target.text += d.thinking;
            else appendTextBlock(blocks, "thinking", d.thinking);
          } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
            if (target && target.kind === "tool_use") target.inputJson += d.partial_json;
          } else if (d.type === "text_delta" && typeof d.text === "string") {
            if (target && target.kind === "text") target.text += d.text;
            else appendTextBlock(blocks, "text", d.text);
          }
        } else if (p.type === "message_delta") {
          if (p.delta?.stop_reason) stopReason = p.delta.stop_reason;
        }
      }
      return { protocol: "anthropic-messages", model, stopReason, blocks };
    },
  },
  {
    id: "openai-responses",
    matchRequest(obj) {
      return obj.input !== undefined && (Array.isArray(obj.input) || typeof obj.input === "string");
    },
    parseRequest(obj) {
      const turns = typeof obj.input === "string"
        ? [{ role: "input", extra: "", blocks: [normalizeStringBlock(obj.input)] }]
        : normalizeTurns(obj.input);
      return {
        protocol: "openai-responses",
        meta: commonMeta(obj),
        system: normalizeSystem(obj),
        tools: normalizeTools(obj.tools),
        turns,
      };
    },
    matchResponse(obj) {
      return Array.isArray(obj.output);
    },
    parseResponse(obj) {
      const blocks = [];
      for (const item of obj.output) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "function_call") {
          blocks.push({ kind: "tool_use", id: item.call_id ?? item.id ?? "", name: item.name ?? "function", inputJson: typeof item.arguments === "string" ? item.arguments : undefined, input: typeof item.arguments === "string" ? undefined : item.arguments });
        } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
          const text = item.summary.map((s) => s.text ?? "").join("\n");
          if (text) blocks.push({ kind: "thinking", text });
        } else if (item.content) {
          blocks.push(...normalizeContentParts(item.content));
        }
      }
      return { protocol: "openai-responses", model: obj.model ?? null, stopReason: obj.status ?? null, blocks };
    },
    matchStream(frames) {
      return frames.some((f) => typeof f.parsed?.type === "string" && f.parsed.type.startsWith("response."));
    },
    reassembleStream(frames) {
      const blocks = [];
      const tools = new Map();
      let model = null;
      let stopReason = null;
      for (const f of frames) {
        const p = f.parsed;
        if (!p || typeof p !== "object") continue;
        if (p.type === "response.output_text.delta" && typeof p.delta === "string") {
          appendTextBlock(blocks, "text", p.delta);
        } else if ((p.type === "response.reasoning_summary_text.delta" || p.type === "response.reasoning_text.delta") && typeof p.delta === "string") {
          appendTextBlock(blocks, "thinking", p.delta);
        } else if (p.type === "response.output_item.added" && p.item?.type === "function_call") {
          const item = { kind: "tool_use", id: p.item.call_id ?? p.item.id ?? "", name: p.item.name ?? "function", inputJson: p.item.arguments ?? "" };
          blocks.push(item);
          if (p.item.id) tools.set(p.item.id, item);
          if (p.output_index !== undefined) tools.set(p.output_index, item);
        } else if (p.type === "response.function_call_arguments.delta" && typeof p.delta === "string") {
          const target = tools.get(p.item_id) ?? tools.get(p.output_index);
          if (target) target.inputJson += p.delta;
        } else if (p.type === "response.completed") {
          if (p.response?.model) model = p.response.model;
          if (p.response?.status) stopReason = p.response.status;
        } else if (p.type === "response.incomplete") {
          stopReason = p.response?.incomplete_details?.reason ?? "incomplete";
        }
      }
      return { protocol: "openai-responses", model, stopReason, blocks };
    },
  },
  {
    id: "openai-chat",
    matchRequest(obj) {
      return Array.isArray(obj.messages);
    },
    parseRequest(obj) {
      return {
        protocol: "openai-chat",
        meta: commonMeta(obj),
        system: normalizeSystem(obj),
        tools: normalizeTools(obj.tools),
        turns: normalizeTurns(obj.messages),
      };
    },
    matchResponse(obj) {
      return Array.isArray(obj.choices);
    },
    parseResponse(obj) {
      const blocks = [];
      let stopReason = null;
      for (const c of obj.choices) {
        if (c.finish_reason) stopReason = c.finish_reason;
        const m = c.message ?? {};
        if (typeof m.reasoning_content === "string" && m.reasoning_content) blocks.push({ kind: "thinking", text: m.reasoning_content });
        if (m.content !== undefined && m.content !== null && m.content !== "") blocks.push(...normalizeContentParts(m.content));
        if (m.audio && typeof m.audio.data === "string") {
          const mime = audioMimeFromFormat(m.audio.format);
          const bytes = base64ByteLength(m.audio.data);
          blocks.push({ kind: "audio", mime, uri: `data:${mime};base64,${m.audio.data}`, bytes, wavMeta: mime === "audio/wav" ? parseWavMeta(m.audio.data, bytes) : null, transcript: m.audio.transcript });
        }
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            blocks.push({ kind: "tool_use", id: tc.id ?? "", name: tc.function?.name ?? tc.name ?? "tool", inputJson: typeof tc.function?.arguments === "string" ? tc.function.arguments : undefined, input: typeof tc.function?.arguments === "string" ? undefined : (tc.function?.arguments ?? tc.input) });
          }
        }
      }
      return { protocol: "openai-chat", model: obj.model ?? null, stopReason, blocks };
    },
    matchStream(frames) {
      return frames.some((f) => Array.isArray(f.parsed?.choices));
    },
    reassembleStream(frames) {
      const blocks = [];
      const tools = new Map();
      let model = null;
      let stopReason = null;
      for (const f of frames) {
        const p = f.parsed;
        if (!p || !Array.isArray(p.choices)) continue;
        if (p.model) model = p.model;
        const choice = p.choices[0];
        const delta = choice?.delta;
        if (delta) {
          if (typeof delta.reasoning_content === "string") appendTextBlock(blocks, "thinking", delta.reasoning_content);
          else if (typeof delta.reasoning === "string") appendTextBlock(blocks, "thinking", delta.reasoning);
          if (typeof delta.content === "string") appendTextBlock(blocks, "text", delta.content);
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              let item = tools.get(idx);
              if (!item) {
                item = { kind: "tool_use", id: tc.id ?? "", name: "", inputJson: "" };
                tools.set(idx, item);
                blocks.push(item);
              }
              if (tc.id && !item.id) item.id = tc.id;
              if (tc.function?.name) item.name += tc.function.name;
              if (typeof tc.function?.arguments === "string") item.inputJson += tc.function.arguments;
            }
          }
        }
        if (choice?.finish_reason) stopReason = choice.finish_reason;
      }
      return { protocol: "openai-chat", model, stopReason, blocks };
    },
  },
  {
    id: "generic-inference",
    matchRequest(obj) {
      return Array.isArray(obj.contents) || typeof obj.system === "string" || Array.isArray(obj.system) || Array.isArray(obj.tools);
    },
    parseRequest(obj) {
      return {
        protocol: "generic-inference",
        meta: commonMeta(obj),
        system: normalizeSystem(obj),
        tools: normalizeTools(obj.tools),
        turns: normalizeTurns(obj.contents ?? []),
      };
    },
    matchResponse(obj) {
      return extractMedia(obj).length > 0;
    },
    parseResponse(obj) {
      return {
        protocol: "generic-media",
        model: obj.model ?? null,
        stopReason: obj.stop_reason ?? null,
        blocks: [...extractMedia(obj), { kind: "raw", value: obj }],
      };
    },
    matchStream() {
      return false;
    },
    reassembleStream() {
      return { protocol: "generic-sse", model: null, stopReason: null, blocks: [] };
    },
  },
];

function extractCompleteArrayObjects(src, keyName, maxItems = 64) {
  const m = new RegExp(`"${keyName}"\\s*:\\s*\\[`).exec(src);
  if (!m) return [];
  const items = [];
  let inStr = false;
  let escape = false;
  let depth = 0;
  let start = -1;
  for (let i = m.index + m[0].length; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          const parsed = tryParseJson(src.slice(start, i + 1));
          if (parsed && typeof parsed === "object") {
            items.push(parsed);
            if (items.length >= maxItems) break;
          }
          start = -1;
        }
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  return items;
}

function extractStringField(src, keyName) {
  const m = new RegExp(`"${keyName}"\\s*:\\s*"`).exec(src);
  if (!m) return null;
  let escape = false;
  let end = -1;
  for (let i = m.index + m[0].length; i < src.length; i++) {
    const ch = src[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { end = i; break; }
  }
  if (end !== -1) {
    try { return JSON.parse(src.slice(m.index + m[0].length - 1, end + 1)); } catch {}
  }
  // Truncated inside string: decode safe prefix up to last non-escape char.
  let raw = src.slice(m.index + m[0].length, Math.min(src.length, m.index + m[0].length + 4096));
  if (raw.endsWith("\\")) raw = raw.slice(0, -1);
  try { return `${JSON.parse(`"${raw}"`)}… [truncated]`; } catch { return `${raw}… [truncated]`; }
}

/**
 * Best-effort partial JSON extractor for requests truncated at the 64 KiB capture cap.
 * Extracts top-level scalar metadata, system prompt, and every complete tool/message object
 * before the cut point so Exchange/Asked render structured cards instead of a wall of raw JSON.
 */
function parseTruncatedRequest(body, { bytes = 0, truncated = true } = {}) {
  if (typeof body !== "string" || !body.trimStart().startsWith("{")) return null;
  const meta = [];
  const modelMatch = /"model"\s*:\s*"((?:\\.|[^"\\]){1,128})"/.exec(body.slice(0, 4096));
  if (modelMatch) {
    try { meta.push({ label: "model", value: JSON.parse(`"${modelMatch[1]}"`) }); } catch { meta.push({ label: "model", value: modelMatch[1] }); }
  }
  const streamMatch = /"stream"\s*:\s*(true|false)/.exec(body.slice(0, 8192));
  if (streamMatch) meta.push({ label: "stream", value: streamMatch[1] });
  const maxTokMatch = /"max_(?:completion_|output_)?tokens"\s*:\s*(\d+)/.exec(body.slice(0, 8192));
  if (maxTokMatch) meta.push({ label: "max_tokens", value: Number(maxTokMatch[1]).toLocaleString() });
  const tempMatch = /"temperature"\s*:\s*(-?\d+(?:\.\d+)?)/.exec(body.slice(0, 8192));
  if (tempMatch) meta.push({ label: "temp", value: tempMatch[1] });

  const system = [];
  if (/"system"\s*:\s*"/.test(body)) {
    const s = extractStringField(body, "system");
    if (s) system.push(s);
  } else if (/"system"\s*:\s*\[/.test(body)) {
    for (const blk of extractCompleteArrayObjects(body, "system", 16)) {
      if (typeof blk.text === "string" && blk.text) system.push(blk.text);
    }
  }
  if (/"instructions"\s*:\s*"/.test(body)) {
    const s = extractStringField(body, "instructions");
    if (s) system.push(s);
  }

  const tools = normalizeTools(extractCompleteArrayObjects(body, "tools", 64));
  const rawTurns = extractCompleteArrayObjects(body, "messages", 64);
  const turns = normalizeTurns(rawTurns.length ? rawTurns : extractCompleteArrayObjects(body, "input", 64));

  if (!meta.length && !system.length && !tools.length && !turns.length) return null;
  return {
    protocol: "truncated-request",
    meta,
    system,
    tools,
    turns,
    truncated: truncated ? { kept: body.length, total: Math.max(bytes, body.length) } : null,
  };
}

export function parseInferenceRequest(bodyOrObj, ctx = {}) {
  const obj = typeof bodyOrObj === "string" ? tryParseJson(bodyOrObj) : bodyOrObj;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    if (typeof bodyOrObj === "string" && bodyOrObj.trimStart().startsWith("{")) {
      return parseTruncatedRequest(bodyOrObj, { bytes: ctx?.bytes ?? bodyOrObj.length, truncated: Boolean(ctx?.truncated) });
    }
    return null;
  }
  for (const proto of PROTOCOLS) {
    if (proto.matchRequest?.(obj, ctx)) return proto.parseRequest(obj, ctx);
  }
  return null;
}

export function reassembleStream(framesOrBody, ctx = {}) {
  const frames = typeof framesOrBody === "string" ? parseSse(framesOrBody) : (framesOrBody ?? []);
  for (const proto of PROTOCOLS) {
    if (proto.matchStream?.(frames, ctx)) {
      return { ...proto.reassembleStream(frames, ctx), frames };
    }
  }
  return { protocol: "generic-sse", model: null, stopReason: null, blocks: [], frames };
}

export function parseInferenceResponse(bodyOrObj, headers = {}, ctx = {}) {
  if (typeof bodyOrObj === "string" && isSse(headers, bodyOrObj)) {
    return reassembleStream(bodyOrObj, ctx);
  }
  const obj = typeof bodyOrObj === "string" ? tryParseJson(bodyOrObj) : bodyOrObj;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  for (const proto of PROTOCOLS) {
    if (proto.matchResponse?.(obj, ctx)) return proto.parseResponse(obj, ctx);
  }
  return null;
}

export function extractExchange(record) {
  const ctx = { url: record?.url, upstream: record?.upstream, bytes: record?.asked?.bytes, truncated: record?.asked?.truncated };
  const askedBody = record?.asked?.body ?? "";
  const receivedBody = record?.received?.body ?? "";
  const receivedHeaders = record?.received?.headers ?? {};
  const askedObj = tryParseJson(askedBody);
  const sse = Boolean(receivedBody) && isSse(receivedHeaders, receivedBody);
  const receivedObj = !sse ? tryParseJson(receivedBody) : null;
  const request = askedObj
    ? parseInferenceRequest(askedObj, ctx)
    : askedBody
      ? parseTruncatedRequest(askedBody, { bytes: record?.asked?.bytes ?? askedBody.length, truncated: Boolean(record?.asked?.truncated) })
      : null;
  const response = receivedBody ? parseInferenceResponse(sse ? receivedBody : receivedObj, receivedHeaders, ctx) : null;
  const isInference = Boolean(request && response);
  return { isInference, sse, request, response, askedObj, receivedObj };
}

/* ---- pure HTML-string formatters for normalized IR & headers ---- */

const ROUTER_CRED_HEADERS = new Set(["authorization", "x-api-key", "x-goog-api-key", "chatgpt-account-id"]);

function prettyHtml(val) {
  const s = tryPrettyJson(val);
  return s !== null ? highlightJson(s) : escHtml(String(val ?? ""));
}

function renderImageCard(img) {
  return `<figure class="media-card img-card">
    <button type="button" class="img-thumb-btn" data-lightbox-uri="${escHtml(img.uri)}" data-lightbox-mime="${escHtml(img.mime)}" data-lightbox-bytes="${img.bytes}" title="Inspect full resolution">
      <img src="${escHtml(img.uri)}" alt="Inline ${escHtml(img.mime)} image" data-media-img>
    </button>
    <figcaption class="mono small dim">${escHtml(img.mime)} · <span data-img-dims></span>${fmtBytes(img.bytes)}</figcaption>
  </figure>`;
}

function renderAudioCard(aud) {
  const metaParts = [aud.mime, aud.wavMeta, fmtBytes(aud.bytes)].filter(Boolean).join(" · ");
  const transcript = aud.transcript ? `<div class="ins-text dim-text">${escHtml(aud.transcript)}</div>` : "";
  return `<div class="media-card audio-card"><audio controls preload="metadata" src="${escHtml(aud.uri)}"></audio><div class="mono small dim">${escHtml(metaParts)}</div>${transcript}</div>`;
}

function renderBlock(b, { wrapAssistant = false } = {}) {
  if (b.kind === "thinking") {
    return `<details class="ins-block"><summary><span class="ins-badge think">Thinking</span><span class="faint small num">${b.text.length.toLocaleString()} chars</span></summary><div class="ins-text dim-text">${escHtml(b.text)}</div></details>`;
  }
  if (b.kind === "tool_use") {
    const raw = b.inputJson !== undefined ? b.inputJson.trim() : b.input;
    const isIncomplete = typeof raw === "string" && raw.length > 0 && tryPrettyJson(raw) === null;
    const formatted = typeof raw === "string" ? (tryPrettyJson(raw) !== null ? highlightJson(tryPrettyJson(raw)) : escHtml(raw || "{}")) : prettyHtml(raw ?? {});
    return `<div class="ins-block"><div class="ins-head"><span class="ins-badge tool">Tool Call</span><b class="mono">${escHtml(b.name || "tool")}</b>${b.id ? `<span class="faint mono small">${escHtml(b.id)}</span>` : ""}${isIncomplete ? `<span class="chip" data-tone="warn">incomplete</span>` : ""}</div><pre class="ins-json">${formatted}</pre></div>`;
  }
  if (b.kind === "tool_result") {
    const inner = typeof b.content === "string" ? `<div class="ins-text">${escHtml(b.content)}</div>` : `<pre class="ins-json">${prettyHtml(b.content)}</pre>`;
    return `<div class="ins-block"><div class="ins-head"><span class="ins-badge">Tool Result</span>${b.id ? `<span class="faint mono small">${escHtml(b.id)}</span>` : ""}${b.isError ? `<span class="chip" data-tone="danger">error</span>` : ""}</div>${inner}</div>`;
  }
  if (b.kind === "image") return renderImageCard(b);
  if (b.kind === "audio") return renderAudioCard(b);
  if (b.kind === "text") {
    const body = `<div class="ins-text${b.dim ? " dim-text mono small" : ""}">${escHtml(b.text)}</div>`;
    return wrapAssistant ? `<div class="ins-block"><div class="ins-head"><span class="ins-badge ok">Assistant</span></div>${body}</div>` : body;
  }
  return `<pre class="ins-json">${prettyHtml(b.value)}</pre>`;
}

export function renderRequestInsight(ir, { collapseSystem = false, compactHistory = false } = {}) {
  const parts = [];
  const metaChips = ir.meta.map((m) => `<span class="chip">${escHtml(m.label)}: <b class="mono">${escHtml(m.value)}</b></span>`);
  if (ir.truncated) {
    metaChips.unshift(`<span class="chip" data-tone="warn">truncated · ${fmtBytes(ir.truncated.kept)} of ${fmtBytes(ir.truncated.total)}</span>`);
  }
  if (metaChips.length) parts.push(`<div class="ins-meta">${metaChips.join("")}</div>`);
  if (ir.system.length) {
    const sysText = ir.system.join("\n\n");
    const open = !collapseSystem && sysText.length <= 280 ? " open" : "";
    parts.push(`<details class="ins-block"${open}><summary><span class="ins-badge">System</span><span class="faint small num">${sysText.length.toLocaleString()} chars</span></summary><div class="ins-text">${escHtml(sysText)}</div></details>`);
  }
  if (ir.tools.length) {
    const chips = ir.tools.slice(0, 10).map((t) => `<span class="tool-chip">${escHtml(t.name)}</span>`).join("") + (ir.tools.length > 10 ? `<span class="faint small">+${ir.tools.length - 10} more</span>` : "");
    const defs = ir.tools.map((t) => `<div class="tool-def"><div class="row"><b class="mono">${escHtml(t.name)}</b></div>${t.description ? `<div class="dim small">${escHtml(t.description)}</div>` : ""}${t.schema ? `<pre>${prettyHtml(t.schema)}</pre>` : ""}</div>`).join("");
    parts.push(`<details class="ins-block"><summary><span class="ins-badge tool">Tools (${ir.tools.length})</span><span class="tool-chips">${chips}</span></summary><div class="tool-list">${defs}</div></details>`);
  }
  const renderTurn = (turn) => {
    const badgeCls = turn.role === "user" || turn.role === "input" ? "user" : turn.role === "assistant" || turn.role === "model" ? "ok" : turn.role === "tool" ? "tool" : "";
    return `<div class="ins-block"><div class="ins-head"><span class="ins-badge ${badgeCls}">${escHtml(turn.role)}</span>${turn.extra ? `<span class="faint mono small">${escHtml(turn.extra)}</span>` : ""}</div><div class="ins-turn-body">${turn.blocks.map((b) => renderBlock(b)).join("")}</div></div>`;
  };
  const regularTurns = [];
  for (const turn of ir.turns) {
    if (collapseSystem && (turn.role === "system" || turn.role === "developer")) {
      const text = turn.blocks.map((b) => b.text ?? "").filter(Boolean).join("\n");
      parts.push(`<details class="ins-block"><summary><span class="ins-badge">${escHtml(turn.role)}</span><span class="faint small num">${text.length.toLocaleString()} chars</span></summary><div class="ins-text">${escHtml(text)}</div></details>`);
    } else {
      regularTurns.push(turn);
    }
  }
  if (compactHistory && ir.truncated && regularTurns.length > 0) {
    parts.push(`<details class="ins-block"><summary><span class="ins-badge">Recovered history (${regularTurns.length})</span><span class="faint small">first ${fmtBytes(ir.truncated.kept)} of ${fmtBytes(ir.truncated.total)} · latest turns truncated</span></summary><div class="ins-stack">${regularTurns.map(renderTurn).join("")}</div></details>`);
  } else if (compactHistory && regularTurns.length > 2) {
    const earlier = regularTurns.slice(0, -1);
    parts.push(`<details class="ins-block"><summary><span class="ins-badge">Earlier turns (${earlier.length})</span><span class="faint small">expand full thread</span></summary><div class="ins-stack">${earlier.map(renderTurn).join("")}</div></details>`);
    parts.push(renderTurn(regularTurns[regularTurns.length - 1]));
  } else {
    for (const turn of regularTurns) parts.push(renderTurn(turn));
  }
  return `<div class="ins-stack">${parts.join("")}</div>`;
}

export function renderSseFrames(frames, { allOpen = false } = {}) {
  const openAttr = allOpen ? " open" : "";
  return `<div class="sse-frames">${frames.map((f, idx) => {
    const ev = f.event || f.parsed?.type || "";
    const bodyHtml = f.parsed ? prettyHtml(f.parsed) : escHtml(f.data);
    return `<details class="sse-frame"${openAttr}><summary><span class="sse-frame-num num">#${idx + 1}</span>${ev ? `<span class="sse-frame-ev">${escHtml(ev)}</span>` : ""}<span class="sse-frame-sum">${escHtml(summarizeSseFrame(f))}</span></summary><pre class="sse-frame-body">${bodyHtml}</pre></details>`;
  }).join("")}</div>`;
}

export function renderResponseInsight(ir, { allOpen = false } = {}) {
  if (!ir.blocks.length && ir.frames?.length) {
    return `<div class="ins-stack"><p class="faint small">${ir.frames.length} SSE frames (no structured text/tool/thinking deltas detected).</p>${renderSseFrames(ir.frames, { allOpen })}</div>`;
  }
  const parts = ir.blocks.map((b) => renderBlock(b, { wrapAssistant: true }));
  if (ir.stopReason) parts.push(`<div class="ins-meta"><span class="chip">stop: <b class="mono">${escHtml(ir.stopReason)}</b></span></div>`);
  return `<div class="ins-stack">${parts.join("")}</div>`;
}

export function renderHeadersTable(headers, compareAgainst = null, { credential = null } = {}) {
  const entries = Object.entries(headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const stripped = compareAgainst ? Object.entries(compareAgainst).filter(([k]) => !(k in (headers ?? {}))).sort(([a], [b]) => a.localeCompare(b)) : [];
  if (!entries.length && !stripped.length) return `<p class="faint small">No headers captured.</p>`;
  const rows = entries.map(([k, v]) => {
    const redacted = v === "[redacted]";
    const existed = compareAgainst && k in compareAgainst;
    const modified = !redacted && existed && compareAgainst[k] !== v;
    const added = !redacted && compareAgainst && !existed;
    const credReplaced = redacted && compareAgainst && (ROUTER_CRED_HEADERS.has(k) || !existed);
    const badge = modified || added || credReplaced ? ' <span class="hdr-badge router">router</span>' : "";
    const credVal = credReplaced && credential ? `[redacted · ${credential}]` : v;
    const valHtml = modified ? `<span class="hv-old">${escHtml(compareAgainst[k])}</span> <span class="faint">→</span> <span class="hv-new">${escHtml(v)}</span>${badge}` : added ? `<span class="hv-new">${escHtml(v)}</span>${badge}` : `${escHtml(credVal)}${badge}`;
    return `<tr><td class="hk">${escHtml(k)}</td><td class="hv ${redacted ? "redacted" : ""}">${valHtml}</td></tr>`;
  });
  for (const [k, v] of stripped) rows.push(`<tr class="hdr-stripped"><td class="hk">${escHtml(k)}</td><td class="hv"><span class="hv-val">${escHtml(v)}</span><span class="hdr-badge stripped">stripped</span></td></tr>`);
  return `<table class="hdr-table"><tbody>${rows.join("")}</tbody></table>`;
}

/* ---- cURL reconstruction (never leaks credentials) ---- */

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

export function buildCurl(d, { useUpstream = false, origin = "" } = {}) {
  const url = useUpstream && d.sent?.url ? d.sent.url : `${origin}${d.url}`;
  const hdrs = useUpstream && d.sent?.headers ? d.sent.headers : (d.asked?.headers ?? {});
  const keyVar = useUpstream ? "$UPSTREAM_KEY" : "$EGRESS_KEY";
  const parts = ["curl"];
  if (d.method && d.method !== "GET") parts.push(`-X ${d.method}`);
  parts.push(shellQuote(url));
  for (const [k, v] of Object.entries(hdrs)) {
    if (CURL_SKIP_HEADERS.has(k)) continue;
    let val = v;
    if (v === "[redacted]") {
      if (k === "authorization") val = `Bearer ${keyVar}`;
      else if (k === "x-api-key" || k === "x-goog-api-key") val = keyVar;
      else continue;
    }
    parts.push(`-H ${shellQuote(`${k}: ${val}`)}`);
  }
  if (d.asked?.body && d.method !== "GET" && d.method !== "HEAD") {
    parts.push(`--data-raw ${shellQuote(d.asked.body)}`);
  }
  return parts.join(" \\\n  ");
}
