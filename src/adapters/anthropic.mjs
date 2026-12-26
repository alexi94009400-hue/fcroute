// language: JavaScript (ESM), file: src/adapters/anthropic.mjs
// Anthropic Messages upstream adapter: translates OpenAI /v1/chat/completions requests to
// POST {baseURL}/messages (Freecode Desktop relay or any Anthropic-compatible endpoint), and
// translates Anthropic responses / SSE events back into OpenAI completions and chunks.
// settings.discover === "freecode" resolves baseURL + apiKey from the live Freecode Desktop config.
import { readFreecodeRelay } from "../freecode-relay.mjs";
import { AdapterError, truncate } from "../util.mjs";

export const id = "anthropic";
export const label = "Anthropic Messages upstream";

const ANTHROPIC_VERSION = "2023-06-01";

function parseEndpoint(baseURL) {
  try {
    const url = new URL(baseURL);
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  } catch {}
  return null;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && (part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function imageBlockFromUrl(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("data:")) {
    const m = /^data:([^;,]+);base64,(.*)$/is.exec(raw);
    if (!m) return null;
    return { type: "image", source: { type: "base64", media_type: m[1] || "image/png", data: m[2] || "" } };
  }
  return { type: "image", source: { type: "url", url: raw } };
}

function contentToBlocks(content) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return content == null ? [] : [{ type: "text", text: String(content) }];
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      if (part.text) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const img = imageBlockFromUrl(url);
      if (img) blocks.push(img);
    } else if (part.type === "image" && part.source && typeof part.source === "object") {
      blocks.push({ type: "image", source: part.source });
    }
  }
  return blocks;
}

function parseToolArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return { value: parsed };
  } catch {
    return {};
  }
}

// OpenAI-style messages -> Anthropic { system, messages } with alternating roles enforced by merging.
export function convertMessages(messages) {
  const systemParts = [];
  const out = [];
  const pushBlocks = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role;
    if (role === "system" || role === "developer") {
      const text = contentText(msg.content).trim();
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "tool" || role === "function") {
      const text = contentText(msg.content);
      pushBlocks("user", [{ type: "tool_result", tool_use_id: String(msg.tool_call_id || msg.name || ""), content: text || "(no output)" }]);
      continue;
    }
    if (role === "assistant") {
      const blocks = contentToBlocks(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        let n = 0;
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const fn = tc.function && typeof tc.function === "object" ? tc.function : {};
          blocks.push({
            type: "tool_use",
            id: String(tc.id || `toolu_${n}`),
            name: String(fn.name || tc.name || "tool"),
            input: parseToolArguments(fn.arguments ?? tc.arguments),
          });
          n++;
        }
      }
      pushBlocks("assistant", blocks);
      continue;
    }
    if (role === "user") {
      pushBlocks("user", contentToBlocks(msg.content));
      continue;
    }
    pushBlocks("user", contentToBlocks(msg.content));
  }
  return { system: systemParts.join("\n\n"), messages: out };
}

