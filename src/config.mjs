// language: JavaScript (ESM), file: src/config.mjs
// Gateway configuration: defaults, normalization/validation, atomic persistence.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError, clampInt, nowIso } from "./util.mjs";

export const VERSION = "1.0.0";
export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PUBLIC_DIR = path.join(ROOT_DIR, "public");
export const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, "config.json");

// Model ids exposed by the gateway (letters, digits, . _ + : / @ ~ -).
export const MODEL_ID_RE = /^[~a-zA-Z0-9_][a-zA-Z0-9._+:/@~-]{0,218}$/;
export const ADAPTERS = ["anthropic", "openai", "pi"];
export const PROMPT_MODES = ["transcript", "last", "full"];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const MAX_SYSTEM_PROMPT_CHARS = 16000;

export function adapterDefaultSettings(adapter) {
  switch (adapter) {
    case "pi":
      return {
        provider: "",
        model: "",
        thinking: "",
        promptMode: "transcript",
        systemPrompt: "",
        noExtensions: true,
        noMcp: true,
        noSkills: true,
        noTools: false,
        noContextFiles: false,
        noSession: true,
        cwd: "",
        cwdFromRequest: true,
        timeoutMs: 300000,
        cliPath: "",
      };
    case "openai":
      return { baseURL: "", apiKey: "", model: "", timeoutMs: 300000 };
    case "anthropic":
      return { discover: "freecode", baseURL: "", apiKey: "", model: "", maxTokens: 0, timeoutMs: 300000, relayConfigPath: "" };
    default:
      return {};
  }
}

