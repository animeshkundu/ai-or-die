# Server Specification

Source: `src/server.js` -- class `ClaudeCodeWebServer`

## Constructor

```js
new ClaudeCodeWebServer(options)
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `port` | number | `7777` | HTTP/HTTPS listen port |
| `auth` | string | `undefined` | Bearer token for authentication; when set, all HTTP and WebSocket requests must provide it |
| `noAuth` | boolean | `false` | Disable authentication entirely (`--disable-auth`) |
| `dev` | boolean | `false` | Enable verbose console logging |
| `https` | boolean | `false` | Start an HTTPS server instead of HTTP. Plaintext `http://` requests to the same port auto-upgrade (307) to `https://` (see below) |
| `cert` | string | -- | Path to PEM certificate file (required when `https` is true) |
| `key` | string | -- | Path to PEM private key file (required when `https` is true) |
| `folderMode` | boolean | `true` | Enable folder-selection UI (defaults to true; always enabled in current CLI) |
| `sessionHours` | number | `5` | Session window duration in hours; also read from `CLAUDE_SESSION_HOURS` env |
| `plan` | string | `'max20'` | Subscription plan type (`pro`, `max5`, `max20`, `custom`); also read from `CLAUDE_PLAN` env |
| `customCostLimit` | number | `50.00` | Dollar cost limit for custom plans; also read from `CLAUDE_COST_LIMIT` env |
| `claudeAlias` | string | `'Claude'` | UI display name for Claude agent; also read from `CLAUDE_ALIAS` env |
| `codexAlias` | string | `'Codex'` | UI display name for Codex agent; also read from `CODEX_ALIAS` env |
| `agentAlias` | string | `'Cursor'` | UI display name for the third agent; also read from `AGENT_ALIAS` env |

### Internal State

| Property | Type | Description |
|----------|------|-------------|
| `claudeSessions` | `Map<string, Session>` | All sessions keyed by UUID |
| `webSocketConnections` | `Map<string, WsInfo>` | Active WebSocket connections keyed by UUID |
| `claudeBridge` | `ClaudeBridge` | Bridge instance managing Claude CLI processes |
| `codexBridge` | `CodexBridge` | Bridge instance managing Codex CLI processes |
| `agentBridge` | `AgentBridge` | Bridge instance managing Cursor Agent processes |
| `sessionStore` | `SessionStore` | Persistence layer for session data |
| `usageReader` | `UsageReader` | Reads JSONL usage logs from `~/.claude/projects/` |
| `usageAnalytics` | `UsageAnalytics` | Calculates burn rate, predictions, plan limits |
| `activityBroadcastTimestamps` | `Map<string, number>` | Per-session throttle timestamps for activity broadcasts |
| `selectedWorkingDir` | string \| null | Currently selected working directory via folder browser |
| `baseFolder` | string | `process.cwd()` at startup -- root for path validation |
| `isShuttingDown` | boolean | Prevents duplicate shutdown sequences |
| `sttEngine` | `SttEngine` | Download prep and isolated STT model-host lifecycle |
| `stickyNoteEngine` | `StickyNoteEngine` | Download prep and isolated sticky-note model-host lifecycle |
| `terminalGeometry` | `TerminalGeometryCoordinator` | Per-session attachment capacity, owner lease, epoch/revision, and serialized resize transactions |

### Multi-viewer terminal geometry

Attachments are keyed by `(sessionId, connectionId, viewId)`. `resize` frames
advertise valid 20..1000 by 5..500 integer capacity without claiming.
`geometry_withdraw` makes an attachment ineligible, and deliberate input or
`geometry_take_control` transfers the lease.

Only the owner's capacity can call the bridge resize method. Owner disconnect
selects a deterministic successor and immediately applies its stored capacity.
Applied geometry and revision commit only after resize succeeds. The server
holds resize-triggered output, broadcasts `geometry_applied`, then releases the
output. Claim-carrying input is written after the same commit.
If that transaction fails, the input remains unsent and the originating
attachment receives an `input_not_sent` error with the actual failure reason;
the server never reports a misleading success or writes against stale geometry.
Held output is capped at 1,000 chunks and 8 MiB, retaining the newest redraw
tail, and a 15-second watchdog surfaces `geometry_transaction_timeout` before
resuming output. A cap overflow surfaces `geometry_output_truncated` so the
viewer can reconnect for a complete repaint. Pending pre-transaction coalesced
bytes flush before the hold starts; join replay then uses a snapshot captured
when the hold begins, not the held chunk count, so circular-buffer rollover
cannot erase pre-transaction replay.

Owner layout advertisements are trailing-edge coalesced for 80 ms and only the
newest advertised capacity is applied. Deliberate same-owner input commits any
pending advertised capacity before its bytes are written, preserving the
resize-before-input transaction. Bootstrap sizing, deliberate ownership
transfer, disconnect failover, and spawn reconciliation remain immediate.
Clients joining during a resize transaction replay only output that predates
the hold; held redraw bytes arrive once, after the authoritative frame.

