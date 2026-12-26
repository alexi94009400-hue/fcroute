// language: JavaScript (ESM), file: test/config.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ConfigStore,
  assertNoRouteCollisions,
  normalizeBaseUrl,
  normalizeRoute,
  slugifyRouteId,
} from "../src/config.mjs";

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-cfg-"));
  return { dir, file: path.join(dir, "config.json") };
}

test("ConfigStore creates a default config on first run and reloads it", () => {
  const { dir, file } = tmpConfig();
  try {
    const store = new ConfigStore(file);
    const cfg = store.load();
    assert.ok(fs.existsSync(file));
    assert.equal(cfg.server.host, "127.0.0.1");
    assert.equal(cfg.server.port, 8787);
    assert.match(cfg.server.apiKey, /^[0-9a-f]{48}$/);
    assert.equal(cfg.routes[0].id, "free");
    assert.equal(cfg.routes[0].name, "DeepSeek 4.1 Flash 12-14");
    assert.equal(cfg.routes[0].adapter, "anthropic");
    assert.equal(cfg.routes[0].enabled, true);
    assert.equal(cfg.routes[0].settings.discover, "freecode");
    assert.equal(cfg.routes[0].settings.model, "free");
    assert.equal(cfg.routes[0].settings.maxTokens, 0);
    assert.deepEqual(cfg.routes[0].limits, { context: 200000, output: 32768 });
    assert.deepEqual(cfg.routes[0].capabilities, { tools: true, vision: true, reasoning: false });
    assert.deepEqual(cfg.routes[0].aliases, ["deepseek", "deepseek-4.1-flash"]);
    assert.equal(cfg.routes[1].id, "muse-ember");
    assert.equal(cfg.routes[1].name, "Muse Ember 1.1");
    assert.equal(cfg.routes[1].adapter, "anthropic");
    assert.equal(cfg.routes[1].settings.model, "muse-ember");
    assert.equal(cfg.routes[1].enabled, true);

    const again = new ConfigStore(file).load();
    assert.equal(again.server.apiKey, cfg.server.apiKey);
    assert.deepEqual(again.routes.map((r) => r.id), ["free", "muse-ember"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ConfigStore rejects broken JSON and invalid routes", () => {
  const { dir, file } = tmpConfig();
  try {
    fs.writeFileSync(file, "{ not json");
    assert.throws(() => new ConfigStore(file).load(), /Cannot parse config/);
    fs.writeFileSync(file, JSON.stringify({ server: {}, routes: [{ id: "bad id!", adapter: "pi" }] }));
    assert.throws(() => new ConfigStore(file).load(), /Invalid route at routes\[0\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeBaseUrl accepts common shapes and strips endpoint suffixes", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:8080/v1/chat/completions"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:8080/v1/models"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeBaseUrl("https://api.example.com/openai/v1"), "https://api.example.com/openai/v1");
  assert.throws(() => normalizeBaseUrl(""), /required/);
  assert.throws(() => normalizeBaseUrl("ftp://x/v1"), /http/);
  assert.throws(() => normalizeBaseUrl("not a url"), /valid URL/);
});

test("normalizeRoute validates ids, adapters, aliases, and adapter settings", () => {
  const pi = normalizeRoute({ id: "pi", name: "Pi Agent", adapter: "pi", settings: {} });
  assert.equal(pi.enabled, true);
  assert.equal(pi.settings.timeoutMs, 300000);
  assert.equal(pi.settings.cwdFromRequest, true);
  assert.deepEqual(pi.capabilities, { tools: false, vision: false, reasoning: false });
  assert.equal(pi.limits.context, 200000);
  assert.ok(pi.createdAt && pi.updatedAt);

  const aliased = normalizeRoute({ id: "~team/model:v1", adapter: "pi", aliases: "fast, quick  fast" });
  assert.deepEqual(aliased.aliases, ["fast", "quick"]);

  assert.throws(() => normalizeRoute({ id: "-nope", adapter: "pi" }), /not a valid model id/);
  assert.throws(() => normalizeRoute({ id: "x", adapter: "nope" }), /Unknown adapter/);
  assert.throws(() => normalizeRoute({ id: "x", adapter: "pi", aliases: ["bad alias"] }), /Alias/);
  assert.throws(() => normalizeRoute({ id: "x", adapter: "pi", aliases: ["x"] }), /differ/);
  assert.throws(() => normalizeRoute({ id: "x", adapter: "pi", settings: { provider: "openai" } }), /requires/);
  assert.throws(() => normalizeRoute({ id: "x", adapter: "openai", settings: {} }), /baseURL/);

  const oa = normalizeRoute({ id: "up", adapter: "openai", settings: { baseURL: "http://127.0.0.1:9000/v1/models", apiKey: " k ", model: "m1" } });
  assert.equal(oa.settings.baseURL, "http://127.0.0.1:9000/v1");
  assert.equal(oa.settings.apiKey, "k");
  assert.equal(oa.settings.model, "m1");

  const clamped = normalizeRoute({ id: "c", adapter: "pi", limits: { context: 10, output: -5 }, settings: { timeoutMs: 5 } });
  assert.equal(clamped.limits.context, 256);
  assert.equal(clamped.limits.output, 1);
  assert.equal(clamped.settings.timeoutMs, 1000);

  // anthropic adapter: discovery defaults to the Freecode relay, manual needs a baseURL
  const discovered = normalizeRoute({ id: "free", adapter: "anthropic", settings: { model: "free", maxTokens: -3 } });
  assert.equal(discovered.settings.discover, "freecode");
  assert.equal(discovered.settings.baseURL, "");
  assert.equal(discovered.settings.model, "free");
  assert.equal(discovered.settings.maxTokens, 0);
  assert.equal(discovered.settings.timeoutMs, 300000);
  assert.equal(discovered.settings.relayConfigPath, "");

  const manual = normalizeRoute({
    id: "claude-up",
    adapter: "anthropic",
    settings: { discover: "", baseURL: "http://127.0.0.1:9000/v1/messages", apiKey: " k ", model: "claude-x", maxTokens: 2048 },
  });
  assert.equal(manual.settings.discover, "");
  assert.equal(manual.settings.baseURL, "http://127.0.0.1:9000/v1", "a pasted /messages endpoint suffix is stripped");
  assert.equal(manual.settings.apiKey, "k");
  assert.equal(manual.settings.maxTokens, 2048);

  const trailing = normalizeRoute({
    id: "claude-up2",
    adapter: "anthropic",
    settings: { discover: "", baseURL: "https://api.anthropic.com/v1/messages/", model: "claude-x" },
  });
  assert.equal(trailing.settings.baseURL, "https://api.anthropic.com/v1");
  const rootBase = normalizeRoute({ id: "claude-up3", adapter: "anthropic", settings: { discover: "", baseURL: "http://127.0.0.1:9000" } });
  assert.equal(rootBase.settings.baseURL, "http://127.0.0.1:9000/v1");

  // unknown discover values are cleared, which then requires a baseURL
  assert.throws(() => normalizeRoute({ id: "bad-an", adapter: "anthropic", settings: { discover: "somewhere" } }), /baseURL is required/);
  assert.throws(() => normalizeRoute({ id: "bad-an2", adapter: "anthropic", settings: { discover: "", baseURL: "ftp://x" } }), /http/);
  const clampedAn = normalizeRoute({ id: "an-c", adapter: "anthropic", settings: { discover: "freecode", maxTokens: 99_999_999, timeoutMs: 5, relayConfigPath: "  C:\\relay.json  " } });
  assert.equal(clampedAn.settings.maxTokens, 10_000_000);
  assert.equal(clampedAn.settings.timeoutMs, 1000);
  assert.equal(clampedAn.settings.relayConfigPath, "C:\\relay.json");
});

test("route id and alias collisions are rejected", () => {
  const a = normalizeRoute({ id: "pi", adapter: "pi", aliases: ["agent"] });
  const b = normalizeRoute({ id: "other", adapter: "pi", aliases: ["agent"] });
  const c = normalizeRoute({ id: "free", adapter: "pi", aliases: ["pi"] });
  assert.doesNotThrow(() => assertNoRouteCollisions([a, normalizeRoute({ id: "free2", adapter: "pi" })]));
  assert.throws(() => assertNoRouteCollisions([a, b]), /already used/);
  assert.throws(() => assertNoRouteCollisions([a, c]), /already used/);
});

test("slugifyRouteId derives clean unique ids", () => {
  const routes = [{ id: "my-agent", aliases: [] }];
  assert.equal(slugifyRouteId("My Agent!", routes), "my-agent-2");
  assert.equal(slugifyRouteId("  Claude Sonnet 4.5 ", routes), "claude-sonnet-4.5");
  assert.equal(slugifyRouteId("!!!", routes), "model-2");
});
