// language: JavaScript (ESM), file: src/proxy.mjs
// OpenAI-compatible chat/completions pipeline: route resolution, adapter events -> SSE / JSON, logging.
import { randomUUID } from "node:crypto";
import { adapters as defaultAdapters } from "./adapters/index.mjs";
import { HttpError, oneLine, sendError, sendJson, sseWrite, truncate } from "./util.mjs";

export function resolveModel(config, requested) {
  if (typeof requested !== "string" || !requested) return null;
  const enabled = config.routes.filter((r) => r.enabled);
  const byId = enabled.find((r) => r.id === requested);
  if (byId) return { route: byId };
  const byAlias = enabled.find((r) => Array.isArray(r.aliases) && r.aliases.includes(requested));
  if (byAlias) return { route: byAlias };
  const known = config.routes.find((r) => r.id === requested || (Array.isArray(r.aliases) && r.aliases.includes(requested)));
  if (known) return { error: "disabled", route: known };
  return null;
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && (part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") return part.text;
      if (part && part.type === "image_url") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function previewUserPrompt(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user") {
      const text = messageText(m.content).trim();
      if (text) return oneLine(text, 180);
    }
  }
  return "";
}

export async function runChatCompletion({ res, body, config, logbus, adapterRegistry = defaultAdapters }) {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw new HttpError(400, "\"model\" is required", { code: "invalid_request", param: "model" });
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new HttpError(400, "\"messages\" must be a non-empty array", { code: "invalid_messages", param: "messages" });
  }
  const resolved = resolveModel(config, model);
  if (!resolved) {
    throw new HttpError(404, `The model '${model}' does not exist. GET /v1/models lists available models.`, { code: "model_not_found", param: "model" });
  }
  if (resolved.error) {
    throw new HttpError(404, `The model '${model}' is disabled in the gateway config.`, { code: "model_disabled", param: "model" });
  }
  const route = resolved.route;
  const adapter = adapterRegistry[route.adapter];
  if (!adapter) throw new HttpError(500, `No adapter registered for "${route.adapter}"`, { code: "adapter_missing", type: "server_error" });

  const stream = body.stream === true;
  const includeUsage = stream && body.stream_options?.include_usage === true;
  const ac = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on("close", onResClose);

  const promptPreview = previewUserPrompt(body.messages);
  const entry = logbus.start({
    model: route.id,
    requestedModel: model,
    routeId: route.id,
    routeName: route.name,
    adapter: route.adapter,
    stream,
    status: 0,
    ok: false,
    messages: body.messages.length,
    promptPreview,
    promptChars: promptPreview.length,
    responseChars: 0,
    responsePreview: "",
    finishReason: null,
    ttftMs: null,
    usage: null,
    error: null,
    errorCode: null,
  });

  const t0 = Date.now();
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(t0 / 1000);
  const responseModel = route.id;

  let headersStarted = false;
  let sawRawFinish = false;
  let rawHasUsageChunk = false;
  let finishReason = "stop";
  let finishError = null;
  let usage = null;
  let rawCompletion = null;
  let content = "";
  let reasoning = "";
  let ttftMs = null;
  const meta = {};

  const startSse = () => {
    if (headersStarted) return;
    headersStarted = true;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.socket?.setNoDelay?.(true);
    res.flushHeaders?.();
    sseWrite(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model: responseModel,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
  };

  const snapTtft = () => {
    if (ttftMs === null) ttftMs = Date.now() - t0;
  };

  let logged = false;
  const finishLog = (patch) => {
    if (logged) return;
    logged = true;
    res.off("close", onResClose);
    logbus.finish(entry.id, {
      durationMs: Date.now() - t0,
      ttftMs,
      finishReason: finishReason || null,
      usage: usage || null,
      responseChars: content.length,
      responsePreview: oneLine(content, 240),
      error: finishError || null,
      errorCode: null,
      tools: Array.isArray(meta.tools) && meta.tools.length ? meta.tools : undefined,
      cwd: meta.cwd || undefined,
      upstreamStatus: meta.upstreamStatus || undefined,
      upstreamModel: meta.upstreamModel || undefined,
      ...patch,
    });
  };

  try {
    for await (const ev of adapter.generate({
      route,
      settings: route.settings,
      body,
      messages: body.messages,
      stream,
      signal: ac.signal,
      meta,
    })) {
      if (ac.signal.aborted) break;
      if (ev.type === "text") {
        if (!ev.delta) continue;
        snapTtft();
        content += ev.delta;
        if (stream) {
          startSse();
          sseWrite(res, { id, object: "chat.completion.chunk", created, model: responseModel, choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }] });
        }
      } else if (ev.type === "reasoning") {
        if (!ev.delta) continue;
        snapTtft();
        reasoning += ev.delta;
        if (stream) {
          startSse();
          sseWrite(res, { id, object: "chat.completion.chunk", created, model: responseModel, choices: [{ index: 0, delta: { reasoning_content: ev.delta }, finish_reason: null }] });
        }
      } else if (ev.type === "raw") {
        const chunk = { ...ev.chunk, model: responseModel };
        if (!chunk.id) chunk.id = id;
        if (!chunk.created) chunk.created = created;
        if (!chunk.object) chunk.object = "chat.completion.chunk";
        const ch = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
        const d = ch?.delta || {};
        if (typeof d.content === "string" && d.content) {
          content += d.content;
          snapTtft();
        }
        if (typeof d.reasoning_content === "string" && d.reasoning_content) reasoning += d.reasoning_content;
        if (typeof d.reasoning === "string" && d.reasoning) reasoning += d.reasoning;
        if (d.content || d.reasoning_content || d.reasoning || d.tool_calls) snapTtft();
        if (ch?.finish_reason) {
          finishReason = ch.finish_reason;
          sawRawFinish = true;
        }
        if (chunk.usage) {
          usage = chunk.usage;
          if (!chunk.choices || (Array.isArray(chunk.choices) && chunk.choices.length === 0)) rawHasUsageChunk = true;
        }
        if (stream) {
          startSse();
          sseWrite(res, chunk);
        }
      } else if (ev.type === "completion") {
        rawCompletion = ev.completion || null;
        if (ev.reason) finishReason = ev.reason;
        if (ev.usage) usage = ev.usage;
        const msg = rawCompletion?.choices?.[0]?.message;
        if (msg && typeof msg === "object") {
          content =
            typeof msg.content === "string"
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
                : content;
          if (typeof msg.reasoning_content === "string") reasoning = msg.reasoning_content;
          else if (typeof msg.reasoning === "string") reasoning = msg.reasoning;
        }
        snapTtft();
      } else if (ev.type === "finish") {
        if (ev.reason) finishReason = ev.reason;
        if (ev.usage) usage = ev.usage;
        if (ev.error) finishError = String(ev.error);
        if (Array.isArray(ev.tools) && ev.tools.length && !(Array.isArray(meta.tools) && meta.tools.length)) meta.tools = ev.tools;
      }
    }
  } catch (err) {
    if (ac.signal.aborted && res.destroyed) {
      finishLog({ ok: false, status: 499, error: "Client closed the connection before the response finished", errorCode: "client_aborted" });
      return;
    }
    const status = Number(err?.status) || 502;
    const message = err?.message || "Gateway error";
    const code = err?.code || "gateway_error";
    const type = err?.type || "upstream_error";
    if (!headersStarted) {
      if (!res.headersSent) sendError(res, status, message, { type, code });
      else {
        try {
          res.end();
        } catch {}
      }
      finishLog({ ok: false, status, error: message, errorCode: code });
      return;
    }
    if (!res.destroyed && !res.writableEnded) {
      sseWrite(res, { error: { message, type, code, param: null } });
      sseWrite(res, "[DONE]");
      try {
        res.end();
      } catch {}
    }
    finishLog({ ok: false, status, error: message, errorCode: code });
    return;
  }

  if (ac.signal.aborted) {
    finishLog({ ok: false, status: 499, error: "Client closed the connection before the response finished", errorCode: "client_aborted" });
    return;
  }

  if (!stream) {
    let payload;
    if (rawCompletion && typeof rawCompletion === "object") {
      payload = { ...rawCompletion, id, object: "chat.completion", created, model: responseModel };
      const choices = Array.isArray(payload.choices) && payload.choices.length ? payload.choices : [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason || "stop" }];
      payload.choices = choices.map((c, i) => ({
        ...c,
        index: c?.index ?? i,
        message: c?.message && typeof c.message === "object" ? c.message : { role: "assistant", content: "" },
        finish_reason: c?.finish_reason ?? (finishReason || "stop"),
      }));
      if (usage && !payload.usage) payload.usage = usage;
    } else {
      const message = { role: "assistant", content };
      if (reasoning) message.reasoning_content = reasoning;
      payload = {
        id,
        object: "chat.completion",
        created,
        model: responseModel,
        choices: [{ index: 0, message, finish_reason: finishReason || "stop" }],
      };
      if (usage) payload.usage = usage;
    }
    sendJson(res, 200, payload);
    finishLog({
      ok: !finishError,
      status: 200,
      ...(finishError ? { error: finishError, errorCode: "model_error" } : {}),
    });
    return;
  }

  // Streaming: guarantee a well-formed SSE response even when the adapter produced no events.
  startSse();
  if (!sawRawFinish) {
    sseWrite(res, { id, object: "chat.completion.chunk", created, model: responseModel, choices: [{ index: 0, delta: {}, finish_reason: finishReason || "stop" }] });
  }
  if (includeUsage && usage && !rawHasUsageChunk) {
    sseWrite(res, { id, object: "chat.completion.chunk", created, model: responseModel, choices: [], usage });
  }
  sseWrite(res, "[DONE]");
  if (!res.destroyed && !res.writableEnded) {
    try {
      res.end();
    } catch {}
  }
  finishLog({
    ok: !finishError,
    status: 200,
    ...(finishError ? { error: finishError, errorCode: "model_error" } : {}),
  });
}

