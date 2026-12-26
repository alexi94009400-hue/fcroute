// language: JavaScript (ESM), file: public/app.js
// fcroute web console: hash-routed SPA over the loopback admin API + OpenAI-compatible /v1 endpoints.
// No dependencies, no build step.

/* ============================== helpers ============================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const icon = (name, cls = "") => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");

const fmtMs = (ms) => {
  if (ms == null || !Number.isFinite(Number(ms))) return "—";
  const n = Number(ms);
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(n < 10000 ? 2 : 1)} s`;
};

const fmtClock = (ts) => new Date(ts).toLocaleTimeString("en-GB", { hour12: false });

const fmtDateTime = (ts) =>
  new Date(ts).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

const fmtUptime = (sec) => {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

const fmtPrice = (perToken) => {
  const n = Number(perToken) * 1e6;
  if (!Number.isFinite(n) || n === 0) return "0";
  return String(Number(n.toFixed(6)));
};

const truncate = (text, max) => {
  const s = String(text ?? "");
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
};

// Small safe markdown subset for assistant output: fenced code, inline code, bold, line breaks.
function renderMarkdown(text) {
  let s = esc(text ?? "");
  const blocks = [];
  const stash = (code) => {
    blocks.push(`<pre><code>${code.replace(/\n$/, "")}</code></pre>`);
    return "\u0000" + (blocks.length - 1) + "\u0000";
  };
  s = s.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_, code) => stash(code));
  // Unterminated fence while a response is still streaming.
  s = s.replace(/```[^\n`]*\n?([\s\S]*)$/, (_, code) => stash(code));
  s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\n/g, "<br>");
  s = s.replace(/(?:<br>)*\u0000(\d+)\u0000(?:<br>)*/g, (_, i) => blocks[Number(i)]);
  return s;
}

const PI_DEFAULTS = {
  provider: "", model: "", thinking: "", promptMode: "transcript", systemPrompt: "", noExtensions: true, noMcp: true,
  noSkills: true, noTools: false, noContextFiles: false, noSession: true, cwd: "", cwdFromRequest: true, timeoutMs: 300000, cliPath: "",
};
const OA_DEFAULTS = { baseURL: "", apiKey: "", model: "", timeoutMs: 300000 };
const AN_DEFAULTS = { discover: "freecode", baseURL: "", apiKey: "", model: "", maxTokens: 0, timeoutMs: 300000, relayConfigPath: "" };
const PROMPT_MODES = [["transcript", "Transcript — labelled history, system skipped"], ["last", "Last — final user message only"], ["full", "Full — includes system messages"]];
const THINKING_LEVELS = [["", "Default (pi config)"], ["off", "off"], ["minimal", "minimal"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"]];

/* ============================== state ============================== */

const state = {
  view: "overview",
  overview: null,
  routes: [],
  logs: [], // newest first
  filters: { q: "", status: "all", route: "all" },
  selectedLogId: null,
  lastApply: null,
  playground: { model: "", system: "", systemOpen: false, messages: [], streaming: false, ac: null },
};

let renderSeq = 0;
let ovTimer = 0;
let reqRaf = 0;
let chatRaf = 0;

/* ============================== api ============================== */

async function api(path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (HTTP ${res.status})`);
    err.status = res.status;
    err.code = data?.error?.code || null;
    throw err;
  }
  return data;
}

function applyServerInfo(ov) {
  const base = $("#side-base");
  if (base && ov?.server?.webUrl) base.textContent = ov.server.webUrl;
}

/* ============================== toast & copy ============================== */

function toast(message, kind = "ok") {
  const root = $("#toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${kind === "err" ? "toast--err" : "toast--ok"}`;
  el.setAttribute("role", kind === "err" ? "alert" : "status");
  el.innerHTML = `${icon(kind === "err" ? "alert" : "check")}<span>${esc(message)}</span>`;
  root.append(el);
  setTimeout(() => {
    el.classList.add("toast--out");
    setTimeout(() => el.remove(), 220);
  }, 3600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {}
    ta.remove();
    return ok;
  }
}

async function handleCopy(btn) {
  const text = btn.dataset.copy || "";
  const ok = await copyText(text);
  if (!ok) {
    toast("Could not access the clipboard", "err");
    return;
  }
  btn.classList.add("is-copied");
  const label = btn.querySelector(".copy-label");
  if (label) {
    const prev = label.textContent;
    label.textContent = "Copied";
    setTimeout(() => {
      btn.classList.remove("is-copied");
      label.textContent = prev;
    }, 1400);
  } else {
    setTimeout(() => btn.classList.remove("is-copied"), 1400);
  }
  if (btn.dataset.copyToast) toast("Copied to clipboard");
}

/* ============================== modal ============================== */

let modalCloser = null;

function trapFocus(e, root) {
  const items = $$(
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    root,
  ).filter((el) => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function openModal(html, { wide = false, small = false, onMount, onClose } = {}) {
  closeModal();
  const root = $("#modal-root");
  const size = wide ? "modal--wide" : small ? "modal--sm" : "";
  root.innerHTML = `<div class="modal-backdrop" data-modal-backdrop><div class="modal ${size}" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">${html}</div></div>`;
  const backdrop = $("[data-modal-backdrop]", root);
  const modal = $(".modal", root);
  const prevFocus = document.activeElement;
  modal.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) closeModal();
  });
  modal.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeModal();
    } else if (e.key === "Tab") {
      trapFocus(e, modal);
    }
  });
  modal.addEventListener("click", (e) => {
    if (e.target.closest('[data-act="close"]')) closeModal();
  });
  modalCloser = () => {
    root.innerHTML = "";
    modalCloser = null;
    document.body.classList.remove("modal-open");
    try {
      prevFocus?.focus?.({ preventScroll: true });
    } catch {}
    onClose?.();
  };
  document.body.classList.add("modal-open");
  onMount?.(modal);
  const focusTarget =
    modal.querySelector("[autofocus]") ||
    modal.querySelector('.modal-body input:not([type="hidden"]):not([disabled]), .modal-body select:not([disabled]), .modal-body textarea:not([disabled])') ||
    modal.querySelector("button");
  focusTarget?.focus?.();
}

function closeModal() {
  if (modalCloser) modalCloser();
}

function confirmDialog({ title, body, confirmLabel = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openModal(
      `<div class="modal-head"><h2 id="modal-title">${esc(title)}</h2><button class="icon-btn" type="button" data-act="close" aria-label="Close dialog">${icon("x")}</button></div>
       <div class="modal-body"><p class="confirm-text">${body}</p></div>
       <div class="modal-foot"><button class="btn" type="button" data-act="cancel">Cancel</button><button class="btn ${danger ? "btn--danger" : "btn--primary"}" type="button" data-act="ok">${esc(confirmLabel)}</button></div>`,
      {
        small: true,
        onClose: () => done(false),
        onMount(modal) {
          modal.addEventListener("click", (e) => {
            const act = e.target.closest("[data-act]")?.dataset.act;
            if (act === "ok") {
              done(true);
              closeModal();
            } else if (act === "cancel") {
              done(false);
              closeModal();
            }
          });
          modal.querySelector('[data-act="ok"]')?.focus();
        },
      },
    );
  });
}

/* ============================== shared view fragments ============================== */

function skeletonHtml() {
  return `<div class="page"><div class="skeleton" aria-label="Loading" role="status">
    <div class="sk-line" style="width:110px;height:11px"></div>
    <div class="sk-line" style="width:240px;height:26px"></div>
    <div class="sk-line" style="width:420px;max-width:100%"></div>
    <div class="sk-grid"><div class="sk-card"></div><div class="sk-card"></div><div class="sk-card"></div><div class="sk-card"></div></div>
    <div class="sk-card" style="height:220px"></div>
  </div></div>`;
}

function errorPageHtml(message) {
  return `<div class="page"><div class="panel"><div class="empty">
    <div class="empty-icon">${icon("alert")}</div>
    <h3>Couldn't load this view</h3>
    <p>${esc(message)}</p>
    <button class="btn" type="button" data-action="retry">${icon("refresh")}<span>Retry</span></button>
  </div></div></div>`;
}

function emptyStateHtml(iconName, title, text, actionHtml = "") {
  return `<div class="empty">
    <div class="empty-icon">${icon(iconName)}</div>
    <h3>${esc(title)}</h3>
    <p>${text}</p>
    ${actionHtml}
  </div>`;
}

function statusBadge(e) {
  if (e.state === "pending") return `<span class="badge badge--warn"><span class="dot dot--wait"></span>pending</span>`;
  if (e.ok) return `<span class="badge badge--ok"><span class="dot dot--on"></span>${esc(String(e.status || 200))} ok</span>`;
  return `<span class="badge badge--danger"><span class="dot dot--err"></span>${esc(String(e.status || "error"))}</span>`;
}

function upsertLog(entry) {
  if (!entry || !entry.id) return;
  const i = state.logs.findIndex((x) => x.id === entry.id);
  if (i >= 0) state.logs[i] = entry;
  else state.logs.unshift(entry);
  if (state.logs.length > 500) state.logs.length = 500;
}

function logRowHtml(e) {
  return `<button class="log-row" type="button" data-action="log-row" data-id="${esc(e.id)}">
    <span class="log-time">${fmtClock(e.ts)}</span>
    <span class="log-model">${esc(e.model || "—")}</span>
    <span class="log-preview">${esc(e.promptPreview || (e.state === "pending" ? "Waiting for response…" : "(no prompt preview)"))}</span>
    <span class="log-dur">${statusBadge(e)} ${e.state === "pending" ? "" : `<span class="muted">${fmtMs(e.durationMs)}</span>`}</span>
  </button>`;
}

/* ============================== overview ============================== */

function overviewPageHtml(ov) {
  return `<div class="page-head">
      <div>
        <span class="eyebrow">Gateway</span>
        <h1>Overview</h1>
        <p>Requests, routes, the Freecode relay source and the pi connection at a glance. Gateway uptime ${esc(fmtUptime(ov.server.uptimeSec))}.</p>
      </div>
      <div class="page-head-actions">
        <a class="btn btn--ghost" href="#/requests">${icon("requests")}<span>View requests</span></a>
        <a class="btn btn--primary" href="#/playground">${icon("playground")}<span>Open playground</span></a>
      </div>
    </div>
    <div id="ov-dynamic">${overviewDynamicHtml(ov)}</div>`;
}

