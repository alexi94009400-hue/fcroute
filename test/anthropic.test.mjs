// language: JavaScript (ESM), file: test/anthropic.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  buildAnthropicRequest,
  completionFromAnthropic,
  convertMessages,
  convertTools,
  createAnthropicStreamState,
  extractAnthropicError,
  generate,
  mapStopReason,
  normalizeAnthropicUsage,
  streamFinishEvent,
  translateAnthropicEvent,
} from "../src/adapters/anthropic.mjs";
import { ConfigStore, defaultConfig, normalizeRoute } from "../src/config.mjs";
import { clearRelayCache } from "../src/freecode-relay.mjs";
import { LogBus } from "../src/logbus.mjs";
import { createGatewayServer } from "../src/server.mjs";
import { AdapterError } from "../src/util.mjs";

const API_KEY = "test-key-123";
const sampleTools = [{ type: "function", function: { name: "t", parameters: { type: "object" } } }];

/* ------------------------------ unit tests ------------------------------ */

test("convertMessages merges system/developer text and preserves order", () => {
  const { system, messages } = convertMessages([
    { role: "system", content: "  You are helpful.  " },
    { role: "developer", content: [{ type: "text", text: "Extra rules." }] },
    { role: "system", content: "   " },
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi there" },
    { role: "user", content: [{ type: "text", text: "Look at this" }, { type: "text", text: "Please" }] },
  ]);
  assert.equal(system, "You are helpful.\n\nExtra rules.");
  assert.deepEqual(messages, [
    { role: "user", content: [{ type: "text", text: "Hello" }] },
    { role: "assistant", content: [{ type: "text", text: "Hi there" }] },
    { role: "user", content: [{ type: "text", text: "Look at this" }, { type: "text", text: "Please" }] },
  ]);
  assert.equal(convertMessages([{ role: "user", content: "only user" }]).system, "");
});

test("convertMessages maps images, tool calls and tool results", () => {
  const b64 = "data:image/png;base64,AAAA";
  const { messages } = convertMessages([
    { role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: b64 } }, { type: "image_url", image_url: "https://example.invalid/cat.jpg" }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } },
        { id: "call_2", type: "function", function: { name: "list", arguments: { dir: "." } } },
        { id: "call_3", type: "function", function: { name: "broken", arguments: "{nope" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "file text" },
    { role: "tool", tool_call_id: "call_2", content: "" },
    { role: "assistant", content: "done" },
  ]);

  assert.equal(messages[0].role, "user");
  assert.deepEqual(messages[0].content, [
    { type: "text", text: "what is this" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    { type: "image", source: { type: "url", url: "https://example.invalid/cat.jpg" } },
  ]);
  assert.equal(messages[1].role, "assistant");
  assert.deepEqual(messages[1].content, [
    { type: "tool_use", id: "call_1", name: "read", input: { path: "a.txt" } },
    { type: "tool_use", id: "call_2", name: "list", input: { dir: "." } },
    { type: "tool_use", id: "call_3", name: "broken", input: {} },
  ]);
  // Both tool results land in one user turn (alternation preserved), empty output gets a placeholder.
  assert.equal(messages[2].role, "user");
  assert.deepEqual(messages[2].content, [
    { type: "tool_result", tool_use_id: "call_1", content: "file text" },
    { type: "tool_result", tool_use_id: "call_2", content: "(no output)" },
  ]);
  assert.deepEqual(messages[3], { role: "assistant", content: [{ type: "text", text: "done" }] });

  // Consecutive user messages merge into a single turn.
  const merged = convertMessages([
    { role: "user", content: "one" },
    { role: "user", content: "two" },
  ]);
  assert.equal(merged.messages.length, 1);
  assert.deepEqual(merged.messages[0].content, [{ type: "text", text: "one" }, { type: "text", text: "two" }]);

  // Malformed inputs do not throw.
  assert.deepEqual(convertMessages(null), { system: "", messages: [] });
  assert.deepEqual(convertMessages([null, 5, { role: "user" }]), { system: "", messages: [] });
});