export function convertTools(tools, toolChoice, parallelToolCalls) {
  if (!Array.isArray(tools) || !tools.length) return {};
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    if (t.type === "function" && t.function?.name) {
      const fn = t.function;
      const item = { name: String(fn.name) };
      if (typeof fn.description === "string" && fn.description) item.description = fn.description;
      item.input_schema = fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} };
      out.push(item);
    } else if (t.name && t.input_schema && typeof t.input_schema === "object") {
      out.push(t);
    }
  }
  if (!out.length) return {};
  if (toolChoice === "none") return {};
  let tc;
  if (toolChoice === "auto") tc = { type: "auto" };
  else if (toolChoice === "required" || toolChoice === "any") tc = { type: "any" };
  else if (toolChoice && typeof toolChoice === "object") {
    if (toolChoice.type === "function" && toolChoice.function?.name) tc = { type: "tool", name: String(toolChoice.function.name) };
    else if (toolChoice.type === "tool" && toolChoice.name) tc = { type: "tool", name: String(toolChoice.name) };
    else if (toolChoice.type === "auto" || toolChoice.type === "any") tc = { type: toolChoice.type };
  }
  if (tc && tc.type === "auto" && parallelToolCalls === false) tc = { ...tc, disable_parallel_tool_use: true };
  return { tools: out, tool_choice: tc };
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function buildAnthropicRequest({ body, settings = {}, route, stream = body?.stream === true }) {
  const { system, messages } = convertMessages(body?.messages);
  const maxTokens = positiveInt(body?.max_completion_tokens) || positiveInt(body?.max_tokens) || positiveInt(settings.maxTokens) || positiveInt(route?.limits?.output) || 8192;
  const payload = {
    model: settings.model || route?.id || body?.model,
    max_tokens: maxTokens,
    messages,
  };
  if (system) payload.system = system;
  if (typeof body?.temperature === "number" && Number.isFinite(body.temperature)) payload.temperature = body.temperature;
  if (typeof body?.top_p === "number" && Number.isFinite(body.top_p)) payload.top_p = body.top_p;
  const stop = typeof body?.stop === "string" ? [body.stop] : Array.isArray(body?.stop) ? body.stop.filter((s) => typeof s === "string" && s) : [];
  if (stop.length) payload.stop_sequences = stop.slice(0, 8);
  const { tools, tool_choice } = convertTools(body?.tools, body?.tool_choice, body?.parallel_tool_calls);
  if (tools) payload.tools = tools;
  if (tool_choice) payload.tool_choice = tool_choice;
  if (stream) payload.stream = true;
  return payload;
}

export function mapStopReason(stopReason, hasToolUse = false) {
  switch (stopReason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    default:
      return hasToolUse ? "tool_calls" : "stop";
  }
}

export function normalizeAnthropicUsage(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
  const prompt = (Number(usage.input_tokens) || 0) + cacheRead + cacheWrite;
  const completion = Number(usage.output_tokens) || 0;
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  if (cacheRead > 0) out.prompt_tokens_details = { cached_tokens: cacheRead };
  return out;
}

export function completionFromAnthropic(json, { id, created, model } = {}) {
  const blocks = Array.isArray(json?.content) ? json.content : [];
  let text = "";
  let reasoning = "";
  const toolCalls = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    else if (block.type === "thinking" && typeof block.thinking === "string") reasoning += block.thinking;
    else if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id || `call_${toolCalls.length}`),
        type: "function",
        function: { name: String(block.name || "tool"), arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const message = { role: "assistant", content: toolCalls.length && !text ? null : text };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning_content = reasoning;
  const finishReason = mapStopReason(json?.stop_reason, toolCalls.length > 0);
  const usage = normalizeAnthropicUsage(json?.usage);
  const completion = {
    id: json?.id || id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (usage) completion.usage = usage;
  return completion;
}

export function createAnthropicStreamState() {
  return {
    usage: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason: null,
    toolBlocks: new Map(),
    nextToolIndex: 0,
    sawToolUse: false,
    ended: false,
  };
}

function mergeStreamUsage(state, usage) {
  if (!usage || typeof usage !== "object") return;
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
  if (input > 0) state.usage.inputTokens = Math.max(state.usage.inputTokens, input);
  if (output > 0) state.usage.outputTokens = Math.max(state.usage.outputTokens, output);
  if (cacheRead > 0) state.usage.cacheRead = Math.max(state.usage.cacheRead, cacheRead);
  if (cacheWrite > 0) state.usage.cacheWrite = Math.max(state.usage.cacheWrite, cacheWrite);
}

function rawChunk(delta) {
  return { type: "raw", chunk: { object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] } };
}

export function streamFinishEvent(state) {
  const usage = normalizeAnthropicUsage({
    input_tokens: state.usage.inputTokens,
    output_tokens: state.usage.outputTokens,
    cache_read_input_tokens: state.usage.cacheRead,
    cache_creation_input_tokens: state.usage.cacheWrite,
  });
  return { type: "finish", reason: mapStopReason(state.stopReason, state.sawToolUse), usage };
}

