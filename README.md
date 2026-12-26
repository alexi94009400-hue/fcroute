# fcroute

Local OpenAI-compatible gateway that serves **Freecode Desktop's two relay models** — DeepSeek 4.1 Flash 12-14 (`free`) and Muse Ember 1.1 (`muse-ember`) — to the **pi coding agent** and any other OpenAI client.

Freecode Desktop runs a local relay that speaks the Anthropic Messages API. fcroute discovers that relay (URL + key) from Freecode's engine config on every request, translates OpenAI `chat/completions` to Anthropic Messages, and exposes the models under stable OpenAI model ids. A one-click **Connect pi** writes a `freecode` provider into pi's `models.json`, so pi's `/model` picker lists both models.

```
Freecode Desktop relay  ──►  fcroute (OpenAI-compatible gateway)  ──►  pi coding agent / any OpenAI client
Anthropic Messages API       POST /v1/chat/completions                 provider: freecode
random port + key            OpenAI ↔ Anthropic translation            models: free, muse-ember
```

Includes a zero-dependency web console for the relay source, routes, a streaming playground, request logs, and the pi connection.

## Requirements

- Node.js 22 or newer (ESM, zero runtime dependencies).
- Freecode Desktop running (it writes the relay URL + key that fcroute reads).
- pi coding agent installed (`~/.pi/agent/...`) for connecting pi. The gateway itself runs anywhere Node runs.

## Quick start

Double-click **`start.cmd`** in the repo folder, or from a terminal:

```powershell
npm start
```

`start.cmd` checks that Node is on `PATH`, runs the gateway from its own folder, and keeps the window open if the gateway exits with an error. Either way the server listens on `http://127.0.0.1:8787` and prints the gateway URL, web UI URL, API key, enabled models, detected pi CLI path, and config path.

On first run `config.json` is generated with a random API key (48 hex chars) and two enabled routes:

| Route id | Name | Upstream model | Aliases | Adapter |
| --- | --- | --- | --- | --- |
| `free` | DeepSeek 4.1 Flash 12-14 | `free` | `deepseek`, `deepseek-4.1-flash` | `anthropic` (discover Freecode relay) |
| `muse-ember` | Muse Ember 1.1 | `muse-ember` | `muse`, `muse-ember-1.1` | `anthropic` (discover Freecode relay) |

Both advertise a 200,000-token context window, 32,768 max output tokens, tools and vision. `config.json` and `data/` are runtime state and are gitignored.

Then connect pi, either from the web UI (**Connect → Connect pi**) or with:

```powershell
curl -X POST http://127.0.0.1:8787/api/pi/apply
```

Verify from pi:

```powershell
pi --list-models freecode
pi -p --provider freecode --model free "Reply with exactly: hello"
pi -p --provider freecode --model muse-ember "Reply with exactly: hello"
```

`npm test` runs the suite with `node --test`.

## How the Freecode relay is discovered

Freecode Desktop starts a local relay on a random port with a fresh key on each launch and writes both to its engine config:

```
~/.freecode/native/desktop/config/opencode/opencode.json
  providers.freecode.settings.baseURL   e.g. http://127.0.0.1:61223/v1
  providers.freecode.settings.apiKey    relay key
  providers.freecode.models             free, muse-ember (names, limits, capabilities)
```

`src/freecode-relay.mjs` reads that file with a cache keyed on path + mtime + size, so restarting Freecode Desktop rotates the port and key without restarting fcroute. No relay key is ever returned by the admin API or shown in the UI. If the Freecode provider entry is missing, the first provider with `settings.baseURL` + `settings.apiKey` is used as a fallback.

## Connecting pi

**Connect pi** (web UI or `POST /api/pi/apply`) upserts `providers.freecode` in `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "freecode": {
      "name": "Freecode Desktop (fcroute)",
      "baseUrl": "http://127.0.0.1:8787/v1",
      "api": "openai-completions",
      "apiKey": "<gateway api key>",
      "models": [
        { "id": "free", "name": "DeepSeek 4.1 Flash 12-14", "input": ["text", "image"], "reasoning": false,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 200000, "maxTokens": 32768 },
        { "id": "muse-ember", "name": "Muse Ember 1.1", "input": ["text", "image"], "reasoning": false,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 200000, "maxTokens": 32768 }
      ]
    }
  }
}
```

- Models come from enabled routes whose adapter is **not** `pi` (no recursion). Disabled routes are skipped.
- Other providers and top-level keys in `models.json` are preserved. Cost is converted from the route's per-token pricing to pi's USD per 1M tokens.
- The previous file is backed up to `data/backups/models.json.<timestamp>.bak` before every write.
- A corrupt or non-object `models.json` is never overwritten; the call returns `pi_models_parse_failed`.
- **Disconnect** removes only `providers.freecode` (with a backup).
- pi reads `models.json` at startup, so reconnect/apply and then start (or restart) pi.

