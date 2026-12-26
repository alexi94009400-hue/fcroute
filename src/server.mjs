// language: JavaScript (ESM), file: src/server.mjs
// HTTP surface: OpenAI-compatible /v1/*, loopback-only admin /api/*, SSE event stream, static web UI.
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { adapters as defaultAdapters } from "./adapters/index.mjs";
import { piInfo } from "./adapters/pi.mjs";
import {
  ADAPTERS,
  PUBLIC_DIR,
  VERSION,
  assertNoRouteCollisions,
  normalizeRoute,
  serverBaseUrl,
  slugifyRouteId,
} from "./config.mjs";
import { freecodeRelayStatus } from "./freecode-relay.mjs";
import { connectPi, disconnectPi, piConnectStatus } from "./pi-connect.mjs";
import { runChatCompletion, runRouteTest } from "./proxy.mjs";
import { HttpError, safeEqual, sendError, sendJson, readJson } from "./util.mjs";

const MAX_BODY_BYTES = 48 * 1024 * 1024;
const MAX_ROUTES = 128;
const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
};

export function isLoopbackAddress(address) {
  if (!address) return false;
  const a = String(address);
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}

export function modelObject(route, nowSec = Math.floor(Date.now() / 1000)) {
  const parameters = [];
  if (route.capabilities?.tools) parameters.push("tools");
  if (route.capabilities?.reasoning) parameters.push("reasoning_effort");
  const modalities = ["text"];
  if (route.capabilities?.vision) modalities.push("image");
  const created = Date.parse(route.createdAt || "");
  return {
    id: route.id,
    object: "model",
    created: Number.isFinite(created) && created > 0 ? Math.floor(created / 1000) : nowSec,
    owned_by: "fcroute",
    name: route.name,
    context_length: route.limits?.context,
    max_completion_tokens: route.limits?.output,
    supported_parameters: parameters,
    architecture: { input_modalities: modalities, output_modalities: ["text"] },
    pricing: { prompt: String(route.pricing?.prompt ?? 0), completion: String(route.pricing?.completion ?? 0) },
    top_provider: { max_completion_tokens: route.limits?.output },
  };
}

function checkApiAuth(req, config) {
  const expected = config.server.apiKey;
  if (!expected) return;
  const header = String(req.headers.authorization || "").trim();
  const m = /^Bearer\s+(.+)$/i.exec(header);
  const token = m ? m[1].trim() : String(req.headers["x-api-key"] || "").trim();
  if (!token || !safeEqual(token, expected)) {
    throw new HttpError(401, "Invalid or missing API key. Send Authorization: Bearer <gateway key>.", {
      type: "authentication_error",
      code: "invalid_api_key",
    });
  }
}

function requireLoopback(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    throw new HttpError(403, "The admin API is only available from loopback (127.0.0.1).", { type: "permission_error", code: "loopback_only" });
  }
}

function adminHostNames(runtime, config) {
  const names = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  const bind = String(runtime?.host || config.server.host || "127.0.0.1").toLowerCase();
  if (bind && bind !== "0.0.0.0" && bind !== "::") names.add(bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind);
  return names;
}

// Blocks DNS rebinding (forged Host) and cross-site browser requests (Origin / Sec-Fetch-Site)
// against the loopback admin API. Non-browser clients (curl, tests) send neither header and pass.
function requireSafeAdminRequest(req, runtime, config) {
  const port = String(runtime?.port || config.server.port || 8787);
  const names = adminHostNames(runtime, config);
  const host = String(req.headers.host || "").toLowerCase();
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
  if (!m || !names.has(m[1]) || (m[2] && m[2] !== port)) {
    throw new HttpError(403, "Admin API requests must target this gateway's loopback address.", { type: "permission_error", code: "invalid_host" });
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let parsed = null;
    try {
      parsed = new URL(String(origin));
    } catch {}
    const originPort = parsed ? parsed.port || (parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : "") : "";
    const originHost = parsed ? String(parsed.hostname || "").toLowerCase() : "";
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !names.has(originHost) || originPort !== port) {
      throw new HttpError(403, "Cross-origin requests to the admin API are not allowed.", { type: "permission_error", code: "cross_origin_blocked" });
    }
  }
  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (site && site !== "same-origin" && site !== "none") {
    throw new HttpError(403, "Cross-site requests to the admin API are not allowed.", { type: "permission_error", code: "cross_site_blocked" });
  }
}

function readJsonLimited(req, limit = 1024 * 1024) {
  return readJson(req, limit);
}

