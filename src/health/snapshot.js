'use strict';

// Cheap, dependency-light assembly of the data an external health doctor needs
// to decide whether ai-or-die is *working for a human* — as opposed to merely
// having a live process.
//
// Why this exists: every OS-level signal says a wedged server is healthy. On
// macOS `launchctl list` reports LastExitStatus 0 while `kill -STOP` leaves the
// socket listening and every request timing out, because launchd only observes
// process EXIT. The doctor therefore needs two things the server alone can
// measure: its own event-loop responsiveness, and how long it has been since
// real input/output activity (docs/specs/health-doctor.md).
//
// Design rules:
//   - never throw: a health probe that can fail is worse than no probe
//     (`_safe` mirrors src/supervisor/* conventions);
//   - cheap by default: the base snapshot does no I/O and no JSONL reads. The
//     expensive per-session rollup is opt-in (`includeStatus`) because it walks
//     transcript bindings and rendered screens;
//   - windowed, not cumulative: the event-loop histogram is reset on every read
//     (same rule as test/longevity/harness/diagnostics-sampler.js) so a sample
//     describes the last interval, not the lifetime of the process.

const MAX_ROLLUP_SESSIONS = 32;

// Session activity is judged with the same quiet window the control plane uses
// for its coarse unbound busy/idle fallback (src/control/session-status.js
// DEFAULT_UNBOUND_QUIET_MS). Sharing the constant keeps "quiet" meaning one
// thing across the product.
const DEFAULT_QUIET_MS = 4000;

function _safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

function round1(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
}

/**
 * Windowed event-loop delay meter.
 *
 * `perf_hooks.monitorEventLoopDelay` reports NANOSECONDS; `reset()` restarts the
 * window so each read is independent. `unref()` keeps the histogram from holding
 * the process open (a health meter must never be the reason a server cannot exit).
 */
class EventLoopMeter {
  constructor(options = {}) {
    this.resolution = options.resolution || 20;
    this._hist = null;
    this._enabled = false;
    this.enabled = options.enabled !== false;
  }

  start() {
    if (this._enabled || !this.enabled) return this;
    this._enabled = _safe(() => {
      const { monitorEventLoopDelay } = require('perf_hooks');
      this._hist = monitorEventLoopDelay({ resolution: this.resolution });
      if (this._hist && typeof this._hist.enable === 'function') this._hist.enable();
      if (this._hist && typeof this._hist.unref === 'function') this._hist.unref();
      return !!this._hist;
    }, false);
    return this;
  }

  /** @returns {{p99Ms: ?number, maxMs: ?number, meanMs: ?number, samples: number}} */
  read() {
    if (!this._enabled || !this._hist) {
      this.start();
      if (!this._hist) return { p99Ms: null, maxMs: null, meanMs: null, samples: 0 };
    }
    return _safe(() => {
      const hist = this._hist;
      const samples = typeof hist.count === 'number' ? hist.count : 0;
      // Read the window BEFORE resetting it: reset() zeroes the accumulator.
      const p99 = typeof hist.percentile === 'function' ? hist.percentile(99) / 1e6 : null;
      const max = typeof hist.max === 'number' ? hist.max / 1e6 : null;
      const mean = typeof hist.mean === 'number' ? hist.mean / 1e6 : null;
      if (typeof hist.reset === 'function') hist.reset();
      return {
        p99Ms: round1(p99),
        maxMs: round1(max),
        meanMs: round1(mean),
        samples,
      };
    }, { p99Ms: null, maxMs: null, meanMs: null, samples: 0 });
  }

  stop() {
    _safe(() => {
      if (this._hist && typeof this._hist.disable === 'function') this._hist.disable();
    });
    this._hist = null;
    this._enabled = false;
  }
}