## Web UI

Open `http://127.0.0.1:8787`.

- **Overview** — request/token/duration stats, enabled routes, the pi connection panel (In sync / Needs update / Not connected, relay source line), live activity.
- **Routes** — create, edit, enable/disable, delete, and test routes end to end. Adapter fields switch with the adapter selector; the `anthropic` block has the Freecode discovery toggle, upstream model id, max output tokens, timeout, and optional base URL / key overrides.
- **Playground** — stream chat completions through any enabled route with optional system prompt, timings and token usage. Every turn lands in the request log.
- **Requests** — live request table, filters (search, status, route), detail view with timings, token counts, upstream status/model, prompt preview, Clear logs.
- **Connect** — Connect pi: pi connection status, gateway URL, `models.json` path, saved vs expected models, Update/Disconnect; Freecode Desktop relay panel (Reachable/Unreachable/Not found, base URL, key present, config file, relay models); how it works; manual setup with curl and a preview of what Connect writes; exposed models.

## Adapters

Each route has one adapter. Requests to `/v1/chat/completions` are handed to the route's adapter, which emits text/reasoning deltas, raw OpenAI chunks, tool calls, a completion, usage and a finish reason.

### `anthropic` — Anthropic Messages upstream

Translates OpenAI `chat/completions` to `POST {baseURL}/messages` (Anthropic Messages API, `anthropic-version: 2023-06-01`).

Request translation (OpenAI → Anthropic):

- `system` and `developer` messages → top-level `system` string (joined by blank lines).
- Consecutive same-role messages merge; `tool` / `function` messages become `tool_result` blocks in a `user` turn; assistant `tool_calls` become `tool_use` blocks with parsed JSON input.
- Text, `image_url` (data URL → base64 source, http(s) URL → url source) and passthrough Anthropic image blocks.
- `tools` → Anthropic tools with `input_schema`; `tool_choice` maps `auto`, `required`/`any` → `any`, `none` drops tools, `{type:"function", function:{name}}` → `{type:"tool", name}`; `parallel_tool_calls: false` sets `disable_parallel_tool_use` on an auto choice.
- `max_tokens` precedence: `max_completion_tokens` → `max_tokens` → `settings.maxTokens` → `route.limits.output` → 8192.
- `model` precedence: `settings.model` → route id → request model. `temperature`, `top_p`, `stop` (→ `stop_sequences`, max 8) pass through.

Response translation (Anthropic → OpenAI):

- Non-stream: `completionFromAnthropic` builds a `chat.completion` with text, `reasoning_content` (from `thinking` blocks), `tool_calls`, `finish_reason` and usage. `redacted_thinking` blocks (DeepSeek `free` emits `fc_ds1:…`) are skipped.
- Stream: SSE events (`message_start`, `content_block_start`/`delta`/`stop`, `message_delta`, `message_stop`) become OpenAI chunks: `text_delta` → `content`, `thinking_delta` → `reasoning_content`, `tool_use` blocks → `tool_calls` with `input_json_delta` → `function.arguments`. Usage from `message_start` + `message_delta` is merged (max wins) and `cache_read_input_tokens` / `cache_creation_input_tokens` are folded into `prompt_tokens` (plus `prompt_tokens_details.cached_tokens` when cached > 0).
- If the upstream ignores `stream: true` and returns JSON, it is replayed as chunk events. An Anthropic `error` event mid-stream ends the SSE with an error chunk + `[DONE]`; an error before any content returns a plain HTTP error.
- Stop reasons: `tool_use` → `tool_calls`, `max_tokens` → `length`, `refusal` → `content_filter`, `end_turn` / `stop_sequence` / `pause_turn` → `stop`.
- Upstream errors: 4xx/429 keep their status (`upstream_error`, detail extracted from the Anthropic error body); 5xx → `502`; connection failure → `502 upstream_unreachable`; timeout → `504 upstream_timeout`.
- Model ids are always rewritten to the route id in responses and chunks, whatever the relay reports.

Route settings:

| Setting | Default | Meaning |
| --- | --- | --- |
| `discover` | `"freecode"` | `"freecode"` = resolve baseURL + key from the live Freecode Desktop config on each request; `""` = manual mode |
| `baseURL` | `""` | Manual upstream base URL (required in manual mode; ignored while discovering). The adapter POSTs to `{baseURL}/messages`; a trailing `/messages` (or `/`) is stripped. The `/v1` path is added when the URL has none |
| `apiKey` | `""` | Sent as `x-api-key` in manual mode; ignored while discovering |
| `model` | `""` | Upstream model id sent as `model`; falls back to the route id |
| `maxTokens` | `0` | Route-level default output cap; 0 uses the request value, then `limits.output` |
| `timeoutMs` | `300000` | Upstream request/stream timeout (1000–3600000) |
| `relayConfigPath` | `""` | Optional explicit path to Freecode's `opencode.json` (mainly for tests); empty uses the default discovery path |

