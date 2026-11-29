'use strict';

// The doctor's decision table. Each case below is a rule from
// docs/specs/health-doctor.md — if a rule changes, a test here must change.
//
// The load-bearing assertions are the *negative* ones:
//   - busy wedge must NOT restart before the grace deadline;
//   - flapping must never restart;
//   - mesh/disk faults must never restart;
//   - an unsupervised instance must alert, not pretend it acted.

const assert = require('assert');
const {
  decideVerdict,
  countUptimeResets,
  resolveConfig,
  VERDICTS,
  ACTIONS,
  DEFAULT_GRACE_MS,
} = require('../src/supervisor/doctor');

const NOW = 10_000_000;

function healthySnapshot(overrides = {}) {
  return Object.assign(
    {
      status: 'ok',
      // sampledAt + sessions are what mark a body as a REAL deep snapshot; a
      // server too old to have ?depth=full answers with the shallow shape and must
      // not be judged as fully healthy.
      sampledAt: NOW,
      uptimeSeconds: 3600,
      sessions: { total: 1, active: 1, activeRecentOutput: 0, busy: 0, waitingInput: 0, idle: 1, unknown: 0 },
      activity: { lastOutputAt: null, lastInputAt: null, outputQuietMs: null, inputQuietMs: null },
      mesh: { enabled: false },
      disk: { circuitBreakerOpen: false },
    },
    overrides
  );
}

function decide(input) {
  return decideVerdict(Object.assign({ config: resolveConfig({}), now: NOW }, input));
}

