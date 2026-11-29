'use strict';

// `ai-or-die service doctor` CLI wiring: argv → runner → exit code.
//
// The verdict table (doctor.js) and the orchestration (doctor-runner.js) have their
// own suites. What is covered here is the glue that a cron job or launchd actually
// depends on, and that nothing else asserts:
//   - doctor-own flags must be consumed, not forwarded to the server as serverArgs;
//   - the port must resolve env > --port > 7777, because probing the wrong port
//     reports a healthy instance as dead and (with --fix) restarts it;
//   - the exit codes must match the documented contract, since that is the only
//     channel a scheduler reads.
//
// Nothing here talks to a live instance: the probe port is guaranteed closed, so
// the failure path is the one under test.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Relocate the doctor's state BEFORE requiring the CLI: src/supervisor/constants.js
// resolves its base dir at require time, and test/hooks/session-sandbox.js fails a
// test that writes into the real ~/.ai-or-die.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-cli-'));
process.env.AI_OR_DIE_HOME = HOME;

const {
  parseServiceArgs,
  resolveDoctorPort,
  runDoctorSubcommand,
  DOCTOR_EXIT,
} = require('../src/supervisor/service-cli');

const CLOSED_PORT = 7391; // nothing listens here; probes fail fast via the env below

function quietLogger() {
  const lines = [];
  return {
    lines,
    log: (...a) => lines.push(a.join(' ')),
    warn: (...a) => lines.push(a.join(' ')),
    error: (...a) => lines.push(a.join(' ')),
  };
}

function fakeInstaller({ installed = true, restartResult = { restarted: true } } = {}) {
  const calls = { status: 0, restart: 0 };
  return {
    calls,
    status() { calls.status += 1; return { installed }; },
    restart() { calls.restart += 1; return restartResult; },
  };
}