Muse Ember note: with a very small `max_tokens` (e.g. 60) it can spend the whole budget on hidden thinking and return empty content. Use a generous `max_tokens` (a few hundred or more) when you need visible text — pi sends its own token budget based on the model's `maxTokens`.

### `openai` — OpenAI-compatible pass-through

Forwards `POST {settings.baseURL}/chat/completions` with the incoming body, overriding `model` with `settings.model` (or the requested model id). Adds `Authorization: Bearer <settings.apiKey>` when a key is set. Upstream 4xx/429 status and error messages propagate; unreachable upstreams return `502`. Streaming SSE chunks pass through raw, with usage-chunk de-duplication when the gateway adds its own usage chunk. `baseURL` is normalized (trailing `/chat/completions` or `/models` stripped, default path corrected to `/v1`).

### `pi` — pi coding agent over RPC (legacy)

Runs one ephemeral pi child process per request (`node <pi cli.js> --mode rpc --no-session …`), flattening the conversation per `promptMode` (`transcript` default, `last`, `full`), optionally detecting the working directory from the system prompt, passing base64 images from the last user message, and translating the JSONL RPC event stream to adapter events. Tool runs are summarized in request logs. `settings.timeoutMs` is an idle timeout; expiry returns `504 upstream_timeout`. Use `settings.cliPath` to point at a specific pi install. Routes with the `pi` adapter are never exported to pi's `models.json`.

## Configuration

`config.json` lives beside `package.json` (override with `FCROUTE_CONFIG`). It stores the server host/port/API key and the route list. The admin API and web UI edit routes in place; edits are persisted atomically.

Route fields:

