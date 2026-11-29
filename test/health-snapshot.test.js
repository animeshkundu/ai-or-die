'use strict';

// Health snapshot: the data an external doctor needs to tell "serving a human"
// from "process merely exists". See docs/specs/health-doctor.md.
//
// Thresholds below are *test expectations*, not documentation: if the meaning of
// quiet/busy/active changes, these must change with it.

const assert = require('assert');
const {
  collectHealthSnapshot,
  summarizeSessions,
  EventLoopMeter,
  DEFAULT_QUIET_MS,
} = require('../src/health/snapshot');

describe('health snapshot', function () {
  describe('summarizeSessions', function () {
    it('counts active sessions and recent output', function () {
      const now = 1_000_000;
      const sessions = new Map([
        ['a', { id: 'a', active: true, _ctlLastOutputAt: now - 500, _ctlLastInputAt: now - 200 }],
        ['b', { id: 'b', active: true, _ctlLastOutputAt: now - 60_000 }],
        ['c', { id: 'c', active: false, _ctlLastOutputAt: now - 100 }],
      ]);
      const out = summarizeSessions(sessions, { now });
      assert.strictEqual(out.total, 3);
      assert.strictEqual(out.active, 2);
      // Only 'a' is active AND produced output inside the quiet window.
      assert.strictEqual(out.activeRecentOutput, 1);
      assert.strictEqual(out.lastOutputAt, now - 100, 'newest output across all sessions');
      assert.strictEqual(out.lastInputAt, now - 200);
    });

    it('reports null (not 0) when nothing has ever happened', function () {
      const out = summarizeSessions(new Map(), { now: 123 });
      assert.strictEqual(out.lastOutputAt, null);
      assert.strictEqual(out.lastInputAt, null);
      assert.strictEqual(out.activeRecentOutput, 0);
    });

    it('counts busy/waiting_input only from derived statuses (opt-in)', function () {
      const sessions = new Map([['a', { id: 'a', active: true }]]);
      // Without statuses, no interaction state is invented.
      assert.strictEqual(summarizeSessions(sessions, { now: 10 }).busy, 0);
      const withStatuses = summarizeSessions(sessions, {
        now: 10,
        statuses: { a: { interactionState: 'busy' } },
      });
      assert.strictEqual(withStatuses.busy, 1);
      assert.strictEqual(withStatuses.idle, 0);
      const waiting = summarizeSessions(sessions, {
        now: 10,
        statuses: { a: { interactionState: 'waiting_input' } },
      });
      assert.strictEqual(waiting.waitingInput, 1);
    });

    it('tolerates junk input without throwing', function () {
      assert.doesNotThrow(() => summarizeSessions(null));
      assert.doesNotThrow(() => summarizeSessions([null, undefined, 42, {}]));
      const out = summarizeSessions([null, { active: true }]);
      assert.strictEqual(out.total, 1, 'null/undefined entries are skipped');
    });
  });

  describe('EventLoopMeter', function () {
    it('is inert (nulls) when disabled, and read() still returns a shape', function () {
      const meter = new EventLoopMeter({ enabled: false });
      const r = meter.read();
      assert.deepStrictEqual(r, { p99Ms: null, maxMs: null, meanMs: null, samples: 0 });
    });

    it('reports milliseconds and resets the window between reads', function () {
      const meter = new EventLoopMeter({ resolution: 20 }).start();
      try {
        // Older Node without perf_hooks histograms degrades to nulls by design.
        const first = meter.read();
        if (first.samples === 0) return; // environment without the histogram
        const second = meter.read();
        // reset() zeroes the accumulator: the second window cannot have carried
        // over the first window's samples.
        assert.ok(second.samples < 50, `expected a small post-reset window, got ${second.samples}`);
        for (const k of ['p99Ms', 'maxMs']) {
          if (first[k] !== null) assert.ok(first[k] >= 0, `${k} must be non-negative ms`);
        }
      } finally {
        meter.stop();
      }
    });
  });

  describe('collectHealthSnapshot', function () {
    const fixedNow = 2_000_000;

    function snapshot(overrides) {
      return collectHealthSnapshot(Object.assign({ now: fixedNow }, overrides));
    }

    it('has the documented top-level shape', function () {
      const s = snapshot({ sessions: new Map() });
      for (const key of ['status', 'sampledAt', 'pid', 'uptimeSeconds', 'sessions', 'eventLoop', 'mesh', 'disk', 'activity']) {
        assert.ok(key in s, `missing ${key}`);
      }
      assert.strictEqual(s.status, 'ok');
      assert.strictEqual(s.sampledAt, fixedNow);
      assert.strictEqual(s.disk.circuitBreakerOpen, false);
    });

    it('derives uptime from server.startTime', function () {
      const s = snapshot({ sessions: new Map(), server: { startTime: fixedNow - 90_000 } });
      assert.strictEqual(s.uptimeSeconds, 90);
    });

    it('reports mesh disabled when there is no manager', function () {
      const s = snapshot({ sessions: new Map(), server: {} });
      assert.strictEqual(s.mesh.enabled, false);
      assert.strictEqual(s.mesh.sidecarPid, null);
      assert.strictEqual(s.mesh.sidecarAlive, null);
    });

    it('reports a dead sidecar as alive:false', function () {
      const killed = { pid: 4242, killed: true };
      const s = snapshot({
        sessions: new Map(),
        server: { meshManager: { proc: killed, dnsName: 'x.ts.net' } },
      });
      assert.strictEqual(s.mesh.enabled, true);
      assert.strictEqual(s.mesh.sidecarPid, null, 'a killed child has no usable pid');
      assert.strictEqual(s.mesh.sidecarAlive, false);
      assert.strictEqual(s.mesh.dnsName, 'x.ts.net');
    });

    it('exposes quiet durations, and null when never active', function () {
      const busy = snapshot({
        sessions: new Map([['a', { id: 'a', active: true, _ctlLastOutputAt: fixedNow - 1000 }]]),
      });
      assert.strictEqual(busy.activity.outputQuietMs, 1000);
      assert.strictEqual(busy.activity.inputQuietMs, null);

      const idle = snapshot({ sessions: new Map() });
      assert.strictEqual(idle.activity.outputQuietMs, null);
      assert.strictEqual(idle.activity.inputQuietMs, null);
    });

    it('never throws on a broken server object', function () {
      const circular = { startTime: fixedNow };
      circular.meshManager = { get proc() { throw new Error('boom'); } };
      assert.doesNotThrow(() => snapshot({ sessions: new Map(), server: circular }));
    });

    it('shares the quiet window with the control plane', function () {
      // src/control/session-status.js DEFAULT_UNBOUND_QUIET_MS — one definition
      // of "quiet" across the product.
      const { DEFAULT_UNBOUND_QUIET_MS } = require('../src/control/session-status');
      assert.strictEqual(DEFAULT_QUIET_MS, DEFAULT_UNBOUND_QUIET_MS);
    });
  });
});
