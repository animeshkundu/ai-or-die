'use strict';

// The health doctor's decision table, as a pure function.
//
// Contract (docs/specs/health-doctor.md, ADR-0063): restart ONLY when the user
// has no escape hatch left — HTTP is unresponsive (so no dashboard, no
// `service status`, no `POST /api/update/apply`) AND no in-flight turn is being
// destroyed. Everything else alerts.
//
// Why the asymmetry matters: a restart kills PTYs and does NOT resurrect Claude
// (the only session-preserving path is the update swap). A false positive costs a
// user's turn; a false negative costs an outage the user cannot fix themselves.
// So ambiguity resolves to WAIT, and waiting always has a deadline.

const DEFAULT_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_DEEP_TIMEOUT_MS = 5000;
const DEFAULT_GRACE_MS = 15 * 60 * 1000;      // busy wedge: wait this long, then act
const DEFAULT_MIN_RESTART_MS = 30 * 60 * 1000; // never restart more often than this
const DEFAULT_SIDECAR_STALE_MS = 90 * 1000;   // egress.json is rewritten every 30 s
const DEFAULT_FLAP_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_FLAP_LIMIT = 3;                 // uptime resets inside the window

// Verdicts and the single action each maps to. `wait` is not a failure: it means
// "ambiguous — hold, and re-decide next run" (always with a deadline).
const VERDICTS = Object.freeze({
  HEALTHY: 'healthy',
  TRANSIENT: 'transient',
  DEGRADED: 'degraded',
  UNRESPONSIVE_IDLE: 'unresponsive_idle',
  UNRESPONSIVE_BUSY: 'unresponsive_busy',
  FLAPPING: 'flapping',
  UNSUPERVISED: 'unsupervised',
});

const ACTIONS = Object.freeze({
  NONE: 'none',
  ALERT: 'alert',
  WAIT: 'wait',
  RESTART: 'restart',
});

function clampInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * Resolve thresholds from the environment. Same shape as
 * src/supervisor/autoupdater.js:49-57 and supervisor/index.js:30-39: parse, clamp,
 * fall back — because 0/negative/NaN would hot-loop a restarter.
 */
function resolveConfig(env = process.env, overrides = {}) {
  return {
    probeTimeoutMs: clampInt(env.AIORDIE_DOCTOR_PROBE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS, 250, 60_000),
    deepTimeoutMs: clampInt(env.AIORDIE_DOCTOR_DEEP_TIMEOUT_MS, DEFAULT_DEEP_TIMEOUT_MS, 500, 120_000),
    graceMs: clampInt(env.AIORDIE_DOCTOR_GRACE_MS, DEFAULT_GRACE_MS, 10_000, 24 * 3600 * 1000),
    minRestartMs: clampInt(env.AIORDIE_DOCTOR_MIN_RESTART_MS, DEFAULT_MIN_RESTART_MS, 60_000, 24 * 3600 * 1000),
    sidecarStaleMs: clampInt(env.AIORDIE_DOCTOR_SIDECAR_STALE_MS, DEFAULT_SIDECAR_STALE_MS, 15_000, 3600 * 1000),
    flapWindowMs: clampInt(env.AIORDIE_DOCTOR_FLAP_WINDOW_MS, DEFAULT_FLAP_WINDOW_MS, 60_000, 24 * 3600 * 1000),
    flapLimit: clampInt(env.AIORDIE_DOCTOR_FLAP_LIMIT, DEFAULT_FLAP_LIMIT, 1, 100),
    disabled: env.AIORDIE_DOCTOR_DISABLE === '1',
    ...overrides,
  };
}

function inFlight(lastGood, config) {
  if (!lastGood) return false;
  const s = lastGood.sessions || {};
  if (s.busy > 0 || s.waitingInput > 0) return true;
  if (s.activeRecentOutput > 0) return true;
  const quiet = lastGood.activity && lastGood.activity.outputQuietMs;
  if (typeof quiet === 'number' && quiet < config.graceMs) return true;
  return false;
}

/**
 * Decide what to do.
 *
 * @param {object} input
 * @param {{ok:boolean, reason?:string}} input.probe        shallow /api/health
 * @param {{ok:boolean, snapshot?:object, reason?:string}} input.deep  ?depth=full
 * @param {?object} input.lastGood    last healthy snapshot (cached by the runner)
 * @param {Array<{at:number, uptimeSeconds?:number}>} [input.history]
 * @param {number} [input.now]
 * @param {number} [input.lastRestartAt] ms epoch of the last restart we issued
 * @param {?number} [input.waitedSince]  when we first saw a busy wedge
 * @param {boolean} [input.supervised]   is there a service manager to restart?
 * @param {object} [input.config]
 * @returns {{verdict:string, action:string, reason:string, mcpNote?:string}}
 */
