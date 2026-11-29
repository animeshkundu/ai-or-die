'use strict';

// Orchestration around decideVerdict: probe, remember, act, and leave evidence.
//
// The decision itself lives in ./doctor.js (pure, fully unit-tested). This module
// owns everything with side effects so it can be exercised with injected probes
// and a temp state dir (test/supervisor-doctor-runner.test.js).
//
// The load-bearing idea is the last-good cache: when the server is too wedged to
// answer, the busy/idle call is made from the newest snapshot we took while it was
// healthy. A doctor cannot ask a hung process how it feels.

const fs = require('fs');
const path = require('path');
const os = require('os');

const { decideVerdict, resolveConfig, VERDICTS, ACTIONS } = require('./doctor');

// Same base as src/supervisor/constants.js, so AI_OR_DIE_HOME relocates the
// doctor's state too (tests rely on this; so does a second instance on one host).
function defaultBase() {
  return process.env.AI_OR_DIE_HOME || path.join(os.homedir(), '.ai-or-die');
}
const HISTORY_MAX = 200;
const LOG_TAIL_LINES = 100;
const LAST_GOOD_MAX_AGE_MS = 24 * 3600 * 1000; // beyond this, treat as no cache

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function safeWriteJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

function tailFile(file, lines) {
  try {
    const data = fs.readFileSync(file, 'utf8');
    const parts = data.split('\n');
    return parts.slice(Math.max(0, parts.length - lines)).join('\n');
  } catch (_) {
    return '';
  }
}

class DoctorRunner {
  /**
   * @param {object} [options]
   * @param {number} [options.port]
   * @param {string} [options.baseDir]        defaults to ~/.ai-or-die
   * @param {string} [options.logFile]        capture file to tail in a postmortem
   * @param {Function} [options.fetch]        injectable (defaults to global fetch)
   * @param {Function} [options.restart]      injectable restart (DiagnosticsCli wires the installer)
   * @param {object} [options.logger]
   * @param {object} [options.config]
   * @param {Function} [options.now]
   */
  constructor(options = {}) {
    this.port = options.port || 7777;
    this.baseDir = options.baseDir || defaultBase();
    this.logFile = options.logFile || path.join(this.baseDir, 'logs', 'supervisor.log');
    this._fetch = options.fetch || (typeof fetch === 'function' ? fetch : null);
    this._restart = options.restart || null;
    this._logger = options.logger || console;
    this._now = options.now || (() => Date.now());
    this.config = options.config || resolveConfig();
    this.stateDir = options.stateDir || path.join(this.baseDir, 'watchdog');
  }

  get lastGoodFile() {
    return path.join(this.stateDir, 'last-good.json');
  }

  get historyFile() {
    return path.join(this.stateDir, 'history.jsonl');
  }

  get lastRestartFile() {
    return path.join(this.stateDir, 'last-restart');
  }

  async _get(pathname, timeoutMs) {
    if (!this._fetch) return { ok: false, reason: 'no_fetch' };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => controller && controller.abort(), timeoutMs);
    try {
      const res = await this._fetch(`http://127.0.0.1:${this.port}${pathname}`, {
        signal: controller ? controller.signal : undefined,
        headers: { accept: 'application/json' },
      });
      if (!res || !res.ok) return { ok: false, reason: `http_${res ? res.status : 'none'}` };
      const body = await res.json();
      return { ok: true, body };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')));
      return { ok: false, reason: aborted ? 'timeout' : 'fetch_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Shallow probe with one in-process retry (rule 2 lives in the decision). */
  async probeShallow() {
    const first = await this._get('/api/health', this.config.probeTimeoutMs);
    if (first.ok) return { ok: true, attempts: 1 };
    await new Promise((r) => setTimeout(r, Math.min(5000, this.config.probeTimeoutMs)));
    const second = await this._get('/api/health', this.config.probeTimeoutMs);
    return second.ok
      ? { ok: true, attempts: 2 }
      : { ok: false, attempts: 2, reason: second.reason || first.reason };
  }

  async probeDeep() {
    const r = await this._get('/api/health?depth=full', this.config.deepTimeoutMs);
    return r.ok ? { ok: true, snapshot: r.body } : { ok: false, reason: r.reason };
  }

  readLastGood() {
    const cached = safeReadJson(this.lastGoodFile);
    if (!cached || typeof cached.sampledAt !== 'number') return null;
    if (this._now() - cached.sampledAt > LAST_GOOD_MAX_AGE_MS) return null; // stale cache is worse than none
    return cached;
  }

  writeLastGood(snapshot) {
    if (!snapshot) return false;
    return safeWriteJson(this.lastGoodFile, snapshot);
  }

  readHistory() {
    try {
      const raw = fs.readFileSync(this.historyFile, 'utf8');
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try { return JSON.parse(line); } catch (_) { return null; }
        })
        .filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  appendHistory(entry) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      const history = this.readHistory();
      history.push(entry);
      const trimmed = history.slice(-HISTORY_MAX);
      fs.writeFileSync(this.historyFile, trimmed.map((h) => JSON.stringify(h)).join('\n') + '\n', { mode: 0o600 });
      return true;
    } catch (_) {
      return false;
    }
  }

  readLastRestartAt() {
    try {
      const n = parseInt(fs.readFileSync(this.lastRestartFile, 'utf8').trim(), 10);
      return Number.isFinite(n) ? n : null;
    } catch (_) {
      return null;
    }
  }