async function buildOverview({ store, logbus, runtime, startedAt }) {
  const config = store.config;
  const webUrl = serverBaseUrl(runtime, config);
  const baseURL = `${webUrl}/v1`;
  let freecodeRelay;
  try {
    freecodeRelay = await freecodeRelayStatus();
  } catch (err) {
    freecodeRelay = { found: false, reachable: false, models: [], error: err?.message || String(err) };
  }
  let piConnection;
  try {
    piConnection = piConnectStatus({ baseURL, apiKey: config.server.apiKey, routes: config.routes });
  } catch (err) {
    piConnection = { connected: false, error: err?.message || String(err) };
  }
  return {
    name: "fcroute",
    version: VERSION,
    server: {
      host: runtime.host,
      port: runtime.port,
      webUrl,
      baseURL,
      apiKey: config.server.apiKey,
      configPath: store.path,
      startedAt: new Date(startedAt).toISOString(),
      uptimeSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
    },
    stats: logbus.stats(),
    routes: config.routes.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      adapter: r.adapter,
      enabled: r.enabled,
      aliases: r.aliases,
      limits: r.limits,
      capabilities: r.capabilities,
      pricing: r.pricing,
    })),
    adapters: [
      { id: "anthropic", label: "Anthropic Messages upstream" },
      { id: "openai", label: "OpenAI-compatible upstream" },
      { id: "pi", label: "Pi Agent" },
    ],
    pi: piInfo(),
    freecodeRelay,
    piConnection,
  };
}

function findRoute(config, id) {
  return config.routes.find((r) => r.id === id) || null;
}

function saveRoutes(store, routes) {
  const next = { ...store.config, routes };
  return store.save(next);
}

function serveStatic(res, pathname) {
  const entry = STATIC_FILES[pathname];
  if (!entry) return false;
  const filePath = path.join(PUBLIC_DIR, entry.file);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendError(res, 404, `Static file missing: ${entry.file}`, { code: "not_found" });
      return;
    }
    res.writeHead(200, {
      "content-type": entry.type,
      "content-length": data.length,
      "cache-control": "no-cache",
    });
    res.end(data);
  });
  return true;
}