function toMs(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

/**
 * Roll a session map up into the three numbers a doctor cares about.
 *
 * Deliberately does NOT call `deriveStatus()`: that reads transcript bindings and
 * rendered screens per session and must stay an opt-in cost. What this returns is
 * cheap and honestly named — `active` (PTY running) and `activeRecentOutput`
 * (running AND produced output inside the quiet window). Only `statuses`
 * (opt-in, pre-derived by the caller) produces `busy`/`waitingInput`.
 *
 * @param {Iterable} sessions               session values
 * @param {{now?:number, quietMs?:number, statuses?:Object<string,object>}} [opts]
 */
function summarizeSessions(sessions, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const quietMs = typeof options.quietMs === 'number' ? options.quietMs : DEFAULT_QUIET_MS;
  const statuses = options.statuses || null;

  const out = {
    total: 0,
    active: 0,
    activeRecentOutput: 0,
    busy: 0,
    waitingInput: 0,
    idle: 0,
    unknown: 0,
    lastOutputAt: null,
    lastInputAt: null,
  };

  const bump = (ts) => {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
    if (out.lastOutputAt === null || ts > out.lastOutputAt) out.lastOutputAt = ts;
  };
  const bumpInput = (ts) => {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
    if (out.lastInputAt === null || ts > out.lastInputAt) out.lastInputAt = ts;
  };

  const list = _safe(() => {
    if (!sessions) return [];
    if (Array.isArray(sessions)) return sessions;
    if (typeof sessions.values === 'function') return Array.from(sessions.values());
    return [];
  }, []);

  for (const session of list) {
    if (!session || typeof session !== 'object') continue;
    out.total += 1;
    if (session.active) out.active += 1;

    const lastOutputAt = toMs(session._ctlLastOutputAt);
    const lastInputAt = toMs(session._ctlLastInputAt);
    bump(lastOutputAt);
    bumpInput(lastInputAt);

    if (session.active && lastOutputAt !== null && now - lastOutputAt < quietMs) {
      out.activeRecentOutput += 1;
    }

    const status = statuses ? statuses[session.id] : null;
    const state = status && status.interactionState;
    if (state === 'busy') out.busy += 1;
    else if (state === 'waiting_input') out.waitingInput += 1;
    else if (state === 'idle') out.idle += 1;
    else if (status) out.unknown += 1;
  }

  return out;
}

/**
 * Build the snapshot served at `GET /api/health?depth=full`.
 *
 * Every input is injected so this is unit-testable without a live server, and
 * every read is `_safe` so a partially-initialised server still answers.
 *
 * @param {object} [ctx]
 * @param {object} [ctx.server]      the Server instance (for uptime/mesh/disk)
 * @param {Iterable|Map} [ctx.sessions]
 * @param {Object<string,object>} [ctx.statuses]  opt-in derived statuses by id
 * @param {EventLoopMeter} [ctx.meter]
 * @param {number} [ctx.now]
 */
function collectHealthSnapshot(ctx = {}) {
  const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
  const server = ctx.server || {};
  const meter = ctx.meter || null;

  const sessions = _safe(
    () => summarizeSessions(ctx.sessions, { now, quietMs: ctx.quietMs, statuses: ctx.statuses }),
    summarizeSessions([], { now })
  );

  const uptimeSeconds = _safe(() => {
    const started = toMs(server.startTime) || toMs(server._startedAt);
    if (started) return Math.floor((now - started) / 1000);
    return Math.floor(process.uptime());
  }, null);

  // Mesh health is judged by the SIDECAR, because that is the piece that can die
  // while the server keeps answering: the sidecar rewrites egress.json every 30 s
  // (MESH_EGRESS_REFRESH_MS) and deletes it on stop, so a stale/missing file or a
  // dead pid is an unambiguous "mesh is down" without needing the sidecar to talk.
  // Note: `online` is per-PEER in peers.json (other nodes), never a self flag, so
  // it is intentionally not reported here.
  const mesh = _safe(() => {
    const mm = server.meshManager;
    if (!mm) return { enabled: false, sidecarPid: null, sidecarAlive: null, sidecarAgeMs: null };
    const proc = mm.proc || null;
    const pid = proc && typeof proc.pid === 'number' && !proc.killed ? proc.pid : null;
    let ageMs = null;
    try {
      const file = typeof mm.egressFilePath === 'function' ? mm.egressFilePath() : null;
      if (file) {
        const st = require('fs').statSync(file);
        ageMs = Math.max(0, now - st.mtimeMs);
      }
    } catch (_) { ageMs = null; }
    return {
      enabled: true,
      sidecarPid: pid,
      sidecarAlive: pid !== null,
      sidecarAgeMs: ageMs,
      dnsName: mm.dnsName || null,
    };
  }, { enabled: false, sidecarPid: null, sidecarAlive: null, sidecarAgeMs: null });

  // `_diskFull` is the disk circuit breaker's state (src/server.js:8176).
  const disk = _safe(() => ({ circuitBreakerOpen: server._diskFull === true }), {
    circuitBreakerOpen: false,
  });

  return {
    status: 'ok',
    sampledAt: now,
    pid: _safe(() => process.pid, null),
    uptimeSeconds,
    node: _safe(() => process.version, null),
    platform: _safe(() => process.platform, null),
    arch: _safe(() => process.arch, null),
    sessions,
    eventLoop: meter ? meter.read() : { p99Ms: null, maxMs: null, meanMs: null, samples: 0 },
    mesh,
    disk,
    activity: {
      lastOutputAt: sessions.lastOutputAt,
      lastInputAt: sessions.lastInputAt,
      // null (not 0) when nothing has happened yet, so a consumer cannot mistake
      // "no activity ever" for "activity is ancient".
      outputQuietMs: sessions.lastOutputAt === null ? null : Math.max(0, now - sessions.lastOutputAt),
      inputQuietMs: sessions.lastInputAt === null ? null : Math.max(0, now - sessions.lastInputAt),
    },
  };
}

module.exports = {
  EventLoopMeter,
  collectHealthSnapshot,
  summarizeSessions,
  DEFAULT_QUIET_MS,
  MAX_ROLLUP_SESSIONS,
};