A brand-new session assigns its first eligible attachment as bootstrap owner.
The attachment that actually begins a successful tool spawn deliberately claims
the lease; rejected and idempotent `start_*` requests only advertise and cannot
steal control from an already-running viewer.
After a lease becomes vacant, passive re-advertisement cannot reacquire it;
restored sessions remain vacant until a deliberate ownership act (input tagged
`claim: true` or `geometry_take_control`). `geometry_take_control` supports
passing explicit geometry dimensions to atomically update capacity and seize
control in a single frame.

Restored sessions increment a persisted epoch and clear the runtime lease.
Spawn precedence is owner capacity, persisted applied geometry, then 80x24.
Startup output is released in a finalizer even if the geometry coordinator loses
the session while the bridge is spawning.

---

## REST API Endpoints

### Public (pre-auth)

#### `GET /manifest.json`
Serves the PWA manifest with `Content-Type: application/manifest+json` and `Cache-Control: no-cache`.

The route is registered before `express.static` and before the auth middleware, so it is intentionally available pre-auth. It builds the manifest in memory by parsing the neutral base manifest (`public/manifest.json`): from `sea.getRawAsset('public/manifest.json')` in SEA mode, or from `fs.readFileSync(path.join(__dirname, 'public', 'manifest.json'))` in filesystem mode.

Hostname injection is privacy-gated because the route is pre-auth:
- When no auth token is configured (`!this.auth`), the server uses `os.hostname()` with the shared `public/app-identity.js` helpers to set `name` to `[HOST] ai-or-die` and `short_name` to the hard-truncated host label. This is fail-closed: if any token is set the host is never embedded.
- When an auth token is set, the manifest stays neutral (`ai-or-die`) so unauthenticated clients cannot learn the machine hostname. The authenticated in-session UI still receives `hostname` from `/api/config` and shows `[HOST] ai-or-die` after login.

On any read/parse/formatting error, the handler falls back to sending the static/base manifest (via `_sendSeaAsset` in SEA mode, or `res.sendFile` otherwise). The service worker treats `/manifest.json` as network-only and does not cache it, so installed-app metadata is not served stale from the PWA cache.

**Fleet path prefix.** The first middleware in `setupExpress()` strips a
per-request `/m/<id>` prefix (`req._fleetPrefix`, `req.url` rewritten,
`req.originalUrl` preserved), so every route dual-serves root `/`
(standalone, `--tunnel`) and `/m/<id>/` (fleet) with zero startup config.
The manifest additionally scopes `id`/`start_url`/`scope`/`icons`/
`shortcuts`/`screenshots` to the request prefix (see ADR-0056).

#### `GET /auth-status`
Returns whether authentication is required.

**Response:**
```json
{ "authRequired": true, "authenticated": false }
```

#### `POST /auth-verify`
Validates a token against the server's configured auth token.

**Request body:** `{ "token": "..." }`
**Success:** `{ "valid": true }`
**Failure (401):** `{ "valid": false, "error": "Invalid token" }`

### Protected (behind auth middleware when auth is enabled)

#### `GET /api/health`
Health check.

**Response:**
```json
{ "status": "ok", "claudeSessions": 3, "activeConnections": 2 }
```

#### `GET /api/sessions/list`
List all sessions with metadata.

**Response:**
```json
{
  "sessions": [
    {
      "id": "uuid",
      "name": "Session 2/5/2026, 10:30:00 AM",
      "created": "2026-02-05T10:30:00.000Z",
      "active": true,
      "workingDir": "/home/user/project",
      "connectedClients": 1,
      "lastActivity": "2026-02-05T11:00:00.000Z"
    }
  ]
}
```

#### `POST /api/sessions/create`
Create a new session.

**Request body:** `{ "name": "...", "workingDir": "/path" }`
- `workingDir` is validated against `baseFolder`.
- Falls back to `selectedWorkingDir` or `baseFolder` when omitted.

**Response:**
```json
{ "success": true, "sessionId": "uuid", "session": { "id": "...", "name": "...", "workingDir": "..." } }
```

#### `GET /api/sessions/:sessionId`
Get details of a single session.

**Response:** Session object with `id`, `name`, `created`, `active`, `workingDir`, `connectedClients`, `lastActivity`.

**404** when session ID is unknown.

#### `DELETE /api/sessions/:sessionId`
Delete a session. Stops the running agent process (if any), sends `session_deleted` to all connected WebSocket clients, and removes the session from the in-memory Map and disk persistence.

**Response:** `{ "success": true, "message": "Session deleted" }`

#### `GET /api/config`
Returns server configuration relevant to the client, including the machine hostname used by the in-session app identity and desktop notification formatter.

