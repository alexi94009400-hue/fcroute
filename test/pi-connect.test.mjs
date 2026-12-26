// language: JavaScript (ESM), file: test/pi-connect.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PI_PROVIDER_ID,
  PI_PROVIDER_NAME,
  buildPiModels,
  buildPiProvider,
  connectPi,
  disconnectPi,
  piConnectStatus,
  piExposedRoutes,
} from "../src/pi-connect.mjs";

const KEY = "gateway-key-abc123";
const BASE = "http://127.0.0.1:8787/v1";

function routesFixture() {
  return [
    {
      id: "free",
      name: "DeepSeek 4.1 Flash 12-14",
      adapter: "anthropic",
      enabled: true,
      limits: { context: 200000, output: 32768 },
      capabilities: { tools: true, vision: true, reasoning: false },
      pricing: { prompt: 0, completion: 0.0000005 },
    },
    {
      id: "muse-ember",
      name: "Muse Ember 1.1",
      adapter: "anthropic",
      enabled: true,
      limits: { context: 128000, output: 16384 },
      capabilities: { tools: true, vision: false, reasoning: true },
      pricing: { prompt: 0.00000125, completion: 0 },
    },
    {
      id: "pi",
      name: "Pi Agent",
      adapter: "pi",
      enabled: true,
      limits: { context: 200000, output: 32768 },
      capabilities: { tools: false, vision: true, reasoning: false },
      pricing: { prompt: 0, completion: 0 },
    },
    {
      id: "off",
      name: "Disabled",
      adapter: "anthropic",
      enabled: false,
      limits: { context: 1000, output: 100 },
      capabilities: {},
      pricing: {},
    },
  ];
}

function makePaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-pi-"));
  const agentDir = path.join(dir, "agent");
  return {
    dir,
    paths: { agentDir, modelsPath: path.join(agentDir, "models.json"), backupDir: path.join(dir, "backups") },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("piExposedRoutes and buildPiModels exclude disabled and pi-adapter routes", () => {
  const routes = routesFixture();
  assert.deepEqual(piExposedRoutes(routes).map((r) => r.id), ["free", "muse-ember"]);
  const models = buildPiModels(routes);
  assert.equal(models.length, 2);
  assert.deepEqual(models[0], {
    id: "free",
    name: "DeepSeek 4.1 Flash 12-14",
    input: ["text", "image"],
    reasoning: false,
    cost: { input: 0, output: 0.5, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 32768,
  });
  assert.deepEqual(models[1].input, ["text"]);
  assert.equal(models[1].reasoning, true);
  assert.deepEqual(models[1].cost, { input: 1.25, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(models[1].contextWindow, 128000);
  assert.equal(models[1].maxTokens, 16384);
});

test("connectPi creates models.json with the freecode provider on first run", () => {
  const { paths, cleanup } = makePaths();
  try {
    const res = connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(res.ok, true);
    assert.equal(res.createdFile, true);
    assert.equal(res.replacedExisting, false);
    assert.equal(res.backup, null);
    assert.equal(res.providerId, PI_PROVIDER_ID);
    assert.equal(res.providerId, "freecode");
    assert.equal(res.name, PI_PROVIDER_NAME);
    assert.deepEqual(res.models, ["free", "muse-ember"]);
    assert.equal(res.totalProviders, 1);

    const data = JSON.parse(fs.readFileSync(paths.modelsPath, "utf8"));
    assert.deepEqual(Object.keys(data.providers), ["freecode"]);
    const provider = data.providers.freecode;
    assert.equal(provider.name, "Freecode Desktop (fcroute)");
    assert.equal(provider.baseUrl, BASE);
    assert.equal(provider.api, "openai-completions");
    assert.equal(provider.apiKey, KEY);
    assert.equal(provider.models.length, 2);
    assert.equal(provider.models[0].id, "free");
  } finally {
    cleanup();
  }
});

test("connectPi preserves other providers, backs up first, and reports replacements", () => {
  const { paths, cleanup } = makePaths();
  try {
    fs.mkdirSync(paths.agentDir, { recursive: true });
    const original = {
      $schema: "https://example.invalid/models.json",
      providers: {
        freepi: { name: "Freepi", baseUrl: "https://inference.freepi.ai/v1", api: "openai-completions", apiKey: "x", models: [{ id: "m" }] },
        opencode2api: { name: "opencode2api", baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", apiKey: "y", models: [{ id: "n" }] },
      },
    };
    fs.writeFileSync(paths.modelsPath, JSON.stringify(original, null, 2));
    const beforeRaw = fs.readFileSync(paths.modelsPath, "utf8");

    const first = connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(first.createdFile, false);
    assert.equal(first.replacedExisting, false);
    assert.equal(first.totalProviders, 3);
    assert.ok(first.backup && fs.existsSync(first.backup));
    assert.equal(fs.readFileSync(first.backup, "utf8"), beforeRaw, "backup must hold the previous file");

    const afterFirst = JSON.parse(fs.readFileSync(paths.modelsPath, "utf8"));
    assert.equal(afterFirst.$schema, original.$schema);
    assert.deepEqual(afterFirst.providers.freepi, original.providers.freepi);
    assert.deepEqual(afterFirst.providers.opencode2api, original.providers.opencode2api);
    assert.equal(afterFirst.providers.freecode.baseUrl, BASE);

    const second = connectPi({ baseURL: "http://127.0.0.1:9999/v1", apiKey: "new-key", routes: [routesFixture()[0]], paths });
    assert.equal(second.replacedExisting, true);
    const afterSecond = JSON.parse(fs.readFileSync(paths.modelsPath, "utf8"));
    assert.deepEqual(afterSecond.providers.freecode.models.map((m) => m.id), ["free"]);
    assert.equal(afterSecond.providers.freecode.baseUrl, "http://127.0.0.1:9999/v1");
    assert.equal(afterSecond.providers.freecode.apiKey, "new-key");
    assert.ok(afterSecond.providers.freepi, "other providers survive a replacement");
  } finally {
    cleanup();
  }
});

test("connectPi validates inputs and refuses to overwrite a corrupt models.json", () => {
  const { paths, cleanup } = makePaths();
  try {
    assert.throws(() => connectPi({ baseURL: "ftp://x", apiKey: KEY, routes: routesFixture(), paths }), /baseURL is invalid/);
    assert.throws(() => connectPi({ baseURL: BASE, apiKey: "", routes: routesFixture(), paths }), /API key/);
    assert.throws(() => connectPi({ baseURL: BASE, apiKey: "bad key\n", routes: routesFixture(), paths }), /API key/);
    assert.throws(() => connectPi({ baseURL: BASE, apiKey: KEY, routes: [routesFixture()[2]], paths }), /No enabled routes/);

    fs.mkdirSync(paths.agentDir, { recursive: true });
    fs.writeFileSync(paths.modelsPath, "{ not valid json");
    assert.throws(() => connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths }), /could not be parsed/);
    assert.equal(fs.readFileSync(paths.modelsPath, "utf8"), "{ not valid json");

    fs.writeFileSync(paths.modelsPath, JSON.stringify({ providers: [] }));
    assert.throws(() => connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths }), /non-object "providers"/);
    assert.equal(fs.existsSync(paths.modelsPath), true);
  } finally {
    cleanup();
  }
});

test("piConnectStatus reports connection, gateway match, and model sync without leaking keys", () => {
  const { paths, cleanup } = makePaths();
  try {
    const before = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(before.connected, false);
    assert.equal(before.fileExists, false);
    assert.equal(before.inSync, false);
    assert.deepEqual(before.expectedModels, ["free", "muse-ember"]);

    connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    const inSync = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(inSync.connected, true);
    assert.equal(inSync.matchesGateway, true);
    assert.equal(inSync.inSync, true);
    assert.equal(inSync.providerId, "freecode");
    assert.equal(inSync.provider.name, "Freecode Desktop (fcroute)");
    assert.equal(inSync.provider.baseUrl, BASE);
    assert.equal(inSync.provider.api, "openai-completions");
    assert.deepEqual(inSync.provider.models, ["free", "muse-ember"]);
    assert.equal(inSync.provider.keyPresent, true);
    assert.equal("apiKey" in inSync.provider, false);
    assert.equal(JSON.stringify(inSync).includes(KEY), false);

    const wrongGateway = piConnectStatus({ baseURL: "http://127.0.0.1:9000/v1", apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(wrongGateway.connected, true);
    assert.equal(wrongGateway.matchesGateway, false);
    assert.equal(wrongGateway.inSync, true);

    const outOfSync = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: routesFixture().slice(0, 1), paths });
    assert.equal(outOfSync.inSync, false);
    assert.deepEqual(outOfSync.expectedModels, ["free"]);

    fs.writeFileSync(paths.modelsPath, "[]");
    const broken = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(broken.connected, false);
    assert.match(broken.error, /not a JSON object/);
  } finally {
    cleanup();
  }
});

test("piConnectStatus.inSync compares model metadata, not just ids", () => {
  const { paths, cleanup } = makePaths();
  try {
    connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    const synced = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    assert.equal(synced.inSync, true);

    // Turning reasoning off on muse-ember changes the pi model metadata -> stale until re-applied.
    const changedCaps = routesFixture();
    changedCaps[1] = { ...changedCaps[1], capabilities: { ...changedCaps[1].capabilities, reasoning: false } };
    const staleCaps = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: changedCaps, paths });
    assert.equal(staleCaps.connected, true);
    assert.equal(staleCaps.inSync, false);

    // Changing limits or price also counts as out of sync.
    const changedLimits = routesFixture();
    changedLimits[0] = { ...changedLimits[0], limits: { context: 100000, output: 8192 } };
    assert.equal(piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: changedLimits, paths }).inSync, false);
    const changedPrice = routesFixture();
    changedPrice[0] = { ...changedPrice[0], pricing: { prompt: 0.000001, completion: 0.000002 } };
    assert.equal(piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: changedPrice, paths }).inSync, false);

    // Re-applying with the changed routes brings it back in sync.
    connectPi({ baseURL: BASE, apiKey: KEY, routes: changedCaps, paths });
    assert.equal(piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: changedCaps, paths }).inSync, true);

    // Legacy string-only model entries cannot be verified -> reported as out of sync.
    fs.writeFileSync(paths.modelsPath, JSON.stringify({ providers: { freecode: { name: "x", baseUrl: BASE, api: "openai-completions", apiKey: KEY, models: ["free", "muse-ember"] } } }));
    const legacy = piConnectStatus({ baseURL: BASE, apiKey: KEY, routes: changedCaps, paths });
    assert.equal(legacy.connected, true);
    assert.equal(legacy.inSync, false);
    assert.deepEqual(legacy.provider.models, ["free", "muse-ember"]);
  } finally {
    cleanup();
  }
});

