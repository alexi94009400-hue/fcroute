// language: JavaScript (ESM), file: src/pi-connect.mjs
// Registers this gateway as a provider in pi's ~/.pi/agent/models.json:
//   providers.freecode = { name, baseUrl: <gateway>/v1, api: "openai-completions", apiKey, models: [...] }
// pi's /model picker then lists DeepSeek 4.1 Flash 12-14 and Muse Ember 1.1 under [freecode].
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT_DIR } from "./config.mjs";
import { HttpError, nowIso } from "./util.mjs";

export const PI_PROVIDER_ID = "freecode";
export const PI_PROVIDER_NAME = "Freecode Desktop (fcroute)";

export function piPaths(env = process.env) {
  const home = env.FCROUTE_HOME ? path.resolve(env.FCROUTE_HOME) : os.homedir();
  const agentDir = env.FCROUTE_PI_DIR ? path.resolve(env.FCROUTE_PI_DIR) : path.join(home, ".pi", "agent");
  return {
    agentDir,
    modelsPath: path.join(agentDir, "models.json"),
    backupDir: path.join(ROOT_DIR, "data", "backups"),
  };
}

// Routes exposed to pi: enabled routes that are not themselves the pi agent adapter (no recursion).
export function piExposedRoutes(routes) {
  return (Array.isArray(routes) ? routes : []).filter((r) => r && r.enabled && r.adapter !== "pi");
}

function perMillion(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Number((n * 1e6).toFixed(6));
}

export function buildPiModels(routes) {
  return piExposedRoutes(routes).map((r) => {
    const model = {
      id: r.id,
      name: r.name || r.id,
      input: r.capabilities?.vision ? ["text", "image"] : ["text"],
      reasoning: Boolean(r.capabilities?.reasoning),
      cost: {
        input: perMillion(r.pricing?.prompt),
        output: perMillion(r.pricing?.completion),
        cacheRead: 0,
        cacheWrite: 0,
      },
      contextWindow: Number(r.limits?.context) || 200000,
      maxTokens: Number(r.limits?.output) || 32768,
    };
    return model;
  });
}

// Compares the metadata that matters to pi (name, modalities, reasoning, cost, limits), so a
// capability or limit change on a route shows "Needs update" instead of a stale "In sync".
function modelFingerprint(m) {
  if (!m || typeof m !== "object") return null;
  const cost = m.cost && typeof m.cost === "object" ? m.cost : {};
  return JSON.stringify({
    id: String(m.id ?? ""),
    name: String(m.name ?? m.id ?? ""),
    input: Array.isArray(m.input) ? m.input.map(String) : ["text"],
    reasoning: Boolean(m.reasoning),
    cost: {
      input: Number(cost.input) || 0,
      output: Number(cost.output) || 0,
      cacheRead: Number(cost.cacheRead) || 0,
      cacheWrite: Number(cost.cacheWrite) || 0,
    },
    contextWindow: Number(m.contextWindow) || 0,
    maxTokens: Number(m.maxTokens) || 0,
  });
}

export function buildPiProvider({ baseURL, apiKey, routes }) {
  return {
    name: PI_PROVIDER_NAME,
    baseUrl: baseURL,
    api: "openai-completions",
    apiKey,
    models: buildPiModels(routes),
  };
}

function readModelsFile(file) {
  if (!fs.existsSync(file)) return { exists: false, data: { providers: {} } };
  let parsed;
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new HttpError(500, `pi models.json at ${file} could not be parsed (${err.message}). Refusing to overwrite it.`, { code: "pi_models_parse_failed" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(500, `pi models.json at ${file} is not a JSON object. Refusing to overwrite it.`, { code: "pi_models_parse_failed" });
  }
  if (parsed.providers === undefined) parsed.providers = {};
  if (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) {
    throw new HttpError(500, `pi models.json at ${file} has a non-object "providers" entry. Refusing to overwrite it.`, { code: "pi_models_parse_failed" });
  }
  return { exists: true, data: parsed };
}

function writeModelsFile(file, data, backupDir) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = null;
  if (fs.existsSync(file)) {
    fs.mkdirSync(backupDir, { recursive: true });
    backup = path.join(backupDir, `models.json.${Date.now()}.bak`);
    fs.copyFileSync(file, backup);
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    JSON.parse(fs.readFileSync(tmp, "utf8"));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw new HttpError(500, `Could not verify the new pi models.json: ${err.message}`, { code: "pi_models_write_failed" });
  }
  fs.renameSync(tmp, file);
  return backup;
}

