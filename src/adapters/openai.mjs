// language: JavaScript (ESM), file: src/adapters/openai.mjs
// OpenAI-compatible pass-through adapter: forwards the chat/completions call to an upstream baseURL.
// Emits {type:"raw", chunk} per SSE chunk (streaming), or {type:"completion", completion} (non-streaming),
// then {type:"finish", reason, usage}.
import { AdapterError, truncate } from "../util.mjs";

export const id = "openai";
export const label = "OpenAI-compatible upstream";

export function normalizeUsage(u) {
  if (!u || typeof u !== "object") return undefined;
  const prompt = Number(u.prompt_tokens) || 0;
  const completion = Number(u.completion_tokens) || 0;
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number.isFinite(Number(u.total_tokens)) ? Number(u.total_tokens) : prompt + completion,
  };
  if (u.prompt_tokens_details && typeof u.prompt_tokens_details === "object") out.prompt_tokens_details = u.prompt_tokens_details;
  if (u.completion_tokens_details && typeof u.completion_tokens_details === "object") out.completion_tokens_details = u.completion_tokens_details;
  return out;
}

function findEventBoundary(buf) {
  const m = /\r?\n\r?\n/.exec(buf);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length };
}

function extractErrorDetail(text) {
  if (!text) return "";
  try {
    const j = JSON.parse(text);
    if (typeof j?.error?.message === "string") return j.error.message;
    if (typeof j?.error === "string") return j.error;
    if (typeof j?.message === "string") return j.message;
  } catch {}
  return truncate(text, 600);
}

export async function* generate(ctx) {
  const { settings = {}, body, signal, route } = ctx;
  const baseURL = settings.baseURL;
  if (!baseURL) throw new AdapterError("Route is missing settings.baseURL", { status: 500, code: "route_misconfigured" });

  const upstreamModel = settings.model || body.model || route.id;
  const stream = body.stream === true;
  const payload = { ...body, model: upstreamModel, stream };
  const headers = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
  };
  if (settings.apiKey) headers.authorization = `Bearer ${settings.apiKey}`;

  const timeoutMs = settings.timeoutMs || 300000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    response = await fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: combined,
      redirect: "error",
    });
  } catch (err) {
    if (signal?.aborted) return;
    if (timeoutSignal.aborted) {
      throw new AdapterError(`Upstream timed out after ${Math.round(timeoutMs / 1000)}s`, { status: 504, code: "upstream_timeout" });
    }
    const cause = err?.cause?.message || err?.cause?.code || err?.message || String(err);
    throw new AdapterError(`Upstream request failed: ${cause}`, { status: 502, code: "upstream_unreachable" });
  }

  ctx.meta && Object.assign(ctx.meta, { upstreamStatus: response.status, upstreamModel });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const detail = extractErrorDetail(text) || `HTTP ${response.status}`;
    const status = response.status === 429 || (response.status >= 400 && response.status < 500) ? response.status : 502;
    throw new AdapterError(`Upstream error (${response.status}): ${detail}`, { status, code: "upstream_error" });
  }

  if (!stream) {
    let json;
    try {
      json = await response.json();
    } catch {
      throw new AdapterError("Upstream returned a non-JSON response", { status: 502, code: "upstream_bad_response" });
    }
    const choice = json?.choices?.[0];
    yield {
      type: "completion",
      completion: json,
      reason: choice?.finish_reason || "stop",
      usage: normalizeUsage(json?.usage),
    };
    return;
  }

  if (!response.body) throw new AdapterError("Upstream returned an empty stream", { status: 502, code: "upstream_bad_response" });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let finishReason = null;
  let usage = undefined;
  let done = false;

  try {
    while (!done) {
      const { value, done: readDone } = await reader.read();
      if (readDone) break;
      buf += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = findEventBoundary(buf))) {
        const rawEvent = buf.slice(0, boundary.start);
        buf = buf.slice(boundary.end);
        const data = rawEvent
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!data) continue;
        if (data === "[DONE]") {
          done = true;
          break;
        }
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk?.error) {
          const detail = typeof chunk.error === "string" ? chunk.error : chunk.error.message || JSON.stringify(chunk.error);
          throw new AdapterError(`Upstream stream error: ${detail}`, { status: 502, code: "upstream_error" });
        }
        const ch = chunk?.choices?.[0];
        if (ch?.finish_reason) finishReason = ch.finish_reason;
        if (chunk?.usage) usage = normalizeUsage(chunk.usage);
        yield { type: "raw", chunk };
      }
    }
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    if (signal?.aborted) return;
    if (timeoutSignal.aborted) {
      throw new AdapterError(`Upstream timed out after ${Math.round(timeoutMs / 1000)}s`, { status: 504, code: "upstream_timeout" });
    }
    throw new AdapterError(`Upstream stream failed: ${err?.message || err}`, { status: 502, code: "upstream_stream_error" });
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }

  yield { type: "finish", reason: finishReason || "stop", usage };
}