test("disconnectPi removes only the freecode provider and keeps a backup", () => {
  const { paths, cleanup } = makePaths();
  try {
    const missing = disconnectPi({ paths });
    assert.deepEqual([missing.ok, missing.removed, missing.fileExists], [true, 0, false]);

    fs.mkdirSync(paths.agentDir, { recursive: true });
    fs.writeFileSync(
      paths.modelsPath,
      JSON.stringify({ providers: { keep: { name: "Keep", baseUrl: "http://x", api: "openai-completions", apiKey: "k", models: [] } }, otherTop: 1 }),
    );
    const none = disconnectPi({ paths });
    assert.equal(none.removed, 0);
    assert.equal(none.fileExists, true);
    assert.equal(fs.existsSync(paths.backupDir), false, "no backup when nothing changes");

    connectPi({ baseURL: BASE, apiKey: KEY, routes: routesFixture(), paths });
    const removed = disconnectPi({ paths });
    assert.equal(removed.removed, 1);
    assert.ok(removed.backup && fs.existsSync(removed.backup));
    assert.equal(removed.remainingProviders, 1);
    const data = JSON.parse(fs.readFileSync(paths.modelsPath, "utf8"));
    assert.deepEqual(Object.keys(data.providers), ["keep"]);
    assert.equal(data.otherTop, 1);

    const again = disconnectPi({ paths });
    assert.equal(again.removed, 0);
  } finally {
    cleanup();
  }
});

test("buildPiProvider shape is stable", () => {
  const provider = buildPiProvider({ baseURL: BASE, apiKey: KEY, routes: routesFixture() });
  assert.deepEqual(Object.keys(provider), ["name", "baseUrl", "api", "apiKey", "models"]);
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.models.length, 2);
});