function decideVerdict(input = {}) {
  const config = input.config || resolveConfig();
  const now = typeof input.now === 'number' ? input.now : Date.now();
  const probe = input.probe || { ok: false, reason: 'no_probe' };
  const deep = input.deep || { ok: false };
  const lastGood = input.lastGood || null;
  const history = Array.isArray(input.history) ? input.history : [];

  const out = (verdict, action, reason) => ({ verdict, action, reason, at: now });

  // Rule 8 (checked first): kill switch. An operator disabling the doctor must get
  // silence, not a restart.
  if (config.disabled) return out(VERDICTS.HEALTHY, ACTIONS.NONE, 'disabled_by_env');

  // Rule 1: both probes answered → healthy. Fresh snapshot becomes lastGood.
  if (probe.ok && (deep.ok || deep.snapshot)) {
    const snap = deep.snapshot;
    // A server older than the deep-health endpoint answers ?depth=full with the
    // SHALLOW body. Reporting that as fully healthy would silently skip the mesh
    // and disk checks — the two things the deep probe exists for — so say so.
    if (!snap || typeof snap.sampledAt !== 'number' || !snap.sessions) {
      return out(VERDICTS.HEALTHY, ACTIONS.NONE, 'deep_schema_unavailable');
    }
    // Rule 3 subsumes a healthy server: mesh/sidecar can be broken while HTTP is
    // fine. Alert only — MeshManager self-heals (quarantine → rollback → respawn)
    // and a restart would re-run enrollment.
    if (snap && snap.mesh && snap.mesh.enabled) {
      const mesh = snap.mesh;
      const dead = mesh.sidecarAlive === false || mesh.sidecarPid === null;
      const stale = typeof mesh.sidecarAgeMs === 'number' && mesh.sidecarAgeMs > config.sidecarStaleMs;
      if (dead || stale) {
        return out(
          VERDICTS.DEGRADED,
          ACTIONS.ALERT,
          `mesh_sidecar_${dead ? 'dead' : 'stale'}:${dead ? 'no_pid' : `${Math.round(mesh.sidecarAgeMs / 1000)}s`}`
        );
      }
    }
    if (snap && snap.disk && snap.disk.circuitBreakerOpen) {
      return out(VERDICTS.DEGRADED, ACTIONS.ALERT, 'disk_circuit_breaker_open');
    }
    return out(VERDICTS.HEALTHY, ACTIONS.NONE, 'both_probes_ok');
  }

  // Rule 2: the first probe failed but the process answered something. The runner
  // performs the retry and passes probe.ok=true on success, so reaching here with
  // deep.ok means the shallow probe flapped → treat as transient, do not act.
  if (deep.ok && deep.snapshot) {
    return out(VERDICTS.TRANSIENT, ACTIONS.ALERT, 'shallow_probe_flapped');
  }

  // From here the process is not answering HTTP at all.
  // Rule 7: flapping beats everything. If uptime keeps resetting, restarting is
  // exactly what is already happening (mirror of exit-78: non-retryable cause).
  const recent = history.filter((h) => h && typeof h.at === 'number' && now - h.at <= config.flapWindowMs);
  const resets = countUptimeResets(recent);
  if (resets >= config.flapLimit) {
    return out(VERDICTS.FLAPPING, ACTIONS.ALERT, `uptime_resets_${resets}_in_window`);
  }

  // Rule 6: rate limit. A restart inside the quiet period is not attempted.
  if (typeof input.lastRestartAt === 'number' && now - input.lastRestartAt < config.minRestartMs) {
    const mins = Math.round((now - input.lastRestartAt) / 60000);
    return out(VERDICTS.UNRESPONSIVE_BUSY, ACTIONS.WAIT, `restart_cooldown_${mins}m`);
  }

  // Rule 4: unresponsive and provably idle → restart now. No work to lose.
  const busy = inFlight(lastGood, config);
  if (!busy) {
    if (input.supervised === false) {
      // Nothing to ask. Report loudly instead of pretending we restarted.
      return out(VERDICTS.UNSUPERVISED, ACTIONS.ALERT, 'unresponsive_idle_but_no_service_manager');
    }
    return out(VERDICTS.UNRESPONSIVE_IDLE, ACTIONS.RESTART, 'unresponsive_and_idle');
  }

  // Rule 5: unresponsive with a turn in flight. The turn is already doomed — it
  // cannot finish in a process that cannot answer — but a short blip must not cost
  // the user their session, so wait up to graceMs, then act.
  const waitedSince = typeof input.waitedSince === 'number' ? input.waitedSince : now;
  const waitedMs = now - waitedSince;
  if (waitedMs < config.graceMs) {
    return out(VERDICTS.UNRESPONSIVE_BUSY, ACTIONS.WAIT, `in_flight_grace_${Math.round(waitedMs / 1000)}s`);
  }
  if (input.supervised === false) {
    return out(VERDICTS.UNSUPERVISED, ACTIONS.ALERT, 'unresponsive_busy_but_no_service_manager');
  }
  return out(VERDICTS.UNRESPONSIVE_BUSY, ACTIONS.RESTART, `in_flight_grace_exhausted_${Math.round(waitedMs / 1000)}s`);
}

/**
 * Count uptime resets in a chronological history. A reset is any decrease in
 * uptimeSeconds — i.e. the process we are talking to is younger than the previous
 * one. Skipped entries (no uptime recorded) are ignored rather than counted.
 */
function countUptimeResets(history) {
  let resets = 0;
  let prev = null;
  for (const entry of history) {
    const up = entry && entry.uptimeSeconds;
    if (typeof up !== 'number' || !Number.isFinite(up)) continue;
    if (prev !== null && up < prev) resets += 1;
    prev = up;
  }
  return resets;
}

module.exports = {
  decideVerdict,
  countUptimeResets,
  resolveConfig,
  clampInt,
  VERDICTS,
  ACTIONS,
  DEFAULT_GRACE_MS,
  DEFAULT_MIN_RESTART_MS,
  DEFAULT_SIDECAR_STALE_MS,
  DEFAULT_FLAP_LIMIT,
};