  markRestart(at) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(this.lastRestartFile, String(at), { mode: 0o600 });
    } catch (_) { /* best-effort */ }
  }

  /**
   * Write the evidence we would otherwise lose when we kill the process: the log
   * tail, the cached state we based the decision on, and a process sample.
   * Never throws — it runs on the failure path.
   */
  writePostmortem(report) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      const file = path.join(this.stateDir, `postmortem-${new Date(report.at || this._now()).toISOString().replace(/[:.]/g, '-')}.txt`);
      const lines = [
        `# ai-or-die doctor postmortem`,
        `at:        ${new Date(report.at || this._now()).toISOString()}`,
        `port:      ${this.port}`,
        `verdict:   ${report.verdict}`,
        `action:    ${report.action}`,
        `reason:    ${report.reason}`,
        `probe:     ${JSON.stringify(report.probe || null)}`,
        ``,
        `## last-good snapshot (the state the decision used)`,
        JSON.stringify(report.lastGood || null, null, 2),
        ``,
        `## log tail (${LOG_TAIL_LINES} lines from ${this.logFile})`,
        tailFile(this.logFile, LOG_TAIL_LINES),
        ``,
      ];
      fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
      return file;
    } catch (_) {
      return null;
    }
  }

  /**
   * Is an update swap in progress? A restart racing `POST /api/update/apply` would
   * kill the candidate server mid-handoff, so it is skipped.
   */
  async _updateInFlight() {
    const r = await this._get('/api/update/status', this.config.probeTimeoutMs);
    if (!r.ok || !r.body) return false;
    return !!(r.body.pending || r.body.applying);
  }

  /**
   * One doctor pass.
   * @param {{fix?:boolean, rotateLogs?:boolean, supervised?:boolean}} [opts]
   */
  async run(opts = {}) {
    const now = this._now();
    const probe = await this.probeShallow();
    const deep = probe.ok ? await this.probeDeep() : { ok: false, reason: 'skipped_shallow_failed' };
    const lastGood = this.readLastGood();
    const history = this.readHistory();

    const report = decideVerdict({
      probe,
      deep,
      lastGood,
      history,
      now,
      lastRestartAt: this.readLastRestartAt(),
      waitedSince: this._readWaitedSince(history, now),
      supervised: opts.supervised !== false,
      config: this.config,
    });

    report.probe = { shallow: probe, deep: deep.ok ? 'ok' : deep.reason };
    report.lastGood = lastGood;

    // Healthy reads refresh the cache the failing path depends on. Only a real
    // deep snapshot counts: an old server answers ?depth=full with the shallow
    // body, and caching that would make `lastGood` claim there are no sessions.
    if (probe.ok && deep.snapshot && typeof deep.snapshot.sampledAt === 'number' && deep.snapshot.sessions) {
      this.writeLastGood(deep.snapshot);
    }

    this.appendHistory({
      at: now,
      verdict: report.verdict,
      action: report.action,
      reason: report.reason,
      uptimeSeconds: deep.snapshot ? deep.snapshot.uptimeSeconds : null,
    });

    const log = this._logger;
    const line = `[doctor] ${report.verdict} action=${report.action} reason=${report.reason}`;
    try {
      if (report.action === ACTIONS.RESTART || report.verdict === VERDICTS.DEGRADED || report.verdict === VERDICTS.FLAPPING) {
        log.warn(`⚠ ${line}`);
      } else {
        log.log(line);
      }
    } catch (_) { /* never break on logging */ }

    if (report.action === ACTIONS.RESTART && opts.fix) {
      if (await this._updateInFlight()) {
        report.action = ACTIONS.WAIT;
        report.reason = `${report.reason}+update_in_flight`;
        try { log.warn(`⚠ [doctor] skipping restart: an update swap is in flight`); } catch (_) {}
      } else {
        report.postmortem = this.writePostmortem(report);
        const ok = await this._doRestart();
        report.restarted = ok;
        if (ok) this.markRestart(now);
        try {
          if (ok) log.warn(`⚠ [doctor] restarted the service (${report.reason}); postmortem: ${report.postmortem}`);
          else log.error(`[doctor] restart FAILED (${report.reason}); this needs a manual fix`);
        } catch (_) {}
      }
    }

    return report;
  }

  _readWaitedSince(history, now) {
    // First consecutive observation of an unresponsive verdict starts the grace
    // clock, so the deadline survives across runs (launchd invokes us afresh).
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const h = history[i];
      if (!h || typeof h.at !== 'number') continue;
      if (h.verdict === VERDICTS.UNRESPONSIVE_BUSY) return h.at;
      if (h.verdict === VERDICTS.HEALTHY || h.verdict === VERDICTS.UNRESPONSIVE_IDLE) return null;
    }
    return null;
  }

  /**
   * Restart is delegated: the caller passes `new ServiceInstaller({platform})`
   * .restart(). A loud warning when no restarter was injected prevents the
   * dangerous failure mode of reporting a recovery that never happened.
   */
  async _doRestart() {
    if (typeof this._restart !== 'function') {
      try { this._logger.warn('[doctor] no restarter wired — verdict says restart but nothing was done'); } catch (_) {}
      return false;
    }
    try {
      const r = await this._restart();
      return r !== false && !(r && r.restarted === false);
    } catch (err) {
      try { this._logger.warn(`[doctor] restart threw: ${err && err.message}`); } catch (_) {}
      return false;
    }
  }
}

module.exports = { DoctorRunner, safeReadJson, safeWriteJson, tailFile, HISTORY_MAX, LAST_GOOD_MAX_AGE_MS };
