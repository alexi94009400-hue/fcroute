// language: JavaScript (ESM), file: test/gateway.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ConfigStore, defaultConfig, normalizeRoute } from "../src/config.mjs";
import { LogBus } from "../src/logbus.mjs";
import { createGatewayServer } from "../src/server.mjs";
import { adapters as realAdapters } from "../src/adapters/index.mjs";
import { AdapterError } from "../src/util.mjs";

const API_KEY = "test-key-123";

function makeFakeAgent() {
  return {
    id: "pi",
    label: "Fake Agent",
    async *generate(ctx) {
      const last = ctx.messages[ctx.messages.length - 1]?.content;
      if (last === "boom") throw new AdapterError("fake adapter exploded", { status: 502, code: "fake_boom" });
      if (last === "empty") {
        yield { type: "finish", reason: "stop" };
        return;
      }
      yield { type: "reasoning", delta: "think " };
      yield { type: "text", delta: "Hello " };
      yield { type: "text", delta: "world" };
      yield { type: "finish", reason: "stop", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, tools: [{ name: "bash", ok: true, durationMs: 12 }] };
    },
  };
}

async function startFakeUpstream() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (req.headers.authorization !== "Bearer up-secret") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad upstream key" } }));
        return;
      }
      const last = body.messages?.[body.messages.length - 1]?.content;
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        send({ id: "up-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }] });
        send({ id: "up-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] });
        send({ id: "up-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        if (body.stream_options?.include_usage) {
          send({ id: "up-1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "up-2",
          object: "chat.completion",
          created: 1,
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `echo:${last}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function routeInput(over = {}) {
  return {
    id: "fake",
    name: "Fake Agent",
    adapter: "pi",
    enabled: true,
    aliases: ["fake-alias"],
    limits: { context: 64000, output: 4096 },
    capabilities: { tools: true, vision: true, reasoning: true },
    settings: { timeoutMs: 5000 },
    ...over,
  };
}

async function startGateway({ routes, adapters }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-gw-"));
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
  const server = createGatewayServer({ store, logbus, runtime, adapterRegistry: adapters || realAdapters, startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  runtime.port = server.address().port;
  const url = `http://127.0.0.1:${runtime.port}`;
  return {
    url,
    store,
    logbus,
    dir,
    file,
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

async function chat(gw, body, { token = API_KEY } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${gw.url}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) });
}

test("gateway: auth, /v1/models shape, health", async () => {
  const gw = await startGateway({ routes: [routeInput(), routeInput({ id: "off", name: "Off", enabled: false, aliases: [] })], adapters: { ...realAdapters, pi: makeFakeAgent() } });
  try {
    const health = await fetch(`${gw.url}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const noAuth = await fetch(`${gw.url}/v1/models`);
    assert.equal(noAuth.status, 401);
    assert.equal((await noAuth.json()).error.code, "invalid_api_key");

    const wrong = await fetch(`${gw.url}/v1/models`, { headers: { authorization: "Bearer nope" } });
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${gw.url}/v1/models`, { headers: gw.auth });
    assert.equal(ok.status, 200);
    const list = await ok.json();
    assert.equal(list.object, "list");
    assert.equal(list.data.length, 1);
    const m = list.data[0];
    assert.equal(m.id, "fake");
    assert.equal(m.object, "model");
    assert.equal(m.name, "Fake Agent");
    assert.equal(m.context_length, 64000);
    assert.equal(m.max_completion_tokens, 4096);
    assert.deepEqual(m.supported_parameters, ["tools", "reasoning_effort"]);
    assert.deepEqual(m.architecture.input_modalities, ["text", "image"]);
    assert.equal(m.pricing.prompt, "0");
    assert.equal(typeof m.created, "number");
  } finally {
    await gw.close();
  }
});

test("gateway: fake adapter streams SSE with reasoning, text, finish, usage and logs the request", async () => {
  const gw = await startGateway({ routes: [routeInput()], adapters: { ...realAdapters, pi: makeFakeAgent() } });
  try {
    const res = await chat(gw, {
      model: "fake",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "Say hi" }],
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const events = parseSse(await res.text());
    assert.equal(events.at(-1), "[DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(chunks[0].choices[0].delta.role, "assistant");
    assert.ok(chunks.every((c) => c.model === "fake" && c.id.startsWith("chatcmpl-") && c.object === "chat.completion.chunk"));
    const reasoning = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content || "").join("");
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    assert.equal(reasoning, "think ");
    assert.equal(text, "Hello world");
    const finish = chunks.filter((c) => c.choices?.[0]?.finish_reason);
    assert.equal(finish.length, 1);
    assert.equal(finish[0].choices[0].finish_reason, "stop");
    const usageChunk = chunks.find((c) => c.usage);
    assert.deepEqual(usageChunk.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    assert.deepEqual(usageChunk.choices, []);

    const logs = await (await fetch(`${gw.url}/api/logs`)).json();
    assert.equal(logs.entries.length, 1);
    const e = logs.entries[0];
    assert.equal(e.state, "done");
    assert.equal(e.ok, true);
    assert.equal(e.model, "fake");
    assert.equal(e.adapter, "pi");
    assert.equal(e.stream, true);
    assert.equal(e.status, 200);
    assert.equal(e.finishReason, "stop");
    assert.equal(e.usage.total_tokens, 5);
    assert.equal(e.tools[0].name, "bash");
    assert.equal(e.tools[0].ok, true);
    assert.equal(typeof e.durationMs, "number");
    assert.equal(typeof e.ttftMs, "number");
    assert.equal(e.promptPreview, "Say hi");
    assert.equal(e.responsePreview, "Hello world");
  } finally {
    await gw.close();
  }
});

test("gateway: streaming without include_usage omits the usage chunk; empty stream is still valid SSE", async () => {
  const gw = await startGateway({ routes: [routeInput()], adapters: { ...realAdapters, pi: makeFakeAgent() } });
  try {
    const res = await chat(gw, { model: "fake", stream: true, messages: [{ role: "user", content: "hi" }] });
    const events = parseSse(await res.text());
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(chunks.some((c) => c.usage), false);
    assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");

    const empty = await chat(gw, { model: "fake", stream: true, messages: [{ role: "user", content: "empty" }] });
    const ev2 = parseSse(await empty.text());
    assert.equal(ev2.at(-1), "[DONE]");
    const ch2 = ev2.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(ch2[0].choices[0].delta.role, "assistant");
    assert.equal(ch2.at(-1).choices[0].finish_reason, "stop");
  } finally {
    await gw.close();
  }
});

test("gateway: non-streaming completion, alias resolution, and error mapping", async () => {
  const gw = await startGateway({ routes: [routeInput(), routeInput({ id: "off", name: "Off", enabled: false, aliases: [] })], adapters: { ...realAdapters, pi: makeFakeAgent() } });
  try {
    const res = await chat(gw, { model: "fake-alias", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, "chat.completion");
    assert.equal(json.model, "fake");
    assert.equal(json.id.startsWith("chatcmpl-"), true);
    assert.equal(json.choices[0].message.role, "assistant");
    assert.equal(json.choices[0].message.content, "Hello world");
    assert.equal(json.choices[0].message.reasoning_content, "think ");
    assert.equal(json.choices[0].finish_reason, "stop");
    assert.equal(json.usage.total_tokens, 5);

    const logs = await (await fetch(`${gw.url}/api/logs`)).json();
    assert.equal(logs.entries[0].requestedModel, "fake-alias");
    assert.equal(logs.entries[0].model, "fake");

    const boom = await chat(gw, { model: "fake", messages: [{ role: "user", content: "boom" }] });
    assert.equal(boom.status, 502);
    const boomJson = await boom.json();
    assert.equal(boomJson.error.message, "fake adapter exploded");
    assert.equal(boomJson.error.code, "fake_boom");

    const missing = await chat(gw, { model: "nope", messages: [{ role: "user", content: "hi" }] });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "model_not_found");

    const disabled = await chat(gw, { model: "off", messages: [{ role: "user", content: "hi" }] });
    assert.equal(disabled.status, 404);
    assert.equal((await disabled.json()).error.code, "model_disabled");

    const noMessages = await chat(gw, { model: "fake", messages: [] });
    assert.equal(noMessages.status, 400);
    assert.equal((await noMessages.json()).error.code, "invalid_messages");

    const badJson = await fetch(`${gw.url}/v1/chat/completions`, { method: "POST", headers: gw.auth, body: "{oops" });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error.code, "invalid_json");

    const badKey = await chat(gw, { model: "fake", messages: [{ role: "user", content: "hi" }] }, { token: "wrong" });
    assert.equal(badKey.status, 401);

    const logs2 = await (await fetch(`${gw.url}/api/logs`)).json();
    const failed = logs2.entries.find((e) => e.errorCode === "fake_boom");
    assert.ok(failed);
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 502);
  } finally {
    await gw.close();
  }
});

test("gateway: openai pass-through adapter (non-stream, stream, upstream error)", async () => {
  const upstream = await startFakeUpstream();
  const gw = await startGateway({
    routes: [
      routeInput({ id: "echo", name: "Echo Upstream", adapter: "openai", aliases: [], capabilities: { tools: true, vision: false, reasoning: false }, settings: { baseURL: upstream.baseURL + "/models", apiKey: "up-secret", model: "upstream-model", timeoutMs: 10000 } }),
      routeInput({ id: "badup", name: "Bad Upstream", adapter: "openai", aliases: [], capabilities: { tools: false, vision: false, reasoning: false }, settings: { baseURL: upstream.baseURL, apiKey: "wrong", model: "upstream-model", timeoutMs: 10000 } }),
      routeInput({ id: "deadup", name: "Dead Upstream", adapter: "openai", aliases: [], capabilities: { tools: false, vision: false, reasoning: false }, settings: { baseURL: "http://127.0.0.1:1/v1", apiKey: "", model: "m", timeoutMs: 3000 } }),
    ],
  });
  try {
    // non-stream
    const r1 = await chat(gw, { model: "echo", messages: [{ role: "user", content: "hi" }] });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.model, "echo");
    assert.equal(j1.object, "chat.completion");
    assert.equal(j1.choices[0].message.content, "echo:hi");
    assert.equal(j1.usage.total_tokens, 7);
    assert.ok(j1.id.startsWith("chatcmpl-"));

    // stream with include_usage: upstream sends its own usage chunk, gateway must not duplicate it
    const r2 = await chat(gw, { model: "echo", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] });
    assert.equal(r2.status, 200);
    const ev = parseSse(await r2.text());
    assert.equal(ev.at(-1), "[DONE]");
    const chunks = ev.slice(0, -1).map((e) => JSON.parse(e));
    assert.ok(chunks.every((c) => c.model === "echo"));
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    assert.equal(text, "Hello");
    assert.equal(chunks.filter((c) => c.choices?.[0]?.finish_reason === "stop").length, 1);
    const usageChunks = chunks.filter((c) => c.usage);
    assert.equal(usageChunks.length, 1);
    assert.equal(usageChunks[0].usage.total_tokens, 7);

    // stream without include_usage: no usage chunk
    const r3 = await chat(gw, { model: "echo", stream: true, messages: [{ role: "user", content: "hi" }] });
    const ev3 = parseSse(await r3.text());
    const ch3 = ev3.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(ch3.some((c) => c.usage), false);

    // upstream 401 is propagated with its message
    const r4 = await chat(gw, { model: "badup", messages: [{ role: "user", content: "hi" }] });
    assert.equal(r4.status, 401);
    const j4 = await r4.json();
    assert.equal(j4.error.code, "upstream_error");
    assert.match(j4.error.message, /Upstream error \(401\): bad upstream key/);

    // unreachable upstream -> 502
    const r5 = await chat(gw, { model: "deadup", messages: [{ role: "user", content: "hi" }] });
    assert.equal(r5.status, 502);
    const j5 = await r5.json();
    assert.equal(j5.error.code, "upstream_unreachable");

    const logs = await (await fetch(`${gw.url}/api/logs`)).json();
    const echoLogs = logs.entries.filter((e) => e.model === "echo");
    assert.equal(echoLogs.length, 3);
    assert.ok(echoLogs.every((e) => e.ok && e.adapter === "openai" && e.upstreamModel === "upstream-model" && e.upstreamStatus === 200));
    const badLog = logs.entries.find((e) => e.model === "badup");
    assert.equal(badLog.ok, false);
    assert.equal(badLog.status, 401);
  } finally {
    await gw.close();
    await upstream.close();
  }
});

test("gateway: admin route CRUD, route test, overview and log clearing", async () => {
  const gw = await startGateway({ routes: [routeInput()], adapters: { ...realAdapters, pi: makeFakeAgent() } });
  try {
    // create with auto id from name
    const created = await fetch(`${gw.url}/api/routes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Second Agent", adapter: "pi", settings: { noTools: true } }),
    });
    assert.equal(created.status, 201);
    const createdJson = await created.json();
    assert.equal(createdJson.route.id, "second-agent");
    assert.equal(createdJson.route.settings.noTools, true);
    assert.equal(createdJson.route.settings.noExtensions, true);

    // conflict on alias
    const conflict = await fetch(`${gw.url}/api/routes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "other", adapter: "pi", aliases: ["fake"] }),
    });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, "route_conflict");

    // invalid adapter
    const invalid = await fetch(`${gw.url}/api/routes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "bad", adapter: "does-not-exist" }),
    });
    assert.equal(invalid.status, 400);

    // update
    const updated = await fetch(`${gw.url}/api/routes/second-agent`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Renamed Agent", enabled: false, settings: { promptMode: "last" } }),
    });
    assert.equal(updated.status, 200);
    const updatedJson = await updated.json();
    assert.equal(updatedJson.route.id, "second-agent");
    assert.equal(updatedJson.route.name, "Renamed Agent");
    assert.equal(updatedJson.route.enabled, false);
    assert.equal(updatedJson.route.settings.noTools, true);
    assert.equal(updatedJson.route.settings.promptMode, "last");

    // persisted to disk
    const onDisk = JSON.parse(fs.readFileSync(gw.file, "utf8"));
    assert.equal(onDisk.routes.some((r) => r.id === "second-agent" && r.name === "Renamed Agent"), true);

    // model list hides disabled route
    const models = await (await fetch(`${gw.url}/v1/models`, { headers: gw.auth })).json();
    assert.deepEqual(models.data.map((m) => m.id), ["fake"]);

    // route test (uses the fake adapter's fixed reply)
    const tested = await fetch(`${gw.url}/api/routes/second-agent/test`, { method: "POST" });
    assert.equal(tested.status, 200);
    const testJson = await tested.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.reply, "Hello world");
    assert.equal(typeof testJson.ms, "number");

    // delete
    const del = await fetch(`${gw.url}/api/routes/second-agent`, { method: "DELETE" });
    assert.equal(del.status, 200);
    const gone = await fetch(`${gw.url}/api/routes/second-agent`);
    assert.equal(gone.status, 404);

    // overview
    const overview = await (await fetch(`${gw.url}/api/overview`)).json();
    assert.equal(overview.name, "fcroute");
    assert.equal(overview.server.baseURL, `${gw.url}/v1`);
    assert.equal(overview.server.apiKey, API_KEY);
    assert.equal(overview.routes.length, 1);
    assert.equal(overview.pi.detected !== undefined, true);

    // send one request then check stats + logs clear
    await chat(gw, { model: "fake", messages: [{ role: "user", content: "hi" }] });
    const overview2 = await (await fetch(`${gw.url}/api/overview`)).json();
    assert.equal(overview2.stats.totalRequests, 1);
    assert.equal(overview2.stats.okRequests, 1);
    assert.equal(overview2.stats.totalTokens, 5);
    assert.equal(overview2.stats.perRoute.fake.requests, 1);

    const cleared = await fetch(`${gw.url}/api/logs`, { method: "DELETE" });
    assert.equal(cleared.status, 200);
    const after = await (await fetch(`${gw.url}/api/logs`)).json();
    assert.equal(after.entries.length, 0);
  } finally {
    await gw.close();
  }
});

test("gateway: /api/events streams live log events", async () => {
  const gw = await startGateway({ routes: [routeInput()], adapters: { ...realAdapters, pi: makeFakeAgent() } });
  const ac = new AbortController();
  try {
    const sse = await fetch(`${gw.url}/api/events`, { signal: ac.signal });
    assert.equal(sse.status, 200);
    const reader = sse.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const readUntil = async (needle, ms = 4000) => {
      const deadline = Date.now() + ms;
      while (!buf.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got: ${buf.slice(-300)}`);
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
      }
    };
    await readUntil("event: hello");

    await chat(gw, { model: "fake", stream: true, messages: [{ role: "user", content: "live" }] });
    // The first log event is the pending start; wait for the finished entry.
    await readUntil('"state":"done"');
    const logBlocks = buf.split(/\r?\n\r?\n/).filter((b) => b.includes("event: log"));
    const logPayloads = logBlocks.map((b) => JSON.parse(b.split(/\r?\n/).find((l) => l.startsWith("data:")).slice(5).trim()));
    assert.equal(logPayloads[0].state, "pending");
    const entry = logPayloads.find((p) => p.state === "done");
    assert.equal(entry.model, "fake");
    assert.equal(entry.state, "done");
    assert.equal(entry.ok, true);
  } finally {
    ac.abort();
    await gw.close();
  }
});

