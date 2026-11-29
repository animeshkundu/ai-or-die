'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceInstaller, isTempPackagePath } = require('../src/supervisor/service-installer');

function sandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aod-svc-'));
}

function installerFor(platform, dir) {
  const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
  return new ServiceInstaller({
    platform,
    homedir: path.join(dir, 'home'),
    baseDir: path.join(dir, 'aod'),
    stableSupervisor: path.join(dir, 'aod', 'bin', 'ai-or-die-supervisor.js'),
    metaFile: path.join(dir, 'aod', 'service.json'),
    execFileSync: () => Buffer.from(''), // never touch systemctl/launchctl/schtasks
    spawnSync: () => ({ status: 0, stdout: '' }),
    logger: silent,
  });
}

describe('supervisor/service-installer', function () {
  it('detects ephemeral npx/bunx package paths', function () {
    assert.strictEqual(isTempPackagePath('/root/.npm/_npx/abc123/node_modules/ai-or-die/bin/ai-or-die.js'), true);
    assert.strictEqual(isTempPackagePath('/home/u/.bun/install/cache/ai-or-die/bin/x.js'), true);
    assert.strictEqual(isTempPackagePath('/usr/lib/node_modules/ai-or-die/bin/ai-or-die.js'), false);
    assert.strictEqual(isTempPackagePath('/home/u/.ai-or-die/bin/ai-or-die-supervisor.js'), false);
    // A bare temp dir is NOT ephemeral (the test sandbox itself lives
    // there) — only temp + node_modules together signal a staged runner.
    assert.strictEqual(isTempPackagePath(require('os').tmpdir() + '/plain-checkout/bin/x.js'), false);
    assert.strictEqual(
      isTempPackagePath(require('path').join(require('os').tmpdir(), 'pkg', 'node_modules', 'ai-or-die', 'bin', 'x.js')),
      true
    );
  });

  it('copies an npx-cache entry point to the stable path', function () {
    const dir = sandbox();
    try {
      const fakeCache = path.join(dir, '.npm', '_npx', 'abc', 'node_modules', 'ai-or-die', 'bin');
      fs.mkdirSync(fakeCache, { recursive: true });
      const entry = path.join(fakeCache, 'supervisor-service.js');
      fs.writeFileSync(entry, '// supervisor');
      const installer = installerFor('linux', dir);
      const result = installer.ensureStableBinary(entry);
      assert.strictEqual(result.copied, true);
      assert.strictEqual(result.path, path.join(dir, 'aod', 'bin', 'ai-or-die-supervisor.js'));
      assert.ok(fs.existsSync(result.path), 'stable copy exists');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stages a global install into the stable tree (never references it directly)', function () {
    // A global npm path is pruned on upgrade, so the installer always stages
    // the supervisor closure under the stable base instead of referencing it.
    const dir = sandbox();
    try {
      const globalBin = path.join(dir, 'global', 'bin');
      fs.mkdirSync(globalBin, { recursive: true });
      const entry = path.join(globalBin, 'supervisor-service.js');
      fs.writeFileSync(entry, '// supervisor');
      const installer = installerFor('linux', dir);
      const result = installer.ensureStableBinary(entry);
      assert.strictEqual(result.copied, true);
      assert.strictEqual(result.path, path.join(dir, 'aod', 'bin', 'ai-or-die-supervisor.js'));
      assert.ok(fs.existsSync(result.path), 'stable copy exists');
      assert.ok(
        fs.existsSync(path.join(dir, 'aod', 'src', 'supervisor', 'index.js')),
        'staged src closure exists (require must resolve)'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('systemd unit references only the stable supervisor path', function () {
    const dir = sandbox();
    try {
      const installer = installerFor('linux', dir);
      const unit = installer.buildUnit('/home/u/.ai-or-die/bin/ai-or-die-supervisor.js');
      assert.ok(unit.includes('ExecStart='), 'has ExecStart');
      assert.ok(unit.includes('/home/u/.ai-or-die/bin/ai-or-die-supervisor.js'));
      assert.ok(!unit.includes('_npx'), 'never references the npx cache');
      assert.ok(unit.includes('Restart=always'));
      assert.ok(unit.includes('AIORDIE_SERVICE=1'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('launchd plist references only the stable supervisor path', function () {
    const dir = sandbox();
    try {
      const installer = installerFor('darwin', dir);
      const plist = installer.buildUnit('/Users/u/.ai-or-die/bin/ai-or-die-supervisor.js');
      assert.ok(plist.includes('com.ai-or-die'));
      assert.ok(plist.includes('/Users/u/.ai-or-die/bin/ai-or-die-supervisor.js'));
      assert.ok(plist.includes('<key>KeepAlive</key>'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('task scheduler XML has logon + unlock triggers and wake-to-run', function () {
    const dir = sandbox();
    try {
      const installer = installerFor('win32', dir);
      const xml = installer.buildUnit('C:\\Users\\u\\.ai-or-die\\bin\\ai-or-die-supervisor.js');
      assert.ok(xml.includes('LogonTrigger'));
      assert.ok(xml.includes('ConsoleUnlock'), 'workstation-unlock wake trigger');
      assert.ok(xml.includes('<WakeToRun>true</WakeToRun>'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('install() writes the unit file and metadata without touching the OS', function () {
    const dir = sandbox();
    try {
      const calls = [];
      const installer = new ServiceInstaller({
        platform: 'linux',
        homedir: path.join(dir, 'home'),
        baseDir: path.join(dir, 'aod'),
        stableSupervisor: path.join(dir, 'aod', 'bin', 'ai-or-die-supervisor.js'),
        metaFile: path.join(dir, 'aod', 'service.json'),
        execFileSync: (...args) => { calls.push(args); return Buffer.from(''); },
        spawnSync: () => ({ status: 0, stdout: '' }),
        logger: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
      });
      const entry = path.join(dir, 'pkg', 'supervisor-service.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, '// supervisor');
      const result = installer.install(entry);
      assert.ok(result.unitFile.endsWith('ai-or-die.service'));
      assert.ok(fs.existsSync(result.unitFile));
      assert.ok(calls.some((c) => c[0] === 'systemctl'), 'enables via systemctl');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* restart(): the doctor delegates the kill here. It must never throw — a
 * throwing restarter turns "needs a human" into "doctor crashed", and the
 * watchdog would then see a non-contract exit code. */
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