**Response:**
```json
{
  "folderMode": true,
  "selectedWorkingDir": "/home/user/project",
  "baseFolder": "/home/user",
  "hostname": "workstation.local",
  "aliases": { "claude": "Claude", "codex": "Codex", "agent": "Cursor", "copilot": "Copilot", "gemini": "Gemini", "terminal": "Terminal" },
  "tools": {
    "claude": { "alias": "Claude", "available": true, "hasDangerousMode": true },
    "terminal": { "alias": "Terminal", "available": true, "hasDangerousMode": false }
  },
  "vscodeTunnel": { "available": true, "devtunnelAvailable": true },
  "voiceInput": { "localStatus": { "state": "ready" }, "localEnabled": true, "cloudAvailable": true }
}
```

`tools` entries for unavailable tools include install-advisor details, and `prerequisites` is included when any unavailable tool needs prerequisite information.

#### `GET /api/diagnostics`

Includes core memory/handle/session counters and additive `model_hosts` entries.
Each host entry reports lifecycle state, legacy status, pid, generation, crash
counts, and permanent failure detail. Host RSS is not included in core
`process.memoryUsage()` and must not be interpreted as core RSS.

The five-minute memory monitor also samples system free memory. Below the
`MODEL_HOST_PRESSURE_FREE_MB` threshold (default 1024 MiB), it requests a safe
intentional unload from inactive, request-free model hosts. It never converts
memory pressure into a core restart.

### Model lifecycle WebSocket capability

Clients advertise `model_host_lifecycle` with `client_capabilities`. Only those
clients receive the separate `model_lifecycle_status {stt, stickyNotes}` message.
Legacy `voice_status` and `sticky_notes_status` values remain unchanged.

#### `GET /api/folders`
Browse directories within `baseFolder`.

**Query params:**
- `path` -- directory to list (default: `baseFolder`)
- `showHidden` -- `"true"` to include dotfiles

**Response:**
```json
{
  "currentPath": "/home/user/projects",
  "parentPath": "/home/user",
  "folders": [ { "name": "repo", "path": "/home/user/projects/repo", "isDirectory": true } ],
  "home": "/home/user",
  "baseFolder": "/home/user"
}
```

#### `POST /api/set-working-dir`
Set the server-wide working directory for new sessions.

**Request body:** `{ "path": "/absolute/path" }`
**Response:** `{ "success": true, "workingDir": "/absolute/path" }`

#### `POST /api/folders/select`
Alias for `POST /api/set-working-dir` with identical behavior.

#### `POST /api/create-folder`
Create a new directory inside an allowed parent.

**Request body:** `{ "parentPath": "/base/path", "folderName": "new-dir" }`
- `folderName` must not contain `/` or `\`.
- Both `parentPath` and resulting path are validated.

**Response:** `{ "success": true, "path": "/base/path/new-dir", "message": "..." }`

#### `POST /api/close-session`
Clears `selectedWorkingDir` back to `null`.

**Response:** `{ "success": true, "message": "Working directory cleared" }`

#### `GET /api/sessions/persistence`
Returns persistence metadata from `SessionStore.getSessionMetadata()`.

**Response:**
```json
{
  "exists": true,
  "savedAt": "2026-02-05T10:00:00.000Z",
  "sessionCount": 3,
  "fileSize": 4096,
  "version": "1.0",
  "currentSessions": 3,
  "autoSaveEnabled": true,
  "autoSaveInterval": 30000
}
```

#### `GET /`
Serves `src/public/index.html`.

---

## HTTPS and HTTP→HTTPS auto-upgrade

When `https` is enabled, the single listening port serves both TLS and a
plaintext-HTTP redirect, so `http://host:PORT` and `https://host:PORT` both work
(a user who reaches the port over plain HTTP is upgraded instead of getting an
opaque TLS-handshake error).

- The listening socket is a `net` server that **sniffs the first byte**: a TLS
  ClientHello starts with `0x16`, so those connections are handed to the real
  `https` app server; anything else is plaintext HTTP and is handed to a small
  redirect server.
- The redirect server answers **`307`** (method-preserving; not cached as
  permanent, so switching the port back to plain-HTTP mode later isn't poisoned
  by a stale `301`) with `Location: https://<host>:<port><url>`. A plaintext
  `ws://` upgrade gets the same `307` written raw instead of an abrupt reset.
- The redirect host comes from the client `Host` header but is **validated to a
  bare `hostname[:port]` / `[ipv6][:port]`** (userinfo `@`, paths, and control
  chars rejected) and falls back to `localhost` — preventing an open redirect to
  an external origin via a forged `Host`.
- The WebSocket server attaches to the inner TLS server, so a `wss://` upgrade
  still arrives over an encrypted `TLSSocket` (`req.socket.encrypted` stays true
  for the secure-context / voice checks).
- Self-signed certs (no `cert`/`key` given) are generated/cached at
  `~/.ai-or-die/certs/`; for a trusted, installable origin use `--tunnel`.

`close()` destroys the proxied sockets and closes both inner servers (they
receive connections via `emit('connection')`, which bypasses their own
connection tracking).