function overviewDynamicHtml(ov) {
  const s = ov.stats;
  const enabled = ov.routes.filter((r) => r.enabled);
  const recent = state.logs.slice(0, 8);
  const relay = ov.freecodeRelay || {};
  const relayFound = Boolean(relay.found);
  const relayUp = relayFound && Boolean(relay.reachable);
  const pic = ov.piConnection || {};
  const piConnected = Boolean(pic.connected);
  const exposed = Array.isArray(pic.provider?.models) ? pic.provider.models : [];
  const piMatches = pic.matchesGateway !== false;
  const inSync = piConnected && pic.inSync === true && piMatches;

  const statsHtml = `<div class="grid-stats">
    <div class="stat">
      <div class="stat-top"><span class="stat-label">Requests</span><span class="stat-icon">${icon("requests")}</span></div>
      <div class="stat-value">${fmtInt(s.totalRequests)}</div>
      <div class="stat-sub"><span class="ok">${fmtInt(s.okRequests)} ok</span> · <span class="${s.errorRequests ? "err" : ""}">${fmtInt(s.errorRequests)} failed</span>${s.activeRequests ? ` · ${s.activeRequests} in flight` : ""}</div>
    </div>
    <div class="stat">
      <div class="stat-top"><span class="stat-label">Tokens</span><span class="stat-icon">${icon("tokens")}</span></div>
      <div class="stat-value">${fmtInt(s.totalTokens)}</div>
      <div class="stat-sub">${fmtInt(s.inputTokens)} in · ${fmtInt(s.outputTokens)} out</div>
    </div>
    <div class="stat">
      <div class="stat-top"><span class="stat-label">Avg duration</span><span class="stat-icon">${icon("clock")}</span></div>
      <div class="stat-value">${s.avgDurationMs ? fmtMs(s.avgDurationMs) : "—"}</div>
      <div class="stat-sub">${s.avgTtftMs ? `First token ${fmtMs(s.avgTtftMs)} avg` : "No timed requests yet"}</div>
    </div>
    <div class="stat">
      <div class="stat-top"><span class="stat-label">Routes enabled</span><span class="stat-icon">${icon("routes")}</span></div>
      <div class="stat-value">${enabled.length}<span class="unit">/ ${ov.routes.length}</span></div>
      <div class="stat-sub">${enabled.length ? enabled.map((r) => esc(r.adapter)).filter((v, i, a) => a.indexOf(v) === i).join(" · ") : "Nothing routable yet"}</div>
    </div>
  </div>`;

  const routeRows = ov.routes.length
    ? ov.routes
        .map((r) => {
          const per = s.perRoute?.[r.id];
          return `<div class="rrow">
            <span class="dot ${r.enabled ? "dot--on" : "dot--off"}" title="${r.enabled ? "Enabled" : "Disabled"}"></span>
            <div class="rrow-main">
              <div class="rrow-name">${esc(r.name)} <code>${esc(r.id)}</code></div>
              <div class="rrow-sub">${esc(r.description || "No description")}</div>
            </div>
            <div class="rrow-right">
              <span class="badge">${esc(r.adapter)}</span>
              <div class="rrow-count"><b>${fmtInt(per?.requests || 0)}</b> req${per?.errors ? ` · <span class="t-err">${per.errors} err</span>` : ""}</div>
            </div>
          </div>`;
        })
        .join("")
    : emptyStateHtml("routes", "No routes yet", "Add a route to serve one of the Freecode relay models under an OpenAI-compatible model id.", `<a class="btn btn--primary" href="#/routes">${icon("plus")}<span>Add a route</span></a>`);

  const pi = ov.pi || {};
  const piLine = pi.detected
    ? `<span class="dot dot--on"></span><span>Pi CLI v${esc(pi.version || "?")} detected</span>`
    : `<span class="dot dot--err"></span><span>Pi CLI not found — routes using the pi adapter fail until pi is installed or a CLI path is set</span>`;

  const routesPanel = `<div class="panel">
    <div class="panel-head"><h2>Routes</h2><a class="link" href="#/routes">Manage routes ${icon("chev")}</a></div>
    <div class="panel-body panel-body--list">${routeRows}</div>
    <div class="panel-foot">${piLine}</div>
  </div>`;

  const connectPanel = `<div class="panel">
    <div class="panel-head"><h2>pi connection</h2><span class="badge ${piConnected ? "badge--accent" : ""}"><span class="dot ${piConnected ? "dot--on" : "dot--off"}"></span>${piConnected ? (inSync && piMatches ? "In sync" : "Needs update") : "Not connected"}</span></div>
    <div class="cc-body">
      <div class="cc-url"><code>${esc(ov.server.baseURL)}</code><button class="icon-btn icon-btn--sm" type="button" data-copy="${esc(ov.server.baseURL)}" aria-label="Copy base URL">${icon("copy")}</button></div>
      ${
        piConnected
          ? `<div class="cc-models">${exposed.map((m) => `<span class="chip chip--on">${esc(m)}</span>`).join("") || `<span class="cc-note">The saved provider lists no models.</span>`}</div>
             ${!piMatches ? `<div class="callout callout--warn">${icon("alert")}<span>The saved provider points at <code>${esc(pic.provider?.baseUrl || "—")}</code>. Update it to point pi at this gateway.</span></div>` : ""}
             <p class="cc-note">${inSync && piMatches ? "Provider <code>freecode</code> in pi's models.json matches this gateway. pi picks it up on its next launch." : "Enabled routes differ from the saved provider. Update the connection from Connect."}</p>`
          : `<p class="cc-note">pi does not see the Freecode models yet. Connect once to write provider <code>freecode</code> into pi's models.json.</p>`
      }
      <div class="cc-note"><span class="dot ${relayUp ? "dot--on" : relayFound ? "dot--wait" : "dot--off"}"></span> Relay source: ${
        relayUp
          ? `<code>${esc(relay.baseURL)}</code> reachable`
          : relayFound
            ? `<code>${esc(relay.baseURL)}</code> not reachable — start Freecode Desktop`
            : "Freecode Desktop relay config not found"
      }</div>
      <div><a class="btn ${piConnected ? "" : "btn--primary"}" href="#/connect">${icon("connect")}<span>${piConnected ? "Manage connection" : "Connect pi"}</span></a></div>
    </div>
  </div>`;

  const activityPanel = `<div class="panel">
    <div class="panel-head"><h2>Live activity</h2><a class="link" href="#/requests">All requests ${icon("chev")}</a></div>
    ${
      recent.length
        ? `<div class="log-list">${recent.map(logRowHtml).join("")}</div>`
        : emptyStateHtml("requests", "No requests yet", "Send a message from the Playground or run pi against the gateway — every request shows up here live.", `<a class="btn btn--primary" href="#/playground">${icon("playground")}<span>Open playground</span></a>`)
    }
  </div>`;

  return `${statsHtml}
    <div class="split">
      <div class="stack">${routesPanel}</div>
      <div class="stack">${connectPanel}</div>
    </div>
    ${activityPanel}`;
}

async function renderOverview() {
  const seq = ++renderSeq;
  const view = $("#view");
  view.innerHTML = skeletonHtml();
  try {
    const [ov, logsRes] = await Promise.all([api("/api/overview"), api("/api/logs?limit=200")]);
    if (seq !== renderSeq) return;
    state.overview = ov;
    applyServerInfo(ov);
    for (const e of logsRes.entries || []) upsertLog(e);
    state.logs.sort((a, b) => b.ts - a.ts);
    view.innerHTML = `<div class="page">${overviewPageHtml(ov)}</div>`;
  } catch (err) {
    if (seq === renderSeq) view.innerHTML = errorPageHtml(err.message);
  }
}

function refreshOverviewSoon() {
  clearTimeout(ovTimer);
  ovTimer = setTimeout(async () => {
    if (state.view !== "overview") return;
    try {
      const ov = await api("/api/overview");
      state.overview = ov;
      applyServerInfo(ov);
      const el = $("#ov-dynamic");
      if (el) el.innerHTML = overviewDynamicHtml(ov);
    } catch {}
  }, 450);
}

/* ============================== routes ============================== */

async function loadRoutes() {
  const { routes } = await api("/api/routes");
  state.routes = routes || [];
  return state.routes;
}

function checkbox(name, label, checked) {
  return `<label class="check"><input type="checkbox" name="${name}" ${checked ? "checked" : ""}><span>${label}</span></label>`;
}

function settingsChips(route) {
  const s = route.settings || {};
  const chip = (k, v) => `<span class="set-chip"><b>${esc(k)}</b><code>${esc(v)}</code></span>`;
  const chips = [];
  if (route.adapter === "pi") {
    chips.push(chip("prompt", s.promptMode || "transcript"));
    chips.push(chip("model", s.provider && s.model ? `${s.provider}/${s.model}` : s.model || "pi default"));
    if (s.thinking) chips.push(chip("thinking", s.thinking));
    if (s.noTools) chips.push(chip("tools", "off"));
    chips.push(chip("cwd", s.cwd || (s.cwdFromRequest === false ? "gateway" : "from request")));
  } else if (route.adapter === "anthropic") {
    chips.push(chip("source", s.discover === "freecode" ? "Freecode Desktop relay" : "manual"));
    chips.push(chip("model", s.model || "same as route id"));
    if (s.discover !== "freecode") chips.push(chip("upstream", s.baseURL || "—"));
    if (s.apiKey && s.discover !== "freecode") chips.push(chip("auth", "x-api-key set"));
  } else {
    chips.push(chip("upstream", s.baseURL || "—"));
    chips.push(chip("model", s.model || "passthrough"));
    if (s.apiKey) chips.push(chip("auth", "bearer key set"));
  }
  return chips.join("");
}

function routeCardHtml(route) {
  const caps = ["tools", "vision", "reasoning"].map((c) => `<span class="chip ${route.capabilities?.[c] ? "chip--on" : ""}">${c}${route.capabilities?.[c] ? "" : " off"}</span>`).join("");
  return `<article class="route-card ${route.enabled ? "" : "is-off"}" data-route-card="${esc(route.id)}">
    <div class="route-top">
      <div class="route-title">
        <h2>${esc(route.name)}</h2>
        <div class="route-idline"><code>${esc(route.id)}</code><button class="icon-btn icon-btn--sm" type="button" data-copy="${esc(route.id)}" aria-label="Copy route id ${esc(route.id)}">${icon("copy")}</button></div>
      </div>
      <div class="route-toggles">
        <span class="badge">${esc(route.adapter)}</span>
        <button class="switch" type="button" role="switch" aria-checked="${route.enabled}" aria-label="Route ${esc(route.id)} enabled" data-action="toggle-route" data-id="${esc(route.id)}"><span class="switch-knob"></span></button>
      </div>
    </div>
    ${route.description ? `<p class="route-desc">${esc(route.description)}</p>` : ""}
    <dl class="route-meta">
      <div><dt>Aliases</dt><dd>${route.aliases?.length ? route.aliases.map((a) => `<code>${esc(a)}</code>`).join("<br>") : `<span class="muted">none</span>`}</dd></div>
      <div><dt>Context</dt><dd>${fmtInt(route.limits?.context)}</dd></div>
      <div><dt>Max output</dt><dd>${fmtInt(route.limits?.output)}</dd></div>
      <div><dt>Capabilities</dt><dd class="caps">${caps}</dd></div>
    </dl>
    <div class="route-settings"><span class="lead">Settings</span>${settingsChips(route)}</div>
    <div class="route-foot">
      <div class="route-test" data-test-slot="${esc(route.id)}"><span class="muted">Send a ping through this route to check it end to end.</span></div>
      <div class="route-actions">
        <button class="btn btn--sm" type="button" data-action="test-route" data-id="${esc(route.id)}">${icon("play")}<span>Test</span></button>
        <button class="btn btn--sm" type="button" data-action="edit-route" data-id="${esc(route.id)}">${icon("edit")}<span>Edit</span></button>
        <button class="btn btn--sm btn--ghost-danger" type="button" data-action="delete-route" data-id="${esc(route.id)}" aria-label="Delete route ${esc(route.id)}">${icon("trash")}</button>
      </div>
    </div>
  </article>`;
}

function routesPageHtml(routes) {
  return `<div class="page">
    <div class="page-head">
      <div>
        <span class="eyebrow">Models</span>
        <h1>Routes</h1>
        <p>Each route is one model id pi and other OpenAI clients can select. Requests for that id are translated by the route's adapter — anthropic speaks the Freecode Desktop Messages API, openai forwards to an OpenAI-compatible upstream, pi runs a local pi agent per request.</p>
      </div>
      <div class="page-head-actions">
        <button class="btn btn--primary" type="button" data-action="add-route">${icon("plus")}<span>Add route</span></button>
      </div>
    </div>
    ${
      routes.length
        ? `<div class="route-grid">${routes.map(routeCardHtml).join("")}</div>`
        : `<div class="panel">${emptyStateHtml("routes", "No routes configured", "Create a route to expose a Freecode relay model, an OpenAI-compatible upstream, or a local pi agent as a model id.", `<button class="btn btn--primary" type="button" data-action="add-route">${icon("plus")}<span>Add route</span></button>`)}</div>`
    }
  </div>`;
}

function renderRoutesFromState() {
  $("#view").innerHTML = routesPageHtml(state.routes);
}

async function renderRoutes() {
  const seq = ++renderSeq;
  const view = $("#view");
  view.innerHTML = skeletonHtml();
  try {
    const routes = await loadRoutes();
    if (seq !== renderSeq) return;
    state.routes = routes;
    renderRoutesFromState();
  } catch (err) {
    if (seq === renderSeq) view.innerHTML = errorPageHtml(err.message);
  }
}

async function toggleRoute(id, btn) {
  const route = state.routes.find((r) => r.id === id);
  if (!route) return;
  const next = !route.enabled;
  btn.disabled = true;
  try {
    await api(`/api/routes/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ enabled: next }) });
    toast(`${id} ${next ? "enabled" : "disabled"}`);
    await loadRoutes();
    if (state.view === "routes") renderRoutesFromState();
    refreshOverviewSoon();
  } catch (err) {
    toast(err.message, "err");
    btn.disabled = false;
  }
}

