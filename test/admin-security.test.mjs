// language: JavaScript (ESM), file: test/admin-security.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ConfigStore, defaultConfig, normalizeRoute } from "../src/config.mjs";
import { LogBus } from "../src/logbus.mjs";
import { createGatewayServer } from "../src/server.mjs";

const API_KEY = "test-key-123";

async function startGateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-sec-"));
  const file = path.join(dir, "config.json");
  const base = defaultConfig();
  const cfg = {
    version: 1,
    server: { host: "127.0.0.1", port: 8787, apiKey: API_KEY },
    routes: [normalizeRoute({ createdAt: base.routes[0].createdAt, id: "p", adapter: "pi" })],
  };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  const store = new ConfigStore(file);
  store.load();
  const logbus = new LogBus({ dataDir: path.join(dir, "data") });
  const runtime = { host: "127.0.0.1", port: 0 };
  const server = createGatewayServer({ store, logbus, runtime, startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  runtime.port = port;
  return {
    port,
    store,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Raw http.request so the test controls the Host header (fetch/undici does not allow forging it).
function rawRequest(port, { method = "GET", path: reqPath = "/api/overview", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("admin API: forged Host header (DNS rebinding) is rejected", async () => {
  const gw = await startGateway();
  try {
    const normal = await rawRequest(gw.port, { headers: { Host: `127.0.0.1:${gw.port}` } });
    assert.equal(normal.status, 200);
    assert.equal(normal.json.server.apiKey, API_KEY);

    for (const host of ["evil.example:8787", `evil.example:${gw.port}`, `127.0.0.1:9999`, "127.0.0.1.evil.example"] ) {
      const res = await rawRequest(gw.port, { headers: { Host: host } });
      assert.equal(res.status, 403, `Host ${host} must be rejected`);
      assert.equal(res.json.error.code, "invalid_host");
      assert.equal(JSON.stringify(res.json).includes(API_KEY), false);
    }

    const localhost = await rawRequest(gw.port, { headers: { Host: `localhost:${gw.port}` } });
    assert.equal(localhost.status, 200);
    const noPort = await rawRequest(gw.port, { headers: { Host: "127.0.0.1" } });
    assert.equal(noPort.status, 200, "Host without an explicit port is accepted");
  } finally {
    await gw.close();
  }
});

test("admin API: cross-origin and cross-site browser requests are rejected", async () => {
  const gw = await startGateway();
  try {
    // Same-origin baseline: invalid route id proves the request reached validation (400, not 403) without mutating anything.
    const badBody = JSON.stringify({ id: "bad id!", name: "x", adapter: "pi" });
    const sameOrigin = await rawRequest(gw.port, {
      method: "POST",
      path: "/api/routes",
      headers: {
        Host: `127.0.0.1:${gw.port}`,
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${gw.port}`,
        "Sec-Fetch-Site": "same-origin",
      },
      body: badBody,
    });
    assert.equal(sameOrigin.status, 400);
    assert.equal(sameOrigin.json.error.code, "invalid_route_id");

    // Cross-origin POST (what a malicious page would send) is blocked before the handler runs.
    const evilOrigin = await rawRequest(gw.port, {
      method: "POST",
      path: "/api/routes",
      headers: { Host: `127.0.0.1:${gw.port}`, "Content-Type": "text/plain", Origin: "https://evil.example" },
      body: badBody,
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.json.error.code, "cross_origin_blocked");

    // Origin pointing at loopback but a different port is still cross-origin.
    const wrongPortOrigin = await rawRequest(gw.port, {
      method: "POST",
      path: "/api/routes",
      headers: { Host: `127.0.0.1:${gw.port}`, Origin: "http://127.0.0.1:9999" },
      body: badBody,
    });
    assert.equal(wrongPortOrigin.status, 403);
    assert.equal(wrongPortOrigin.json.error.code, "cross_origin_blocked");

    // Origin: null (sandboxed iframe / file://) is rejected.
    const nullOrigin = await rawRequest(gw.port, { headers: { Host: `127.0.0.1:${gw.port}`, Origin: "null" } });
    assert.equal(nullOrigin.status, 403);

    // Browsers tag cross-site navigations/fetches with Sec-Fetch-Site even without Origin on GET.
    const crossSiteGet = await rawRequest(gw.port, { headers: { Host: `127.0.0.1:${gw.port}`, "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossSiteGet.status, 403);
    assert.equal(crossSiteGet.json.error.code, "cross_site_blocked");
    const sameSiteGet = await rawRequest(gw.port, { headers: { Host: `127.0.0.1:${gw.port}`, "Sec-Fetch-Site": "same-origin" } });
    assert.equal(sameSiteGet.status, 200);

    // Non-browser clients (curl, tests) send neither Origin nor Sec-Fetch-Site and keep working.
    const nonBrowser = await rawRequest(gw.port, { headers: { Host: `127.0.0.1:${gw.port}` } });
    assert.equal(nonBrowser.status, 200);

    // Nothing was created by any of the rejected/probe requests.
    assert.deepEqual(gw.store.config.routes.map((r) => r.id), ["p"]);
  } finally {
    await gw.close();
  }
});

test("admin API: localhost Origin is treated as same-origin", async () => {
  const gw = await startGateway();
  try {
    const res = await rawRequest(gw.port, {
      method: "POST",
      path: "/api/routes",
      headers: {
        Host: `localhost:${gw.port}`,
        "Content-Type": "application/json",
        Origin: `http://localhost:${gw.port}`,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ id: "bad id!" }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "invalid_route_id");
  } finally {
    await gw.close();
  }
});