---

## WebSocket

### Setup

The WebSocket server (`ws.Server`) is attached to the same HTTP(S) server instance. A `verifyClient` callback checks the `?token=` query parameter against `this.auth` when authentication is enabled.

### Connection Lifecycle

1. Client connects. Server assigns a `wsId` (UUID), stores it in `webSocketConnections`, and sends `{ type: "connected", connectionId: wsId }`.
2. If `?sessionId=` is present in the URL and the session exists, the server auto-joins that session.
3. On close or error, the connection is removed from `webSocketConnections` and its session's `connections` Set.

During a join, the server prepares the replay snapshot and drains any pending
coalesced output before adding the socket to the session's live-output
subscribers. Subscription and `session_joined` delivery then occur
synchronously, so output already represented in `outputBuffer` cannot also
arrive as a live boundary frame.

Immediately after `session_joined`, the server sends the authoritative artifact-review state to that joining socket: `artifact_review_opened` for a live shown review, `artifact_review_dismissed` for a live dismissed review, or `artifact_review_ended` for a retained ended review. The open frame reuses the normal payload (`sessionId`, `key`, `file`, `viewUrl`), and none of these replay frames are broadcast to existing viewers. This restores a live review after browser refresh, lets a second device attach without reopening the review, and reconciles a client that missed a dismiss/end event while disconnected. Repeated delivery is idempotent in the panel; a dismissed replay creates hidden client state so the review stays closed while retaining its reopen affordance.

Artifact reviews remain in-memory state. Browser reconnect is supported, but a server process restart ends the review because `_reviews` is not persisted. Durable review persistence is outside this behavior change.

### Message Protocol

All messages are JSON. The `type` field determines the handler.

| Client Message | Description |
|---------------|-------------|
| `create_session` | Create a new session and join it. Fields: `name`, `workingDir`. |
| `join_session` | Join an existing session. Fields: `sessionId`. Replays the newest stored output up to the full live-buffer cap (512 KiB / 1000 lines, `CircularBuffer.LIVE_OUTPUT_MAX_BYTES`). When the headless transcript reports the session is in the alternate screen but the tail no longer contains the alt-enter (evicted from the ring), the replay prepends `ESC[?1049h` so fullscreen TUIs reconverge instead of drawing into the normal buffer. When the transcript reports live mouse tracking but the tail lost the enable, the replay re-asserts the class-minimal set (`vt200 → 1000h+1006h`, `drag → +1002h`, `any → +1003h`) after the alt-enter, so wheel/click reporting survives the client's RIS-clear. |
| `request_repaint` | Ask a live fullscreen TUI to repaint from its own model. Fields: `sessionId`, `reason`. The server runs a +1 bump round-trip through the PTY (transient cols+1, then back to the committed grid — a same-size resize delivers no signal) inside the geometry output hold, gated on live + alt-screen + known grid + a 2s per-session rate limit, and acks `repaint_assisted{ok, reason, roundTrip}`. |
| `leave_session` | Disconnect from current session without stopping the agent. |
| `start_claude` | Launch Claude CLI in the current session. Fields: `options` (optional). Pre-checks tool availability. |
| `start_codex` | Launch Codex CLI in the current session. Fields: `options` (optional). Pre-checks tool availability. |
| `start_copilot` | Launch Copilot CLI in the current session. Fields: `options` (optional). Pre-checks tool availability. |
| `start_gemini` | Launch Gemini CLI in the current session. Fields: `options` (optional). Pre-checks tool availability. |
| `start_terminal` | Launch a terminal shell in the current session. Fields: `options` (optional). Pre-checks tool availability. |

**`start_*` Error Handling**: All tool start messages go through `startToolSession`, which sends an `error` message for every failure path:

| Condition | Error message |
|-----------|--------------|
| No session joined | "No session joined. Please create or join a session first." |
| Session not in map | "Session not found. It may have been deleted. Please create a new session." |
| Agent already running | "An agent is already running in this session" |
| Tool not available | "{tool} is not available. Please ensure the {tool} CLI is installed..." |
| Spawn failure | "Failed to start {tool}: {error}" |

| `input` | Send raw terminal input to the running agent. Fields: `data`. |
| `resize` | Resize the pty. Fields: `cols`, `rows`. |
| `stop` | Terminate the running agent process. |
| `ping` | Keep-alive. Server responds with `{ type: "pong" }`. |
| `get_usage` | Request usage statistics. Server responds with `usage_update`. |
| `start_vscode_tunnel` | Start a VS Code tunnel for the current session. Requires `join_session` first. |
| `stop_vscode_tunnel` | Stop the VS Code tunnel for the current session. |
| `vscode_tunnel_status` | Request current tunnel status. Server responds with `vscode_tunnel_status`. |