test("convertTools maps OpenAI functions, choices and parallel_tool_calls", () => {
  const tools = [
    { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    { type: "function", function: { name: "noargs" } },
    { type: "function", function: { description: "nameless ignored" } },
    { name: "raw_tool", description: "Already Anthropic shaped", input_schema: { type: "object" } },
  ];
  assert.deepEqual(convertTools(tools), {
    tools: [
      { name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "noargs", input_schema: { type: "object", properties: {} } },
      { name: "raw_tool", description: "Already Anthropic shaped", input_schema: { type: "object" } },
    ],
    tool_choice: undefined,
  });

  assert.equal(convertTools(tools, "auto").tool_choice.type, "auto");
  assert.equal(convertTools(tools, "required").tool_choice.type, "any");
  assert.deepEqual(convertTools(tools, { type: "function", function: { name: "read" } }).tool_choice, { type: "tool", name: "read" });
  assert.deepEqual(convertTools(tools, { type: "tool", name: "read" }).tool_choice, { type: "tool", name: "read" });
  assert.deepEqual(convertTools(tools, "auto", false).tool_choice, { type: "auto", disable_parallel_tool_use: true });
  assert.deepEqual(convertTools(tools, "none"), {});
  assert.deepEqual(convertTools([], "auto"), {});
  assert.deepEqual(convertTools(null), {});
  assert.deepEqual(convertTools([{ type: "function", function: {} }]), {});
});

test("buildAnthropicRequest resolves model, max_tokens, sampling and stream flag", () => {
  const route = { id: "free", limits: { output: 4096 } };
  const body = {
    model: "free",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ],
    temperature: 0.2,
    top_p: 0.9,
    stop: ["END", "", 7],
  };

  // Fallback chain: no request token limits -> route output limit. Model falls back to route id.
  const base = buildAnthropicRequest({ body, settings: {}, route });
  assert.equal(base.model, "free");
  assert.equal(base.max_tokens, 4096);
  assert.equal(base.system, "sys");
  assert.equal(base.temperature, 0.2);
  assert.equal(base.top_p, 0.9);
  assert.deepEqual(base.stop_sequences, ["END"]);
  assert.equal("stream" in base, false);
  assert.equal("tools" in base, false);

  // Precedence: max_completion_tokens > max_tokens > settings.maxTokens > route limit.
  assert.equal(buildAnthropicRequest({ body: { ...body, max_tokens: 100, max_completion_tokens: 50 }, settings: { maxTokens: 300 }, route }).max_tokens, 50);
  assert.equal(buildAnthropicRequest({ body: { ...body, max_tokens: 100 }, settings: { maxTokens: 300 }, route }).max_tokens, 100);
  assert.equal(buildAnthropicRequest({ body, settings: { maxTokens: 300 }, route }).max_tokens, 300);
  assert.equal(buildAnthropicRequest({ body, settings: { maxTokens: 0 }, route: { id: "x" } }).max_tokens, 8192);

  // Model precedence: settings.model > route.id > body.model.
  assert.equal(buildAnthropicRequest({ body: { ...body, model: "client-model" }, settings: { model: "muse-ember" }, route }).model, "muse-ember");
  assert.equal(buildAnthropicRequest({ body: { ...body, model: "client-model" }, settings: {}, route: { id: "r" } }).model, "r");
  assert.equal(buildAnthropicRequest({ body: { ...body, model: "client-model" }, settings: {}, route: undefined }).model, "client-model");

  // Explicit stream arg wins; tools pass through.
  const streamed = buildAnthropicRequest({
    body: { ...body, stream: false, tools: sampleTools, tool_choice: "auto" },
    settings: {},
    route,
    stream: true,
  });
  assert.equal(streamed.stream, true);
  assert.equal(streamed.tools.length, 1);
  assert.deepEqual(streamed.tool_choice, { type: "auto" });
  assert.equal(buildAnthropicRequest({ body: { ...body, stream: true }, settings: {}, route }).stream, true);
});