async function testRoute(id, btn) {
  const slot = document.querySelector(`[data-test-slot="${CSS.escape(id)}"]`);
  const setSlot = (cls, ic, text) => {
    if (!slot) return;
    slot.className = `route-test ${cls}`;
    slot.title = text;
    slot.innerHTML = `${icon(ic)}<span class="test-text">${esc(text)}</span>`;
  };
  btn.classList.add("is-loading");
  btn.disabled = true;
  setSlot("is-wait", "refresh", "Testing route…");
  try {
    const r = await api(`/api/routes/${encodeURIComponent(id)}/test`, { method: "POST" });
    if (r.ok) {
      const reply = r.reply ? `“${truncate(r.reply.replace(/\s+/g, " "), 48)}”` : "empty reply";
      setSlot("is-ok", "check", `OK in ${fmtMs(r.ms)} · ${reply}`);
    } else {
      setSlot("is-err", "alert", r.error || "Test failed");
    }
  } catch (err) {
    setSlot("is-err", "alert", err.message);
  } finally {
    btn.classList.remove("is-loading");
    btn.disabled = false;
  }
}

async function deleteRoute(id) {
  const ok = await confirmDialog({
    title: "Delete route",
    body: `Delete <code>${esc(id)}</code>? Requests for this model id will return <code>model_not_found</code>. pi keeps its saved provider until you update it from Connect.`,
    confirmLabel: "Delete route",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/routes/${encodeURIComponent(id)}`, { method: "DELETE" });
    toast(`Route ${id} deleted`);
    await loadRoutes();
    if (state.view === "routes") renderRoutesFromState();
    refreshOverviewSoon();
  } catch (err) {
    toast(err.message, "err");
  }
}

function routeFormHtml(route, isNew) {
  const adapter = route?.adapter || "anthropic";
  const s = route?.settings || {};
  const pi = adapter === "pi" ? { ...PI_DEFAULTS, ...s } : { ...PI_DEFAULTS };
  const oa = adapter === "openai" ? { ...OA_DEFAULTS, ...s } : { ...OA_DEFAULTS };
  const an = adapter === "anthropic" ? { ...AN_DEFAULTS, ...s, discover: "discover" in s ? (s.discover === "freecode" ? "freecode" : "") : "freecode" } : { ...AN_DEFAULTS };
  const limits = { context: 200000, output: 32768, ...(route?.limits || {}) };
  const caps = { tools: adapter !== "pi", vision: true, reasoning: false, ...(route?.capabilities || {}) };
  const pricing = { prompt: 0, completion: 0, ...(route?.pricing || {}) };
  const enabled = route ? route.enabled !== false : true;
  const aliases = Array.isArray(route?.aliases) ? route.aliases.join(", ") : "";

  return `<div class="modal-head">
      <div><span class="eyebrow">${isNew ? "New route" : "Edit route"}</span><h2 id="modal-title">${esc(isNew ? "Add a route" : route.name)}</h2></div>
      <button class="icon-btn" type="button" data-act="close" aria-label="Close dialog">${icon("x")}</button>
    </div>
    <form class="modal-form" id="route-form" novalidate>
      <div class="modal-body">
        <div class="form-error" id="form-error" role="alert" hidden></div>
        <div class="form-grid">
          <div class="field span-2">
            <label for="f-name">Name</label>
            <input id="f-name" name="name" type="text" value="${esc(route?.name || "")}" placeholder="DeepSeek 4.1 Flash 12-14" autocomplete="off" autofocus>
          </div>
          <div class="field">
            <label for="f-id">Model ID</label>
            <input id="f-id" name="id" type="text" class="mono" value="${esc(route?.id || "")}" placeholder="auto from name" autocomplete="off" ${isNew ? "" : "disabled"}>
            <p class="hint">${isNew ? "Letters, digits, . _ + : / @ ~ - — no leading dash. Leave empty to derive it from the name." : "Model IDs are fixed after creation; aliases stay editable."}</p>
          </div>
          <div class="field">
            <label for="f-aliases">Aliases <span class="opt">optional</span></label>
            <input id="f-aliases" name="aliases" type="text" class="mono" value="${esc(aliases)}" placeholder="fast, coding" autocomplete="off">
            <p class="hint">Comma separated extra model ids that resolve to this route.</p>
          </div>
          <div class="field span-2">
            <label for="f-desc">Description <span class="opt">optional</span></label>
            <input id="f-desc" name="description" type="text" value="${esc(route?.description || "")}" placeholder="What this route does, shown in the console" autocomplete="off">
          </div>
          <div class="field span-2">
            <label for="f-adapter">Adapter</label>
            <select id="f-adapter" name="adapter">
              <option value="anthropic" ${adapter === "anthropic" ? "selected" : ""}>Anthropic Messages — Freecode Desktop relay or Anthropic-compatible upstream</option>
              <option value="openai" ${adapter === "openai" ? "selected" : ""}>OpenAI-compatible — pass-through to an upstream base URL</option>
              <option value="pi" ${adapter === "pi" ? "selected" : ""}>Pi Agent — local pi coding agent over RPC</option>
            </select>
          </div>
        </div>

        <fieldset class="fieldset">
          <legend>Adapter settings</legend>
          <div class="adapter-block" data-adapter-fields="anthropic" ${adapter === "anthropic" ? "" : "hidden"}>
            <div class="form-grid">
              <div class="field span-2">
                <label for="f-an-model">Upstream model id</label>
                <input id="f-an-model" name="an_model" type="text" class="mono" value="${esc(an.model)}" placeholder="free or muse-ember" autocomplete="off">
                <p class="hint">Model id sent to <code>POST {baseURL}/messages</code>. On the Freecode relay: <code>free</code> = DeepSeek 4.1 Flash 12-14, <code>muse-ember</code> = Muse Ember 1.1.</p>
              </div>
              <div class="field">
                <label for="f-an-maxTokens">Max output tokens <span class="opt">optional</span></label>
                <input id="f-an-maxTokens" name="an_maxTokens" type="number" min="0" step="1" value="${an.maxTokens || 0}">
                <p class="hint">0 falls back to the request value, then the route's max output.</p>
              </div>
              <div class="field">
                <label for="f-an-timeout">Timeout (seconds)</label>
                <input id="f-an-timeout" name="an_timeoutSec" type="number" min="1" max="3600" step="1" value="${Math.round((an.timeoutMs || 300000) / 1000)}">
              </div>
            </div>
            <div class="check-grid">
              ${checkbox("an_discover", "Discover relay URL + key from the live Freecode Desktop config (recommended)", an.discover === "freecode")}
            </div>
            <div class="form-grid">
              <div class="field">
                <label for="f-an-baseURL">Base URL <span class="opt">${an.discover === "freecode" ? "manual mode only" : "required"}</span></label>
                <input id="f-an-baseURL" name="an_baseURL" type="url" class="mono" value="${esc(an.baseURL)}" placeholder="http://127.0.0.1:61223/v1" autocomplete="off">
                <p class="hint">${an.discover === "freecode" ? "Not used while discovery is on — the relay URL comes from Freecode's config. A trailing /messages is stripped." : "The gateway POSTs to {baseURL}/messages. A trailing /messages is stripped."}</p>
              </div>
              <div class="field">
                <label for="f-an-apiKey">API key <span class="opt">${an.discover === "freecode" ? "manual mode only" : "optional"}</span></label>
                <div class="input-row">
                  <input id="f-an-apiKey" name="an_apiKey" type="password" class="mono" value="${esc(an.apiKey)}" placeholder="x-api-key" autocomplete="off">
                  <button class="btn btn--sm" type="button" data-reveal="f-an-apiKey" aria-label="Show or hide upstream API key">Show</button>
                </div>
                <p class="hint">${an.discover === "freecode" ? "Not used while discovery is on — the relay key is read from Freecode's config on every request." : "Sent as x-api-key on every upstream request."}</p>
              </div>
            </div>
          </div>

          <div class="adapter-block" data-adapter-fields="pi" ${adapter === "pi" ? "" : "hidden"}>
            <div class="form-grid">
              <div class="field">
                <label for="f-pi-provider">Provider <span class="opt">optional</span></label>
                <input id="f-pi-provider" name="pi_provider" type="text" class="mono" value="${esc(pi.provider)}" placeholder="pi default" autocomplete="off">
              </div>
              <div class="field">
                <label for="f-pi-model">Model <span class="opt">optional</span></label>
                <input id="f-pi-model" name="pi_model" type="text" class="mono" value="${esc(pi.model)}" placeholder="pi default" autocomplete="off">
              </div>
              <div class="field">
                <label for="f-pi-thinking">Thinking level</label>
                <select id="f-pi-thinking" name="pi_thinking">${THINKING_LEVELS.map(([v, l]) => `<option value="${v}" ${pi.thinking === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
              </div>
              <div class="field">
                <label for="f-pi-promptMode">Prompt mode</label>
                <select id="f-pi-promptMode" name="pi_promptMode">${PROMPT_MODES.map(([v, l]) => `<option value="${v}" ${pi.promptMode === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
              </div>
              <div class="field span-2">
                <label for="f-pi-systemPrompt">Append system prompt <span class="opt">optional</span></label>
                <textarea id="f-pi-systemPrompt" name="pi_systemPrompt" class="mono" rows="3" placeholder="Extra instructions appended to pi's own system prompt">${esc(pi.systemPrompt)}</textarea>
              </div>
            </div>
            <div class="check-grid">
              ${checkbox("pi_noTools", "Disable tools (--no-tools)", pi.noTools)}
              ${checkbox("pi_noExtensions", "No extensions", pi.noExtensions)}
              ${checkbox("pi_noMcp", "No MCP servers", pi.noMcp)}
              ${checkbox("pi_noSkills", "No skills", pi.noSkills)}
              ${checkbox("pi_noSession", "No session files", pi.noSession)}
              ${checkbox("pi_noContextFiles", "No context files", pi.noContextFiles)}
              ${checkbox("pi_cwdFromRequest", "Take working directory from request", pi.cwdFromRequest)}
            </div>
            <div class="form-grid">
              <div class="field">
                <label for="f-pi-cwd">Working directory <span class="opt">optional</span></label>
                <input id="f-pi-cwd" name="pi_cwd" type="text" class="mono" value="${esc(pi.cwd)}" placeholder="gateway working directory" autocomplete="off">
              </div>
              <div class="field">
                <label for="f-pi-timeout">Idle timeout (seconds)</label>
                <input id="f-pi-timeout" name="pi_timeoutSec" type="number" min="1" max="3600" step="1" value="${Math.round((pi.timeoutMs || 300000) / 1000)}">
              </div>
            </div>
            <details class="advanced">
              <summary>Advanced</summary>
              <div class="form-grid">
                <div class="field span-2">
                  <label for="f-pi-cliPath">Pi CLI path <span class="opt">optional</span></label>
                  <input id="f-pi-cliPath" name="pi_cliPath" type="text" class="mono" value="${esc(pi.cliPath)}" placeholder="auto-detect ~/.pi/agent/install" autocomplete="off">
                  <p class="hint">Path to pi's <code>cli.js</code>. Leave empty to auto-detect the managed install.</p>
                </div>
              </div>
            </details>
          </div>

          <div class="adapter-block" data-adapter-fields="openai" ${adapter === "openai" ? "" : "hidden"}>
            <div class="form-grid">
              <div class="field span-2">
                <label for="f-oa-baseURL">Upstream base URL</label>
                <input id="f-oa-baseURL" name="oa_baseURL" type="url" class="mono" value="${esc(oa.baseURL)}" placeholder="http://127.0.0.1:8080/v1" autocomplete="off">
                <p class="hint">The gateway POSTs to <code>{baseURL}/chat/completions</code>. A trailing <code>/chat/completions</code> or <code>/models</code> is stripped.</p>
              </div>
              <div class="field">
                <label for="f-oa-apiKey">Upstream API key <span class="opt">optional</span></label>
                <div class="input-row">
                  <input id="f-oa-apiKey" name="oa_apiKey" type="password" class="mono" value="${esc(oa.apiKey)}" placeholder="sk-…" autocomplete="off">
                  <button class="btn btn--sm" type="button" data-reveal="f-oa-apiKey" aria-label="Show or hide upstream API key">Show</button>
                </div>
              </div>
              <div class="field">
                <label for="f-oa-model">Upstream model <span class="opt">optional</span></label>
                <input id="f-oa-model" name="oa_model" type="text" class="mono" value="${esc(oa.model)}" placeholder="model id sent upstream" autocomplete="off">
              </div>
              <div class="field">
                <label for="f-oa-timeout">Timeout (seconds)</label>
                <input id="f-oa-timeout" name="oa_timeoutSec" type="number" min="1" max="3600" step="1" value="${Math.round((oa.timeoutMs || 300000) / 1000)}">
              </div>
            </div>
          </div>
        </fieldset>

        <fieldset class="fieldset">
          <legend>Limits, capabilities &amp; pricing</legend>
          <div class="form-grid">
            <div class="field">
              <label for="f-context">Context window (tokens)</label>
              <input id="f-context" name="context" type="number" min="256" step="1" value="${limits.context}">
            </div>
            <div class="field">
              <label for="f-output">Max output (tokens)</label>
              <input id="f-output" name="output" type="number" min="1" step="1" value="${limits.output}">
            </div>
            <div class="field">
              <label for="f-pricePrompt">Input price <span class="opt">USD per 1M tokens</span></label>
              <input id="f-pricePrompt" name="pricePrompt" type="number" min="0" step="any" value="${fmtPrice(pricing.prompt)}">
            </div>
            <div class="field">
              <label for="f-priceCompletion">Output price <span class="opt">USD per 1M tokens</span></label>
              <input id="f-priceCompletion" name="priceCompletion" type="number" min="0" step="any" value="${fmtPrice(pricing.completion)}">
            </div>
          </div>
          <div class="check-grid">
            ${checkbox("tools", "Tools (function calling)", caps.tools)}
            ${checkbox("vision", "Vision (image input)", caps.vision)}
            ${checkbox("reasoning", "Reasoning effort", caps.reasoning)}
            ${checkbox("enabled", "Enabled — listed and routable", enabled)}
          </div>
        </fieldset>
      </div>
      <div class="modal-foot">
        <button class="btn" type="button" data-act="close">Cancel</button>
        <button class="btn btn--primary" type="submit">${isNew ? "Create route" : "Save changes"}</button>
      </div>
    </form>`;
}

function collectRouteForm(form, existing) {
  const el = form.elements;
  const val = (name) => el[name]?.value ?? "";
  const chk = (name) => Boolean(el[name]?.checked);
  const num = (name, fallback) => {
    const raw = val(name);
    const n = Number(raw);
    return raw !== "" && Number.isFinite(n) ? n : fallback;
  };
  const adapter = val("adapter");
  const settings =
    adapter === "pi"
      ? {
          provider: val("pi_provider").trim(),
          model: val("pi_model").trim(),
          thinking: val("pi_thinking"),
          promptMode: val("pi_promptMode"),
          systemPrompt: val("pi_systemPrompt"),
          noTools: chk("pi_noTools"),
          noExtensions: chk("pi_noExtensions"),
          noMcp: chk("pi_noMcp"),
          noSkills: chk("pi_noSkills"),
          noSession: chk("pi_noSession"),
          noContextFiles: chk("pi_noContextFiles"),
          cwdFromRequest: chk("pi_cwdFromRequest"),
          cwd: val("pi_cwd").trim(),
          timeoutMs: Math.round(num("pi_timeoutSec", 300) * 1000),
          cliPath: val("pi_cliPath").trim(),
        }
      : adapter === "anthropic"
        ? {
            discover: chk("an_discover") ? "freecode" : "",
            baseURL: val("an_baseURL").trim(),
            apiKey: val("an_apiKey").trim(),
            model: val("an_model").trim(),
            maxTokens: Math.max(0, Math.round(num("an_maxTokens", 0))),
            timeoutMs: Math.round(num("an_timeoutSec", 300) * 1000),
          }
        : {
            baseURL: val("oa_baseURL").trim(),
            apiKey: val("oa_apiKey").trim(),
            model: val("oa_model").trim(),
            timeoutMs: Math.round(num("oa_timeoutSec", 300) * 1000),
          };
  const payload = {
    name: val("name").trim(),
    description: val("description").trim(),
    aliases: val("aliases"),
    adapter,
    enabled: chk("enabled"),
    limits: { context: num("context", 200000), output: num("output", 32768) },
    capabilities: { tools: chk("tools"), vision: chk("vision"), reasoning: chk("reasoning") },
    pricing: { prompt: num("pricePrompt", 0) / 1e6, completion: num("priceCompletion", 0) / 1e6 },
    settings,
  };
  if (!existing) {
    const id = val("id").trim();
    if (id) payload.id = id;
  }
  return payload;
}

function openRouteModal(route) {
  const isNew = !route;
  openModal(routeFormHtml(route, isNew), {
    wide: true,
    onMount(modal) {
      const form = $("#route-form", modal);
      const adapterSel = form.elements.adapter;
      const syncAdapter = () => {
        $$("[data-adapter-fields]", form).forEach((block) => {
          block.hidden = block.dataset.adapterFields !== adapterSel.value;
        });
      };
      adapterSel.addEventListener("change", syncAdapter);
      syncAdapter();
      form.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-reveal]");
        if (!btn) return;
        const input = form.elements[btn.dataset.reveal];
        if (!input) return;
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.textContent = show ? "Hide" : "Show";
      });
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const errBox = $("#form-error", form);
        errBox.hidden = true;
        const submit = form.querySelector('button[type="submit"]');
        if (submit.disabled) return;
        const payload = collectRouteForm(form, route);
        const prev = submit.textContent;
        submit.disabled = true;
        submit.textContent = isNew ? "Creating…" : "Saving…";
        try {
          const res = isNew
            ? await api("/api/routes", { method: "POST", body: JSON.stringify(payload) })
            : await api(`/api/routes/${encodeURIComponent(route.id)}`, { method: "PUT", body: JSON.stringify(payload) });
          closeModal();
          toast(isNew ? `Route ${res.route.id} created` : `Route ${res.route.id} saved`);
          await loadRoutes();
          if (state.view === "routes") renderRoutesFromState();
          refreshOverviewSoon();
        } catch (err) {
          errBox.innerHTML = `${icon("alert")}<span>${esc(err.message)}</span>`;
          errBox.hidden = false;
          errBox.scrollIntoView({ block: "nearest" });
          submit.disabled = false;
          submit.textContent = prev;
        }
      });
    },
  });
}

async function openRouteModalById(id) {
  try {
    const { route } = await api(`/api/routes/${encodeURIComponent(id)}`);
    openRouteModal(route);
  } catch (err) {
    toast(err.message, "err");
  }
}

/* ============================== playground ============================== */

function playgroundHtml(enabled) {
  const pg = state.playground;
  return `<div class="page-head">
      <div>
        <span class="eyebrow">Test bench</span>
        <h1>Playground</h1>
        <p>Send chat completions through a route the way pi and other OpenAI clients do — streaming SSE from <code>POST /v1/chat/completions</code>. Every turn lands in the request log.</p>
      </div>
    </div>
    <div class="panel chat-panel">
      <div class="chat-bar">
        <label class="inline-field" for="pg-model"><span>Model</span>
          <select id="pg-model" ${enabled.length ? "" : "disabled"}>
            ${enabled.length ? enabled.map((r) => `<option value="${esc(r.id)}" ${r.id === pg.model ? "selected" : ""}>${esc(r.id)} · ${esc(r.name)}</option>`).join("") : `<option value="">No enabled routes</option>`}
          </select>
        </label>
        <button class="btn btn--sm btn--ghost" type="button" id="pg-system-toggle" data-action="pg-system-toggle" aria-expanded="${pg.systemOpen}" aria-controls="pg-system-wrap">${icon("edit")}<span>System prompt</span>${pg.system.trim() ? `<span class="badge badge--accent">on</span>` : ""}</button>
        <span class="grow"></span>
        <button class="btn btn--sm btn--ghost" type="button" data-action="pg-clear">${icon("refresh")}<span>Clear chat</span></button>
      </div>
      <div id="pg-system-wrap" class="chat-system" ${pg.systemOpen ? "" : "hidden"}>
        <label class="field-label" for="pg-system">System prompt — sent as the leading system message of each request</label>
        <textarea id="pg-system" rows="3" placeholder="Optional system instructions…">${esc(pg.system)}</textarea>
      </div>
      <div id="chat-log" class="chat-log" aria-live="polite"></div>
      <form id="composer" class="composer" autocomplete="off">
        <textarea id="pg-input" rows="1" placeholder="${enabled.length ? "Message the model…  (Enter to send, Shift+Enter for a new line)" : "Enable a route to start chatting"}" aria-label="Message" ${enabled.length ? "" : "disabled"}></textarea>
        <button class="btn btn--primary composer-send" id="pg-send" type="submit" ${enabled.length ? "" : "disabled"}>${icon("send")}<span>Send</span></button>
      </form>
    </div>`;
}

function chatEmptyHtml(enabledCount) {
  if (!enabledCount) {
    return emptyStateHtml("routes", "No enabled routes", "Enable a route on the Routes page, then come back to send requests through it.", `<a class="btn btn--primary" href="#/routes">${icon("routes")}<span>Open routes</span></a>`);
  }
  const suggestions = ["Say hello in one sentence.", "Write a haiku about localhost.", "Explain what fcroute does in two sentences."];
  return `<div class="empty">
    <div class="empty-icon">${icon("playground")}</div>
    <h3>Send a request through a route</h3>
    <p>Pick a model above and type a message. Responses stream in token by token and the request is logged with timings and token usage.</p>
    <div class="suggestions">
      ${suggestions.map((s) => `<button class="suggestion" type="button" data-action="pg-suggest" data-text="${esc(s)}">${esc(s)}</button>`).join("")}
    </div>
  </div>`;
}

function messageHtml(msg, idx) {
  if (msg.role === "user") {
    return `<div class="msg msg--user">
      <div class="msg-role">You</div>
      <div class="msg-text">${esc(msg.content)}</div>
    </div>`;
  }
  const parts = [];
  if (msg.reasoning) {
    parts.push(`<details class="reasoning" data-idx="${idx}" ${msg.reasoningOpen === false ? "" : "open"}>
      <summary>${icon("bolt")}<span>Reasoning</span></summary>
      <div class="reasoning-body">${esc(msg.reasoning)}</div>
    </details>`);
  }
  if (msg.content) parts.push(`<div class="msg-text">${renderMarkdown(msg.content)}</div>`);
  if (msg.error) parts.push(`<div class="msg-error">${icon("alert")}<span>${esc(msg.error)}</span></div>`);
  if (!msg.content && !msg.reasoning && !msg.error) {
    parts.push(msg.streaming ? `<div class="typing" aria-label="Waiting for response"><span></span><span></span><span></span></div>` : `<div class="msg-meta">No content returned.</div>`);
  }
  const meta = [];
  if (msg.usage) {
    meta.push(`<span>${fmtInt(msg.usage.prompt_tokens)} in</span>`);
    meta.push(`<span>${fmtInt(msg.usage.completion_tokens)} out</span>`);
  }
  if (msg.ttftMs != null) meta.push(`<span>first token ${fmtMs(msg.ttftMs)}</span>`);
  if (msg.durationMs != null && !msg.streaming) meta.push(`<span>${fmtMs(msg.durationMs)} total</span>`);
  if (msg.finish && msg.finish !== "stop") meta.push(`<span>finish: ${esc(msg.finish)}</span>`);
  return `<div class="msg msg--assistant ${msg.streaming ? "is-streaming" : ""}">
    <div class="msg-role">${esc(state.playground.model || "assistant")}</div>
    ${parts.join("")}
    ${meta.length ? `<div class="msg-meta">${meta.join("")}</div>` : ""}
  </div>`;
}

function renderChatMessages() {
  const log = $("#chat-log");
  if (!log) return;
  const pg = state.playground;
  const enabledCount = state.routes.filter((r) => r.enabled).length;
  if (!pg.messages.length) {
    log.innerHTML = chatEmptyHtml(enabledCount);
    return;
  }
  log.innerHTML = pg.messages.map((m, i) => messageHtml(m, i)).join("");
  log.scrollTop = log.scrollHeight;
}

function scheduleChatRender() {
  if (chatRaf) return;
  chatRaf = requestAnimationFrame(() => {
    chatRaf = 0;
    if (state.view === "playground") renderChatMessages();
  });
}

function autoGrow(input) {
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(180, Math.max(42, input.scrollHeight))}px`;
}

function updateComposerUi() {
  const pg = state.playground;
  const btn = $("#pg-send");
  if (!btn) return;
  if (pg.streaming) {
    btn.classList.remove("btn--primary");
    btn.classList.add("btn--danger");
    btn.innerHTML = `${icon("stop")}<span>Stop</span>`;
  } else {
    btn.classList.remove("btn--danger");
    btn.classList.add("btn--primary");
    btn.innerHTML = `${icon("send")}<span>Send</span>`;
  }
}

function bindPlayground() {
  const pg = state.playground;
  const modelSel = $("#pg-model");
  const sys = $("#pg-system");
  const input = $("#pg-input");
  const form = $("#composer");
  const log = $("#chat-log");

  modelSel?.addEventListener("change", () => {
    pg.model = modelSel.value;
    if (pg.messages.length) renderChatMessages();
  });
  sys?.addEventListener("input", () => {
    pg.system = sys.value;
  });
  input?.addEventListener("input", () => autoGrow(input));
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!pg.streaming) form?.requestSubmit();
    }
  });
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (pg.streaming) {
      pg.ac?.abort();
      return;
    }
    sendPlayground();
  });
  log?.addEventListener(
    "toggle",
    (e) => {
      const details = e.target.closest?.("details[data-idx]");
      if (!details) return;
      const msg = pg.messages[Number(details.dataset.idx)];
      if (msg) msg.reasoningOpen = details.open;
    },
    true,
  );
}