| Server Message | Description |
|---------------|-------------|
| `connected` | Initial connection acknowledgment with `connectionId`. |
| `session_created` | Session successfully created. Fields: `sessionId`, `sessionName`, `workingDir`. |
| `session_joined` | Joined an existing session. Fields: `sessionId`, `sessionName`, `workingDir`, `active`, `outputBuffer`; followed by a live shown artifact review replay when one exists. |
| `session_left` | Successfully left the session. Fields: `sessionId`. |
| `session_deleted` | Session was deleted by another client or via REST API. |
| `claude_started` / `codex_started` / `agent_started` | Agent process launched. |
| `claude_stopped` / `codex_stopped` / `agent_stopped` | Agent process terminated. |
| `output` | Terminal output data from the agent. Fields: `data`. |
| `exit` | Agent process exited. Fields: `code`, `signal`. |
| `error` | Error message. Fields: `message`. |
| `info` | Informational message (e.g., "No agent is running"). |
| `pong` | Response to `ping`. |
| `usage_update` | Usage statistics payload (see Usage Analytics spec). |
| `session_activity` | Lightweight notification sent to connections NOT joined to the session, indicating new output. Fields: `sessionId`, `sessionName`. Throttled to 1/second per session. |
| `session_exit` | Sent to non-joined connections when agent exits. Fields: `sessionId`, `sessionName`, `code`, `signal`. |
| `session_error` | Sent to non-joined connections on error. Fields: `sessionId`, `sessionName`. |
| `session_started` | Sent to non-joined connections when a tool starts. Fields: `sessionId`, `sessionName`, `agent`. |
| `session_stopped` | Sent to non-joined connections when a tool stops. Fields: `sessionId`, `sessionName`, `agent`. |
| `vscode_tunnel_started` | VS Code tunnel is running. Fields: `url`. |
| `vscode_tunnel_status` | Tunnel status change. Fields: `status` (starting/running/stopped/restarting/error), `url`, `pid`. |
| `vscode_tunnel_auth` | Authentication required. Fields: `authUrl`, `deviceCode`. Client should display the URL/code for the user. |
| `vscode_tunnel_error` | Tunnel error. Fields: `message`, `error`, `fatal` (optional). |

### Broadcasting

`broadcastToSession(sessionId, data)` iterates the session's `connections` Set, verifies each WebSocket is open and belongs to the correct session, then sends the message. The payload is JSON-stringified once per broadcast and shared across viewers; `output`-type deltas are shed for sockets with more than 512 KiB buffered. Coalesced output for sessions with zero live viewers is discarded before join/encode (the `outputBuffer` retains the bytes for a later full replay).

`broadcastSessionActivity(sessionId, eventType, extraData)` sends a lightweight event to all WebSocket connections that are NOT joined to the specified session. This enables clients to track activity in background sessions for notification purposes without receiving full terminal output. Events use a `session_` prefix to distinguish cross-session events from in-session events (which are unprefixed like `output`, `exit`). The `session_activity` event is throttled to at most once per second per session to avoid flooding during high-output scenarios.

---

## Session Management

### In-Memory Session Object

```js
{
  id: 'uuid',
  name: 'Session 2/5/2026, 10:30:00 AM',
  created: Date,
  lastActivity: Date,
  active: false,                // true when an agent process is running
  agent: null,                  // 'claude' | 'codex' | 'agent' | null
  workingDir: '/path',
  connections: Set<wsId>,       // WebSocket connection IDs
  outputBuffer: CircularBuffer, // Rolling buffer of raw terminal-output chunks
  maxBufferSize: 1000,          // Max items in outputBuffer (not a byte or line limit)
  sessionStartTime: Date|null,  // Set on first agent start
  sessionUsage: {               // Aggregated token/cost tracking
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    totalCost: 0,
    models: {}
  }
}
```

### Auto-Save

Sessions are persisted to disk via `SessionStore` every 30 seconds (`setInterval`). The `saveSessionsToDisk()` method also fires:
- After session creation
- After session deletion
- On `beforeExit`
- During graceful shutdown

### Session Restoration

On startup, `loadPersistedSessions()` loads sessions from disk. All sessions are restored with `active: false` and empty `connections` Sets since pty processes do not survive restarts.

---

## Supervisor Diagnostics

`GET /api/diagnostics` and the five-minute diagnostics heartbeat return
additive, content-free retention counters for long-running-service triage.
Existing `memory`, `process`, `sessions`, `process_guard`, and `disk` fields
remain stable.

`process.windows_handle_count` is a best-effort asynchronous native Windows
`HandleCount` sample from the current Node process, refreshed at most once a
minute. It is `null` off Windows or when the in-box PowerShell probe cannot
run. `process.active_handle_types` groups Node/libuv handles by constructor name;
`process.listener_counts` exposes the process-level shutdown/error listener
cardinality for long-lived EventEmitter diagnosis.

The `retention` block contains:

