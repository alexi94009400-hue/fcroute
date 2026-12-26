// language: JavaScript (ESM), file: src/adapters/pi.mjs
// Pi coding agent adapter: one ephemeral `pi --mode rpc` child per request, strict JSONL on stdout.
// Emits: {type:"text"|"reasoning", delta} while streaming, then one {type:"finish", reason, usage, tools, error?}.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterError, HttpError, truncate } from "../util.mjs";

export const id = "pi";
export const label = "Pi Agent";

const MAX_IMAGES = 8;
const MAX_TOOL_RESULT_CHARS = 4000;
const CLI_REL = ["node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"];

// Resolved per call so FCROUTE_HOME (used by tests and portable installs) applies to the pi adapter too.
function homeDir() {
  return process.env.FCROUTE_HOME ? path.resolve(process.env.FCROUTE_HOME) : os.homedir();
}

function expandHome(p) {
  if (!p) return p;
  const home = homeDir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

export function piCliCandidates(cliPath = "") {
  const list = [];
  if (cliPath) list.push(expandHome(cliPath));
  const agentDir = path.join(homeDir(), ".pi", "agent");
  try {
    const current = fs.readFileSync(path.join(agentDir, "install", "current-version"), "utf8").trim();
    if (current) list.push(path.join(agentDir, "install", "releases", current, ...CLI_REL));
  } catch {}
  try {
    const releases = path.join(agentDir, "install", "releases");
    const versions = fs.readdirSync(releases).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) list.push(path.join(releases, v, ...CLI_REL));
  } catch {}
  list.push(path.join(agentDir, "bin", "pi-launcher.js"));
  return [...new Set(list)];
}

export function resolvePiCli(settings = {}) {
  if (settings.cliPath) {
    const explicit = expandHome(settings.cliPath);
    if (fs.existsSync(explicit)) return explicit;
    throw new AdapterError(`Pi CLI not found at configured path: ${explicit}`, { status: 500, code: "pi_cli_missing" });
  }
  for (const candidate of piCliCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new AdapterError(
    "Pi CLI not found. Install pi (https://pi.dev) or set the Pi CLI path in the route settings.",
    { status: 500, code: "pi_cli_missing" },
  );
}

export function piInfo() {
  const agentDir = path.join(homeDir(), ".pi", "agent");
  let version = null;
  try {
    version = fs.readFileSync(path.join(agentDir, "install", "current-version"), "utf8").trim();
  } catch {}
  const cli = piCliCandidates().find((c) => fs.existsSync(c)) || null;
  return { detected: Boolean(cli), cli, version, agentDir };
}

// ---------- message flattening ----------

function parseImageUrl(url) {
  if (typeof url !== "string") return null;
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(url.trim());
  if (!m) return null;
  const data = m[2].replace(/\s+/g, "");
  if (!data) return null;
  return { type: "image", mimeType: m[1].toLowerCase(), data };
}

function contentParts(content) {
  if (typeof content === "string") return { text: content, images: [] };
  if (content == null) return { text: "", images: [] };
  if (!Array.isArray(content)) return { text: String(content), images: [] };
  const texts = [];
  const images = [];
  for (const part of content) {
    if (part == null) continue;
    if (typeof part === "string") {
      texts.push(part);
    } else if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      if (typeof part.text === "string") texts.push(part.text);
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const img = parseImageUrl(url);
      if (img) images.push(img);
    } else if (part.type === "image" && part.source?.data) {
      images.push({ type: "image", mimeType: part.source.media_type || "image/png", data: String(part.source.data) });
    }
  }
  return { text: texts.join("\n"), images };
}