async function renderPlayground() {
  const seq = ++renderSeq;
  const view = $("#view");
  view.innerHTML = skeletonHtml();
  try {
    const [routesRes, ov] = await Promise.all([api("/api/routes"), state.overview ? Promise.resolve(state.overview) : api("/api/overview")]);
    if (seq !== renderSeq) return;
    state.routes = routesRes.routes || [];
    state.overview = ov;
    applyServerInfo(ov);
    const enabled = state.routes.filter((r) => r.enabled);
    const pg = state.playground;
    if (!enabled.some((r) => r.id === pg.model)) pg.model = enabled[0]?.id || "";
    view.innerHTML = `<div class="page page--narrow">${playgroundHtml(enabled)}</div>`;
    bindPlayground();
    renderChatMessages();
    updateComposerUi();
    if (enabled.length) autoGrow($("#pg-input"));
  } catch (err) {
    if (seq === renderSeq) view.innerHTML = errorPageHtml(err.message);
  }
}

function fillSuggestion(text) {
  const input = $("#pg-input");
  if (!input) return;
  input.value = text;
  autoGrow(input);
  input.focus();
}

function clearChat() {
  const pg = state.playground;
  if (pg.streaming) pg.ac?.abort();
  pg.messages = [];
  renderChatMessages();
  updateComposerUi();
  $("#pg-input")?.focus();
}