- `output_buffers.active` and `output_buffers.inactive`: session count, stored
  item count, UTF-8 byte count, and content-free per-session item/byte
  measurements. `CircularBuffer` maintains its output byte count incrementally,
  so collecting this field does not rescan retained PTY output. Sticky-text and
  review byte metrics are sampled at most once every five seconds.
- `sticky_pending_text`: count and UTF-8 bytes of the JSONL summarizer's
  pending text, including content-free per-session byte measurements.
- `artifact_reviews`: counts and byte totals for open/ended reviews, replay
  events, chat, queued prompts, and DOM snapshots.
- `usage_reader` and `usage_analytics`: cache age/count and in-memory
  aggregation cardinalities.
- `bridge_state`, `control_event_bus`, `websocket`, `vscode_tunnel_output`,
  `timers`, and `workers`:
  bridge-subclass map cardinalities, event-ring watermarks/listeners, WebSocket
  listener and queued-byte counts, known timer cardinalities, and worker
  lifecycle/queue state. Native worker RSS is process-wide and is therefore
  represented by the top-level `memory` block rather than attributed to a
  worker.
- `maps`: cardinalities for sticky-note, control-plane, activity, attachment,
  steering, and rate-limiter maps.

These diagnostics observe retention; they do not evict output, end reviews,
or alter any session lifecycle.

---

## Graceful Shutdown

Registered on `SIGINT` and `SIGTERM`. The `handleShutdown()` method:

1. Sets `isShuttingDown = true` to prevent re-entry.
2. Saves all sessions to disk.
3. Clears the auto-save interval.
4. Calls `close()` which:
   - Saves sessions again.
   - Closes the WebSocket server.
   - Closes the HTTP server.
   - Stops all active agent processes (routing to the correct bridge based on `session.agent`).
   - Clears `claudeSessions` and `webSocketConnections` Maps.
5. Calls `process.exit(0)`.

---

## Path Validation

Two methods enforce directory traversal prevention:

- **`isPathWithinBase(targetPath)`** -- Resolves `targetPath` and checks that it starts with the resolved `baseFolder`.
- **`validatePath(targetPath)`** -- Returns `{ valid: true, path: resolvedPath }` or `{ valid: false, error: '...' }`.

Every endpoint that accepts a filesystem path (`/api/folders`, `/api/set-working-dir`, `/api/create-folder`, `/api/sessions/create`, etc.) calls `validatePath()` before performing any I/O. The `baseFolder` is always `process.cwd()` at server startup time.

---

## Static Assets and PWA

- `express.static` serves `src/public/` (or SEA asset middleware serves bundled `public/*` assets in SEA mode).
- `/manifest.json` is served by the pre-auth dynamic route above with `Content-Type: application/manifest+json`, `Cache-Control: no-cache`, auth-gated hostname injection, and static/base fallback.
- PWA icons are real static PNG files at `/icon-{16,32,144,180,192,512}.png`, served by `express.static`/SEA assets so the wire `Content-Type` matches the manifest's declared `image/png`.
- Screenshots at `/screenshot-wide.png` and `/screenshot-narrow.png` are pre-built SVG screenshot assets served by explicit routes with long-lived cache headers.

---

## Image Upload

The server handles `image_upload` WebSocket messages for the image paste feature. On receipt, it validates the MIME type against an allowlist (PNG, JPEG, GIF, WebP -- no SVG), enforces a 10 MB base64 payload limit and a per-session rate limit of 5 uploads per minute, then writes the decoded image to a temp directory (`<os-tmpdir>/claude-code-web/images/<session-id>/<uuid>.<ext>`). Each session is capped at 1000 images via FIFO eviction. Temp files are cleaned up on session deletion, server shutdown, server startup (stale sweep), and via a periodic 30-minute timer.

See the [Image Paste Specification](image-paste.md) for the full protocol, client-side handling, security constraints, and testing requirements.

---

## File Browser API

Six REST endpoints for browsing, previewing, editing, uploading, and downloading files. All endpoints are behind the auth middleware and validate paths via `validatePath()` with symlink resolution. File utilities are extracted to `src/utils/file-utils.js`.

See the [File Browser Specification](file-browser.md) for the full client-side handling, preview types, editor integration, and testing requirements.

### `GET /api/files`

List directory contents (both files and directories). Coexists with `GET /api/folders`, which lists only directories for the working-directory selector.

**Query params:**
- `path` -- directory to list (default: `baseFolder`)
- `showHidden` -- `"true"` to include dotfiles
- `offset` -- pagination offset (default: `0`)
- `limit` -- max items per page (default: `500`, cap: `1000`)

**Response:**
```json
{
  "currentPath": "/home/user/project",
  "parentPath": "/home/user",
  "items": [
    {
      "name": "src",
      "path": "/home/user/project/src",
      "isDirectory": true,
      "size": 0,
      "modified": "2026-02-05T10:30:00.000Z"
    },
    {
      "name": "index.js",
      "path": "/home/user/project/index.js",
      "isDirectory": false,
      "size": 2048,
      "modified": "2026-02-05T11:00:00.000Z",
      "mimeCategory": "code",
      "previewable": true,
      "editable": true
    }
  ],
  "totalCount": 42,
  "offset": 0,
  "limit": 500
}
```

