# Spec: health doctor

> Status: implemented. Decision record: `docs/adrs/0063-health-doctor.md`.
>
> One-line contract: **restart only when the user has no escape hatch left**.

## Problem

A wedged `ai-or-die` is indistinguishable from a healthy one to the OS. launchd /
systemd / Task Scheduler observe process **exit** only, so a process whose event
loop is dead keeps its listening socket, answers nothing, and is never restarted.
Measured on macOS: 18 h uptime, `LastExitStatus 0`, `kill -STOP` → every request
times out, launchd reports the job healthy.

The escape-hatch asymmetry is what makes the intervention decision safe: with HTTP
dead the operator has no dashboard and no `POST /api/update/apply`, and the user's
WS-based Restart/Reconnect buttons cannot work either. That is the *only* state in
which an automatic restart is the right answer.

## Surface

### `GET /api/health?depth=full`

Unauthenticated when the server runs `--disable-auth` (like its neighbours);
otherwise behind the standard `/api/*` auth middleware. The default (shallow)
`/api/health` response is unchanged:

```json
{ "status": "ok", "claudeSessions": 1, "activeConnections": 1 }
```

Deep shape (`src/health/snapshot.js`):

| Field | Meaning |
|---|---|
| `sampledAt`, `pid`, `uptimeSeconds`, `node`, `platform`, `arch` | identity; `uptimeSeconds` resets are the flapping signal |
| `sessions.total` / `.active` | sessions known / with a live PTY |
| `sessions.activeRecentOutput` | active **and** output newer than the quiet window |
| `sessions.busy` / `.waitingInput` / `.idle` / `.unknown` | derived via `deriveStatus()` for *running* sessions only |
| `sessions.lastOutputAt`, `.lastInputAt` | newest activity stamps (ms epoch, or `null`) |
| `activity.outputQuietMs` / `.inputQuietMs` | derived quiet durations, `null` when nothing ever happened (never `0`, which would read as "just now") |
| `eventLoop.p99Ms` / `.maxMs` / `.meanMs` / `.samples` | windowed `monitorEventLoopDelay`, histogram reset on every read |
| `mesh.enabled` / `.sidecarPid` / `.sidecarAlive` / `.sidecarAgeMs` / `.dnsName` | sidecar liveness from the process handle and `egress.json` mtime (rewritten every 30 s) |
| `disk.circuitBreakerOpen` | disk guard state |

Notes:
- `mesh.sidecarAgeMs` is judged against `AIORDIE_DOCTOR_SIDECAR_STALE_MS` (default 90 s = 3 refresh intervals).
- `online` is **not** reported: `peers.json` records it per *peer*, never for self.
- A server too old to have this endpoint answers `?depth=full` with the shallow
  body; that is detected (`deep_schema_unavailable`) and never cached as a
  last-good snapshot.

### `ai-or-die service doctor [--fix] [--json] [--quiet] [--rotate-logs] [--port N]`

Report-only unless `--fix`. Port resolution: `AIORDIE_DOCTOR_PORT` →
`--port N` → 7777.

Exit codes (the contract for cron/launchd):

| Code | Meaning |
|---|---|
| `0` | healthy, transient, **or** a restart was attempted and succeeded |
| `1` | answering but degraded (mesh sidecar dead/stale, disk breaker open) — nothing to do |
| `2` | usage error |
| `3` | needs a human: unresponsive, flapping, unsupervised, or a restart attempted and failed |

## Rules (evaluated in order)

| # | Condition | Verdict | Action |
|---|---|---|---|
| 8 | `AIORDIE_DOCTOR_DISABLE=1` | `healthy` | `none` |
| 1 | Both probes answered | `healthy` | `none` (unless rule 3) |
| 3 | Answering, `mesh.sidecarAlive === false` or `sidecarAgeMs > stale`, or disk breaker open | `degraded` | `alert` |
| 2 | Shallow probe flapped but the deep probe answered | `transient` | `alert` |
| 7 | ≥`flapLimit` uptime resets inside `flapWindowMs` | `flapping` | `alert` (never restart) |
| 6 | Last restart we issued < `minRestartMs` ago | `unresponsive_busy` | `wait` |
| 4 | Unresponsive and provably idle | `unresponsive_idle` | `restart` |
| 5 | Unresponsive with a turn in flight, inside `graceMs` | `unresponsive_busy` | `wait` |
| 5 | …and the grace has expired | `unresponsive_busy` | `restart` |
| — | Any restart verdict with no service unit | `unsupervised` | `alert` |

"Provably idle" means: no `busy`/`waitingInput` session, no session with recent
output, and `activity.outputQuietMs` ≥ `graceMs` (or nothing has ever happened).
When the process cannot be asked, these come from the **last-good cache** — the
newest snapshot taken while it was healthy (discarded after 24 h).

Two guards on the restart path:
- **Cooldown** — `lastRestartAt` is persisted, so a second invocation (launchd
  calls the doctor afresh every interval) cannot restart twice in `minRestartMs`.
- **Update in flight** — if `GET /api/update/status` reports `pending`/`applying`,
  a restart becomes `wait`; kicking mid-handoff would kill the candidate server.

## Configuration

