'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildArtifactRoots,
  createArtifactPathValidator,
  isDeniedArtifactBasename,
} = require('../../src/artifact-roots');

function tmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('artifact roots', function () {
  let workspace;
  let home;

  beforeEach(function () {
    workspace = tmpDir('aod-roots-ws-');
    home = tmpDir('aod-roots-home-');
    fs.mkdirSync(path.join(workspace, '.pi'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src', 'a.js'), 'a');
    fs.mkdirSync(path.join(home, '.claude', 'plans'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(home, '.claude', 'plans', 'p.md'), '# p');
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"token":"x"}');
    fs.mkdirSync(path.join(home, '.pi'), { recursive: true });
    fs.writeFileSync(path.join(home, '.pi', 'config.json'), '{}');
  });

  afterEach(function () {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  function build(extra) {
    const roots = buildArtifactRoots(Object.assign({
      baseFolder: workspace,
      homedir: home,
    }, extra || {}));
    return { roots, validator: createArtifactPathValidator({ roots }) };
  }

  it('registers workspace, plans, claude and pi roots in priority order', function () {
    const { roots } = build();
    assert.deepEqual(roots.map((r) => r.id), ['workspace', 'claude-plans', 'claude', 'pi']);
    assert.equal(roots[0].mode, 'rw');
    assert.equal(roots[1].mode, 'rw', '~/.claude/plans stays writable for the plan auto-open hook');
    assert.equal(roots[2].mode, 'ro', 'the rest of ~/.claude must be read-only');
    assert.equal(roots[3].mode, 'ro');
  });

  it('accepts files anywhere under the workspace, dotdirs included', function () {
    const { validator } = build();
    assert.equal(validator.validate(path.join(workspace, 'src', 'a.js')).valid, true);
    const dot = path.join(workspace, '.pi', 'notes.html');
    fs.writeFileSync(dot, '<html></html>');
    const out = validator.validate(dot);
    assert.equal(out.valid, true);
    assert.equal(out.root.id, 'workspace', 'workspace dotdirs belong to the workspace root, not ~/.pi');
  });

  it('accepts ~/.claude and ~/.pi files and reports the matched root', function () {
    const { validator } = build();
    const settings = validator.validate(path.join(home, '.claude', 'settings.json'));
    assert.equal(settings.valid, true);
    assert.equal(settings.root.id, 'claude');
    const piConfig = validator.validate(path.join(home, '.pi', 'config.json'));
    assert.equal(piConfig.valid, true);
    assert.equal(piConfig.root.id, 'pi');
    // The plans dir is a distinct, writable root that wins over the claude root.
    const plan = validator.validate(path.join(home, '.claude', 'plans', 'p.md'));
    assert.equal(plan.root.id, 'claude-plans');
  });

  it('refuses a sibling directory that merely shares a name prefix', function () {
    const { validator } = build();
    const sibling = workspace + '-evil';
    fs.mkdirSync(sibling, { recursive: true });
    try {
      const file = path.join(sibling, 'x.html');
      fs.writeFileSync(file, '<html></html>');
      const out = validator.validate(file);
      assert.equal(out.valid, false);
      assert.equal(out.code, 'OUTSIDE_ROOTS');
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  it('refuses a symlink that escapes an allowed root', function () {
    const { validator } = build();
    const outside = tmpDir('aod-roots-out-');
    try {
      fs.writeFileSync(path.join(outside, 'secret.html'), '<html>secret</html>');
      const link = path.join(workspace, 'escape');
      // A Windows directory junction needs no elevation, unlike a file symlink,
      // and exercises the same canonicalize-before-compare path.
      try {
        fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      } catch (err) {
        this.skip();
        return;
      }
      const out = validator.validate(path.join(link, 'secret.html'));
      assert.equal(out.valid, false, 'canonicalization must resolve the link before the root check');
      assert.equal(out.code, 'OUTSIDE_ROOTS');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a directory literally named .claude when it is outside every root', function () {
    const { validator } = build();
    const decoy = tmpDir('aod-roots-decoy-');
    try {
      fs.mkdirSync(path.join(decoy, '.claude'), { recursive: true });
      const file = path.join(decoy, '.claude', 'settings.json');
      fs.writeFileSync(file, '{}');
      // A basename match would accept this. The registry must not.
      assert.equal(validator.validate(file).valid, false);
    } finally {
      fs.rmSync(decoy, { recursive: true, force: true });
    }
  });

  it('refuses credential-shaped files even inside an allowed root', function () {
    const { validator } = build();
    const creds = validator.validate(path.join(home, '.claude', '.credentials.json'));
    assert.equal(creds.valid, false);
    assert.equal(creds.code, 'DENIED_FILE');
    for (const name of ['id_rsa', 'github_token', 'x.pem', 'y.key', 'z.p12']) {
      assert.equal(isDeniedArtifactBasename(name), true, name + ' should be denied');
    }
    assert.equal(isDeniedArtifactBasename('notes.md'), false);
    assert.equal(isDeniedArtifactBasename('.credentials.json.bak'), false);
  });

  it('write validation enforces the root mode, not just the root list', function () {
    const { validator } = build();
    assert.equal(validator.validateWrite(path.join(workspace, 'src', 'a.js')).valid, true);
    assert.equal(validator.validateWrite(path.join(home, '.claude', 'plans', 'p.md')).valid, true);
    const ro = validator.validateWrite(path.join(home, '.claude', 'settings.json'));
    assert.equal(ro.valid, false);
    assert.equal(ro.code, 'READ_ONLY_ROOT');
  });

  it('upgrades a root to rw when two spellings resolve to the same directory', function () {
    // workspace IS the plans dir: the plans spelling grants rw, so the deduped
    // entry must keep the greater capability rather than the first mode seen.
    const roots = buildArtifactRoots({ baseFolder: path.join(home, '.claude', 'plans'), homedir: home });
    const plans = roots.find((r) => r.dir === path.join(home, '.claude', 'plans'));
    assert.ok(plans);
    assert.equal(plans.mode, 'rw');
    const ids = roots.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, 'ids stay unique');
  });

  it('adds extra roots as read-only entries and ignores blank ones', function () {
    const extraDir = tmpDir('aod-roots-extra-');
    try {
      fs.writeFileSync(path.join(extraDir, 'e.html'), '<html></html>');
      const { validator, roots } = build({ extraRoots: ['', '  ', extraDir] });
      const extra = roots.filter((r) => r.id.startsWith('extra:'));
      assert.equal(extra.length, 1, 'blank entries are dropped');
      assert.equal(extra[0].mode, 'ro');
      const out = validator.validate(path.join(extraDir, 'e.html'));
      assert.equal(out.valid, true);
      assert.equal(out.root.id, extra[0].id);
      assert.equal(validator.validateWrite(path.join(extraDir, 'e.html')).code, 'READ_ONLY_ROOT');
    } finally {
      fs.rmSync(extraDir, { recursive: true, force: true });
    }
  });

  it('rejects non-string targets without throwing', function () {
    const { validator } = build();
    for (const bad of [null, undefined, '', 42, {}, []]) {
      const out = validator.validate(bad);
      assert.equal(out.valid, false);
    }
  });

  it('does not canonicalize the roots on every validation call', function () {
    let calls = 0;
    const roots = buildArtifactRoots({
      baseFolder: workspace,
      homedir: home,
      canonicalize: (p) => { calls += 1; return path.resolve(p); },
    });
    assert.ok(calls >= 4, 'roots are canonicalized at build time');
    const before = calls;
    const validator = createArtifactPathValidator({
      roots,
      canonicalize: (p) => { calls += 1; return path.resolve(p); },
    });
    validator.validate(path.join(workspace, 'src', 'a.js'));
    validator.validate(path.join(home, '.claude', 'settings.json'));
    assert.equal(calls - before, 2, 'exactly one canonicalization per validation, none per root');
  });
});
