// language: JavaScript (ESM), file: src/freecode-relay.mjs
// Discovers the live Freecode Desktop relay (Anthropic Messages API) from its engine config.
// Freecode Desktop rewrites port + relay key on every launch:
//   ~/.freecode/native/desktop/config/opencode/opencode.json -> providers.freecode.settings.{baseURL,apiKey}
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export function freecodeRelayConfigPath(env = process.env) {
  if (env.FCROUTE_FREECODE_CONFIG) return path.resolve(env.FCROUTE_FREECODE_CONFIG);
  const home = env.FCROUTE_HOME ? path.resolve(env.FCROUTE_HOME) : os.homedir();
  return path.join(home, ".freecode", "native", "desktop", "config", "opencode", "opencode.json");
}

function pickRelayProvider(config) {
  const providers = config?.providers;
  if (!providers || typeof providers !== "object") return null;
  const direct = providers.freecode;
  if (direct && typeof direct === "object") return direct;
  for (const provider of Object.values(providers)) {
    const settings = provider?.settings;
    if (settings && typeof settings.baseURL === "string" && settings.baseURL && typeof settings.apiKey === "string" && settings.apiKey) {
      return provider;
    }
  }
  return null;
}

function relayModels(provider) {
  const models = provider?.models;
  if (!models || typeof models !== "object") return [];
  return Object.entries(models)
    .filter(([id, m]) => typeof id === "string" && id && m && typeof m === "object")
    .map(([id, m]) => ({
      id,
      name: typeof m.name === "string" && m.name ? m.name : id,
      context: Number(m?.limit?.context) || null,
      output: Number(m?.limit?.output) || null,
      tools: m?.capabilities?.tools !== false,
      vision: Array.isArray(m?.capabilities?.input) ? m.capabilities.input.includes("image") : false,
    }));
}

export function parseRelayConfig(config, configPath = null, mtimeMs = null) {
  if (!config || typeof config !== "object") {
    return { found: false, configPath, baseURL: "", apiKey: "", models: [], mtimeMs, updatedAt: null, error: "Freecode Desktop relay config is not a JSON object." };
  }
  const provider = pickRelayProvider(config);
  const settings = provider?.settings;
  const baseURL = typeof settings?.baseURL === "string" ? settings.baseURL.trim().replace(/\/+$/, "") : "";
  const apiKey = typeof settings?.apiKey === "string" ? settings.apiKey.trim() : "";
  if (!baseURL || !apiKey) {
    return {
      found: false,
      configPath,
      baseURL: "",
      apiKey: "",
      models: [],
      mtimeMs,
      updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null,
      error: `Freecode Desktop relay settings (baseURL/apiKey) are missing from ${configPath || "opencode.json"}. Launch Freecode Desktop so it writes a live relay.`,
    };
  }
  let url = null;
  try {
    url = new URL(baseURL);
  } catch {}
  if (!url || url.protocol !== "http:") {
    return {
      found: false,
      configPath,
      baseURL: "",
      apiKey: "",
      models: [],
      mtimeMs,
      updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null,
      error: `Freecode Desktop relay baseURL is not a valid http URL: ${baseURL}`,
    };
  }
  return {
    found: true,
    configPath,
    baseURL,
    apiKey,
    models: relayModels(provider),
    mtimeMs,
    updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null,
    error: null,
  };
}

let cache = null;

export function clearRelayCache() {
  cache = null;
}

// Reads the Freecode Desktop relay config, caching by path + mtime + size so a Freecode
// relaunch (new port + key) is picked up on the next request without restarting fcroute.
export function readFreecodeRelay({ env = process.env, configPath } = {}) {
  const file = configPath ? path.resolve(configPath) : freecodeRelayConfigPath(env);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    cache = null;
    return {
      found: false,
      configPath: file,
      baseURL: "",
      apiKey: "",
      models: [],
      mtimeMs: null,
      updatedAt: null,
      error: `Freecode Desktop relay config not found at ${file}. Start Freecode Desktop, then retry.`,
    };
  }
  if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
    return cache.value;
  }
  let value;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    value = parseRelayConfig(parsed, file, stat.mtimeMs);
  } catch (err) {
    value = {
      found: false,
      configPath: file,
      baseURL: "",
      apiKey: "",
      models: [],
      mtimeMs: stat.mtimeMs,
      updatedAt: new Date(stat.mtimeMs).toISOString(),
      error: `Could not read Freecode Desktop relay config at ${file}: ${err?.message || err}`,
    };
  }
  cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, value };
  return value;
}

export function probeRelay(baseURL, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(baseURL);
    } catch {
      resolve(false);
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    let settled = false;
    const socket = net.connect({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

// Public status for the web UI and /api/freecode/status: never includes the relay key.
export async function freecodeRelayStatus({ env = process.env, configPath, probe = true } = {}) {
  const relay = readFreecodeRelay({ env, configPath });
  const status = {
    found: relay.found,
    reachable: false,
    configPath: relay.configPath,
    baseURL: relay.found ? relay.baseURL : "",
    keyPresent: Boolean(relay.apiKey),
    models: relay.found ? relay.models : [],
    updatedAt: relay.updatedAt,
    error: relay.error,
  };
  if (relay.found && probe) {
    // `probe` may be a boolean (run the real TCP probe) or an injected probe function for tests.
    const probeFn = typeof probe === "function" ? probe : probeRelay;
    status.reachable = await probeFn(relay.baseURL);
  }
  return status;
}
