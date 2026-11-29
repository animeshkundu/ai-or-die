'use strict';

// DoctorRunner: probing, the last-good cache, history, postmortem evidence, and
// the restart delegation. The decision table itself is covered by
// test/supervisor/doctor-decide.test.js — here we assert the *orchestration*,
// especially the two things that would silently break the contract:
//   - a healthy read must refresh last-good (the failing path depends on it);
//   - a restart must never be reported as done when nothing was restarted.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DoctorRunner } = require('../src/supervisor/doctor-runner');
const { resolveConfig, VERDICTS, ACTIONS } = require('../src/supervisor/doctor');
const { ServiceInstaller } = require('../src/supervisor/service-installer');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-runner-'));
}

function quietLogger() {
  const lines = [];
  return {
    lines,
    log: (...a) => lines.push(['log', a.join(' ')]),
    warn: (...a) => lines.push(['warn', a.join(' ')]),
    error: (...a) => lines.push(['error', a.join(' ')]),
  };
}

function healthySnapshot(overrides = {}) {
  return Object.assign(
    {
      status: 'ok',
      sampledAt: Date.now(),
      uptimeSeconds: 1000,
      sessions: { total: 0, active: 0, activeRecentOutput: 0, busy: 0, waitingInput: 0, idle: 0 },
      activity: { lastOutputAt: null, lastInputAt: null, outputQuietMs: null, inputQuietMs: null },
      mesh: { enabled: false },
      disk: { circuitBreakerOpen: false },
    },
    overrides
  );
}

/** Fake fetch: routes by URL suffix, counts calls, can simulate timeouts. */
function fakeFetch({ health, deep } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/health?depth=full')) {
      if (deep === 'throw') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (!deep) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => deep };
    }
    if (url.endsWith('/api/health')) {
      if (health === 'throw') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (!health) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
    }
    if (url.endsWith('/api/update/status')) return { ok: true, status: 200, json: async () => ({}) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  fn.calls = calls;
  return fn;
}