test("mapStopReason and normalizeAnthropicUsage", () => {
  assert.equal(mapStopReason("tool_use"), "tool_calls");
  assert.equal(mapStopReason("max_tokens"), "length");
  assert.equal(mapStopReason("refusal"), "content_filter");
  assert.equal(mapStopReason("end_turn"), "stop");
  assert.equal(mapStopReason("stop_sequence"), "stop");
  assert.equal(mapStopReason("pause_turn"), "stop");
  assert.equal(mapStopReason(null, true), "tool_calls");
  assert.equal(mapStopReason("mystery"), "stop");

  assert.equal(normalizeAnthropicUsage(null), undefined);
  assert.deepEqual(normalizeAnthropicUsage({ input_tokens: 10, output_tokens: 4 }), {
    prompt_tokens: 10,
    completion_tokens: 4,
    total_tokens: 14,
  });
  assert.deepEqual(normalizeAnthropicUsage({ input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 }), {
    prompt_tokens: 152,
    completion_tokens: 1,
    total_tokens: 153,
    prompt_tokens_details: { cached_tokens: 100 },
  });
});

test("completionFromAnthropic translates text, thinking and tool_use", () => {
  const withTools = completionFromAnthropic(
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm " },
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.txt" } },
        { type: "redacted_thinking", data: "fc_ds1:opaque" },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 20, output_tokens: 8 },
    },
    { id: "fallback", created: 123, model: "free" },
  );
  assert.equal(withTools.id, "msg_1");
  assert.equal(withTools.object, "chat.completion");
  assert.equal(withTools.created, 123);
  assert.equal(withTools.model, "free");
  assert.equal(withTools.choices[0].finish_reason, "tool_calls");
  const msg = withTools.choices[0].message;
  assert.equal(msg.content, "Let me check.");
  assert.equal(msg.reasoning_content, "hmm ");
  assert.deepEqual(msg.tool_calls, [
    { id: "toolu_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } },
  ]);
  assert.deepEqual(withTools.usage, { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 });

  const textOnly = completionFromAnthropic(
    { type: "message", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    { id: "fallback", created: 5, model: "m" },
  );
  assert.equal(textOnly.choices[0].message.content, "hello");
  assert.equal(textOnly.choices[0].finish_reason, "stop");
  assert.equal("tool_calls" in textOnly.choices[0].message, false);
  assert.equal(textOnly.id, "fallback");

  // Tool-only reply: content must be null for OpenAI clients.
  const toolOnly = completionFromAnthropic({ content: [{ type: "tool_use", id: "t1", name: "x", input: {} }], stop_reason: "tool_use" });
  assert.equal(toolOnly.choices[0].message.content, null);
  assert.equal(toolOnly.choices[0].message.tool_calls[0].function.arguments, "{}");
});

function collectEvents(state, events) {
  const out = [];
  for (const evt of events) out.push(...translateAnthropicEvent(state, evt));
  return out;
}