function toggleSystem() {
  const pg = state.playground;
  pg.systemOpen = !pg.systemOpen;
  const wrap = $("#pg-system-wrap");
  const btn = $("#pg-system-toggle");
  if (wrap) wrap.hidden = !pg.systemOpen;
  btn?.setAttribute("aria-expanded", String(pg.systemOpen));
  if (pg.systemOpen) $("#pg-system")?.focus({ preventScroll: true });
}

async function sendPlayground() {
  const pg = state.playground;
  const input = $("#pg-input");
  if (!input || pg.streaming) return;
  const text = input.value.trim();
  if (!text) return;
  if (!pg.model) {
    toast("No enabled route to send to. Enable a route first.", "err");
    return;
  }
  input.value = "";
  autoGrow(input);

  const userMsg = { role: "user", content: text };
  const assistant = {
    role: "assistant", content: "", reasoning: "", reasoningOpen: true, usage: null, finish: null, error: null,
    durationMs: null, ttftMs: null, streaming: true,
  };
  const history = pg.messages.slice();
  pg.messages.push(userMsg, assistant);
  pg.streaming = true;
  const ac = new AbortController();
  pg.ac = ac;
  updateComposerUi();
  renderChatMessages();

  const outgoing = [];
  if (pg.system.trim()) outgoing.push({ role: "system", content: pg.system.trim() });
  for (const m of history) {
    if (m.role === "user" && m.content) outgoing.push({ role: "user", content: m.content });
    else if (m.role === "assistant" && m.content && !m.error) outgoing.push({ role: "assistant", content: m.content });
  }
  outgoing.push({ role: "user", content: text });

  const t0 = performance.now();
  try {
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${state.overview?.server?.apiKey || ""}` },
      body: JSON.stringify({ model: pg.model, stream: true, stream_options: { include_usage: true }, messages: outgoing }),
      signal: ac.signal,
    });
    if (!res.ok) {
      let message = `Request failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error?.message) message = j.error.message;
      } catch {}
      throw new Error(message);
    }
    if (!res.body) throw new Error("This browser does not expose a streaming response body.");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const handleEvent = (block) => {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") return;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        return;
      }
      if (chunk.error) throw new Error(chunk.error.message || "Upstream stream error");
      const choice = chunk.choices?.[0];
      const d = choice?.delta;
      if (d?.reasoning_content) {
        if (assistant.ttftMs == null) assistant.ttftMs = Math.round(performance.now() - t0);
        assistant.reasoning += d.reasoning_content;
        scheduleChatRender();
      }
      if (d?.content) {
        if (assistant.ttftMs == null) assistant.ttftMs = Math.round(performance.now() - t0);
        assistant.content += d.content;
        scheduleChatRender();
      }
      if (choice?.finish_reason) assistant.finish = choice.finish_reason;
      if (chunk.usage) assistant.usage = chunk.usage;
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        handleEvent(block);
      }
    }
    if (buf.trim()) handleEvent(buf);
  } catch (err) {
    if (err?.name === "AbortError") assistant.finish = assistant.finish || "stopped";
    else assistant.error = err?.message || String(err);
  } finally {
    assistant.streaming = false;
    assistant.durationMs = Math.round(performance.now() - t0);
    if (pg.ac === ac) {
      pg.streaming = false;
      pg.ac = null;
    }
    if (state.view === "playground") {
      renderChatMessages();
      updateComposerUi();
      $("#pg-input")?.focus();
    }
    refreshOverviewSoon();
  }
}