export function createGatewayServer({ store, logbus, startedAt = Date.now(), runtime, adapterRegistry = defaultAdapters }) {
  const effectiveRuntime = runtime || {
    get host() { return store.config?.server?.host || "127.0.0.1"; },
    get port() { return store.config?.server?.port || 8787; },
  };

  async function handle(req, res) {
    const method = req.method || "GET";
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const rawPath = url.pathname;
    const config = store.config;

    if (rawPath === "/health" && method === "GET") {
      sendJson(res, 200, { ok: true, service: "fcroute", version: VERSION, uptimeSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)) });
      return;
    }

    if (rawPath === "/v1/models") {
      if (method !== "GET") throw new HttpError(405, "Use GET /v1/models", { code: "method_not_allowed" });
      checkApiAuth(req, config);
      const nowSec = Math.floor(Date.now() / 1000);
      sendJson(res, 200, { object: "list", data: config.routes.filter((r) => r.enabled).map((r) => modelObject(r, nowSec)) });
      return;
    }

    if (rawPath === "/v1/chat/completions") {
      if (method !== "POST") throw new HttpError(405, "Use POST /v1/chat/completions", { code: "method_not_allowed" });
      checkApiAuth(req, config);
      const body = await readJsonLimited(req, MAX_BODY_BYTES);
      await runChatCompletion({ res, body, config, logbus, adapterRegistry });
      return;
    }

    if (rawPath.startsWith("/api/")) {
      requireLoopback(req);
      requireSafeAdminRequest(req, effectiveRuntime, config);
      await handleAdmin(req, res, { store, logbus, runtime: effectiveRuntime, startedAt, adapterRegistry, method, rawPath, url });
      return;
    }

    if (method === "GET" || method === "HEAD") {
      if (rawPath === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (serveStatic(res, rawPath)) return;
    }

    throw new HttpError(404, `No route for ${method} ${rawPath}`, { code: "not_found" });
  }

  async function handleAdmin(req, res, { store, logbus, runtime, startedAt, adapterRegistry, method, rawPath, url }) {
    const config = store.config;

    if (rawPath === "/api/overview" && method === "GET") {
      sendJson(res, 200, await buildOverview({ store, logbus, runtime, startedAt }));
      return;
    }

    if (rawPath === "/api/routes" && method === "GET") {
      sendJson(res, 200, { routes: config.routes });
      return;
    }

    if (rawPath === "/api/routes" && method === "POST") {
      const body = await readJsonLimited(req);
      if (config.routes.length >= MAX_ROUTES) throw new HttpError(400, `Route limit reached (${MAX_ROUTES})`, { code: "too_many_routes" });
      if (typeof body.id !== "string" || !body.id.trim()) {
        body.id = slugifyRouteId(body.name, config.routes);
      }
      const route = normalizeRoute({ ...body, createdAt: body.createdAt });
      const routes = [...config.routes, route];
      assertNoRouteCollisions(routes);
      saveRoutes(store, routes);
      sendJson(res, 201, { ok: true, route });
      return;
    }

    if (rawPath.startsWith("/api/routes/")) {
      const rest = rawPath.slice("/api/routes/".length);

      if (rest.endsWith("/test") && method === "POST") {
        let id;
        try {
          id = decodeURIComponent(rest.slice(0, -"/test".length));
        } catch {
          throw new HttpError(400, "Malformed route id in URL", { code: "invalid_route_id" });
        }
        const route = findRoute(config, id);
        if (!route) throw new HttpError(404, `Route "${id}" not found`, { code: "route_not_found" });
        const result = await runRouteTest(route, adapterRegistry);
        sendJson(res, 200, { routeId: route.id, adapter: route.adapter, ...result });
        return;
      }

      let id;
      try {
        id = decodeURIComponent(rest);
      } catch {
        throw new HttpError(400, "Malformed route id in URL", { code: "invalid_route_id" });
      }
      const index = config.routes.findIndex((r) => r.id === id);
      if (index === -1) throw new HttpError(404, `Route "${id}" not found`, { code: "route_not_found" });

      if (method === "GET") {
        sendJson(res, 200, { route: config.routes[index] });
        return;
      }
      if (method === "PUT") {
        const body = await readJsonLimited(req);
        const existing = config.routes[index];
        const adapter = String(body.adapter ?? existing.adapter);
        const settingsBase = adapter === existing.adapter ? existing.settings || {} : {};
        const merged = {
          ...existing,
          ...body,
          id: existing.id,
          createdAt: existing.createdAt,
          settings: { ...settingsBase, ...(body.settings && typeof body.settings === "object" ? body.settings : {}) },
        };
        const route = normalizeRoute(merged);
        route.createdAt = existing.createdAt;
        const routes = config.routes.map((r, i) => (i === index ? route : r));
        assertNoRouteCollisions(routes);
        saveRoutes(store, routes);
        sendJson(res, 200, { ok: true, route });
        return;
      }
      if (method === "DELETE") {
        const routes = config.routes.filter((_, i) => i !== index);
        saveRoutes(store, routes);
        sendJson(res, 200, { ok: true, id });
        return;
      }
      throw new HttpError(405, "Use GET, PUT, or DELETE on /api/routes/:id", { code: "method_not_allowed" });
    }

    if (rawPath === "/api/logs" && method === "GET") {
      const limit = Number(url.searchParams.get("limit")) || 200;
      sendJson(res, 200, { entries: logbus.list(limit) });
      return;
    }

    if (rawPath === "/api/logs" && method === "DELETE") {
      logbus.clear();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (rawPath === "/api/events" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.socket?.setNoDelay?.(true);
      res.flushHeaders?.();
      res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
      const onLog = (entry) => {
        if (res.destroyed || res.writableEnded) return;
        try {
          res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        } catch {}
      };
      const onCleared = () => {
        if (res.destroyed || res.writableEnded) return;
        try {
          res.write(`event: cleared\ndata: {}\n\n`);
        } catch {}
      };
      logbus.on("log", onLog);
      logbus.on("cleared", onCleared);
      const ping = setInterval(() => {
        if (res.destroyed || res.writableEnded) return;
        try {
          res.write(": ping\n\n");
        } catch {}
      }, 15000);
      ping.unref?.();
      res.on("close", () => {
        clearInterval(ping);
        logbus.off("log", onLog);
        logbus.off("cleared", onCleared);
      });
      return;
    }

    if (rawPath === "/api/freecode/status" && method === "GET") {
      sendJson(res, 200, await freecodeRelayStatus());
      return;
    }

    if (rawPath === "/api/pi/status" && method === "GET") {
      const baseURL = `${serverBaseUrl(runtime, config)}/v1`;
      sendJson(res, 200, piConnectStatus({ baseURL, apiKey: config.server.apiKey, routes: config.routes }));
      return;
    }

    if (rawPath === "/api/pi/apply" && method === "POST") {
      const baseURL = `${serverBaseUrl(runtime, config)}/v1`;
      const result = connectPi({ baseURL, apiKey: config.server.apiKey, routes: config.routes });
      sendJson(res, 200, result);
      return;
    }

    if (rawPath === "/api/pi/disconnect" && method === "POST") {
      const result = disconnectPi();
      sendJson(res, 200, result);
      return;
    }

    throw new HttpError(404, `No admin endpoint for ${method} ${rawPath}`, { code: "not_found" });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = Number(err?.status) || 500;
      const message = err?.message || "Internal gateway error";
      if (status >= 500) console.error(`[fcroute] ${req.method} ${req.url} -> ${status}:`, err?.stack || err);
      if (res.headersSent) {
        try {
          res.end();
        } catch {}
        return;
      }
      sendError(res, status, message, { type: err?.type || "invalid_request_error", code: err?.code || "internal_error", param: err?.param ?? null });
    });
  });
  server.requestTimeout = 0; // long-lived SSE + agent runs
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

export { ADAPTERS };