### `GET /api/files/stat`

Get metadata for a single file or directory, including the streaming MD5 hash.

**Query params:** `path` -- file or directory path.

**Response:**
```json
{
  "path": "/home/user/project/index.js",
  "name": "index.js",
  "size": 2048,
  "modified": "2026-02-05T11:00:00.000Z",
  "isDirectory": false,
  "mimeCategory": "code",
  "previewable": true,
  "editable": true,
  "hash": "d41d8cd98f00b204e9800998ecf8427e"
}
```

### `GET /api/files/content`

Read text file content in a JSON envelope. Binary files are rejected with 415. Text files up to 5 MB are served; larger files return `truncated: true`.

**Query params:** `path` -- file path.

**Response:**
```json
{
  "content": "const express = require('express');\n...",
  "hash": "a1b2c3d4e5f6...",
  "truncated": false,
  "totalSize": 2048
}
```

### `PUT /api/files/content`

Save text file content with hash-based optimistic concurrency. Rate-limited to 30 writes/min/IP.

**Request body:** `{ "path": "...", "content": "...", "hash": "..." }`

**Success (200):** `{ "hash": "new-hash", "size": 2100 }`

**Conflict (409):** `{ "error": "File has been modified externally", "currentHash": "..." }` -- returned when the submitted hash does not match the current file hash.

**Other errors:** 403 (path outside base), 404, 413 (content > 5 MB), 507 (disk full).

### `POST /api/files/upload`

Upload a file as base64-encoded JSON. Uses route-specific `express.json({ limit: '20mb' })` and is exempted from the app-wide ~100 KB parser, so this limit governs. Sized for base64 of the 10 MB decoded cap (~14 MB); the decoded-size guard is the real per-file cap. Rate-limited to 30 writes/min/IP.

**Request body:** `{ "targetDir": "...", "fileName": "...", "content": "<base64>", "overwrite": false }`

**Success (201):** `{ "name": "data.csv", "path": "/home/user/project/data.csv", "size": 4096 }`

**Errors:** 403 (path outside base), 409 (file exists with `overwrite: false`), 413 (> 10 MB), 422 (blocked extension), 507 (disk full).

**Blocked extensions:** `.exe`, `.bat`, `.cmd`, `.com`, `.msi`, `.dll`, `.ps1`, `.vbs`, `.wsf`, `.scr`, `.pif`, `.reg`, `.inf`, `.hta`, `.cpl`, `.jar`.

### `GET /api/files/download`

Stream a file for download or inline preview. Max download size: 100 MB.

**Query params:**
- `path` -- file path (required)
- `inline` -- `"1"` to serve with `Content-Disposition: inline` (for image/PDF preview in browser); default streams as `attachment`

**Security headers** on all content responses: `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Content-Security-Policy: sandbox`.

### Path Validation Enhancement

`validatePath()` is enhanced to resolve symlinks via `fs.realpathSync()` before the `startsWith` check, eliminating TOCTOU race conditions where a symlink could be swapped between validation and file access. This applies to all file browser endpoints as well as the existing folder endpoints.

---

## Artifact Review API

`/api/artifact/:sessionId/*`, mounted **after** the auth middleware by
`createArtifactReviewRouter()` (`src/artifact-review.js`). The panel contract lives in
[artifact-panel-v2-contract.md](../architecture/artifact-panel-v2-contract.md); the security posture and the
root-registry rationale are in [ADR-0062](../adrs/0062-artifact-viewer-root-registry.md).

### Roots, not a single sandbox

Artifact paths validate against an ordered root registry (`src/artifact-roots.js`), NOT the file-browser
`baseFolder` sandbox. `validatePath()` keeps its strict root for `/api/files/*`, uploads, and the editor.

| id | dir | mode |
|---|---|---|
| `workspace` | `baseFolder` (`process.cwd()`) | `rw` |
| `claude-plans` | `~/.claude/plans` | `rw` |
| `claude` | `~/.claude` | `ro` |
| `pi` | `~/.pi` | `ro` |
| `extra:N` | `AIORDIE_ARTIFACT_EXTRA_ROOTS` entries | `ro` |