// One parsed Anthropic SSE data object -> zero or more adapter events ({type:"raw"|"finish"|"error"}).
export function translateAnthropicEvent(state, evt) {
  const out = [];
  if (!evt || typeof evt !== "object") return out;
  const type = evt.type;
  if (type === "message_start") {
    mergeStreamUsage(state, evt.message?.usage);
  } else if (type === "content_block_start") {
    const block = evt.content_block || {};
    const index = Number.isInteger(evt.index) ? evt.index : state.toolBlocks.size;
    if (block.type === "tool_use") {
      const toolIndex = state.nextToolIndex++;
      state.sawToolUse = true;
      const toolId = String(block.id || `call_${toolIndex}`);
      const toolName = String(block.name || "tool");
      state.toolBlocks.set(index, { toolIndex, id: toolId, name: toolName });
      out.push(rawChunk({ tool_calls: [{ index: toolIndex, id: toolId, type: "function", function: { name: toolName, arguments: "" } }] }));
    } else if (block.type === "text" && typeof block.text === "string" && block.text) {
      out.push(rawChunk({ content: block.text }));
    } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      out.push(rawChunk({ reasoning_content: block.thinking }));
    }
  } else if (type === "content_block_delta") {
    const delta = evt.delta || {};
    if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      out.push(rawChunk({ content: delta.text }));
    } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      out.push(rawChunk({ reasoning_content: delta.thinking }));
    } else if (delta.type === "input_json_delta") {
      const tool = state.toolBlocks.get(evt.index);
      if (tool) out.push(rawChunk({ tool_calls: [{ index: tool.toolIndex, function: { arguments: delta.partial_json || "" } }] }));
    }
  } else if (type === "message_delta") {
    if (evt.delta && typeof evt.delta.stop_reason === "string" && evt.delta.stop_reason) state.stopReason = evt.delta.stop_reason;
    mergeStreamUsage(state, evt.usage);
  } else if (type === "message_stop") {
    state.ended = true;
  } else if (type === "error") {
    const detail = evt.error?.message || (typeof evt.error === "string" ? evt.error : JSON.stringify(evt.error || {}));
    out.push({ type: "error", error: new AdapterError(`Upstream stream error: ${detail}`, { status: 502, code: "upstream_error" }) });
  }
  return out;
}

export function extractAnthropicError(text) {
  if (!text) return "";
  try {
    const j = JSON.parse(text);
    if (typeof j?.error?.message === "string") return j.error.message;
    if (typeof j?.error === "string") return j.error;
    if (typeof j?.message === "string") return j.message;
  } catch {}
  return truncate(text, 600);
}

function findEventBoundary(buf) {
  const m = /\r?\n\r?\n/.exec(buf);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length };
}

function rawChunksFromMessage(json) {
  const events = [];
  const blocks = Array.isArray(json?.content) ? json.content : [];
  const toolCalls = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text) events.push(rawChunk({ content: block.text }));
    else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) events.push(rawChunk({ reasoning_content: block.thinking }));
    else if (block.type === "tool_use") toolCalls.push(block);
  }
  toolCalls.forEach((block, toolIndex) => {
    const toolId = String(block.id || `call_${toolIndex}`);
    const toolName = String(block.name || "tool");
    events.push(rawChunk({ tool_calls: [{ index: toolIndex, id: toolId, type: "function", function: { name: toolName, arguments: "" } }] }));
    events.push(rawChunk({ tool_calls: [{ index: toolIndex, function: { arguments: JSON.stringify(block.input ?? {}) } }] }));
  });
  return events;
}