// Default routes mirror the two models Freecode Desktop relays (DeepSeek 4.1 Flash 12-14 as
// "free", Muse Ember 1.1 as "muse-ember"). Port + relay key are discovered at request time.
export function defaultConfig() {
  const now = nowIso();
  return {
    version: 1,
    server: {
      host: "127.0.0.1",
      port: 8787,
      apiKey: randomBytes(24).toString("hex"),
    },
    routes: [
      {
        id: "free",
        name: "DeepSeek 4.1 Flash 12-14",
        description: "Freecode Desktop relay · DeepSeek 4.1 Flash 12-14. Translated from OpenAI chat/completions to Anthropic Messages.",
        adapter: "anthropic",
        enabled: true,
        aliases: ["deepseek", "deepseek-4.1-flash"],
        limits: { context: 200000, output: 32768 },
        capabilities: { tools: true, vision: true, reasoning: false },
        pricing: { prompt: 0, completion: 0 },
        settings: { ...adapterDefaultSettings("anthropic"), model: "free" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "muse-ember",
        name: "Muse Ember 1.1",
        description: "Freecode Desktop relay · Muse Ember 1.1. Translated from OpenAI chat/completions to Anthropic Messages.",
        adapter: "anthropic",
        enabled: true,
        aliases: ["muse", "muse-ember-1.1"],
        limits: { context: 200000, output: 32768 },
        capabilities: { tools: true, vision: true, reasoning: false },
        pricing: { prompt: 0, completion: 0 },
        settings: { ...adapterDefaultSettings("anthropic"), model: "muse-ember" },
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
}

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
}

function boolOr(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

export function normalizeBaseUrl(input) {
  let raw = String(input ?? "").trim();
  if (!raw) throw new HttpError(400, "settings.baseURL is required for the OpenAI-compatible adapter", { code: "invalid_settings" });
  if (/[?#\\]/.test(raw)) throw new HttpError(400, "settings.baseURL must not contain a query, fragment, or backslash", { code: "invalid_settings" });
  raw = raw.replace(/\/+$/, "").replace(/\/(chat\/completions|models)$/i, "").replace(/\/+$/, "");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, `settings.baseURL is not a valid URL: ${raw}`, { code: "invalid_settings" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(400, "settings.baseURL must use http:// or https://", { code: "invalid_settings" });
  }
  if (url.username || url.password) throw new HttpError(400, "settings.baseURL must not embed credentials", { code: "invalid_settings" });
  const pathname = url.pathname.replace(/\/+$/, "");
  return url.origin + (pathname && pathname !== "/" ? pathname : "/v1");
}

export function normalizeSettings(adapter, raw) {
  const out = adapterDefaultSettings(adapter);
  const src = raw && typeof raw === "object" ? raw : {};
  if (adapter === "pi") {
    out.provider = cleanText(src.provider, 80);
    out.model = cleanText(src.model, 160);
    out.thinking = THINKING_LEVELS.includes(src.thinking) ? src.thinking : "";
    out.promptMode = PROMPT_MODES.includes(src.promptMode) ? src.promptMode : "transcript";
    out.systemPrompt = typeof src.systemPrompt === "string" ? src.systemPrompt.slice(0, MAX_SYSTEM_PROMPT_CHARS) : "";
    out.noExtensions = boolOr(src.noExtensions, true);
    out.noMcp = boolOr(src.noMcp, true);
    out.noSkills = boolOr(src.noSkills, true);
    out.noTools = boolOr(src.noTools, false);
    out.noContextFiles = boolOr(src.noContextFiles, false);
    out.noSession = boolOr(src.noSession, true);
    out.cwd = cleanText(src.cwd, 400);
    out.cwdFromRequest = boolOr(src.cwdFromRequest, true);
    out.timeoutMs = clampInt(src.timeoutMs, 300000, 1000, 3600000);
    out.cliPath = cleanText(src.cliPath, 400);
    if (out.provider && !out.model) {
      throw new HttpError(400, "Pi settings: \"provider\" requires \"model\" (or use provider/model in the model field)", { code: "invalid_settings", param: "settings.provider" });
    }
  } else if (adapter === "openai") {
    out.baseURL = normalizeBaseUrl(src.baseURL);
    out.apiKey = typeof src.apiKey === "string" ? src.apiKey.trim().slice(0, 4096) : "";
    out.model = cleanText(src.model, 200);
    out.timeoutMs = clampInt(src.timeoutMs, 300000, 1000, 3600000);
  } else if (adapter === "anthropic") {
    // Default is discovery; only an explicit value can clear it (then baseURL becomes required).
    if ("discover" in src) out.discover = src.discover === "freecode" ? "freecode" : "";
    out.relayConfigPath = cleanText(src.relayConfigPath, 400);
    // Anthropic-compatible endpoints are often pasted as `.../v1/messages`; the adapter appends `/messages` itself.
    const rawBase = typeof src.baseURL === "string" ? src.baseURL.trim().replace(/\/messages\/?$/i, "") : "";
    if (rawBase) out.baseURL = normalizeBaseUrl(rawBase);
    else if (out.discover !== "freecode") {
      throw new HttpError(400, 'settings.baseURL is required for the Anthropic adapter unless settings.discover is "freecode"', { code: "invalid_settings", param: "settings.baseURL" });
    }
    out.apiKey = typeof src.apiKey === "string" ? src.apiKey.trim().slice(0, 4096) : "";
    out.model = cleanText(src.model, 200);
    out.maxTokens = clampInt(src.maxTokens, 0, 0, 10_000_000);
    out.timeoutMs = clampInt(src.timeoutMs, 300000, 1000, 3600000);
  }
  return out;
}

export function normalizeRoute(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Route payload must be an object", { code: "invalid_route" });
  }
  const adapter = String(input.adapter ?? "pi").trim();
  if (!ADAPTERS.includes(adapter)) {
    throw new HttpError(400, `Unknown adapter "${adapter}". Available: ${ADAPTERS.join(", ")}`, { code: "invalid_adapter", param: "adapter" });
  }
  const id = String(input.id ?? "").trim();
  if (!MODEL_ID_RE.test(id)) {
    throw new HttpError(400, `Route id "${id}" is not a valid model id (letters, digits, . _ + : / @ ~ -, max 219 chars, no leading dash)`, { code: "invalid_route_id", param: "id" });
  }
  const name = cleanText(input.name, 80) || id;
  const description = cleanText(input.description, 300);
  const enabled = input.enabled !== false;

  const aliasSource = Array.isArray(input.aliases)
    ? input.aliases
    : typeof input.aliases === "string"
      ? input.aliases.split(/[,\s]+/)
      : [];
  const aliases = [...new Set(aliasSource.map((a) => String(a ?? "").trim()).filter(Boolean))];
  for (const alias of aliases) {
    if (!MODEL_ID_RE.test(alias)) {
      throw new HttpError(400, `Alias "${alias}" is not a valid model id`, { code: "invalid_alias", param: "aliases" });
    }
    if (alias === id) throw new HttpError(400, "Aliases must differ from the route id", { code: "invalid_alias", param: "aliases" });
  }

  const limitsIn = input.limits && typeof input.limits === "object" ? input.limits : {};
  const limits = {
    context: clampInt(limitsIn.context, 200000, 256, 100_000_000),
    output: clampInt(limitsIn.output, 32768, 1, 10_000_000),
  };
  const capsIn = input.capabilities && typeof input.capabilities === "object" ? input.capabilities : {};
  const capabilities = {
    tools: capsIn.tools === true,
    vision: capsIn.vision === true,
    reasoning: capsIn.reasoning === true,
  };
  const priceIn = input.pricing && typeof input.pricing === "object" ? input.pricing : {};
  const price = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  const pricing = { prompt: price(priceIn.prompt), completion: price(priceIn.completion) };

  const settings = normalizeSettings(adapter, input.settings);
  const now = nowIso();
  return {
    id,
    name,
    description,
    adapter,
    enabled,
    aliases,
    limits,
    capabilities,
    pricing,
    settings,
    createdAt: typeof input.createdAt === "string" && input.createdAt ? input.createdAt : now,
    updatedAt: now,
  };
}

// Throws if any route id or alias collides with another route's id or alias.
export function assertNoRouteCollisions(routes) {
  const owner = new Map();
  for (const route of routes) {
    for (const name of [route.id, ...(route.aliases || [])]) {
      const key = name;
      if (owner.has(key) && owner.get(key) !== route.id) {
        throw new HttpError(409, `Model id/alias "${key}" is already used by route "${owner.get(key)}"`, { code: "route_conflict", param: "id" });
      }
      owner.set(key, route.id);
    }
  }
}

export function slugifyRouteId(input, routes = []) {
  const base = String(input || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const taken = new Set(routes.flatMap((r) => [r.id, ...(r.aliases || [])]));
  if (!base || !MODEL_ID_RE.test(base)) {
    let n = routes.length + 1;
    while (taken.has(`model-${n}`)) n++;
    return `model-${n}`;
  }
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function defaultApiKey() {
  return randomBytes(24).toString("hex");
}

export class ConfigStore {
  constructor(configPath = process.env.FCROUTE_CONFIG ? path.resolve(process.env.FCROUTE_CONFIG) : DEFAULT_CONFIG_PATH) {
    this.path = configPath;
    this.config = null;
  }

  load() {
    if (!fs.existsSync(this.path)) {
      const cfg = defaultConfig();
      this.#write(cfg);
      this.config = cfg;
      return cfg;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.path, "utf8"));
    } catch (err) {
      throw new Error(`Cannot parse config at ${this.path}: ${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Config at ${this.path} must be a JSON object`);
    }
    const draft = defaultConfig();
    const serverIn = parsed.server && typeof parsed.server === "object" ? parsed.server : {};
    const server = {
      host: typeof serverIn.host === "string" && serverIn.host.trim() ? serverIn.host.trim() : draft.server.host,
      port: clampInt(serverIn.port, draft.server.port, 1, 65535),
      apiKey:
        typeof serverIn.apiKey === "string" && /^[!-~]{1,1024}$/.test(serverIn.apiKey)
          ? serverIn.apiKey
          : draft.server.apiKey,
    };
    const routesIn = Array.isArray(parsed.routes) ? parsed.routes : draft.routes;
    const routes = routesIn.map((route, index) => {
      try {
        return normalizeRoute(route);
      } catch (err) {
        throw new Error(`Invalid route at routes[${index}]${route?.id ? ` (${route.id})` : ""}: ${err.message}`);
      }
    });
    try {
      assertNoRouteCollisions(routes);
    } catch (err) {
      throw new Error(`Config at ${this.path}: ${err.message}`);
    }
    const cfg = { version: 1, server, routes };
    const needsSave =
      parsed.version !== 1 ||
      server.apiKey !== serverIn.apiKey ||
      server.host !== serverIn.host ||
      server.port !== serverIn.port ||
      !Array.isArray(parsed.routes);
    if (needsSave) this.#write(cfg);
    this.config = cfg;
    return cfg;
  }

  save(next) {
    this.#write(next);
    this.config = next;
    return next;
  }

  #write(cfg) {
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.path);
  }
}

export function serverBaseUrl(runtime, config) {
  const host = runtime?.host || config.server.host || "127.0.0.1";
  const port = runtime?.port || config.server.port || 8787;
  const hostPart = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host === "::1" ? "[::1]" : host;
  return `http://${hostPart}:${port}`;
}