export async function runRouteTest(route, adapterRegistry = defaultAdapters) {
  const adapter = adapterRegistry[route.adapter];
  const t0 = Date.now();
  if (!adapter) return { ok: false, ms: 0, error: `No adapter registered for "${route.adapter}"` };
  const messages = [{ role: "user", content: "Reply with the single word: pong" }];
  const body = { model: route.id, stream: false, messages };
  const settings = { ...route.settings, timeoutMs: Math.min(route.settings.timeoutMs || 60000, 60000) };
  if (route.adapter === "pi") {
    settings.noTools = true;
    settings.promptMode = "last";
  }
  const ac = new AbortController();
  const meta = {};
  let reply = "";
  let finishReason = null;
  const guard = setTimeout(() => ac.abort(), (settings.timeoutMs || 60000) + 15000);
  guard.unref?.();
  try {
    for await (const ev of adapter.generate({ route, settings, body, messages, stream: false, signal: ac.signal, meta })) {
      if (ev.type === "text") reply += ev.delta;
      else if (ev.type === "completion") {
        const m = ev.completion?.choices?.[0]?.message;
        if (typeof m?.content === "string") reply = m.content;
        finishReason = ev.reason || finishReason;
      } else if (ev.type === "finish") {
        finishReason = ev.reason || finishReason;
      }
    }
    return {
      ok: true,
      ms: Date.now() - t0,
      reply: truncate(reply.trim(), 500),
      finishReason: finishReason || "stop",
      tools: Array.isArray(meta.tools) && meta.tools.length ? meta.tools : undefined,
      cwd: meta.cwd || undefined,
    };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, error: err?.message || String(err), code: err?.code || null };
  } finally {
    clearTimeout(guard);
  }
}