export async function* generate(ctx) {
  const { settings = {}, body, signal, route } = ctx;
  let baseURL = settings.baseURL;
  let apiKey = settings.apiKey;
  if (settings.discover === "freecode") {
    const relay = readFreecodeRelay({ configPath: settings.relayConfigPath ? String(settings.relayConfigPath) : undefined });
    if (!relay.found) throw new AdapterError(relay.error || "Freecode Desktop relay is not available", { status: 503, code: "freecode_relay_unavailable" });
    baseURL = relay.baseURL;
    apiKey = relay.apiKey;
  }
  if (!baseURL) throw new AdapterError('Route is missing settings.baseURL (or set settings.discover to "freecode")', { status: 500, code: "route_misconfigured" });
  if (!parseEndpoint(baseURL)) throw new AdapterError(`Invalid upstream baseURL: ${baseURL}`, { status: 500, code: "route_misconfigured" });

  const stream = body.stream === true;
  const payload = buildAnthropicRequest({ body, settings, route, stream });
  const headers = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
  };
  if (apiKey) headers["x-api-key"] = apiKey;

  const timeoutMs = settings.timeoutMs || 300000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    // Accept a baseURL pasted with the endpoint already attached (`.../v1/messages`).
    const endpoint = `${baseURL.replace(/\/+$/, "").replace(/\/messages$/i, "")}/messages`;
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: combined,
      redirect: "error",
    });
  } catch (err) {
    if (signal?.aborted) return;
    if (timeoutSignal.aborted) throw new AdapterError(`Upstream timed out after ${Math.round(timeoutMs / 1000)}s`, { status: 504, code: "upstream_timeout" });
    const cause = err?.cause?.message || err?.cause?.code || err?.message || String(err);
    throw new AdapterError(`Upstream request failed: ${cause}`, { status: 502, code: "upstream_unreachable" });
  }

  ctx.meta && Object.assign(ctx.meta, { upstreamStatus: response.status, upstreamModel: payload.model });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const detail = extractAnthropicError(text) || `HTTP ${response.status}`;
    const status = response.status === 429 || (response.status >= 400 && response.status < 500) ? response.status : 502;
    throw new AdapterError(`Upstream error (${response.status}): ${detail}`, { status, code: "upstream_error" });
  }

  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  if (!stream) {
    let json;
    try {
      json = await response.json();
    } catch {
      throw new AdapterError("Upstream returned a non-JSON response", { status: 502, code: "upstream_bad_response" });
    }
    if (json?.type === "error" || json?.error) {
      throw new AdapterError(`Upstream error: ${extractAnthropicError(JSON.stringify(json)) || "unknown error"}`, { status: 502, code: "upstream_error" });
    }
    const completion = completionFromAnthropic(json, { created: Math.floor(Date.now() / 1000), model: route.id });
    yield { type: "completion", completion, reason: completion.choices[0].finish_reason, usage: completion.usage };
    return;
  }

  if (!contentType.includes("text/event-stream")) {
    // Relay ignored stream:true and returned a single JSON message (or an error object).
    let json;
    try {
      json = await response.json();
    } catch {
      throw new AdapterError("Upstream returned a non-SSE stream response", { status: 502, code: "upstream_bad_response" });
    }
    if (json?.type === "error" || json?.error) {
      throw new AdapterError(`Upstream error: ${extractAnthropicError(JSON.stringify(json)) || "unknown error"}`, { status: 502, code: "upstream_error" });
    }
    for (const ev of rawChunksFromMessage(json)) yield ev;
    const hasTools = Array.isArray(json?.content) && json.content.some((b) => b && b.type === "tool_use");
    yield { type: "finish", reason: mapStopReason(json?.stop_reason, hasTools), usage: normalizeAnthropicUsage(json?.usage) };
    return;
  }
  if (!response.body) throw new AdapterError("Upstream returned an empty stream", { status: 502, code: "upstream_bad_response" });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = createAnthropicStreamState();
  let buf = "";
  let streamError = null;

  try {
    while (!state.ended && !streamError) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let boundary;
      while (!state.ended && !streamError && (boundary = findEventBoundary(buf))) {
        const rawEvent = buf.slice(0, boundary.start);
        buf = buf.slice(boundary.end);
        const data = rawEvent
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!data || data === "[DONE]") continue;
        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue;
        }
        for (const ev of translateAnthropicEvent(state, evt)) {
          if (ev.type === "error") {
            streamError = ev.error;
            break;
          }
          yield ev;
        }
      }
    }
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    if (signal?.aborted) return;
    if (timeoutSignal.aborted) throw new AdapterError(`Upstream timed out after ${Math.round(timeoutMs / 1000)}s`, { status: 504, code: "upstream_timeout" });
    throw new AdapterError(`Upstream stream failed: ${err?.message || err}`, { status: 502, code: "upstream_stream_error" });
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }

  if (streamError) throw streamError;
  yield streamFinishEvent(state);
}