describe('doctor decideVerdict', function () {
  describe('healthy path', function () {
    it('both probes ok → healthy/none', function () {
      const r = decide({ probe: { ok: true }, deep: { ok: true, snapshot: healthySnapshot() } });
      assert.strictEqual(r.verdict, VERDICTS.HEALTHY);
      assert.strictEqual(r.action, ACTIONS.NONE);
    });

    it('treats a shallow probe that flapped as transient, never a restart', function () {
      const r = decide({ probe: { ok: false }, deep: { ok: true, snapshot: healthySnapshot() } });
      assert.strictEqual(r.verdict, VERDICTS.TRANSIENT);
      assert.strictEqual(r.action, ACTIONS.ALERT);
    });
  });

  describe('rule 3: degraded but answering', function () {
    it('dead mesh sidecar alerts, never restarts', function () {
      const snap = healthySnapshot({
        mesh: { enabled: true, sidecarPid: null, sidecarAlive: false, sidecarAgeMs: null },
      });
      const r = decide({ probe: { ok: true }, deep: { ok: true, snapshot: snap } });
      assert.strictEqual(r.verdict, VERDICTS.DEGRADED);
      assert.strictEqual(r.action, ACTIONS.ALERT);
      assert.ok(/mesh_sidecar_dead/.test(r.reason), r.reason);
    });

    it('stale egress file (sidecar silent) alerts', function () {
      const snap = healthySnapshot({
        mesh: { enabled: true, sidecarPid: 123, sidecarAlive: true, sidecarAgeMs: 200_000 },
      });
      const r = decide({ probe: { ok: true }, deep: { ok: true, snapshot: snap } });
      assert.strictEqual(r.action, ACTIONS.ALERT);
      assert.ok(/mesh_sidecar_stale/.test(r.reason), r.reason);
    });

    it('a fresh sidecar is healthy', function () {
      const snap = healthySnapshot({
        mesh: { enabled: true, sidecarPid: 123, sidecarAlive: true, sidecarAgeMs: 5_000 },
      });
      assert.strictEqual(decide({ probe: { ok: true }, deep: { ok: true, snapshot: snap } }).action, ACTIONS.NONE);
    });

    it('open disk circuit breaker alerts, never restarts', function () {
      const snap = healthySnapshot({ disk: { circuitBreakerOpen: true } });
      const r = decide({ probe: { ok: true }, deep: { ok: true, snapshot: snap } });
      assert.strictEqual(r.verdict, VERDICTS.DEGRADED);
      assert.strictEqual(r.action, ACTIONS.ALERT);
    });
  });

  describe('rule 4: unresponsive and idle → restart', function () {
    it('no sessions at all', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: { sessions: { busy: 0, waitingInput: 0, activeRecentOutput: 0 }, activity: { outputQuietMs: null } },
        supervised: true,
      });
      assert.strictEqual(r.verdict, VERDICTS.UNRESPONSIVE_IDLE);
      assert.strictEqual(r.action, ACTIONS.RESTART);
    });

    it('output quiet well past the grace window', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: {
          sessions: { busy: 0, waitingInput: 0, activeRecentOutput: 0 },
          activity: { outputQuietMs: DEFAULT_GRACE_MS * 2 },
        },
        supervised: true,
      });
      assert.strictEqual(r.action, ACTIONS.RESTART);
    });

    it('with no cached snapshot (unknown state) it restarts only because nothing suggests work', function () {
      const r = decide({ probe: { ok: false }, deep: { ok: false }, lastGood: null, supervised: true });
      assert.strictEqual(r.action, ACTIONS.RESTART);
    });
  });

  describe('rule 5: unresponsive with work in flight → wait, then restart', function () {
    const busySnap = {
      sessions: { busy: 1, waitingInput: 0, activeRecentOutput: 0 },
      activity: { outputQuietMs: 1000 },
    };

    it('waits while inside the grace window', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: busySnap,
        waitedSince: NOW - 1000,
        supervised: true,
      });
      assert.strictEqual(r.verdict, VERDICTS.UNRESPONSIVE_BUSY);
      assert.strictEqual(r.action, ACTIONS.WAIT);
    });

    it('restarts once the grace window is exhausted', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: busySnap,
        waitedSince: NOW - DEFAULT_GRACE_MS - 1,
        supervised: true,
      });
      assert.strictEqual(r.action, ACTIONS.RESTART);
      assert.ok(/grace_exhausted/.test(r.reason), r.reason);
    });

    it('counts recent output as work in flight even when no derived status exists', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: { sessions: { busy: 0 }, activity: { outputQuietMs: 5000 } },
        waitedSince: NOW,
        supervised: true,
      });
      assert.strictEqual(r.action, ACTIONS.WAIT, 'a 5s-old output burst is not provably idle');
    });

    it('counts a low-confidence activeRecentOutput as work in flight', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: { sessions: { busy: 0, activeRecentOutput: 1 }, activity: { outputQuietMs: 9000 } },
        waitedSince: NOW,
        supervised: true,
      });
      assert.strictEqual(r.action, ACTIONS.WAIT);
    });
  });

  describe('rule 6: restart cooldown', function () {
    it('refuses a second restart inside the quiet period', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: null,
        lastRestartAt: NOW - 60_000,
        supervised: true,
      });
      assert.strictEqual(r.action, ACTIONS.WAIT);
      assert.ok(/cooldown/.test(r.reason), r.reason);
    });

    it('allows a restart once the cooldown expired', function () {
      const r = decide({
        probe: { ok: false },
        deep: { ok: false },
        lastGood: null,
        lastRestartAt: NOW - 31 * 60_000,
        supervised: true,
      });
      assert.strictEqual(r.action, ACTIONS.RESTART);
    });
  });

  describe('rule 7: flapping', function () {
    it('reports flapping and never restarts', function () {
      const history = [
        { at: NOW - 300_000, uptimeSeconds: 900 },
        { at: NOW - 240_000, uptimeSeconds: 5 },   // reset 1
        { at: NOW - 180_000, uptimeSeconds: 4 },   // reset 2
        { at: NOW - 120_000, uptimeSeconds: 3 },   // reset 3
      ];
      const r = decide({ probe: { ok: false }, deep: { ok: false }, history: history, lastGood: null, supervised: true });
      assert.strictEqual(r.verdict, VERDICTS.FLAPPING);
      assert.strictEqual(r.action, ACTIONS.ALERT, 'a flapping restart loop must not be amplified');
    });

    it('ignores resets outside the window', function () {
      const history = [
        { at: NOW - 240 * 60_000, uptimeSeconds: 900 },
        { at: NOW - 240 * 60_000 + 1000, uptimeSeconds: 5 },
      ];
      const r = decide({ probe: { ok: false }, deep: { ok: false }, history: history, lastGood: null, supervised: true });
      assert.notStrictEqual(r.verdict, VERDICTS.FLAPPING);
    });

    it('countUptimeResets skips entries without uptime', function () {
      assert.strictEqual(countUptimeResets([{ at: 1 }, { at: 2, uptimeSeconds: 10 }, { at: 3 }, { at: 4, uptimeSeconds: 2 }]), 1);
      assert.strictEqual(countUptimeResets([]), 0);
    });
  });

  describe('unsupervised', function () {
    it('alerts instead of pretending to restart', function () {
      const r = decide({ probe: { ok: false }, deep: { ok: false }, lastGood: null, supervised: false });
      assert.strictEqual(r.verdict, VERDICTS.UNSUPERVISED);
      assert.strictEqual(r.action, ACTIONS.ALERT);
      assert.ok(/no_service_manager/.test(r.reason), r.reason);
    });
  });

  describe('rule 8: kill switch', function () {
    it('wins over every other input', function () {
      const r = decide({
        config: resolveConfig({ AIORDIE_DOCTOR_DISABLE: '1' }),
        probe: { ok: false },
        deep: { ok: false },
        lastGood: { sessions: { busy: 1 } },
        waitedSince: 0,
        supervised: true,
        history: [{ at: NOW, uptimeSeconds: 1 }],
      });
      assert.strictEqual(r.action, ACTIONS.NONE);
      assert.strictEqual(r.reason, 'disabled_by_env');
    });
  });

  describe('resolveConfig clamping', function () {
    it('uses defaults when the env is absent or junk', function () {
      const c = resolveConfig({});
      assert.strictEqual(c.graceMs, DEFAULT_GRACE_MS);
      assert.strictEqual(c.disabled, false);
      const junk = resolveConfig({ AIORDIE_DOCTOR_GRACE_MS: 'abc', AIORDIE_DOCTOR_MIN_RESTART_MS: '-5' });
      assert.strictEqual(junk.graceMs, DEFAULT_GRACE_MS);
      assert.strictEqual(junk.minRestartMs, 60_000, 'negative clamps to the floor, never 0');
    });

    it('clamps an absurdly large grace down to a day', function () {
      const c = resolveConfig({ AIORDIE_DOCTOR_GRACE_MS: String(10 ** 12) });
      assert.strictEqual(c.graceMs, 24 * 3600 * 1000);
    });
  });
});
