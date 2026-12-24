// language: JavaScript (ESM), file: test/freecode-relay.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  clearRelayCache,
  freecodeRelayConfigPath,
  freecodeRelayStatus,
  parseRelayConfig,
  probeRelay,
  readFreecodeRelay,
} from "../src/freecode-relay.mjs";

const RELAY_KEY = "relay-secret-key-0123456789";

function relayConfig(over = {}) {
  return {
    model: "freecode/free",
    providers: {
      freecode: {
        canonical: "anthropic",
        package: "@opencode/ai/providers/anthropic-compatible",
        settings: { baseURL: "http://127.0.0.1:61223/v1/", apiKey: RELAY_KEY },
        models: {
          free: { name: "DeepSeek 4.1 Flash 12-14", capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, limit: { context: 200000, output: 32768 } },
          "muse-ember": { name: "Muse Ember 1.1", capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, limit: { context: 200000, output: 32768 } },
        },
        ...over,
      },
    },
  };
}

test("parseRelayConfig extracts baseURL, apiKey and models from the Freecode provider", () => {
  const parsed = parseRelayConfig(relayConfig(), "C:\\cfg\\opencode.json", 1000);
  assert.equal(parsed.found, true);
  assert.equal(parsed.baseURL, "http://127.0.0.1:61223/v1");
  assert.equal(parsed.apiKey, RELAY_KEY);
  assert.equal(parsed.error, null);
  assert.equal(parsed.configPath, "C:\\cfg\\opencode.json");
  assert.equal(parsed.updatedAt, new Date(1000).toISOString());
  assert.deepEqual(parsed.models, [
    { id: "free", name: "DeepSeek 4.1 Flash 12-14", context: 200000, output: 32768, tools: true, vision: true },
    { id: "muse-ember", name: "Muse Ember 1.1", context: 200000, output: 32768, tools: true, vision: true },
  ]);
});

test("parseRelayConfig falls back to any provider carrying relay settings and reports bad configs", () => {
  const alt = {
    providers: {
      other: { settings: { baseURL: "http://127.0.0.1:5000/v1", apiKey: "k" }, models: {} },
    },
  };
  const parsedAlt = parseRelayConfig(alt, "x.json", 1);
  assert.equal(parsedAlt.found, true);
  assert.equal(parsedAlt.baseURL, "http://127.0.0.1:5000/v1");
  assert.equal(parsedAlt.apiKey, "k");

  const noSettings = parseRelayConfig({ providers: { freecode: { settings: {}, models: { free: { name: "F" } } } } }, "x.json", 1);
  assert.equal(noSettings.found, false);
  assert.equal(noSettings.apiKey, "");
  assert.match(noSettings.error, /missing/);

  const badUrl = parseRelayConfig({ providers: { freecode: { settings: { baseURL: "ws://localhost:1", apiKey: "k" } } } }, "x.json", 1);
  assert.equal(badUrl.found, false);
  assert.match(badUrl.error, /not a valid http URL/);

  const notObject = parseRelayConfig(null, "x.json", 1);
  assert.equal(notObject.found, false);
});

test("freecodeRelayConfigPath honors env overrides; readFreecodeRelay caches by mtime/size and invalidates on relaunch", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-relay-"));
  try {
    clearRelayCache();
    const env = { FCROUTE_HOME: home };
    const expected = path.join(home, ".freecode", "native", "desktop", "config", "opencode", "opencode.json");
    assert.equal(freecodeRelayConfigPath(env), expected);
    assert.equal(freecodeRelayConfigPath({ FCROUTE_FREECODE_CONFIG: path.join(home, "custom.json") }), path.join(home, "custom.json"));

    const missing = readFreecodeRelay({ env });
    assert.equal(missing.found, false);
    assert.match(missing.error, /not found/);

    fs.mkdirSync(path.dirname(expected), { recursive: true });
    fs.writeFileSync(expected, JSON.stringify(relayConfig()));
    const first = readFreecodeRelay({ env });
    assert.equal(first.found, true);
    assert.equal(first.apiKey, RELAY_KEY);
    assert.equal(readFreecodeRelay({ env }), first, "unchanged file must return the cached object");

    // Simulate a Freecode relaunch: new port + longer key (size changes, so the cache drops).
    const relaunched = relayConfig({ settings: { baseURL: "http://127.0.0.1:58281/v1", apiKey: "new-relay-key-rotated-on-launch-abcdef" } });
    fs.writeFileSync(expected, JSON.stringify(relaunched, null, 2));
    const second = readFreecodeRelay({ env });
    assert.equal(second.found, true);
    assert.equal(second.baseURL, "http://127.0.0.1:58281/v1");
    assert.equal(second.apiKey, "new-relay-key-rotated-on-launch-abcdef");

    fs.writeFileSync(expected, "{broken");
    const broken = readFreecodeRelay({ env });
    assert.equal(broken.found, false);
    assert.match(broken.error, /Could not read/);
  } finally {
    clearRelayCache();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("freecodeRelayStatus never exposes the relay key and reflects probe results", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-relay-status-"));
  try {
    clearRelayCache();
    const configPath = path.join(dir, "opencode.json");
    fs.writeFileSync(configPath, JSON.stringify(relayConfig()));

    const down = await freecodeRelayStatus({ configPath, probe: false });
    assert.equal(down.found, true);
    assert.equal(down.reachable, false);
    assert.equal(down.keyPresent, true);
    assert.equal(down.baseURL, "http://127.0.0.1:61223/v1");
    assert.equal(down.configPath, configPath);
    assert.equal(down.models.length, 2);
    assert.equal("apiKey" in down, false);
    assert.equal(JSON.stringify(down).includes(RELAY_KEY), false);

    const up = await freecodeRelayStatus({ configPath, probe: async (url) => url === "http://127.0.0.1:61223/v1" });
    assert.equal(up.reachable, true);
    assert.equal(JSON.stringify(up).includes(RELAY_KEY), false);

    const missing = await freecodeRelayStatus({ configPath: path.join(dir, "nope.json") });
    assert.equal(missing.found, false);
    assert.equal(missing.reachable, false);
    assert.match(missing.error, /not found/);
  } finally {
    clearRelayCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probeRelay detects listening and closed TCP ports", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    assert.equal(await probeRelay(`http://127.0.0.1:${port}/v1`, 800), true);
    assert.equal(await probeRelay("not a url"), false);
  } finally {
    server.close();
  }
  assert.equal(await probeRelay(`http://127.0.0.1:${port}/v1`, 500), false);
});
