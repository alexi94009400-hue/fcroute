// language: JavaScript (ESM), file: src/logbus.mjs
// In-memory request log ring buffer + JSONL persistence + live event bus for the web UI.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_FILE_LINES = 4000;

export class LogBus extends EventEmitter {
  constructor({ dataDir, max = 500, persist = true } = {}) {
    super();
    this.setMaxListeners(0);
    this.max = max;
    this.persist = persist;
    this.dataDir = dataDir || null;
    this.file = dataDir ? path.join(dataDir, "logs.jsonl") : null;
    this.entries = []; // newest first
    this.byId = new Map();
    if (this.persist && this.file) this.#hydrate();
  }

  #hydrate() {
    let lines = [];
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = fs.readFileSync(this.file, "utf8");
      lines = raw.split("\n").filter((l) => l.trim());
    } catch {
      return;
    }
    if (!lines.length) return;
    const parsed = [];
    for (const line of lines.slice(-MAX_FILE_LINES)) {
      try {
        const entry = JSON.parse(line);
        if (!entry || typeof entry !== "object" || !entry.id) continue;
        if (entry.state === "pending") {
          entry.state = "done";
          entry.ok = false;
          entry.status = entry.status || 0;
          entry.error = entry.error || "Gateway restarted while the request was in flight";
          entry.errorCode = entry.errorCode || "interrupted";
          entry.durationMs = entry.durationMs ?? Math.max(0, Date.now() - (entry.ts || Date.now()));
        }
        parsed.push(entry);
      } catch {
        // skip malformed line
      }
    }
    for (const entry of parsed.slice(-this.max).reverse()) {
      if (this.byId.has(entry.id)) continue;
      this.entries.push(entry);
      this.byId.set(entry.id, entry);
    }
    // Compact the file if it grew well past the in-memory window.
    if (lines.length > MAX_FILE_LINES) {
      try {
        const compact = [...this.entries].reverse().map((e) => JSON.stringify(e)).join("\n") + "\n";
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, compact, "utf8");
        fs.renameSync(tmp, this.file);
      } catch {
        // non-fatal
      }
    }
  }

  start(patch = {}) {
    const now = Date.now();
    const entry = {
      id: `req_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      ts: now,
      time: new Date(now).toISOString(),
      state: "pending",
      ...patch,
    };
    this.entries.unshift(entry);
    this.byId.set(entry.id, entry);
    this.#trim();
    this.emit("log", entry);
    return entry;
  }

  finish(id, patch = {}) {
    const entry = this.byId.get(id);
    if (!entry) return null;
    Object.assign(entry, patch, { state: "done", time: entry.time });
    if (entry.durationMs === undefined || entry.durationMs === null) {
      entry.durationMs = Math.max(0, Date.now() - entry.ts);
    }
    this.emit("log", entry);
    if (this.persist && this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.appendFileSync(this.file, JSON.stringify(entry) + "\n", "utf8");
      } catch {
        // logging must never break request handling
      }
    }
    return entry;
  }

  #trim() {
    if (this.entries.length <= this.max) return;
    const removed = this.entries.splice(this.max);
    for (const entry of removed) this.byId.delete(entry.id);
  }

  list(limit = 200) {
    const n = Math.min(Math.max(1, Number(limit) || 200), this.max);
    return this.entries.slice(0, n);
  }

  clear() {
    this.entries = [];
    this.byId.clear();
    if (this.persist && this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, "", "utf8");
      } catch {
        // ignore
      }
    }
    this.emit("cleared");
  }

  stats() {
    const stats = {
      totalRequests: this.entries.length,
      okRequests: 0,
      errorRequests: 0,
      activeRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      avgDurationMs: 0,
      avgTtftMs: 0,
      lastRequestAt: null,
      perRoute: {},
    };
    let completed = 0;
    let durationSum = 0;
    let ttftCount = 0;
    let ttftSum = 0;
    for (const entry of this.entries) {
      if (!stats.lastRequestAt && entry.time) stats.lastRequestAt = entry.time;
      if (entry.state === "pending") {
        stats.activeRequests++;
        continue;
      }
      const routeKey = entry.routeId || entry.model || "unknown";
      const per = (stats.perRoute[routeKey] ||= { routeId: routeKey, name: entry.routeName || routeKey, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0 });
      per.requests++;
      if (entry.ok) {
        stats.okRequests++;
      } else {
        stats.errorRequests++;
        per.errors++;
      }
      const prompt = Number(entry.usage?.prompt_tokens) || 0;
      const completion = Number(entry.usage?.completion_tokens) || 0;
      stats.inputTokens += prompt;
      stats.outputTokens += completion;
      per.inputTokens += prompt;
      per.outputTokens += completion;
      if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)) {
        completed++;
        durationSum += entry.durationMs;
        if (typeof entry.ttftMs === "number" && entry.ttftMs > 0) {
          ttftCount++;
          ttftSum += entry.ttftMs;
        }
      }
    }
    stats.totalTokens = stats.inputTokens + stats.outputTokens;
    stats.avgDurationMs = completed ? Math.round(durationSum / completed) : 0;
    stats.avgTtftMs = ttftCount ? Math.round(ttftSum / ttftCount) : 0;
    return stats;
  }
}