describe('service doctor CLI', function () {
  // Shrink the probe timeout so the closed-port path costs ~0.5 s per case.
  let savedProbe;
  beforeEach(function () {
    savedProbe = process.env.AIORDIE_DOCTOR_PROBE_TIMEOUT_MS;
    process.env.AIORDIE_DOCTOR_PROBE_TIMEOUT_MS = '250';
  });
  afterEach(function () {
    if (savedProbe === undefined) delete process.env.AIORDIE_DOCTOR_PROBE_TIMEOUT_MS;
    else process.env.AIORDIE_DOCTOR_PROBE_TIMEOUT_MS = savedProbe;
    delete process.env.AIORDIE_DOCTOR_PORT;
    // Start every case from a clean cache: last-good/history carry across runs by
    // design, so a leftover file would change the verdict under test.
    fs.rmSync(path.join(HOME, 'watchdog'), { recursive: true, force: true });
  });

  describe('parseServiceArgs', function () {
    it('consumes doctor-own flags instead of forwarding them to the server', function () {
      const p = parseServiceArgs(['--port', '7778', '--fix', '--json', '--quiet', '--rotate-logs']);
      assert.strictEqual(p.fix, true);
      assert.strictEqual(p.json, true);
      assert.strictEqual(p.quiet, true);
      assert.strictEqual(p.rotateLogs, true);
      assert.deepStrictEqual(p.serverArgs, ['--port', '7778']);
    });

    it('defaults all doctor flags to false when absent', function () {
      const p = parseServiceArgs(['--port', '7778']);
      assert.strictEqual(p.fix, false);
      assert.strictEqual(p.quiet, false);
      assert.strictEqual(p.rotateLogs, false);
    });
  });

  describe('resolveDoctorPort', function () {
    it('reads --port out of serverArgs (the form the unit persists)', function () {
      assert.strictEqual(resolveDoctorPort(parseServiceArgs(['--port', '7778', '--fix'])), 7778);
    });

    it('reads the --port=N form', function () {
      assert.strictEqual(resolveDoctorPort(parseServiceArgs(['--port=7780'])), 7780);
    });

    it('falls back to 7777 when no port was given', function () {
      assert.strictEqual(resolveDoctorPort(parseServiceArgs(['--fix'])), 7777);
    });

    it('lets AIORDIE_DOCTOR_PORT win over argv (second instance on one host)', function () {
      process.env.AIORDIE_DOCTOR_PORT = '7999';
      assert.strictEqual(resolveDoctorPort(parseServiceArgs(['--port', '7778'])), 7999);
    });

    it('ignores a non-numeric port rather than probing port NaN', function () {
      assert.strictEqual(resolveDoctorPort(parseServiceArgs(['--port', 'abc', '--fix'])), 7777);
    });
  });

  describe('DOCTOR_EXIT contract', function () {
    it('keeps 0/1/2/3 distinct', function () {
      assert.deepStrictEqual(DOCTOR_EXIT, { HEALTHY: 0, DEGRADED: 1, USAGE: 2, RESTART_NEEDED: 3 });
    });
  });

  describe('runDoctorSubcommand', function () {
    it('report-only (no --fix): needs a restart, exits 3, never restarts', async function () {
      const installer = fakeInstaller();
      const err = await runDoctorSubcommand(
        { serverArgs: ['--port', String(CLOSED_PORT)], fix: false },
        installer,
        quietLogger()
      ).then(() => null, (e) => e);
      assert.ok(err, 'a non-zero verdict must reject so handleServiceArgv can exit');
      assert.strictEqual(err.exitCode, DOCTOR_EXIT.RESTART_NEEDED);
      assert.strictEqual(installer.calls.restart, 0, 'report-only must never restart');
    });

    it('unsupervised instance: exits 3 and does not pretend to be able to restart', async function () {
      const installer = fakeInstaller({ installed: false });
      const report = { };
      const err = await runDoctorSubcommand(
        { serverArgs: ['--port', String(CLOSED_PORT)], fix: true },
        installer,
        quietLogger()
      ).then(() => null, (e) => e);
      assert.ok(err);
      assert.strictEqual(err.exitCode, DOCTOR_EXIT.RESTART_NEEDED);
      assert.strictEqual(err.report.verdict, 'unsupervised');
      assert.strictEqual(installer.calls.restart, 0, 'no unit means no restart');
      void report;
    });

    it('--json emits a single parseable object with the large snapshot stripped', async function () {
      const logger = quietLogger();
      await runDoctorSubcommand(
        { serverArgs: ['--port', String(CLOSED_PORT)], fix: false, json: true },
        fakeInstaller(),
        logger
      ).catch(() => {});
      const body = logger.lines.join('\n');
      const parsed = JSON.parse(body);
      assert.ok(parsed.verdict, 'report must carry a verdict');
      assert.strictEqual(parsed.lastGood, undefined, 'lastGood is large; the postmortem keeps it');
    });

    it('--quiet prints nothing on a non-json run', async function () {
      const logger = quietLogger();
      await runDoctorSubcommand(
        { serverArgs: ['--port', String(CLOSED_PORT)], fix: false, quiet: true },
        fakeInstaller(),
        logger
      ).catch(() => {});
      assert.deepStrictEqual(logger.lines, []);
    });

    it('survives an installer whose status() throws', async function () {
      const installer = {
        status() { throw new Error('launchctl missing'); },
        restart() { throw new Error('should not be reached'); },
      };
      const err = await runDoctorSubcommand(
        { serverArgs: ['--port', String(CLOSED_PORT)], fix: false },
        installer,
        quietLogger()
      ).then(() => null, (e) => e);
      // It must not crash on the status() failure; whatever verdict follows, it
      // is reported through the exit-code channel.
      if (err) assert.ok([DOCTOR_EXIT.DEGRADED, DOCTOR_EXIT.RESTART_NEEDED].includes(err.exitCode));
    });

    it('--rotate-logs is best-effort and never throws', async function () {
      const logger = quietLogger();
      const err = await runDoctorSubcommand(
        { serverArgs: ['--port', String(CLOSED_PORT)], fix: false, rotateLogs: true },
        fakeInstaller(),
        logger
      ).then(() => null, (e) => e);
      assert.ok(err ? err.exitCode === DOCTOR_EXIT.RESTART_NEEDED : true);
    });
  });
});