/* ============================== requests ============================== */

function filteredLogs() {
  const f = state.filters;
  const q = f.q.trim().toLowerCase();
  return state.logs.filter((e) => {
    if (f.status === "ok" && !(e.state === "done" && e.ok)) return false;
    if (f.status === "error" && !(e.state === "done" && !e.ok)) return false;
    if (f.status === "pending" && e.state !== "pending") return false;
    if (f.route !== "all" && e.model !== f.route) return false;
    if (q) {
      const hay = [e.model, e.requestedModel, e.routeName, e.adapter, e.promptPreview, e.responsePreview, e.error, e.errorCode, e.finishReason]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function requestsShellHtml() {
  const f = state.filters;
  const statusOpts = [["all", "All statuses"], ["ok", "OK only"], ["error", "Errors only"], ["pending", "In flight"]];
  const routeIds = [...new Set([...state.logs.map((e) => e.model).filter(Boolean), ...state.routes.map((r) => r.id)])].sort();
  return `<div class="page">
    <div class="page-head">
      <div>
        <span class="eyebrow">Traffic</span>
        <h1>Requests</h1>
        <p>Every chat completion handled by the gateway, newest first, with token usage and timing. The table updates live as requests arrive.</p>
      </div>
      <div class="page-head-actions">
        <button class="btn btn--ghost-danger" type="button" data-action="clear-logs">${icon("trash")}<span>Clear logs</span></button>
      </div>
    </div>
    <div class="filter-bar">
      <div class="search-box">${icon("search")}<input id="req-q" type="search" placeholder="Search prompt, model, error…" value="${esc(f.q)}" aria-label="Search requests" autocomplete="off"></div>
      <select id="req-status" aria-label="Filter by status">${statusOpts.map(([v, l]) => `<option value="${v}" ${f.status === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="req-route" aria-label="Filter by route"><option value="all" ${f.route === "all" ? "selected" : ""}>All routes</option>${routeIds.map((id) => `<option value="${esc(id)}" ${f.route === id ? "selected" : ""}>${esc(id)}</option>`).join("")}</select>
      <span class="grow"></span>
      <span class="filter-count" id="req-count"></span>
    </div>
    <div id="req-detail"></div>
    <div id="req-body"></div>
  </div>`;
}

function tableHtml(list) {
  const rows = list
    .map((e) => {
      const selected = state.selectedLogId === e.id;
      const alias = e.requestedModel && e.requestedModel !== e.model ? `<span class="muted small"> ← ${esc(e.requestedModel)}</span>` : "";
      return `<tr tabindex="0" data-action="select-log" data-id="${esc(e.id)}" class="${selected ? "is-selected" : ""}" aria-selected="${selected}">
        <td class="mono muted">${fmtClock(e.ts)}</td>
        <td><code class="model-code">${esc(e.model || e.requestedModel || "—")}</code>${alias}</td>
        <td><span class="badge">${esc(e.adapter || "—")}</span></td>
        <td>${statusBadge(e)}</td>
        <td class="mono muted">${e.stream ? "SSE" : "JSON"}</td>
        <td class="num">${e.state === "pending" ? "…" : fmtMs(e.durationMs)}</td>
        <td class="num muted">${fmtMs(e.ttftMs)}</td>
        <td class="num">${e.usage ? `${fmtInt(e.usage.prompt_tokens)} / ${fmtInt(e.usage.completion_tokens)}` : "—"}</td>
        <td class="preview" title="${esc(e.promptPreview || "")}">${esc(e.promptPreview || "—")}</td>
      </tr>`;
    })
    .join("");
  return `<div class="table-wrap"><table class="logs">
    <thead><tr><th>Time</th><th>Model</th><th>Adapter</th><th>Status</th><th>Type</th><th class="num">Duration</th><th class="num">TTFT</th><th class="num">Tokens in / out</th><th>Prompt</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function detailHtml(e) {
  const kv = [];
  const add = (k, v, mono = false) => kv.push(`<div><dt>${k}</dt><dd class="${mono ? "mono" : ""}">${v}</dd></div>`);
  add("Request ID", esc(e.id), true);
  add("Time", esc(fmtDateTime(e.ts)));
  add("Requested model", esc(e.requestedModel || e.model || "—"), true);
  add("Route", `${esc(e.model || "—")}${e.routeName && e.routeName !== e.model ? ` <span class="muted">· ${esc(e.routeName)}</span>` : ""}`, true);
  add("Adapter", esc(e.adapter || "—"), true);
  add("Transport", e.stream ? "SSE stream" : "JSON");
  add("Status", statusBadge(e));
  add("Finish reason", esc(e.finishReason || "—"), true);
  add("Duration", e.state === "pending" ? "in flight" : fmtMs(e.durationMs));
  add("Time to first token", fmtMs(e.ttftMs));
  if (e.usage) {
    add("Prompt tokens", fmtInt(e.usage.prompt_tokens));
    add("Completion tokens", fmtInt(e.usage.completion_tokens));
    add("Total tokens", fmtInt(e.usage.total_tokens ?? (Number(e.usage.prompt_tokens) || 0) + (Number(e.usage.completion_tokens) || 0)));
  }
  if (e.cwd) add("Working dir", esc(e.cwd), true);
  if (e.upstreamModel) add("Upstream model", esc(e.upstreamModel), true);
  if (e.upstreamStatus) add("Upstream status", esc(String(e.upstreamStatus)), true);
  if (e.promptChars != null) add("Prompt preview chars", fmtInt(e.promptChars));
  const tools = Array.isArray(e.tools) && e.tools.length
    ? `<div><div class="detail-block-label">Tools run by the agent</div><div class="tool-list">${e.tools
        .map((t) => `<span class="chip ${t.ok === false ? "chip--err" : "chip--on"}">${esc(t.name)}${t.durationMs != null ? ` · ${fmtMs(t.durationMs)}` : ""}${t.ok === false ? " · failed" : ""}</span>`)
        .join("")}</div></div>`
    : "";
  return `<div class="detail" role="region" aria-label="Request details" data-detail-id="${esc(e.id)}">
    <div class="detail-head">
      <div class="detail-title">
        <h2>Request ${esc(e.id)}</h2>
        ${statusBadge(e)}
        ${e.errorCode ? `<span class="badge badge--muted">${esc(e.errorCode)}</span>` : ""}
      </div>
      <button class="icon-btn" type="button" data-action="close-detail" aria-label="Close request details">${icon("x")}</button>
    </div>
    <div class="detail-body">
      ${e.error ? `<div class="detail-error"><strong>${esc(e.errorCode || "Error")}:</strong> ${esc(e.error)}</div>` : ""}
      <dl class="kv">${kv.join("")}</dl>
      ${tools}
      <div class="detail-cols">
        <div><div class="detail-block-label">Prompt preview</div><div class="detail-text">${esc(e.promptPreview || "—")}</div></div>
        <div><div class="detail-block-label">Response preview</div><div class="detail-text">${esc(e.responsePreview || (e.state === "pending" ? "Waiting for response…" : "—"))}</div></div>
      </div>
    </div>
  </div>`;
}

function updateRequestsBody() {
  const bodyEl = $("#req-body");
  if (!bodyEl) return;
  const list = filteredLogs();
  const selected = state.selectedLogId ? state.logs.find((e) => e.id === state.selectedLogId) : null;
  const countEl = $("#req-count");
  if (countEl) {
    const pending = state.logs.filter((e) => e.state === "pending").length;
    countEl.textContent = `${list.length} of ${state.logs.length} request${state.logs.length === 1 ? "" : "s"}${pending ? ` · ${pending} in flight` : ""}`;
  }
  const detailEl = $("#req-detail");
  if (detailEl) detailEl.innerHTML = selected ? detailHtml(selected) : "";
  if (!list.length) {
    bodyEl.innerHTML = `<div class="panel">${
      state.logs.length
        ? emptyStateHtml("search", "No matching requests", "Nothing matches the current search and filters.", `<button class="btn" type="button" data-action="clear-filters">${icon("x")}<span>Clear filters</span></button>`)
        : emptyStateHtml("requests", "No requests yet", "Requests show up here the moment they hit <code>/v1/chat/completions</code> — from pi, the Playground, curl, or anything else.", `<a class="btn btn--primary" href="#/playground">${icon("playground")}<span>Open playground</span></a>`)
    }</div>`;
    return;
  }
  bodyEl.innerHTML = tableHtml(list);
}

function scheduleRequestsRender() {
  if (reqRaf) return;
  reqRaf = requestAnimationFrame(() => {
    reqRaf = 0;
    if (state.view === "requests") updateRequestsBody();
  });
}

function bindRequests() {
  const q = $("#req-q");
  q?.addEventListener("input", () => {
    state.filters.q = q.value;
    updateRequestsBody();
  });
  $("#req-status")?.addEventListener("change", (e) => {
    state.filters.status = e.target.value;
    updateRequestsBody();
  });
  $("#req-route")?.addEventListener("change", (e) => {
    state.filters.route = e.target.value;
    updateRequestsBody();
  });
}

async function renderRequests() {
  const seq = ++renderSeq;
  const view = $("#view");
  view.innerHTML = skeletonHtml();
  try {
    const [logsRes, routesRes] = await Promise.all([api("/api/logs?limit=200"), api("/api/routes")]);
    if (seq !== renderSeq) return;
    state.routes = routesRes.routes || [];
    for (const e of logsRes.entries || []) upsertLog(e);
    state.logs.sort((a, b) => b.ts - a.ts);
    view.innerHTML = requestsShellHtml();
    bindRequests();
    updateRequestsBody();
  } catch (err) {
    if (seq === renderSeq) view.innerHTML = errorPageHtml(err.message);
  }
}

function selectLog(id) {
  state.selectedLogId = state.selectedLogId === id ? null : id;
  updateRequestsBody();
  if (state.selectedLogId) {
    const d = $(".detail");
    d?.scrollIntoView({ block: "nearest" });
  }
}

function clearFilters() {
  state.filters = { q: "", status: "all", route: "all" };
  const q = $("#req-q");
  if (q) q.value = "";
  const st = $("#req-status");
  if (st) st.value = "all";
  const rt = $("#req-route");
  if (rt) rt.value = "all";
  updateRequestsBody();
}

async function clearLogs() {
  if (!state.logs.length) {
    toast("No logs to clear");
    return;
  }
  const ok = await confirmDialog({
    title: "Clear request logs",
    body: `Remove all <code>${state.logs.length}</code> logged request${state.logs.length === 1 ? "" : "s"}? New requests keep being recorded.`,
    confirmLabel: "Clear logs",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("/api/logs", { method: "DELETE" });
    state.logs = [];
    state.selectedLogId = null;
    toast("Logs cleared");
    if (state.view === "requests") updateRequestsBody();
    refreshOverviewSoon();
  } catch (err) {
    toast(err.message, "err");
  }
}

/* ============================== connect ============================== */

// Route pricing is stored per token; pi's models.json expects USD per 1M tokens.
function perMillionPrice(perToken) {
  const n = Number(perToken);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Number((n * 1e6).toFixed(6));
}

function piProviderPreview({ baseURL, apiKey, routes }) {
  const models = routes
    .filter((r) => r.enabled && r.adapter !== "pi")
    .map((r) => ({
      id: r.id,
      name: r.name || r.id,
      input: r.capabilities?.vision ? ["text", "image"] : ["text"],
      reasoning: Boolean(r.capabilities?.reasoning),
      cost: { input: perMillionPrice(r.pricing?.prompt), output: perMillionPrice(r.pricing?.completion), cacheRead: 0, cacheWrite: 0 },
      contextWindow: Number(r.limits?.context) || 200000,
      maxTokens: Number(r.limits?.output) || 32768,
    }));
  return JSON.stringify(
    {
      providers: {
        freecode: {
          name: "Freecode Desktop (fcroute)",
          baseUrl: baseURL,
          api: "openai-completions",
          apiKey,
          models,
        },
      },
    },
    null,
    2,
  );
}

function connectPageHtml(ov, piStatus, relay) {
  const connected = Boolean(piStatus?.connected);
  const provider = piStatus?.provider;
  const relayFound = Boolean(relay?.found);
  const relayUp = relayFound && Boolean(relay.reachable);
  const enabled = ov.routes.filter((r) => r.enabled);
  const exposedRoutes = enabled.filter((r) => r.adapter !== "pi");
  const apiKey = ov.server.apiKey || "";
  const baseURL = ov.server.baseURL;
  const last = state.lastApply;
  const masked = "•".repeat(Math.min(24, Math.max(12, apiKey.length)));
  const sampleModel = exposedRoutes[0]?.id || enabled[0]?.id || "free";
  const curl = `curl ${baseURL}/chat/completions \\\n  -H "Authorization: Bearer ${apiKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${sampleModel}","stream":true,"messages":[{"role":"user","content":"Say hi"}]}'`;
  const piSnippet = piProviderPreview({ baseURL, apiKey, routes: ov.routes });
  const inSync = Boolean(connected && piStatus?.inSync && piStatus?.matchesGateway !== false);

  const notices = [];
  if (!relayFound) {
    notices.push(`<div class="callout callout--warn">${icon("alert")}<span>Freecode Desktop relay config was not found at <code>${esc(relay?.configPath || "~/.freecode/native/desktop/config/opencode/opencode.json")}</code>. Launch Freecode Desktop so it starts its local relay, then reload this page.</span></div>`);
  } else if (!relayUp) {
    notices.push(`<div class="callout callout--warn">${icon("alert")}<span>Freecode Desktop's relay config points at <code>${esc(relay.baseURL)}</code>, but nothing is accepting connections there. Launch or restart Freecode Desktop, then reload this page.</span></div>`);
  }
  if (connected && piStatus?.matchesGateway === false) {
    notices.push(`<div class="callout callout--warn">${icon("alert")}<span>pi's saved provider points at <code>${esc(provider?.baseUrl || "—")}</code>, not this gateway. Use Update connection to rewrite it to <code>${esc(baseURL)}</code>.</span></div>`);
  }
  if (connected && !piStatus?.inSync) {
    notices.push(`<div class="callout callout--warn">${icon("alert")}<span>pi's saved models (${esc((provider?.models || []).join(", ") || "none")}) differ from the enabled routes (${esc(piStatus?.expectedModels?.join(", ") || "none")}). Update the connection to sync them.</span></div>`);
  }
  if (piStatus?.error) {
    notices.push(`<div class="callout callout--err">${icon("alert")}<span>${esc(piStatus.error)}</span></div>`);
  }
  if (last) {
    notices.push(`<div class="callout callout--ok">${icon("check")}<span><strong>Provider written</strong> to <code>${esc(last.file)}</code>${last.backup ? ` · backup <code>${esc(last.backup)}</code>` : ""}. ${last.replacedExisting ? "Updated" : "Added"} provider <code>${esc(last.providerId || "freecode")}</code> with ${last.models?.length || 0} model${last.models?.length === 1 ? "" : "s"} — pi picks it up on its next launch.</span></div>`);
  }

  const relayModelsHtml = relay?.models?.length
    ? `<div class="cc-models">${relay.models.map((m) => `<span class="chip chip--on">${esc(m.id)} <span class="muted">· ${esc(m.name)}</span></span>`).join("")}</div>`
    : `<span class="muted">No models listed in the relay config.</span>`;

  return `<div class="page-head">
      <div>
        <span class="eyebrow">Connection</span>
        <h1>Connect pi</h1>
        <p>Wire pi to Freecode Desktop's two relay models through this gateway: Freecode Desktop relay → fcroute → pi. One click writes the <code>freecode</code> provider into pi's <code>models.json</code>.</p>
      </div>
      <div class="page-head-actions">
        <button class="btn btn--ghost" type="button" data-action="refresh-connect">${icon("refresh")}<span>Refresh status</span></button>
      </div>
    </div>
    <div class="split">
      <div class="stack">
        <div class="panel">
          <div class="panel-head"><h2>pi agent</h2><span class="badge ${connected ? (inSync ? "badge--accent" : "badge--warn") : ""}"><span class="dot ${connected ? "dot--on" : "dot--off"}"></span>${connected ? (inSync ? "Connected · in sync" : "Connected · needs update") : "Not connected"}</span></div>
          <div class="panel-body stack">
            <div class="connect-status">
              <span class="status-orb ${inSync ? "is-on" : ""}">${icon("desktop")}</span>
              <div>
                <div class="status-title">${inSync ? "pi routes Freecode models through fcroute" : connected ? "pi has a saved provider, but it needs updating" : "pi is not pointed at fcroute yet"}</div>
                <div class="status-sub">${inSync ? "pi's /model picker lists DeepSeek 4.1 Flash 12-14 and Muse Ember 1.1 under provider freecode." : "Write provider freecode into pi's models.json — the picker then shows both Freecode models."}</div>
              </div>
            </div>
            ${notices.join("")}
            <dl class="kv-list">
              <div><dt>Gateway URL</dt><dd class="mono">${esc(provider?.baseUrl || baseURL)}</dd></div>
              <div><dt>pi models.json</dt><dd class="mono">${esc(piStatus?.modelsPath || "—")}${piStatus?.fileExists ? "" : ` <span class="badge badge--warn">missing</span>`}</dd></div>
              <div><dt>Provider</dt><dd class="mono">${esc(piStatus?.providerId || "freecode")}${provider ? ` <span class="muted">· ${esc(provider.name || "")}</span>` : ""}</dd></div>
              <div><dt>Protocol</dt><dd class="mono">${esc(provider?.api || "openai-completions")}</dd></div>
              <div><dt>Saved models</dt><dd>${provider?.models?.length ? provider.models.map((m) => `<span class="chip ${piStatus?.inSync ? "chip--on" : ""}">${esc(m)}</span>`).join(" ") : `<span class="muted">none</span>`}</dd></div>
              <div><dt>Expected models</dt><dd>${(piStatus?.expectedModels || []).length ? piStatus.expectedModels.map((m) => `<span class="chip">${esc(m)}</span>`).join(" ") : `<span class="muted">no enabled non-pi routes</span>`}</dd></div>
            </dl>
          </div>
          <div class="connect-actions">
            <button class="btn btn--primary" type="button" data-action="pi-apply" id="pi-apply">${icon("connect")}<span>${connected ? "Update connection" : "Connect pi"}</span></button>
            ${connected ? `<button class="btn btn--ghost-danger" type="button" data-action="pi-disconnect" id="pi-disconnect">${icon("x")}<span>Disconnect</span></button>` : ""}
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>Freecode Desktop relay</h2><span class="badge ${relayUp ? "badge--accent" : relayFound ? "badge--warn" : ""}"><span class="dot ${relayUp ? "dot--on" : relayFound ? "dot--wait" : "dot--off"}"></span>${relayUp ? "Reachable" : relayFound ? "Unreachable" : "Not found"}</span></div>
          <div class="panel-body stack">
            <div class="connect-status">
              <span class="status-orb ${relayUp ? "is-on" : ""}">${icon("cpu")}</span>
              <div>
                <div class="status-title">${relayUp ? "Freecode Desktop relay is live" : relayFound ? "Relay config found, but it is not answering" : "No Freecode Desktop relay config"}</div>
                <div class="status-sub">${relayUp ? "fcroute reads the relay URL and key from this config on every request — restarting Freecode Desktop rotates both automatically." : "Start Freecode Desktop and reload. fcroute re-reads its engine config even if the port and key change."}</div>
              </div>
            </div>
            <dl class="kv-list">
              <div><dt>Relay base URL</dt><dd class="mono">${relayFound ? esc(relay.baseURL) : `<span class="muted">—</span>`}</dd></div>
              <div><dt>Relay key</dt><dd>${relayFound && relay.keyPresent ? `<span class="badge badge--accent">present</span> <span class="muted">read at request time, never shown</span>` : `<span class="badge badge--warn">missing</span>`}</dd></div>
              <div><dt>Config file</dt><dd class="mono">${esc(relay?.configPath || "—")}</dd></div>
              <div><dt>Relay models</dt><dd>${relayModelsHtml}</dd></div>
            </dl>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>How it works</h2></div>
          <div class="panel-body">
            <ol class="steps">
              <li><strong>Freecode Desktop exposes a local relay.</strong> Its engine config carries a fresh port and key on each launch; the relay speaks the Anthropic Messages API at <code>POST /messages</code>.</li>
              <li><strong>fcroute translates OpenAI to Anthropic.</strong> Requests to <code>POST /v1/chat/completions</code> are rebuilt as Messages requests — system prompt, tools, tool results, images and SSE streaming are mapped both ways.</li>
              <li><strong>Connect pi writes the provider once.</strong> <code>providers.freecode</code> is added to <code>~/.pi/agent/models.json</code> pointing at this gateway with the enabled models. Open pi, run <code>/model</code>, pick <code>freecode</code>.</li>
            </ol>
          </div>
        </div>
      </div>
      <div class="stack">
        <div class="panel">
          <div class="panel-head"><h2>Manual setup</h2><span class="meta">Any OpenAI client</span></div>
          <div class="panel-body stack">
            <div class="connect-list">
              <div class="connect-item">
                <span class="field-label">Base URL</span>
                <div class="code-row"><code>${esc(baseURL)}</code><button class="btn btn--sm btn--ghost" type="button" data-copy="${esc(baseURL)}" aria-label="Copy base URL">${icon("copy")}<span class="copy-label">Copy</span></button></div>
              </div>
              <div class="connect-item">
                <span class="field-label">API key</span>
                <div class="code-row"><code id="fc-key">${esc(masked)}</code><button class="btn btn--sm btn--ghost" type="button" data-action="reveal-key" data-shown="0" aria-label="Show or hide the gateway API key">Show</button><button class="btn btn--sm btn--ghost" type="button" data-copy="${esc(apiKey)}" aria-label="Copy API key">${icon("copy")}<span class="copy-label">Copy</span></button></div>
              </div>
              <div class="connect-item">
                <span class="field-label">Example request</span>
                <div class="code-block code-block--pad"><pre><code>${esc(curl)}</code></pre><button class="btn btn--sm code-copy" type="button" data-copy="${esc(curl)}" aria-label="Copy curl example">${icon("copy")}<span class="copy-label">Copy</span></button></div>
              </div>
              <div class="connect-item">
                <span class="field-label">What Connect writes to pi's models.json</span>
                <div class="code-block code-block--pad"><pre><code>${esc(piSnippet)}</code></pre><button class="btn btn--sm code-copy" type="button" data-copy="${esc(piSnippet)}" aria-label="Copy pi provider entry">${icon("copy")}<span class="copy-label">Copy</span></button></div>
              </div>
            </div>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>Exposed models</h2><span class="meta">${exposedRoutes.length} enabled</span></div>
          <div class="panel-body">
            ${
              exposedRoutes.length
                ? `<div class="model-list">${exposedRoutes.map((r) => `<div class="model-row"><code>${esc(r.id)}</code><span class="model-name">${esc(r.name)}</span><span class="badge">${esc(r.adapter)}</span></div>`).join("")}</div>`
                : emptyStateHtml("routes", "No enabled routes", "Enable at least one non-pi route before connecting pi.", `<a class="btn btn--primary" href="#/routes">${icon("routes")}<span>Open routes</span></a>`)
            }
            <p class="cc-note">Only enabled routes that are not the pi agent adapter are written to pi — this avoids a pi-route loop. Upstream content: ${relayFound ? `Freecode Desktop relay at <code>${esc(relay.baseURL)}</code>` : "Freecode Desktop relay (not found yet)"}.</p>
          </div>
        </div>
      </div>
    </div>`;
}

async function renderConnect() {
  const seq = ++renderSeq;
  const view = $("#view");
  view.innerHTML = skeletonHtml();
  try {
    const [ov, piStatus, relay] = await Promise.all([api("/api/overview"), api("/api/pi/status"), api("/api/freecode/status")]);
    if (seq !== renderSeq) return;
    state.overview = ov;
    state.piStatus = piStatus;
    state.freecodeRelay = relay;
    applyServerInfo(ov);
    view.innerHTML = `<div class="page">${connectPageHtml(ov, piStatus, relay)}</div>`;
  } catch (err) {
    if (seq === renderSeq) view.innerHTML = errorPageHtml(err.message);
  }
}

async function applyPi(btn) {
  if (btn.disabled) return;
  const prev = btn.innerHTML;
  btn.classList.add("is-loading");
  btn.disabled = true;
  btn.innerHTML = `${icon("refresh")}<span>Writing provider…</span>`;
  try {
    const res = await api("/api/pi/apply", { method: "POST" });
    state.lastApply = res;
    toast(res.replacedExisting ? "pi connection updated" : "pi connected");
    if (state.view === "connect") await renderConnect();
    refreshOverviewSoon();
  } catch (err) {
    toast(err.message, "err");
    btn.classList.remove("is-loading");
    btn.disabled = false;
    btn.innerHTML = prev;
  }
}

async function disconnectPiAction() {
  const ok = await confirmDialog({
    title: "Disconnect pi",
    body: "Remove the <code>freecode</code> provider from pi's <code>models.json</code>? Other providers in the same file are kept.",
    confirmLabel: "Disconnect",
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api("/api/pi/disconnect", { method: "POST" });
    state.lastApply = null;
    toast(res.removed ? "pi disconnected" : "No freecode provider was saved");
    if (state.view === "connect") await renderConnect();
    refreshOverviewSoon();
  } catch (err) {
    toast(err.message, "err");
  }
}

function toggleRevealKey(btn) {
  const el = $("#fc-key");
  if (!el) return;
  const key = state.overview?.server?.apiKey || "";
  const shown = btn.dataset.shown === "1";
  el.textContent = shown ? "•".repeat(Math.min(24, Math.max(12, key.length))) : key || "(no key)";
  btn.dataset.shown = shown ? "0" : "1";
  btn.textContent = shown ? "Show" : "Hide";
}

/* ============================== router, events, boot ============================== */

const VIEWS = {
  overview: { title: "Overview", render: renderOverview },
  routes: { title: "Routes", render: renderRoutes },
  playground: { title: "Playground", render: renderPlayground },
  requests: { title: "Requests", render: renderRequests },
  connect: { title: "Connect", render: renderConnect },
};

function currentRouteName() {
  const h = location.hash.replace(/^#\/?/, "").split("?")[0];
  return VIEWS[h] ? h : "overview";
}

function navigate() {
  const name = currentRouteName();
  state.view = name;
  $$(".nav a").forEach((a) => {
    if (a.dataset.nav === name) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  document.title = `${VIEWS[name].title} · fcroute`;
  VIEWS[name].render();
  window.scrollTo({ top: 0 });
}

window.addEventListener("hashchange", () => {
  const raw = location.hash.replace(/^#/, "");
  if (raw && !raw.startsWith("/")) return; // in-page anchors such as #main
  navigate();
});

function onLogEvent(entry) {
  upsertLog(entry);
  refreshOverviewSoon();
  if (state.view === "requests") scheduleRequestsRender();
}

function connectEvents() {
  const dot = $("#sse-dot");
  const label = $("#sse-label");
  const setLive = (on) => {
    if (dot) {
      dot.classList.toggle("dot--on", on);
      dot.classList.toggle("dot--off", !on);
    }
    if (label) label.textContent = on ? "Live · connected" : "Reconnecting…";
  };
  try {
    const es = new EventSource("/api/events");
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.addEventListener("hello", () => setLive(true));
    es.addEventListener("log", (e) => {
      try {
        onLogEvent(JSON.parse(e.data));
      } catch {}
    });
    es.addEventListener("cleared", () => {
      state.logs = [];
      state.selectedLogId = null;
      if (state.view === "requests") updateRequestsBody();
      refreshOverviewSoon();
    });
  } catch {
    setLive(false);
  }
}

document.addEventListener("click", (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  const copyBtn = target.closest("[data-copy]");
  if (copyBtn) {
    handleCopy(copyBtn);
    return;
  }
  const el = target.closest("[data-action]");
  if (!el) return;
  const id = el.dataset.id;
  switch (el.dataset.action) {
    case "add-route":
      openRouteModal(null);
      break;
    case "edit-route":
      openRouteModalById(id);
      break;
    case "toggle-route":
      toggleRoute(id, el);
      break;
    case "test-route":
      testRoute(id, el);
      break;
    case "delete-route":
      deleteRoute(id);
      break;
    case "log-row":
      state.selectedLogId = id;
      if (currentRouteName() === "requests") updateRequestsBody();
      else location.hash = "#/requests";
      break;
    case "select-log":
      selectLog(id);
      break;
    case "close-detail":
      state.selectedLogId = null;
      updateRequestsBody();
      break;
    case "clear-logs":
      clearLogs();
      break;
    case "clear-filters":
      clearFilters();
      break;
    case "retry":
      VIEWS[state.view].render();
      break;
    case "pg-suggest":
      fillSuggestion(el.dataset.text || "");
      break;
    case "pg-clear":
      clearChat();
      break;
    case "pg-system-toggle":
      toggleSystem();
      break;
    case "pi-apply":
      applyPi(el);
      break;
    case "pi-disconnect":
      disconnectPiAction();
      break;
    case "refresh-connect":
      renderConnect();
      break;
    case "reveal-key":
      toggleRevealKey(el);
      break;
    default:
      break;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const tr = e.target instanceof Element ? e.target.closest('tr[data-action="select-log"]') : null;
  if (tr && e.target === tr) {
    e.preventDefault();
    tr.click();
  }
});

async function init() {
  try {
    const ov = await api("/api/overview");
    state.overview = ov;
    applyServerInfo(ov);
  } catch {}
  connectEvents();
  navigate();
  setInterval(() => {
    if (state.view === "overview" && !document.hidden) refreshOverviewSoon();
  }, 15000);
}

init();