export function buildPrompt(settings, messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new HttpError(400, "\"messages\" must be a non-empty array", { code: "invalid_messages", param: "messages" });
  }
  const mode = settings?.promptMode || "transcript";
  const norm = messages.map((m, i) => {
    if (!m || typeof m !== "object") {
      throw new HttpError(400, `messages[${i}] must be an object`, { code: "invalid_messages", param: "messages" });
    }
    let role = String(m.role || "user").toLowerCase();
    if (role === "developer") role = "system";
    if (role === "function") role = "tool";
    if (!["system", "user", "assistant", "tool"].includes(role)) {
      throw new HttpError(400, `messages[${i}].role "${m.role}" is not supported`, { code: "invalid_messages", param: "messages" });
    }
    const { text, images } = contentParts(m.content);
    return { role, text, images, toolCalls: m.tool_calls, name: m.name || "" };
  });

  const lastUserIdx = norm.map((m) => m.role).lastIndexOf("user");
  if (lastUserIdx === -1) {
    throw new HttpError(400, "Request must contain at least one user message", { code: "invalid_messages", param: "messages" });
  }
  const lastUser = norm[lastUserIdx];
  const images = lastUser.images.slice(0, MAX_IMAGES);

  const blocks = [];
  if (mode === "last") {
    if (!lastUser.text.trim() && images.length === 0) {
      throw new HttpError(400, "The last user message has no text or image content", { code: "invalid_messages", param: "messages" });
    }
    if (lastUser.text.trim()) blocks.push({ role: "user", text: lastUser.text.trim() });
  } else {
    for (const m of norm) {
      if (m.role === "system") {
        if (mode === "full" && m.text.trim()) blocks.push({ role: "system", text: m.text.trim() });
      } else if (m.role === "user") {
        if (m.text.trim()) blocks.push({ role: "user", text: m.text.trim() });
      } else if (m.role === "assistant") {
        let text = m.text.trim();
        if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
          const calls = m.toolCalls.map((tc) => {
            const fn = tc?.function || tc || {};
            const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
            return `${fn.name || "tool"}(${truncate(args || "{}", 500)})`;
          });
          text = [text, `[assistant called tools: ${calls.join("; ")}]`].filter(Boolean).join("\n");
        }
        if (text) blocks.push({ role: "assistant", text });
      } else if (m.role === "tool") {
        const name = m.name ? ` ${m.name}` : "";
        blocks.push({ role: "tool", text: `[tool result${name}]\n${truncate(m.text.trim(), MAX_TOOL_RESULT_CHARS)}` });
      }
    }
  }

  let prompt;
  if (blocks.length === 0) {
    prompt = lastUser.text.trim();
  } else if (blocks.length === 1 && blocks[0].role === "user") {
    prompt = blocks[0].text;
  } else {
    prompt = blocks
      .map((b) => {
        if (b.role === "user") return `[user]\n${b.text}`;
        if (b.role === "assistant") return `[assistant]\n${b.text}`;
        if (b.role === "system") return `[system]\n${b.text}`;
        return b.text;
      })
      .join("\n\n");
  }

  if (!prompt.trim() && images.length === 0) {
    throw new HttpError(400, "No text or image content found in the request", { code: "invalid_messages", param: "messages" });
  }
  if (!prompt.trim() && images.length > 0) prompt = "See the attached image.";
  return {
    prompt,
    images,
    stats: { messages: norm.length, promptChars: prompt.length, images: images.length },
  };
}

// ---------- working directory ----------