export function connectPi({ baseURL, apiKey, routes, paths = piPaths() }) {
  if (typeof baseURL !== "string" || !/^https?:\/\//.test(baseURL)) {
    throw new HttpError(400, "Gateway baseURL is invalid", { code: "invalid_base_url" });
  }
  if (typeof apiKey !== "string" || !/^[!-~]{1,1024}$/.test(apiKey)) {
    throw new HttpError(400, "Gateway API key is empty or contains invalid characters", { code: "invalid_api_key" });
  }
  const provider = buildPiProvider({ baseURL, apiKey, routes });
  if (!provider.models.length) {
    throw new HttpError(400, "No enabled routes to expose to pi. Enable at least one non-pi route first.", { code: "no_routes" });
  }
  const { exists, data } = readModelsFile(paths.modelsPath);
  const replacedExisting = Boolean(data.providers[PI_PROVIDER_ID]);
  data.providers[PI_PROVIDER_ID] = provider;
  const backup = writeModelsFile(paths.modelsPath, data, paths.backupDir);
  return {
    ok: true,
    file: paths.modelsPath,
    backup,
    providerId: PI_PROVIDER_ID,
    name: provider.name,
    baseURL: provider.baseUrl,
    models: provider.models.map((m) => m.id),
    modelDetails: provider.models,
    replacedExisting,
    createdFile: !exists,
    totalProviders: Object.keys(data.providers).length,
    updatedAt: nowIso(),
  };
}

export function disconnectPi({ paths = piPaths() } = {}) {
  if (!fs.existsSync(paths.modelsPath)) return { ok: true, removed: 0, file: paths.modelsPath, fileExists: false };
  const { data } = readModelsFile(paths.modelsPath);
  if (!data.providers[PI_PROVIDER_ID]) return { ok: true, removed: 0, file: paths.modelsPath, fileExists: true, remainingProviders: Object.keys(data.providers).length };
  delete data.providers[PI_PROVIDER_ID];
  const backup = writeModelsFile(paths.modelsPath, data, paths.backupDir);
  return {
    ok: true,
    removed: 1,
    file: paths.modelsPath,
    backup,
    fileExists: true,
    remainingProviders: Object.keys(data.providers).length,
  };
}

// Never returns the gateway key or pi's stored provider key.
export function piConnectStatus({ baseURL, apiKey, routes, paths = piPaths() }) {
  const expectedModels = buildPiModels(routes);
  const expectedIds = expectedModels.map((m) => m.id);
  const status = {
    providerId: PI_PROVIDER_ID,
    agentDir: paths.agentDir,
    modelsPath: paths.modelsPath,
    fileExists: fs.existsSync(paths.modelsPath),
    connected: false,
    matchesGateway: undefined,
    inSync: false,
    expectedModels: expectedIds,
    provider: null,
    error: null,
  };
  if (!status.fileExists) return status;
  try {
    const { data } = readModelsFile(paths.modelsPath);
    const provider = data.providers[PI_PROVIDER_ID];
    if (!provider || typeof provider !== "object") return status;
    const rawModels = Array.isArray(provider.models) ? provider.models : [];
    const storedModels = rawModels.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean);
    status.connected = true;
    status.provider = {
      id: PI_PROVIDER_ID,
      name: typeof provider.name === "string" ? provider.name : "",
      baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : "",
      api: typeof provider.api === "string" ? provider.api : "",
      models: storedModels,
      keyPresent: typeof provider.apiKey === "string" && provider.apiKey.length > 0,
    };
    status.matchesGateway =
      baseURL === undefined
        ? undefined
        : typeof provider.baseUrl === "string" && provider.baseUrl === baseURL && (apiKey === undefined || provider.apiKey === apiKey);
    status.inSync =
      rawModels.length === expectedModels.length &&
      expectedModels.every((expected) => {
        const stored = rawModels.find((m) => m && typeof m === "object" && m.id === expected.id);
        return Boolean(stored) && modelFingerprint(stored) === modelFingerprint(expected);
      });
  } catch (err) {
    status.error = err?.message || String(err);
  }
  return status;
}