- `id` — model id exposed to clients (also used as `model` in requests); locked after creation.
- `name`, `description`, `enabled`, `aliases`.
- `limits.context`, `limits.output` — advertised context window and max output.
- `capabilities.tools`, `.vision`, `.reasoning` — advertised capabilities; translated to pi's `input: ["text","image"]` and `reasoning` flags.
- `pricing.prompt`, `pricing.completion` — USD per token (the UI edits USD per 1M tokens and stores per-token values; pi's `models.json` receives USD per 1M tokens).
- `adapter` — `anthropic`, `openai`, or `pi`.
- `settings` — adapter-specific (see above).

Notes:

- Aliases resolve to the same route in `/v1/chat/completions`. `/v1/models` lists enabled route ids only.
- The API key is required on `/v1/*` via `Authorization: Bearer <key>` or `x-api-key`. `/health` needs no auth.
- Admin `/api/*` endpoints are loopback-only and do not require the API key. Do not expose the gateway port to untrusted networks.
- Logs are kept in memory (newest 500) and appended to `data/logs.jsonl`; they hydrate again on boot.

## HTTP API

### OpenAI-compatible

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/health` | none | `{ok, service, version, uptimeSec}` |
| GET | `/v1/models` | gateway key | OpenAI list with extra fields (`name`, `context_length`, `max_completion_tokens`, `supported_parameters`, `architecture`, `pricing`) |
| POST | `/v1/chat/completions` | gateway key | Streaming (`stream: true`, SSE ending in `data: [DONE]`) and non-streaming `chat.completion`. `stream_options.include_usage: true` appends a usage-only chunk. Supports `tools`, `tool_choice`, `parallel_tool_calls` and tool-result messages. |

Errors use `{ "error": { "message", "type", "param", "code" } }`. Unknown models return `404 model_not_found`; disabled routes return `404 model_disabled`; gateway errors include `freecode_relay_unavailable` (503), `route_misconfigured` (500), `upstream_unreachable` (502), `upstream_timeout` (504), `upstream_error` (upstream 4xx/429 status) and `upstream_bad_response` (502).

### Admin (loopback only)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/overview` | Gateway status, stats, routes, adapters, pi CLI info, `freecodeRelay` summary and `piConnection` summary |
| GET | `/api/routes` | List routes |
| POST | `/api/routes` | Create route (`id` optional, slug generated from name) |
| GET | `/api/routes/:id` | Fetch one route |
| PUT | `/api/routes/:id` | Update route (enabled toggle, settings, limits, capabilities, pricing, etc.) |
| DELETE | `/api/routes/:id` | Delete route |
| POST | `/api/routes/:id/test` | Send a short ping through the route's adapter; returns `{ok, ms, reply, finishReason}` or `{ok:false, error, code}` |
| GET | `/api/logs` | Hydrated request log + stats |
| DELETE | `/api/logs` | Clear logs (ring + `data/logs.jsonl`) |
| GET | `/api/events` | SSE stream: `hello`, `log`, `cleared` events plus `: ping` keepalives |
| GET | `/api/freecode/status` | Freecode Desktop relay status: `found`, `reachable`, `configPath`, `baseURL`, `keyPresent`, `models`, `updatedAt`, `error`. Never includes the relay key |
| GET | `/api/pi/status` | pi connection status: `connected`, `matchesGateway`, `inSync`, `expectedModels`, `provider` (id, name, baseUrl, api, models, keyPresent), `modelsPath`, `error`. Never includes keys |
| POST | `/api/pi/apply` | Write/update `providers.freecode` in pi's `models.json` (backup first) |
| POST | `/api/pi/disconnect` | Remove only `providers.freecode` from pi's `models.json` (backup first) |

Admin requests are accepted only from loopback, only with a `Host` naming this gateway (`127.0.0.1`, `localhost`, `[::1]` or the configured bind host, plus the gateway port) and only when the browser's `Origin` / `Sec-Fetch-Site` headers agree — this blocks DNS-rebinding reads and cross-site browser POSTs. Non-browser clients (curl, tests) send neither header and work unchanged.

The web UI is served from `public/` (`index.html`, `styles.css`, `app.js`) with hash routes `#/overview`, `#/routes`, `#/playground`, `#/requests`, `#/connect`.

## Environment variables

| Variable | Effect |
| --- | --- |
| `FCROUTE_CONFIG` | Path to `config.json` (defaults to `<repo>/config.json`) |
| `FCROUTE_HOST` | Bind address override (default `127.0.0.1`; prefer loopback) |
| `FCROUTE_PORT` | Listen port override (default `8787`) |
| `FCROUTE_HOME` | Override home directory for Freecode Desktop config lookup and pi's `~/.pi` (`~/.freecode/...`, `~/.pi/...`) |
| `FCROUTE_FREECODE_CONFIG` | Explicit path to Freecode Desktop's `opencode.json` relay config |
| `FCROUTE_PI_DIR` | Explicit pi agent directory containing `models.json` (default `~/.pi/agent`) |

## Tests

```powershell
npm test
```

The suite covers config validation and anthropic settings normalization, routing/model resolution, request validation, prompt flattening, pi arg/CLI resolution, SSE framing, log bus, OpenAI pass-through behavior, anthropic adapter translation (messages, tools, images, streaming, errors, usage), Freecode relay discovery/caching/probing, pi `models.json` connect/status/disconnect, and end-to-end gateway runs against fake Anthropic upstreams. It uses temporary directories and does not call a live model.

## Files

```
start.cmd                   Windows launcher: double-click to start the gateway
src/index.mjs               entry point, startup banner, shutdown
src/config.mjs              defaults (free + muse-ember routes), validation, atomic config store
src/server.mjs              HTTP surface: OpenAI, admin API, SSE, static UI
src/proxy.mjs               chat completion pipeline, streaming, logging, route tests
src/logbus.mjs              request ring + data/logs.jsonl persistence
src/freecode-relay.mjs      live Freecode Desktop relay discovery, cache, probe, status
src/pi-connect.mjs          pi models.json provider upsert/status/disconnect
src/adapters/anthropic.mjs  OpenAI ↔ Anthropic Messages translation adapter
src/adapters/openai.mjs     OpenAI-compatible pass-through adapter
src/adapters/pi.mjs         pi RPC adapter
public/                     web console (vanilla ESM, no build step)
test/                       node:test suite
config.json                 generated runtime config (gitignored)
data/                       logs + models.json backups (gitignored)
```

## Troubleshooting

- **Connect shows relay "Not found"** — launch Freecode Desktop once so it writes `~/.freecode/native/desktop/config/opencode/opencode.json`, then press Refresh status. Set `FCROUTE_FREECODE_CONFIG` if the file lives elsewhere.
- **Relay "Unreachable"** — the config exists but nothing is listening on its `baseURL`; restart Freecode Desktop. fcroute re-reads the new port/key automatically on the next request.
- **`freecode_relay_unavailable` (503)** — a route with `discover: "freecode"` ran while Freecode's relay config was missing or unreadable. Start Freecode Desktop and retry.
- **pi does not list the models** — run Connect pi again (or `POST /api/pi/apply`), confirm enabled non-`pi` routes exist, then start pi and check `pi --list-models freecode`.
- **Muse Ember returns an empty reply** — it can spend small `max_tokens` budgets on hidden thinking; raise `max_tokens` (route `maxTokens` or the request) and retry.
- **pi reports the gateway URL wrong** — the saved provider points at a different host/port than the running gateway; use Update connection on Connect.
- **`pi_cli_missing`** — only relevant to the `pi` adapter; install pi or set `settings.cliPath` on that route.
- **Port already in use** — set `FCROUTE_PORT` or change `server.port` in `config.json`.
