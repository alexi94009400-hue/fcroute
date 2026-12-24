#!/usr/bin/env node
// language: JavaScript (ESM), file: src/index.mjs
// fcroute entry point: load config, start HTTP server, print the connect banner.
import path from "node:path";
import { ConfigStore, DEFAULT_CONFIG_PATH, VERSION, serverBaseUrl } from "./config.mjs";
import { LogBus } from "./logbus.mjs";
import { createGatewayServer } from "./server.mjs";
import { piInfo } from "./adapters/pi.mjs";

const store = new ConfigStore();
let config;
try {
  config = store.load();
} catch (err) {
  console.error(`[fcroute] ${err.message}`);
  process.exit(1);
}

const dataDir = path.join(path.dirname(store.path), "data");
const logbus = new LogBus({ dataDir });
const startedAt = Date.now();
const runtime = {
  host: process.env.FCROUTE_HOST || config.server.host,
  port: Number(process.env.FCROUTE_PORT) || config.server.port,
};

const server = createGatewayServer({ store, logbus, startedAt, runtime });

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") console.error(`[fcroute] Port ${runtime.port} is already in use. Set FCROUTE_PORT or change server.port in ${store.path}.`);
  else console.error("[fcroute] Server error:", err);
  process.exit(1);
});

server.listen(runtime.port, runtime.host, () => {
  const addr = server.address();
  if (addr && typeof addr === "object") {
    runtime.port = addr.port;
    runtime.host = addr.address;
  }
  const webUrl = serverBaseUrl(runtime, store.config);
  const enabled = store.config.routes.filter((r) => r.enabled);
  const pi = piInfo();
  const lines = [
    `fcroute ${VERSION}`,
    `  gateway   ${webUrl}/v1`,
    `  web ui    ${webUrl}`,
    `  api key   ${store.config.server.apiKey}`,
    ``,
    `  models    ${enabled.length ? enabled.map((r) => `${r.id} (${r.adapter})`).join(", ") : "(none enabled)"}`,
    `  pi        ${pi.detected ? `v${pi.version || "?"} at ${pi.cli}` : "not found"}`,
    `  config    ${store.path}`,
    ``,
    `  connect   open the web ui -> Connect pi, or POST ${webUrl}/api/pi/apply`,
  ];
  console.log(lines.join("\n"));
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n[fcroute] ${signal} received, shutting down`);
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