test("SSE translator maps text, thinking, tool json deltas and usage", () => {
  const state = createAnthropicStreamState();
  const events = collectEvents(state, [
    { type: "message_start", message: { id: "msg_2", usage: { input_tokens: 30, output_tokens: 1, cache_read_input_tokens: 12 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan " } },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_9", name: "read" } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } },
    { type: "content_block_delta", index: 2, delta: { type: "redacted_thinking", data: "fc_ds1:opaque" } },
    { type: "content_block_delta", index: 99, delta: { type: "input_json_delta", partial_json: "dropped" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 17 } },
    { type: "message_stop" },
  ]);

  assert.deepEqual(events.map((e) => e.chunk?.choices?.[0]?.delta), [
    { reasoning_content: "plan " },
    { content: "Hel" },
    { content: "lo" },
    { tool_calls: [{ index: 0, id: "toolu_9", type: "function", function: { name: "read", arguments: "" } }] },
    { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
  ]);
  assert.equal(state.ended, true);
  assert.equal(state.sawToolUse, true);
  assert.equal(state.stopReason, "tool_use");

  const finish = streamFinishEvent(state);
  assert.equal(finish.type, "finish");
  assert.equal(finish.reason, "tool_calls");
  // input_tokens from message_start, output_tokens from message_delta (max wins), cache included in prompt.
  assert.deepEqual(finish.usage, {
    prompt_tokens: 42,
    completion_tokens: 17,
    total_tokens: 59,
    prompt_tokens_details: { cached_tokens: 12 },
  });
});

test("SSE translator handles initial block content, multiple tools, error events and ignores junk", () => {
  const state = createAnthropicStreamState();
  const started = collectEvents(state, [
    null,
    { type: "ping" },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "prefill" } },
    { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "instant" } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t_a", name: "one" } },
    { type: "content_block_start", index: 3, content_block: { type: "tool_use", name: "two" } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"x":1}' } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
  ]);
  assert.deepEqual(started.map((e) => e.chunk.choices[0].delta), [
    { content: "prefill" },
    { reasoning_content: "instant" },
    { tool_calls: [{ index: 0, id: "t_a", type: "function", function: { name: "one", arguments: "" } }] },
    { tool_calls: [{ index: 1, id: "call_1", type: "function", function: { name: "two", arguments: "" } }] },
    { tool_calls: [{ index: 0, function: { arguments: "{}" } }] },
    { tool_calls: [{ index: 1, function: { arguments: '{"x":1}' } }] },
  ]);
  // Explicit end_turn wins over the tool heuristic.
  assert.equal(streamFinishEvent(state).reason, "stop");

  // Without an explicit stop reason, a seen tool_use decides the finish reason.
  const noStop = createAnthropicStreamState();
  collectEvents(noStop, [{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "x" } }]);
  assert.equal(streamFinishEvent(noStop).reason, "tool_calls");

  const errState = createAnthropicStreamState();
  const errors = collectEvents(errState, [{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].type, "error");
  assert.ok(errors[0].error instanceof AdapterError);
  assert.equal(errors[0].error.status, 502);
  assert.match(errors[0].error.message, /Overloaded/);

  const stringErr = collectEvents(createAnthropicStreamState(), [{ type: "error", error: "plain text" }]);
  assert.match(stringErr[0].error.message, /plain text/);
});

test("extractAnthropicError unwraps Anthropic and generic error shapes", () => {
  assert.equal(extractAnthropicError(""), "");
  assert.equal(extractAnthropicError(JSON.stringify({ type: "error", error: { type: "forbidden", message: "unsupported model route" } })), "unsupported model route");
  assert.equal(extractAnthropicError(JSON.stringify({ error: "simple string" })), "simple string");
  assert.equal(extractAnthropicError(JSON.stringify({ message: "top level" })), "top level");
  assert.equal(extractAnthropicError("plain body text"), "plain body text");
  assert.ok(extractAnthropicError("x".repeat(2000)).length <= 601);
});

/* ------------------------ integration: fake upstream ------------------------ */