Roots are canonicalized once at construction (`Server#_canonicalizePathSync`, which also expands Windows 8.3
short names and strips the `\?\` prefix) and compared lexically per request. Dedupe is by canonical dir:
the first id wins and the mode is upgraded to `rw` if any later spelling grants it. Per-root `mode` is
enforced by a separate write validator (`validateArtifactWritePath`), so `POST /update` and `POST /create`
refuse `ro` roots with `403 READ_ONLY_ROOT`. Credential-shaped basenames (`.credentials.json`,
`github_token`, `id_rsa`, …) and key extensions (`.pem`, `.key`, `.p12`, …) are refused inside any root with
`403 DENIED_FILE`; the root list, not that list, is the boundary.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/roots` | `{roots:[{id,mode}]}`. Ids and modes only, never host paths, so a token-bearing client learns where it may write, not where the machine keeps things. |
| `GET` | `/browse?rootId=&path=&limit=&offset=` | One directory listing inside `rootId`. `readdir({withFileTypes:true})`, no per-entry `stat`, no recursion, dotfiles included, `limit` clamped to 200, `hasMore` beyond the page. Escaping `rootId` with `../` is `403 OUTSIDE_ROOT` even when the destination is another allowed root (a destination outside EVERY root fails the root check first and reports `403 OUTSIDE_ROOTS`). Unknown root is `400 INVALID_REQUEST` (with the root list), missing dir `404 NOT_FOUND`. |
| `POST` | `/:id/open` | Body `{file}`. Validates, `stat`s (`404` missing, `400` non-regular, `413` over the size cap), opens the review, arms the watcher, broadcasts `artifact_review_opened`, returns `{sessionId, key, viewUrl, version, rootId}`. Honors `Idempotency-Key`. |
| `POST` | `/:id/create` | Body `{content, format:"html"\|"markdown", name?, root?}`. Writes `<root>/.aiordie/artifacts/<slug>-<hash8>.<md\|html>` atomically, appends `/.aiordie/` to `.git/info/exclude` best-effort, then opens. Returns `{ok, created, sessionId, key, version, viewUrl, rootId, path (root-relative), file, format}`. Content-addressed, so identical content re-opens the same file (`created:false`). |
| `GET` | `/:id/view` | The single reader: `stat` → `413 TOO_LARGE` above `AIORDIE_ARTIFACT_MAX_BYTES` (default 10 MiB), gated async read, markdown fallback shell, SDK injection. Version-derived `ETag` (`W/"v<N>-<size>"`), `Cache-Control: no-store`, `X-Artifact-Version`. A `stale` review re-arms its watcher here. |
| `POST` | `/:id/refresh` | Bumps the version and broadcasts `artifact_review_reload`; answers `{ok, version, viewUrl, status, visibility}`. Never reads bytes. |
| `POST` | `/:id/update` | `{html}` xor `{markdown}` (xor `{file}`, which must canonicalize to the current target). Immutable target: a different file is `409 TARGET_IMMUTABLE`; `file` alone degrades to a re-read. `html` against a markdown target or vice versa is `400 FORMAT_MISMATCH`. Missing target is `404 NOT_FOUND`. Atomic tmp+rename write, self-write suppressed so the panel reloads once. Honors `Idempotency-Key`. |
| `POST` | `/:id/end`, `/:id/dismiss` | Unchanged semantics (end closes, dismiss hides but keeps the channel open). |
| `GET` | `/:id/history`, `/await`, `/poll` | Unchanged: browser replay, typed drain, frozen legacy long-poll. |

Errors are always structured JSON (`{error:{code,message,...}}`) via `sendArtifactError`, including the 403
envelope's `allowedRoots`, so a producer client never has to parse an Express HTML error page. Unknown extra
fields and unknown error codes are surfaced, not rejected (contract §11).

### Body parsing

The router mounts its own `express.json({ limit: artifactBodyLimitBytes(cap) })`, where
`artifactBodyLimitBytes(cap) = cap * 4 + 1 MiB`, and `/api/artifact` is exempted from the app-wide
`express.json()` (~100 KB). The `create`/`update` bodies carry the artifact itself, so a body ceiling below
the content cap makes the cap unreachable: the request is rejected by the parser before any handler runs.
Deriving the ceiling from the cap keeps the two in lockstep when `AIORDIE_ARTIFACT_MAX_BYTES` changes, and
the router's own 4-arg error handler answers an over-limit body as `413 TOO_LARGE` JSON with `{size, limit}`
and a malformed one as `400 INVALID_REQUEST`, so the producer's `JSON.parse` never sees an HTML page.

### Resource bounds

- Whole-file reads are capped by `AIORDIE_ARTIFACT_MAX_BYTES` (default 10 MiB) and run through a 4-slot FIFO
  read gate (`DEFAULT_READ_CONCURRENCY`); no timers, no `unref`'d handles.
- The watcher pool is capped at 64. FIFO eviction marks the review `stale` and broadcasts
  `artifact_review_stale` rather than silently going quiet.
- `ArtifactReviewStore.sweep({endedTtlMs, maxEntries})` runs on the existing 5-minute eviction tick with
  `endedTtlMs: 30 min` and `maxEntries: 200`: ended reviews age out and the cap evicts the LRU ended entry
  first. Open reviews never time out.
- `Idempotency-Key` replay state is a byte-bounded 256-entry LRU with a 10-minute TTL. A replay returns the
  stored `{status, body}` without re-bumping the version, re-arming the watcher, or re-broadcasting.