test("gateway: logbus hydrates from disk and interrupts stale pending entries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-log-"));
  try {
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, "logs.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ id: "req_old", ts: Date.now() - 5000, time: new Date(Date.now() - 5000).toISOString(), state: "done", ok: true, model: "pi", routeId: "pi", durationMs: 100, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
        JSON.stringify({ id: "req_pending", ts: Date.now() - 1000, time: new Date(Date.now() - 1000).toISOString(), state: "pending", model: "pi", routeId: "pi" }),
        "not json at all",
      ].join("\n") + "\n",
    );
    const bus = new LogBus({ dataDir });
    assert.equal(bus.entries.length, 2);
    assert.equal(bus.entries[0].id, "req_pending");
    assert.equal(bus.entries[0].state, "done");
    assert.equal(bus.entries[0].ok, false);
    assert.equal(bus.entries[0].errorCode, "interrupted");
    assert.equal(bus.entries[1].id, "req_old");
    const stats = bus.stats();
    assert.equal(stats.totalRequests, 2);
    assert.equal(stats.okRequests, 1);
    assert.equal(stats.errorRequests, 1);
    assert.equal(stats.inputTokens, 1);
    assert.equal(stats.totalTokens, 2);

    const started = bus.start({ model: "pi" });
    assert.equal(started.state, "pending");
    assert.equal(bus.stats().activeRequests, 1);
    const finished = bus.finish(started.id, { ok: true, status: 200 });
    assert.equal(finished.state, "done");
    assert.ok(finished.durationMs >= 0);
    assert.equal(bus.stats().activeRequests, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