describe('DoctorRunner', function () {
  let dir;
  beforeEach(function () { dir = tmpDir(); });
  afterEach(function () { fs.rmSync(dir, { recursive: true, force: true }); });

  function runner(overrides = {}) {
    return new DoctorRunner(Object.assign({
      port: 7999,
      baseDir: dir,
      stateDir: path.join(dir, 'watchdog'),
      logFile: path.join(dir, 'logs', 'supervisor.log'),
      config: resolveConfig({}),
      fetch: fakeFetch({ health: true, deep: healthySnapshot() }),
      restart: async () => ({ restarted: true }),
      logger: quietLogger(),
    }, overrides));
  }

  it('healthy run writes last-good and a history entry, and does not restart', async function () {
    let restarted = false;
    const r = runner({ restart: async () => { restarted = true; } });
    const report = await r.run({ fix: true });
    assert.strictEqual(report.verdict, VERDICTS.HEALTHY);
    assert.strictEqual(report.action, ACTIONS.NONE);
    assert.strictEqual(restarted, false);
    assert.ok(fs.existsSync(r.lastGoodFile), 'last-good cache written');
    const history = r.readHistory();
    assert.strictEqual(history.length, 1);
    assert.strictEqual(history[0].verdict, VERDICTS.HEALTHY);
    assert.strictEqual(history[0].uptimeSeconds, 1000);
  });

  it('does NOT cache a shallow body masquerading as a deep snapshot', async function () {
    // An older server answers ?depth=full with {status,claudeSessions,...}. Caching
    // that would make lastGood claim "no sessions" for a busy machine.
    const r = runner({ fetch: fakeFetch({ health: true, deep: { status: 'ok', claudeSessions: 1 } }) });
    const report = await r.run({});
    assert.strictEqual(report.reason, 'deep_schema_unavailable');
    assert.ok(!fs.existsSync(r.lastGoodFile), 'shallow body must never become lastGood');
  });

  it('uses the cached last-good state to decide busy vs idle while unresponsive', async function () {
    const r = runner({
      fetch: fakeFetch({ health: null, deep: null }),
      restart: async () => ({ restarted: true }),
    });
    // Seed a cache that says a turn is in flight.
    r.writeLastGood(healthySnapshot({
      sessions: { total: 1, active: 1, activeRecentOutput: 1, busy: 1, waitingInput: 0, idle: 0 },
      activity: { outputQuietMs: 1000 },
    }));
    const report = await r.run({ fix: true });
    assert.strictEqual(report.verdict, VERDICTS.UNRESPONSIVE_BUSY);
    assert.strictEqual(report.action, ACTIONS.WAIT, 'a busy wedge must not restart immediately');
    assert.strictEqual(report.restarted, undefined);
  });

  it('restarts an idle wedge when --fix is given, and records the restart time', async function () {
    let restarts = 0;
    const r = runner({
      fetch: fakeFetch({ health: null, deep: null }),
      restart: async () => { restarts += 1; return { restarted: true }; },
    });
    r.writeLastGood(healthySnapshot()); // idle: no active sessions
    const report = await r.run({ fix: true });
    assert.strictEqual(report.action, ACTIONS.RESTART);
    assert.strictEqual(report.restarted, true);
    assert.strictEqual(restarts, 1);
    assert.ok(r.readLastRestartAt() > 0, 'restart timestamp recorded for the cooldown');
    assert.ok(report.postmortem && fs.existsSync(report.postmortem), 'evidence written before acting');
  });

  it('report-only mode never restarts', async function () {
    let restarts = 0;
    const r = runner({
      fetch: fakeFetch({ health: null, deep: null }),
      restart: async () => { restarts += 1; return { restarted: true }; },
    });
    r.writeLastGood(healthySnapshot());
    const report = await r.run({ fix: false });
    assert.strictEqual(report.action, ACTIONS.RESTART);
    assert.strictEqual(restarts, 0, 'without --fix the doctor must only report');
    assert.strictEqual(report.restarted, undefined);
  });

  it('honours the cooldown across runs, so a stuck host is not killed repeatedly', async function () {
    let restarts = 0;
    const r = runner({
      fetch: fakeFetch({ health: null, deep: null }),
      restart: async () => { restarts += 1; return { restarted: true }; },
    });
    r.writeLastGood(healthySnapshot());
    await r.run({ fix: true });
    assert.strictEqual(restarts, 1);
    const second = await r.run({ fix: true });
    assert.strictEqual(second.action, ACTIONS.WAIT, 'second pass must respect the cooldown');
    assert.strictEqual(restarts, 1);
  });

  it('skips a restart when an update swap is in flight', async function () {
    let restarts = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/health') || url.endsWith('?depth=full')) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      if (url.endsWith('/api/update/status')) {
        return { ok: true, status: 200, json: async () => ({ pending: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const r = runner({ fetch: fetchImpl, restart: async () => { restarts += 1; return { restarted: true }; } });
    r.writeLastGood(healthySnapshot());
    const report = await r.run({ fix: true });
    assert.strictEqual(restarts, 0, 'kicking during a handoff would kill the candidate');
    assert.ok(/update_in_flight/.test(report.reason), report.reason);
  });

  it('reports restarted:false (not success) when the restarter fails', async function () {
    const r = runner({
      fetch: fakeFetch({ health: null, deep: null }),
      restart: async () => ({ restarted: false, reason: 'no such job' }),
    });
    r.writeLastGood(healthySnapshot());
    const report = await r.run({ fix: true });
    assert.strictEqual(report.restarted, false);
    assert.ok(!r.readLastRestartAt(), 'a failed restart must not start the cooldown clock');
    const errs = r._logger.lines.filter(([lvl]) => lvl === 'error' || lvl === 'warn');
    assert.ok(errs.some(([, msg]) => /restart FAILED/.test(msg)), 'the failure must be loud');
  });

  it('warns instead of silently succeeding when no restarter is wired', async function () {
    const r = runner({ fetch: fakeFetch({ health: null, deep: null }), restart: null });
    r.writeLastGood(healthySnapshot());
    const report = await r.run({ fix: true });
    assert.strictEqual(report.restarted, false);
    assert.ok(r._logger.lines.some(([, m]) => /no restarter wired/.test(m)));
  });

  it('drops a stale last-good cache rather than trusting it', async function () {
    const r = runner({ fetch: fakeFetch({ health: null, deep: null }) });
    r.writeLastGood(healthySnapshot({ sampledAt: Date.now() - 25 * 3600 * 1000 }));
    assert.strictEqual(r.readLastGood(), null, 'a day-old snapshot says nothing about now');
  });

  it('keeps history bounded', async function () {
    const r = runner({ fetch: fakeFetch({ health: true, deep: healthySnapshot() }) });
    for (let i = 0; i < 6; i += 1) {
      r.appendHistory({ at: i, verdict: 'healthy', action: 'none', reason: 'x', uptimeSeconds: i });
    }
    const h = r.readHistory();
    assert.strictEqual(h.length, 6);
    assert.strictEqual(h[h.length - 1].at, 5);
  });

  it('survives a corrupt history file', async function () {
    const r = runner({ fetch: fakeFetch({ health: true, deep: healthySnapshot() }) });
    fs.mkdirSync(path.dirname(r.historyFile), { recursive: true });
    fs.writeFileSync(r.historyFile, 'not json\n{"at":1,"verdict":"healthy"}\n');
    const report = await r.run({});
    assert.strictEqual(report.verdict, VERDICTS.HEALTHY);
  });
});

describe('ServiceInstaller.restart', function () {
  it('darwin: kickstart -k on the gui domain', function () {
    const calls = [];
    const inst = new ServiceInstaller({
      platform: 'darwin', homedir: '/tmp/none', baseDir: '/tmp/none',
      execFileSync: (...a) => { calls.push(a); },
    });
    const r = inst.restart({ uid: 501 });
    assert.strictEqual(r.restarted, true);
    assert.deepStrictEqual(calls[0], ['launchctl', ['kickstart', '-k', 'gui/501/com.ai-or-die']]);
  });

  it('linux: systemctl --user restart', function () {
    const calls = [];
    const inst = new ServiceInstaller({
      platform: 'linux', homedir: '/tmp/none', baseDir: '/tmp/none',
      execFileSync: (...a) => { calls.push(a); },
    });
    assert.strictEqual(inst.restart().restarted, true);
    assert.deepStrictEqual(calls[0], ['systemctl', ['--user', 'restart', 'ai-or-die']]);
  });

  it('win32: /end then /run', function () {
    const calls = [];
    const inst = new ServiceInstaller({
      platform: 'win32', homedir: 'C:\\none', baseDir: 'C:\\none',
      execFileSync: (...a) => { calls.push(a); },
    });
    assert.strictEqual(inst.restart().restarted, true);
    assert.deepStrictEqual(calls[0], ['schtasks', ['/end', '/tn', 'ai-or-die']]);
    assert.deepStrictEqual(calls[1], ['schtasks', ['/run', '/tn', 'ai-or-die']]);
  });

  it('reports failure instead of throwing when the unit is absent', function () {
    const inst = new ServiceInstaller({
      platform: 'darwin', homedir: '/tmp/none', baseDir: '/tmp/none',
      execFileSync: () => { throw new Error('No such process'); },
    });
    const r = inst.restart({ uid: 501 });
    assert.strictEqual(r.restarted, false);
    assert.strictEqual(r.reason, 'No such process');
  });

  it('tolerates schtasks /end failing because the task was not running', function () {
    const calls = [];
    const inst = new ServiceInstaller({
      platform: 'win32', homedir: 'C:\\none', baseDir: 'C:\\none',
      execFileSync: (...a) => {
        calls.push(a);
        if (a[1][0] === '/end') throw new Error('not running');
      },
    });
    assert.strictEqual(inst.restart().restarted, true);
    assert.deepStrictEqual(calls[1], ['schtasks', ['/run', '/tn', 'ai-or-die']]);
  });
});
