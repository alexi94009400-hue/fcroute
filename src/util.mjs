// language: JavaScript (ESM), file: src/util.mjs
// Shared helpers: errors, HTTP response/body utilities, small text/format helpers.
import { timingSafeEqual } from "node:crypto";

export class HttpError extends Error {
  constructor(status, message, { type = "invalid_request_error", code = null, param = null } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
  }
}

export class AdapterError extends Error {
  constructor(message, { status = 502, code = "upstream_error", type = "upstream_error" } = {}) {
    super(message);
    this.name = "AdapterError";
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

export function errorBody(message, { type, code, param } = {}) {
  return {
    error: {
      message: String(message ?? "Unknown error"),
      type: type || "invalid_request_error",
      param: param ?? null,
      code: code ?? null,
    },
  };
}

export function sendJson(res, status, data, headers = {}) {
  if (res.headersSent) {
    try { res.end(); } catch {}
    return;
  }
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

export function sendError(res, status, message, opts = {}) {
  sendJson(res, status, errorBody(message, opts));
}

export function sseWrite(res, data) {
  if (res.destroyed || res.writableEnded) return false;
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  try {
    return res.write(`data: ${payload}\n\n`);
  } catch {
    return false;
  }
}

export function readBody(req, limitBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limitBytes) {
        fail(new HttpError(413, `Request body exceeds ${Math.round(limitBytes / (1024 * 1024))} MB limit`, { code: "request_too_large" }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(new HttpError(400, `Failed to read request body: ${err.message}`, { code: "invalid_request" })));
  });
}

export async function readJson(req, limitBytes) {
  const buf = await readBody(req, limitBytes);
  if (!buf.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw new HttpError(400, `Request body is not valid JSON: ${err.message}`, { code: "invalid_json" });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object", { code: "invalid_json" });
  }
  return parsed;
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function truncate(text, max, suffix = "…") {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max)) + suffix;
}

export function oneLine(text, max = 160) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return truncate(s, max);
}

export function nowIso() {
  return new Date().toISOString();
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  return Math.min(max, Math.max(min, i));
}