async function startFakeAnthropic({ apiKey = "relay-key-1", mode = "ok" } = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });

    if (req.method !== "POST" || req.url !== "/v1/messages") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not found" } }));
      return;
    }
    if (req.headers["x-api-key"] !== apiKey || req.headers["anthropic-version"] !== "2023-06-01") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad relay key" } }));
      return;
    }

    const lastUser = JSON.stringify(body.messages?.at(-1) ?? {});
    const wantsTool = Array.isArray(body.tools) && lastUser.includes("use a tool");
    const firstBlock = body.messages?.at(-1)?.content?.[0] ?? {};
    const lastText = typeof firstBlock.text === "string" ? firstBlock.text : typeof firstBlock.content === "string" ? firstBlock.content : "";

    if (lastText === "forbidden") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "permission_error", message: "unsupported_model_route: bad model" } }));
      return;
    }
    if (lastText === "json-stream-ignore") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_json", type: "message", content: [{ type: "text", text: "fell back to json" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } }));
      return;
    }
    if (lastText === "stream-error") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 2 } } }) + "\n\n");
      res.write("event: content_block_delta\ndata: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }) + "\n\n");
      res.write("event: error\ndata: " + JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "boom mid-stream" } }) + "\n\n");
      res.end();
      return;
    }

    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const send = (type, obj) => res.write(`event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`);
      send("message_start", { type: "message_start", message: { id: "msg_stream", role: "assistant", content: [], usage: { input_tokens: 11, output_tokens: 0 } } });
      if (wantsTool) {
        send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_stream", name: String(body.tools[0].name) } });
        send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } });
        send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ' "hello.txt"}' } });
        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } });
      } else {
        send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } });
        send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } });
        // Split one event across two writes to exercise the buffering path.
        const tail = "event: content_block_delta\ndata: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } }) + "\n\n";
        res.write(tail.slice(0, 25));
        res.write(tail.slice(25));
        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
      }
      send("message_stop", { type: "message_stop" });
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    if (wantsTool) {
      res.end(
        JSON.stringify({
          id: "msg_tool",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "toolu_1", name: String(body.tools[0].name), input: { path: "hello.txt" } }],
          stop_reason: "tool_use",
          usage: { input_tokens: 15, output_tokens: 6 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        id: "msg_ok",
        type: "message",
        role: "assistant",
        model: "free",
        content: [
          { type: "redacted_thinking", data: "fc_ds1:opaque" },
          { type: "text", text: `echo:${lastText || JSON.stringify(body.messages?.at(-1)?.content)}` },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 24, output_tokens: 7, cache_read_input_tokens: 6 },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    baseURL: `http://127.0.0.1:${port}/v1`,
    calls,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startGateway({ routes, env }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-an-gw-"));
  const file = path.join(dir, "config.json");
  const base = defaultConfig();
  const cfg = {
    version: 1,
    server: { host: "127.0.0.1", port: 8787, apiKey: API_KEY },
    routes: routes.map((r) => normalizeRoute({ createdAt: base.routes[0].createdAt, ...r })),
  };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  const store = new ConfigStore(file);
  store.load();
  const logbus = new LogBus({ dataDir: path.join(dir, "data") });
  const runtime = { host: "127.0.0.1", port: 0 };
  // config.mjs imports no env for relay paths; relayConfigPath is passed explicitly on the route.
  const server = createGatewayServer({ store, logbus, runtime, startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  runtime.port = server.address().port;
  const url = `http://127.0.0.1:${runtime.port}`;
  return {
    url,
    store,
    logbus,
    auth: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function parseSse(text) {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

const anthropicRoute = (over = {}) => ({
  id: "free",
  name: "DeepSeek 4.1 Flash 12-14",
  adapter: "anthropic",
  enabled: true,
  settings: { model: "free", maxTokens: 0, timeoutMs: 5000 },
  ...over,
});

test("gateway e2e: non-stream completion translated, model rewritten, usage mapped", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "manual-key" });
  const gw = await startGateway({
    routes: [anthropicRoute({ settings: { discover: "", baseURL: upstream.baseURL, apiKey: "manual-key", model: "free", timeoutMs: 5000 } })],
  });
  try {
    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({
        model: "free",
        stream: false,
        max_tokens: 123,
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "ping" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, "chat.completion");
    assert.equal(json.model, "free");
    assert.equal(json.choices[0].message.role, "assistant");
    assert.equal(json.choices[0].message.content, "echo:ping");
    assert.equal(json.choices[0].finish_reason, "stop");
    assert.equal("reasoning_content" in json.choices[0].message, false, "redacted_thinking must not leak");
    assert.deepEqual(json.usage, { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37, prompt_tokens_details: { cached_tokens: 6 } });

    assert.equal(upstream.calls.length, 1);
    const call = upstream.calls[0];
    assert.equal(call.url, "/v1/messages");
    assert.equal(call.headers["x-api-key"], "manual-key");
    assert.equal(call.headers["anthropic-version"], "2023-06-01");
    assert.equal(call.body.model, "free");
    assert.equal(call.body.max_tokens, 123);
    assert.equal(call.body.system, "be brief");
    assert.equal(call.body.stream, undefined);
    assert.deepEqual(call.body.messages, [{ role: "user", content: [{ type: "text", text: "ping" }] }]);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test("adapter strips a trailing /messages from baseURL before composing the endpoint", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "k" });
  try {
    // Bypass normalizeRoute on purpose: proves the adapter itself tolerates a pasted full endpoint.
    const route = {
      id: "free",
      adapter: "anthropic",
      enabled: true,
      limits: { output: 1024 },
      settings: { discover: "", baseURL: `${upstream.baseURL}/messages`, apiKey: "k", model: "free", maxTokens: 0, timeoutMs: 5000 },
    };
    const events = [];
    for await (const ev of generate({ route, settings: route.settings, body: { model: "free", messages: [{ role: "user", content: "ping" }] }, stream: false })) {
      events.push(ev);
    }
    const completion = events.find((e) => e.type === "completion");
    assert.equal(completion.completion.choices[0].message.content, "echo:ping");
    assert.equal(upstream.calls.length, 1);
    assert.equal(upstream.calls[0].url, "/v1/messages", "must not double the /messages suffix");
    assert.equal(upstream.calls[0].headers["x-api-key"], "k");
  } finally {
    await upstream.close();
  }
});

test("gateway e2e: non-stream tool_use round trip", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "k" });
  const gw = await startGateway({
    routes: [anthropicRoute({ settings: { discover: "", baseURL: upstream.baseURL, apiKey: "k", model: "free", timeoutMs: 5000 } })],
  });
  try {
    const tools = [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
    const first = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ model: "free", tools, messages: [{ role: "user", content: "please use a tool" }] }),
    });
    const j1 = await first.json();
    assert.equal(j1.choices[0].finish_reason, "tool_calls");
    assert.equal(j1.choices[0].message.content, "Checking.");
    assert.equal(j1.choices[0].message.tool_calls[0].id, "toolu_1");
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, "read");
    assert.deepEqual(JSON.parse(j1.choices[0].message.tool_calls[0].function.arguments), { path: "hello.txt" });

    // Send the tool result back the way OpenAI clients do.
    const second = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({
        model: "free",
        tools,
        messages: [
          { role: "user", content: "please use a tool" },
          { role: "assistant", content: null, tool_calls: j1.choices[0].message.tool_calls },
          { role: "tool", tool_call_id: "toolu_1", content: "hello world" },
        ],
      }),
    });
    const j2 = await second.json();
    assert.equal(j2.choices[0].message.content, "echo:hello world");
    const sent = upstream.calls.at(-1).body;
    assert.equal(sent.tools[0].name, "read");
    assert.equal(sent.tools[0].input_schema.type, "object");
    assert.deepEqual(sent.messages[1], {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "hello.txt" } }],
    });
    assert.deepEqual(sent.messages[2], {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hello world" }],
    });
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test("gateway e2e: SSE text stream with usage chunk and model rewrite", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "k" });
  const gw = await startGateway({
    routes: [anthropicRoute({ id: "muse-ember", settings: { discover: "", baseURL: upstream.baseURL, apiKey: "k", model: "muse-ember", timeoutMs: 5000 } })],
  });
  try {
    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({
        model: "muse-ember",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const raw = await res.text();
    const events = parseSse(raw);
    assert.equal(events.at(-1), "[DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    assert.ok(chunks.every((c) => c.model === "muse-ember"), "every chunk carries the route id");
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    assert.equal(text, "Hello!");
    const finish = chunks.find((c) => c.choices?.[0]?.finish_reason);
    assert.equal(finish.choices[0].finish_reason, "stop");
    const usageChunk = chunks.find((c) => Array.isArray(c.choices) && c.choices.length === 0 && c.usage);
    assert.ok(usageChunk, "include_usage emits a final usage chunk");
    assert.deepEqual(usageChunk.usage, { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 });

    const sent = upstream.calls[0].body;
    assert.equal(sent.stream, true);
    assert.equal(sent.model, "muse-ember");
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test("gateway e2e: SSE tool_use streams input_json_delta as OpenAI tool_calls", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "k" });
  const gw = await startGateway({
    routes: [anthropicRoute({ settings: { discover: "", baseURL: upstream.baseURL, apiKey: "k", model: "free", timeoutMs: 5000 } })],
  });
  try {
    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({
        model: "free",
        stream: true,
        stream_options: { include_usage: true },
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
        messages: [{ role: "user", content: "use a tool now" }],
      }),
    });
    const chunks = parseSse(await res.text())
      .filter((e) => e !== "[DONE]")
      .map((e) => JSON.parse(e));
    const toolDeltas = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
    const head = toolDeltas.find((t) => t.id);
    assert.equal(head.id, "toolu_stream");
    assert.equal(head.function.name, "read");
    assert.equal(head.type, "function");
    assert.equal(head.index, 0);
    const args = toolDeltas.map((t) => t.function?.arguments || "").join("");
    assert.deepEqual(JSON.parse(args), { path: "hello.txt" });
    const finish = chunks.find((c) => c.choices?.[0]?.finish_reason);
    assert.equal(finish.choices[0].finish_reason, "tool_calls");
    const usageChunk = chunks.find((c) => Array.isArray(c.choices) && c.choices.length === 0 && c.usage);
    assert.deepEqual(usageChunk.usage, { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20 });
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test("gateway e2e: stream fallback when upstream answers JSON, and mid-stream error event", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "k" });
  const gw = await startGateway({
    routes: [anthropicRoute({ settings: { discover: "", baseURL: upstream.baseURL, apiKey: "k", model: "free", timeoutMs: 5000 } })],
  });
  try {
    const jsonRes = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ model: "free", stream: true, messages: [{ role: "user", content: "json-stream-ignore" }] }),
    });
    const jsonChunks = parseSse(await jsonRes.text())
      .filter((e) => e !== "[DONE]")
      .map((e) => JSON.parse(e));
    assert.equal(jsonChunks.map((c) => c.choices?.[0]?.delta?.content || "").join(""), "fell back to json");
    assert.equal(jsonChunks.find((c) => c.choices?.[0]?.finish_reason)?.choices[0].finish_reason, "stop");

    const errRes = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ model: "free", stream: true, messages: [{ role: "user", content: "stream-error" }] }),
    });
    assert.equal(errRes.status, 200, "headers already sent as SSE");
    const errEvents = parseSse(await errRes.text());
    assert.equal(errEvents.at(-1), "[DONE]");
    const errPayload = JSON.parse(errEvents.at(-2));
    assert.match(errPayload.error.message, /boom mid-stream/);
    assert.equal(errPayload.error.code, "upstream_error");
    const deltas = errEvents.slice(0, -2).map((e) => JSON.parse(e).choices?.[0]?.delta?.content || "").join("");
    assert.equal(deltas, "partial");
    const log = gw.logbus.list(1)[0];
    assert.equal(log.ok, false);
    assert.match(log.error, /boom mid-stream/);

    // Error before any content: the gateway answers with a plain HTTP error instead of SSE.
    const early = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ model: "free", stream: true, messages: [{ role: "user", content: "forbidden" }] }),
    });
    assert.equal(early.status, 403);
    assert.match(early.headers.get("content-type"), /application\/json/);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test("gateway e2e: upstream 403 maps to client error, unreachable maps to 502", async () => {
  const upstream = await startFakeAnthropic({ apiKey: "k" });
  const gw = await startGateway({
    routes: [anthropicRoute({ settings: { discover: "", baseURL: upstream.baseURL, apiKey: "k", model: "free", timeoutMs: 5000 } })],
  });
  try {
    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw.auth,
      body: JSON.stringify({ model: "free", messages: [{ role: "user", content: "forbidden" }] }),
    });
    assert.equal(res.status, 403);
    const json = await res.json();
    assert.match(json.error.message, /unsupported_model_route/);
    assert.equal(json.error.code, "upstream_error");
  } finally {
    await gw.close();
    await upstream.close();
  }

  // Closed port: find a free port, then close it so the upstream is unreachable.
  const dead = await startFakeAnthropic();
  const deadURL = dead.baseURL;
  await dead.close();
  const gw2 = await startGateway({
    routes: [anthropicRoute({ settings: { discover: "", baseURL: deadURL, apiKey: "k", model: "free", timeoutMs: 5000 } })],
  });
  try {
    const res = await fetch(`${gw2.url}/v1/chat/completions`, {
      method: "POST",
      headers: gw2.auth,
      body: JSON.stringify({ model: "free", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.error.code, "upstream_unreachable");
    assert.match(json.error.message, /Upstream request failed/);
  } finally {
    await gw2.close();
  }
});

test("gateway e2e: discover=freecode resolves baseURL and key from the relay config on each request", async () => {
  clearRelayCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-an-relay-"));
  const relayFile = path.join(dir, "opencode.json");
  const first = await startFakeAnthropic({ apiKey: "rotated-key-1" });
  const writeRelay = (baseURL, apiKey) =>
    fs.writeFileSync(
      relayFile,
      JSON.stringify({
        providers: {
          freecode: {
            canonical: "anthropic",
            settings: { baseURL, apiKey },
            models: { free: { name: "DeepSeek 4.1 Flash 12-14" }, "muse-ember": { name: "Muse Ember 1.1" } },
          },
        },
      }),
    );
  writeRelay(first.baseURL, "rotated-key-1");
  const gw = await startGateway({
    routes: [
      anthropicRoute({ settings: { discover: "freecode", relayConfigPath: relayFile, model: "free", timeoutMs: 5000 } }),
      anthropicRoute({ id: "muse-ember", name: "Muse Ember 1.1", settings: { discover: "freecode", relayConfigPath: relayFile, model: "muse-ember", timeoutMs: 5000 } }),
    ],
  });
  const second = await startFakeAnthropic({ apiKey: "rotated-key-2-with-longer-value" });
  try {
    const ask = (model) =>
      fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: gw.auth,
        body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: `hi ${model}` }] }),
      });
    const r1 = await ask("free");
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).choices[0].message.content, "echo:hi free");
    assert.equal(first.calls[0].headers["x-api-key"], "rotated-key-1");
    assert.equal(first.calls[0].body.model, "free");

    // Overwrite the relay file with a different key; the cache keys on mtime+size, so force a size change.
    writeRelay(second.baseURL + "//", "rotated-key-2-with-longer-value");
    const r2 = await ask("muse-ember");
    const r2text = await r2.text();
    assert.equal(r2.status, 200, r2text);
    assert.equal(JSON.parse(r2text).choices[0].message.content, "echo:hi muse-ember");
    assert.equal(second.calls.length, 1);
    assert.equal(second.calls[0].headers["x-api-key"], "rotated-key-2-with-longer-value");
    assert.equal(second.calls[0].url, "/v1/messages");
    assert.equal(second.calls[0].body.model, "muse-ember");
    assert.equal(first.calls.length, 1, "no second call to the old relay");

    // Relay config disappears -> 503 before any network call.
    fs.rmSync(relayFile);
    const r3 = await ask("free");
    assert.equal(r3.status, 503);
    const j3 = await r3.json();
    assert.equal(j3.error.code, "freecode_relay_unavailable");
    assert.match(j3.error.message, /not found/);
  } finally {
    clearRelayCache();
    await gw.close();
    await first.close();
    await second.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generate rejects a misconfigured manual route without a baseURL", async () => {
  const route = { id: "bad", adapter: "anthropic", limits: {}, settings: { discover: "", baseURL: "", apiKey: "", model: "free", maxTokens: 0, timeoutMs: 5000 } };
  let error = null;
  try {
    for await (const _ of generate({ route, settings: route.settings, body: { messages: [{ role: "user", content: "hi" }] }, stream: false })) {
      // no events expected
    }
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof AdapterError);
  assert.equal(error.status, 500);
  assert.equal(error.code, "route_misconfigured");
});
