# ADR-0063: Restart only when the user has no escape hatch

## Status

**Accepted**

## Date

2026-11-29

## Context

`ai-or-die` can be wedged while every OS-level signal says it is healthy. On
macOS this was measured, not hypothesised: the login agent `com.ai-or-die`
(port 7778) had been up 18 h with `launchctl list` reporting
`LastExitStatus = 0`, and `kill -STOP` on the server pid left the socket
listening while every request timed out. launchd observes only process **exit**,
so nothing recovers that process.

The interim mitigation was an external bash script that probed `/api/health` and
called `launchctl kickstart` after two failures. It works, but its trigger is a
bare timer, and a restart here is expensive:

- **There is no HTTP restart endpoint.** `restart_server` is a WebSocket control
  frame requiring a live socket *and* `supervised`
  (`src/server.js:4322-4338`). Every UI recovery affordance (Restart, Reconnect,
  Apply) needs a live connection too.
- **Only the update swap preserves sessions.** `POST /api/update/apply` →
  `swapServer` → `_adoptHandoffSessions` with `--resume` (`src/server.js:5600-5676`).
  Exit-75 (`restartManager.initiateRestart`) and any `kickstart` both go through
  `close()` → `bridge.stopSession()` per session (`src/server.js:8564-8575`).
- **What a restart destroys:** the running agent process and its in-flight
  turn/tool call, interactive shell state (env vars, cwd changes), MCP
  grandchildren, and up to 30 s of unflushed output. Claude is **not**
  auto-resurrected; the UI instructs the user to click "Start Claude"
  (`src/public/app.js:3693-3696`). Preserved: session list, transcript
  (≤1000 lines / 512 KB), cwd, launch options.

Three gaps make "is the user working?" hard to answer, and each was verified in
the source:

1. **No keystroke clock.** `lastActivity` bumps on create/start/stop/join/leave,
   never on WS `case 'input'` (`src/server.js:4137-4180`).
2. **The existing idle gate is not an idle measure.** `AutoUpdater.idleMs()` is
   time since last PTY register/unregister because the server-side
   `STATUS ptyActivityAt` producer was never implemented
   (`src/supervisor/autoupdater.js:177-179`); the real gate is `ptys > 0 → veto`.
3. **No production responsiveness metric.** `monitorEventLoopDelay` appears only
   in the soak harness (`test/longevity/harness/diagnostics-sampler.js:29,92-104`).

Two signals that look attractive are traps, both measured on the live host:
`sessions.ws_connections` counted the **mesh sidecar** (the only ESTABLISHED
socket on 7778 was `ai-or-die-mesh → 127.0.0.1:7778`), and `peers.json` is
**event-driven**, so its staleness means nothing.

## Decision

The intervention criterion is a product rule, not an infrastructure heuristic:

> **Restart only when the user has no escape hatch left** — HTTP is unresponsive
> (no dashboard, no `service status`, no `POST /api/update/apply`), **and** no
> in-flight turn is being destroyed.

Implemented as three layers:

1. **`GET /api/health?depth=full`** (`src/health/snapshot.js`) — windowed
   event-loop delay, per-session activity recency including a new
   `_ctlLastInputAt` producer on WS `input` / control `keys` / control `message`,
   mesh-sidecar liveness (via `egress.json`, rewritten every 30 s), disk breaker
   state. The shallow `/api/health` stays byte-identical.
2. **`ai-or-die service doctor`** — a pure `decideVerdict()`
   (`src/supervisor/doctor.js`) over eight ordered rules, plus a runner
   (`src/supervisor/doctor-runner.js`) that caches the last healthy snapshot,
   appends history, writes a postmortem *before* acting, and delegates the
   restart to a new `ServiceInstaller.restart()`.
3. **Ops wiring** — the existing bash watchdog becomes a thin invoker; the logic
   leaves bash because it must be unit-testable.

Rules, in order: kill switch → both probes ok (`healthy`, alerting only for
mesh/disk degradation) → shallow flapped (`transient`) → uptime resets
(`flapping`, **never** restart) → cooldown → unresponsive+idle (`restart`) →
unresponsive+in-flight (`wait` until a grace deadline, then `restart`) →
unsupervised (`alert`, because there is nobody to ask).

The **last-good cache** is the load-bearing mechanism: a wedged process cannot
describe itself, so busy/idle is decided from the newest snapshot taken while it
was healthy. Ambiguity resolves toward **wait**, and every wait has a deadline —
a low-confidence "busy" can delay a restart by at most the grace, never block it.

Rejected alternatives:

- **Restart on any missed heartbeat** (the bash script's behaviour). Costs a live
  turn on every GC pause or swap window; the measured cost above is why not.
- **Restart on `ws_connections > 0` or a stale `peers.json`.** Both were measured
  to be misleading (the sidecar is a WS client; `peers.json` is event-driven).
- **Alert-only, never restart.** Leaves a wedged 18-hour process serving HTTP 000
  with the user unable to do anything — the exact failure this exists to fix.
- **Session-preserving restart via the existing handoff.** Correct in principle
  and *not* available to a watchdog today: `_adoptHandoffSessions` is reachable
  only from the supervisor's update path. Generalising it is the right long-term
  cure and is deliberately deferred to its own ADR.

## Consequences

### Positive

- A wedged instance recovers automatically, and an idle wedge restarts promptly
  while a busy wedge waits first — the user's in-flight turn is only sacrificed
  when the process provably cannot finish it.
- Every decision is a unit-tested pure function (`22` rule cases), and every
  restart leaves a postmortem (log tail + the snapshot that justified it).
- Flapping and unsupervised instances are reported, never amplified — the
  restart storm is structurally impossible.
- The deep probe makes "responsive but broken" (mesh, disk) visible for the first
  time, without coupling it to restarts.

### Negative

- **A wedged process cannot report its own state.** Correctness rests on the
  cached snapshot and on failing safe; a host that wedges within the first
  minute of boot has no cache and is treated as idle.
- `deriveStatus()` is heuristic, and a stale busy footer can linger. Mitigated by
  using output recency as the arbiter and by always having a deadline.
- The deep probe costs a JSONL/screen read per active session; it is opt-in per
  request for that reason.
- macOS ops wiring (the watchdog plist) is outside CI, and both plists pin an
  absolute node path — a Node upgrade breaks them until reinstalled.

## References

- `src/health/snapshot.js`, `src/supervisor/doctor.js`,
  `src/supervisor/doctor-runner.js`
- `src/server.js` (`_sendDeepHealth`, `_noteSessionInput`)
- `src/supervisor/service-installer.js` (`restart`),
  `src/supervisor/service-cli.js` (`doctor`, `DOCTOR_EXIT`)
- `docs/specs/health-doctor.md`
- Tests: `test/health-snapshot.test.js`, `test/supervisor-doctor-decide.test.js`,
  `test/supervisor-doctor-runner.test.js`
- The macOS login-agent deployment that exposed it (hand-rolled LaunchAgent appending to `~/.ai-or-die/logs/launchd-out.log`; documented in the mesh second-node work, ADR-0062)
- `docs/adrs/0058-autoupdating-service.md` (why PTYs cannot survive)