| Env | Default | Clamp |
|---|---|---|
| `AIORDIE_DOCTOR_GRACE_MS` | 900 000 (15 min) | 10 s … 24 h |
| `AIORDIE_DOCTOR_MIN_RESTART_MS` | 1 800 000 (30 min) | 60 s … 24 h |
| `AIORDIE_DOCTOR_PROBE_TIMEOUT_MS` | 2 000 | 250 ms … 60 s |
| `AIORDIE_DOCTOR_DEEP_TIMEOUT_MS` | 5 000 | 500 ms … 120 s |
| `AIORDIE_DOCTOR_SIDECAR_STALE_MS` | 90 000 | 15 s … 1 h |
| `AIORDIE_DOCTOR_FLAP_WINDOW_MS` | 3 600 000 | 60 s … 24 h |
| `AIORDIE_DOCTOR_FLAP_LIMIT` | 3 | 1 … 100 |
| `AIORDIE_DOCTOR_PORT` | — | overrides `--port` |
| `AI_OR_DIE_HOME` | `~/.ai-or-die` | relocates the state dir below (second instance on one host) |
| `AIORDIE_DOCTOR_LOG` | `<base>/logs/supervisor.log` | postmortem log tail source |
| `AIORDIE_DOCTOR_DISABLE` | unset | `1` disables all action |

Every value is `parseInt` + clamped, because `0`/negative/`NaN` would hot-loop a
restarter (same rule as `src/supervisor/autoupdater.js:49-57`).

## Output contract

`--json` owns stdout. The runner's human lines are suppressed on `--json` (and on
`--quiet`), because a leading `⚠ [doctor] …` line makes `service doctor --json |
jq` fail to parse — precisely when a script needs to read the verdict. Exactly one
JSON document is printed; the large `lastGood` snapshot is stripped (the postmortem
keeps it when it mattered).

`--quiet` suppresses all output but keeps the exit code, which is what the
watchdog uses.

## State written under `~/.ai-or-die/watchdog/`

| File | Purpose |
|---|---|
| `last-good.json` | newest healthy deep snapshot (mode 0600), the busy/idle oracle when wedged |
| `history.jsonl` | bounded (200) verdict history — supplies the flapping window and the grace clock |
| `last-restart` | ms epoch of the last restart the doctor issued (cooldown) |
| `postmortem-<ts>.txt` | verdict, reason, the last-good snapshot used, and a 100-line log tail; written **before** the kill |

## Operations

macOS login agent (this host):

```
/bin/bash ~/.ai-or-die/bin/ai-or-die-watchdog.sh
  → node <repo>/bin/ai-or-die.js service doctor --fix --quiet --rotate-logs
```

`~/Library/LaunchAgents/com.ai-or-die.watchdog.plist` runs it every 60 s with
`ProcessType Background`. Rotation is in-place (truncate, never rename) because
launchd holds an `O_APPEND` fd on `launchd-out.log`; renaming would orphan that fd
and silently lose the log.

## Verification

- `test/health-snapshot.test.js` — snapshot shape, null-vs-zero quiet semantics,
  event-loop window reset, dead-sidecar reporting, garbage tolerance, and that the
  quiet window equals `DEFAULT_UNBOUND_QUIET_MS`.
- `test/supervisor-doctor-decide.test.js` — all eight rules, with the negative
  cases load-bearing: busy wedge must `wait`; flapping/mesh/disk must never
  `restart`; unsupervised must `alert`.
- `test/supervisor-doctor-runner.test.js` — last-good caching (and refusing to
  cache a shallow body), cooldown across runs, update-in-flight skip, and a failed
  restart reported as `restarted: false` with no cooldown clock.
- `test/supervisor-service-doctor-cli.test.js` — the scheduler-visible contract:
  doctor-own flags are consumed rather than forwarded as serverArgs, port
  resolution (env > `--port` > 7777), the 0/1/2/3 exit codes, `--json` printing a
  single parseable document, `--quiet` printing nothing, an unsupervised instance
  never attempting a restart, and an installer whose `status()` throws not
  crashing the run.
- `test/supervisor-service-installer.test.js` — `ServiceInstaller.restart()` argv
  per platform (kickstart / `systemctl --user` / `schtasks`), and that a failing
  unit is *reported* (`restarted: false`) rather than thrown.
- Lab drill (never on a live instance): idle wedge → restart in one pass; busy
  wedge → `wait` twice then restart after a shrunken grace; flapping → alert with
  zero restarts; a postmortem exists for each restart.

## Known limits

- **A server older than this change cannot be deep-probed.** It answers
  `?depth=full` with the shallow body, so the snapshot has no `sampledAt`/
  `sessions`; the doctor reports `healthy` with reason `deep_schema_unavailable`
  rather than inventing mesh/disk checks. The deep surface becomes usable on the
  first restart onto a build that has it.
- A process wedged before its first healthy sample has no cache; it is treated as
  idle and restarted.
- `deriveStatus()` confidence is `low|medium|high`; a stale footer can keep a
  session "busy", which only ever delays a restart (bounded by `graceMs`).
- The deep probe is O(active sessions) because it reads transcripts/screens.
- Restarts are hard: PTYs die and claude is not resurrected. Session-preserving
  restarts outside the update path are out of scope (see ADR-0063).