export function detectCwdFromText(text) {
  if (!text) return null;
  const re = /(?:working directory|current working directory|current directory|cwd)\s*[:=]\s*[`"']?([^\r\n`"']+)/gi;
  let m;
  while ((m = re.exec(text))) {
    const candidate = m[1].trim().replace(/[.,;]+$/, "");
    if (!candidate || candidate.length > 260) continue;
    if (!(/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("/") || candidate.startsWith("\\\\"))) continue;
    try {
      if (fs.statSync(candidate).isDirectory()) return path.resolve(candidate);
    } catch {
      // keep scanning
    }
  }
  return null;
}

export function resolveCwd(settings, messages) {
  if (settings.cwd) {
    const p = path.resolve(expandHome(settings.cwd));
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
    throw new AdapterError(`Configured pi working directory does not exist: ${p}`, { status: 500, code: "pi_cwd_missing" });
  }
  if (settings.cwdFromRequest !== false && Array.isArray(messages)) {
    const systemText = messages
      .filter((m) => m && typeof m === "object" && (m.role === "system" || m.role === "developer"))
      .map((m) => contentParts(m.content).text)
      .join("\n");
    const detected = detectCwdFromText(systemText);
    if (detected) return detected;
  }
  return process.cwd();
}

// ---------- process args ----------

export function buildArgs(cliPath, settings) {
  const args = [cliPath, "--mode", "rpc"];
  if (settings.noSession !== false) args.push("--no-session");
  if (settings.noExtensions) args.push("--no-extensions");
  if (settings.noMcp) args.push("--no-mcp");
  if (settings.noSkills) args.push("--no-skills");
  // Gateway prompts are free-form text; never let a leading "/" trigger a local prompt template.
  args.push("--no-prompt-templates");
  if (settings.noTools) args.push("--no-tools");
  if (settings.noContextFiles) args.push("--no-context-files");
  if (settings.provider && settings.model) args.push("--provider", settings.provider);
  if (settings.model) args.push("--model", settings.model);
  if (settings.thinking) args.push("--thinking", settings.thinking);
  if (settings.systemPrompt) args.push("--append-system-prompt", settings.systemPrompt);
  return args;
}

function mapStopReason(stopReason) {
  switch (stopReason) {
    case "length":
      return "length";
    case "toolUse":
      return "tool_calls";
    case "error":
      return "error";
    default:
      return "stop";
  }
}

// ---------- adapter entry ----------

export async function* generate(ctx) {
  const { settings = {}, messages, signal } = ctx;
  const { prompt, images, stats } = buildPrompt(settings, messages);
  const cwd = resolveCwd(settings, messages);
  const cli = resolvePiCli(settings);
  const args = buildArgs(cli, settings);

  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, PI_MANAGED_INSTALL_ROOT: path.join(homeDir(), ".pi", "agent", "install") },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const timeoutMs = settings.timeoutMs || 300000;
  const queue = [];
  const tools = [];
  const toolById = new Map();
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const metaOut = { cwd, promptChars: stats.promptChars, images: stats.images, tools };

  let waiter = null;
  let terminal = null; // {} = clean end, { error } = failure
  let settled = false;
  let shuttingDown = false;
  let timer = null;
  let stderrTail = "";
  let stdoutBuf = "";
  let currentDeltaChars = 0;
  let sawTextDelta = false;
  let stopReason = null;
  let errorMessage = null;

  const wake = () => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  };
  const push = (item) => {
    queue.push(item);
    wake();
  };
  const waitForEvent = () =>
    new Promise((resolve) => {
      waiter = resolve;
      if (queue.length || terminal) {
        waiter = null;
        resolve();
      }
    });

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const armIdle = () => {
    clearTimer();
    timer = setTimeout(() => {
      if (terminal) return;
      terminal = {
        error: new AdapterError(`Pi agent timed out after ${Math.round(timeoutMs / 1000)}s without progress`, {
          status: 504,
          code: "upstream_timeout",
        }),
      };
      wake();
      shutdownChild();
    }, timeoutMs);
    timer.unref?.();
  };

  const shutdownChild = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimer();
    try {
      child.stdin.end();
    } catch {}
    try {
      child.kill();
    } catch {}
    const t = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 1500);
    t.unref?.();
  };

  const fail = (error) => {
    if (settled || terminal) return;
    terminal = { error };
    wake();
    shutdownChild();
  };

  const finalize = (abortedFlag) => {
    if (settled || terminal) return;
    settled = true;
    const hasUsage = usage.prompt_tokens > 0 || usage.completion_tokens > 0;
    if (errorMessage && !sawTextDelta && !abortedFlag) {
      terminal = { error: new AdapterError(`Pi model error: ${errorMessage}`, { status: 502, code: "pi_model_error" }) };
      wake();
      shutdownChild();
      return;
    }
    const reason = abortedFlag ? "stop" : mapStopReason(stopReason);
    queue.push({
      type: "finish",
      reason,
      usage: hasUsage ? { ...usage } : undefined,
      tools: tools.map((t) => ({ name: t.name, ok: t.ok, durationMs: t.durationMs })),
      error: errorMessage || undefined,
    });
    terminal = {};
    wake();
    shutdownChild();
  };

  const handleRecord = (rec) => {
    switch (rec.type) {
      case "response": {
        if (rec.command === "prompt" && rec.success === false) {
          fail(new AdapterError(`Pi rejected the prompt: ${rec.error || "unknown error"}`, { status: 502, code: "pi_prompt_rejected" }));
        }
        break;
      }
      case "message_start": {
        if (rec.message?.role === "assistant") currentDeltaChars = 0;
        break;
      }
      case "message_update": {
        const ev = rec.assistantMessageEvent;
        if (!ev) break;
        if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta) {
          currentDeltaChars += ev.delta.length;
          sawTextDelta = true;
          push({ type: "text", delta: ev.delta });
        } else if (ev.type === "thinking_delta" && typeof ev.delta === "string" && ev.delta) {
          push({ type: "reasoning", delta: ev.delta });
        }
        break;
      }
      case "tool_execution_start": {
        const tool = {
          id: rec.toolCallId || `tool-${tools.length}`,
          name: rec.toolName || "tool",
          startedAt: Date.now(),
          ok: null,
          durationMs: undefined,
        };
        toolById.set(tool.id, tool);
        tools.push(tool);
        break;
      }
      case "tool_execution_end": {
        const tool = toolById.get(rec.toolCallId);
        if (tool) {
          tool.ok = rec.isError !== true;
          tool.durationMs = typeof rec.durationMs === "number" ? Math.round(rec.durationMs) : Date.now() - tool.startedAt;
        }
        break;
      }
      case "message_end": {
        const msg = rec.message;
        if (!msg || msg.role !== "assistant") break;
        if (msg.usage) {
          usage.prompt_tokens += (Number(msg.usage.input) || 0) + (Number(msg.usage.cacheRead) || 0) + (Number(msg.usage.cacheWrite) || 0);
          usage.completion_tokens += Number(msg.usage.output) || 0;
          usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
        }
        if (msg.stopReason && msg.stopReason !== "pending") stopReason = msg.stopReason;
        if (msg.stopReason === "error") errorMessage = msg.errorMessage || "model error";
        // Fallback when a provider returns content without streaming deltas for this message.
        const text = Array.isArray(msg.content)
          ? msg.content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("")
          : "";
        if (text && currentDeltaChars === 0) {
          sawTextDelta = true;
          push({ type: "text", delta: text });
        }
        currentDeltaChars = 0;
        break;
      }
      case "agent_settled": {
        finalize(rec.aborted === true);
        break;
      }
      case "extension_ui_request": {
        try {
          child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: rec.id, cancelled: true }) + "\n");
        } catch {}
        break;
      }
      default:
        break;
    }
  };

  child.on("error", (err) => {
    fail(new AdapterError(`Failed to start pi: ${err.message}`, { status: 502, code: "pi_spawn_failed" }));
  });
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });
  child.stdout.on("data", (chunk) => {
    if (terminal) return;
    stdoutBuf += chunk.toString("utf8");
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        handleRecord(rec);
      } catch (err) {
        fail(err instanceof AdapterError ? err : new AdapterError(`Pi adapter failure: ${err.message}`, { status: 502, code: "pi_internal" }));
      }
      if (terminal) return;
    }
  });
  child.on("exit", (code) => {
    if (settled || terminal) return;
    const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
    fail(
      new AdapterError(`Pi exited before finishing (code ${code ?? "null"}${detail ? `: ${truncate(detail, 300)}` : ""})`, {
        status: 502,
        code: "pi_exited",
      }),
    );
  });

  const onAbort = () => {
    if (!terminal) {
      terminal = {};
      wake();
    }
    shutdownChild();
  };

  try {
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdin.on("error", () => {});
    const command = { id: "prompt-1", type: "prompt", message: prompt };
    if (images.length) command.images = images;
    try {
      child.stdin.write(JSON.stringify(command) + "\n");
    } catch (err) {
      fail(new AdapterError(`Failed to send prompt to pi: ${err.message}`, { status: 502, code: "pi_write_failed" }));
    }
    armIdle();
    while (true) {
      if (queue.length) {
        const item = queue.shift();
        armIdle();
        yield item;
        continue;
      }
      if (terminal) {
        if (terminal.error) throw terminal.error;
        return;
      }
      await waitForEvent();
    }
  } finally {
    clearTimer();
    if (signal) signal.removeEventListener("abort", onAbort);
    shutdownChild();
    if (ctx.meta && typeof ctx.meta === "object") {
      Object.assign(ctx.meta, {
        cwd: metaOut.cwd,
        promptChars: metaOut.promptChars,
        images: metaOut.images,
        tools: tools.map((t) => ({ name: t.name, ok: t.ok, durationMs: t.durationMs })),
        piCli: cli,
      });
    }
  }
}
