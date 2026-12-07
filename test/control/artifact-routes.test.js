'use strict';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { ArtifactReviewStore, createArtifactReviewRouter, createAssetTokenSigner, formatFeedbackForAgent, buildArtifactPushPayload, artifactPushEnabledFromEnv } = require('../../src/artifact-review');

let ClaudeCodeWebServer;
try {
  ({ ClaudeCodeWebServer } = require('../../src/server'));
} catch (_) {
  /* optional native deps may be unavailable in some local test runs */
}

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    // server.close() stops accepting NEW connections and then waits for the
    // existing ones to end on their own. These tests exercise the artifact
    // long-poll (/api/artifact/:id/poll), so a socket parked in a poll keeps
    // the server half-alive after close() resolves, and its pending request
    // keeps running. Across 24 servers in this file that accumulates, which is
    // what made every later test/control file progressively slower — routes
    // alone runs in ~4s, but artifact-routes + routes took ~46s against an
    // expected ~19s. Forcing the sockets down makes close() actually mean
    // closed.
    const origClose = server.close.bind(server);
    server.close = (cb) => {
      const done = origClose(cb);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return done;
    };
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function startWebServer(baseDir, options) {
  const originalCwd = process.cwd();
  try {
    process.chdir(baseDir);
    const server = new ClaudeCodeWebServer(Object.assign({
      port: 0,
      sessionStoreOptions: { storageDir: path.join(baseDir, '.sessions') },
      artifactPollHoldMs: 80,
      artifactPollHeartbeatMs: 20,
      artifactSseHeartbeatMs: 50,
    }, options || {}));
    const httpServer = await server.start();
    return { server, port: httpServer.address().port };
  } finally {
    process.chdir(originalCwd);
  }
}

function extractScopedAssetToken(html, sessionId) {
  const base = '/api/artifact/' + encodeURIComponent(sessionId) + '/asset/_auth/';
  const start = html.indexOf('<base href="' + base);
  assert.notEqual(start, -1, 'expected scoped asset token in artifact base href');
  const tokenStart = start + '<base href="'.length + base.length;
  const tokenEnd = html.indexOf('/">', tokenStart);
  assert.notEqual(tokenEnd, -1, 'expected scoped asset token terminator');
  return decodeURIComponent(html.slice(tokenStart, tokenEnd));
}

function buildApp(opts) {
  opts = opts || {};
  const app = express();
  const store = opts.store || new ArtifactReviewStore();
  const signer = opts.signer || createAssetTokenSigner(opts.assetSecret || Buffer.from('artifact-routes-test-secret'));
  const baseDir = fs.realpathSync(opts.baseDir);
  const seenPaths = [];
  // Optional root registry (src/artifact-roots.js): passing it enables GET /roots
  // and GET /browse, and lets a test exercise the read-only write path.
  const roots = Array.isArray(opts.roots) ? opts.roots : [];

  function validatePath(rawPath) {
    seenPaths.push(rawPath);
    if (!rawPath || typeof rawPath !== 'string') {
      return { valid: false, error: 'Path is required' };
    }
    let canonical = path.resolve(rawPath);
    try {
      if (fs.existsSync(canonical)) {
        canonical = fs.realpathSync(canonical);
      } else {
        const parent = path.dirname(canonical);
        if (fs.existsSync(parent)) canonical = path.join(fs.realpathSync(parent), path.basename(canonical));
      }
    } catch (_) {
      /* keep lexical canonical path */
    }
    const rel = path.relative(baseDir, canonical);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return { valid: false, error: 'outside base' };
    }
    return { valid: true, path: canonical };
  }

  // Mirrors src/server.js: the app-wide parser is the Express default (~100kb)
  // and /api/artifact is EXEMPT, because the artifact router mounts its own
  // parser sized from its content cap. If this harness kept parsing artifact
  // bodies at 100kb, these tests would exercise a shape the server does not
  // ship and would hide exactly the bug they are meant to catch (a large
  // artifact body dying in the app-wide parser before any route runs).
  const globalJsonParser = express.json();
  app.use((req, res, next) => {
    const p = req.path.replace(/\/+$/, '').toLowerCase() || '/';
    if (p === '/api/artifact' || p.startsWith('/api/artifact/')) return next();
    return globalJsonParser(req, res, next);
  });
  app.use((req, res, next) => { // eslint-disable-line no-unused-vars
    const m = /^\/api\/artifact\/([^/]+)\/asset\/_auth\/([^/]+)(?:\/|$)/.exec(req.path);
    if (m) {
      try {
        const sessionId = decodeURIComponent(m[1]);
        const token = decodeURIComponent(m[2]);
        if (signer.verify(sessionId, token)) req.artifactAssetPathToken = token;
      } catch (_) {
        /* leave request unauthenticated */
      }
    }
    next();
  });
  app.use('/api/artifact', createArtifactReviewRouter({
    store,
    validatePath: opts.validatePath || validatePath,
    validateWritePath: opts.validateWritePath || null,
    roots,
    maxArtifactBytes: opts.maxArtifactBytes,
    mintAssetToken: (sid) => signer.mint(sid),
    broadcastToSession: () => {},
    pollHoldMs: opts.pollHoldMs == null ? 80 : opts.pollHoldMs,
    pollHeartbeatMs: opts.pollHeartbeatMs == null ? 20 : opts.pollHeartbeatMs,
    sseHeartbeatMs: opts.sseHeartbeatMs == null ? 50 : opts.sseHeartbeatMs,
    pushToAgent: opts.pushToAgent || null,
    pushTimeoutMs: opts.pushTimeoutMs,
    routeApprovalAction: opts.routeApprovalAction || null,
  }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(500).json({ error: err.message });
  });
  return { app, store, validatePath, seenPaths, signer, roots };
}

async function postJson(port, pathname, body) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, body: await r.json() };
}

async function getJson(port, pathname) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`);
  return { status: r.status, body: await r.json() };
}

describe('artifact review routes', function () {
  let tmpDir;
  let artifactFile;

  beforeEach(function () {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-routes-'));
    artifactFile = path.join(tmpDir, 'artifact.html');
    fs.writeFileSync(artifactFile, '<!doctype html><html><head><title>A</title></head><body><img src="img.png"></body></html>');
    fs.writeFileSync(path.join(tmpDir, 'img.png'), 'not really png');
  });

  afterEach(function () {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('read roots, browse, view bounds and refresh', function () {
    function buildRooted(extra) {
      const workspace = fs.realpathSync(tmpDir);
      const readOnlyDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-routes-ro-')));
      const writableDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-routes-rw-')));
      const roots = [
        { id: 'workspace', dir: workspace, mode: 'rw' },
        { id: 'readonly', dir: readOnlyDir, mode: 'ro' },
        { id: 'writable', dir: writableDir, mode: 'rw' },
      ];
      function resolveUnderRoots(rawPath) {
        const resolved = fs.existsSync(rawPath) ? fs.realpathSync(rawPath) : path.resolve(rawPath);
        const root = roots.find((r) => {
          const rel = path.relative(r.dir, resolved);
          return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
        });
        if (!root) return { valid: false, error: 'outside', code: 'OUTSIDE_ROOTS' };
        return { valid: true, path: resolved, root };
      }
      const built = buildApp(Object.assign({
        baseDir: tmpDir,
        roots,
        validatePath: resolveUnderRoots,
        validateWritePath: (p) => {
          const res = resolveUnderRoots(p);
          if (!res.valid) return res;
          if (res.root.mode !== 'rw') return { valid: false, error: 'read-only root', code: 'READ_ONLY_ROOT', root: res.root };
          return res;
        },
      }, extra || {}));
      built.readOnlyDir = readOnlyDir;
      built.writableDir = writableDir;
      return built;
    }

    it('serves the root registry as id + mode only', async function () {
      const { app, readOnlyDir } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const r = await getJson(port, '/api/artifact/roots');
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.roots.map((x) => x.id), ['workspace', 'readonly', 'writable']);
        assert.deepEqual(r.body.roots.map((x) => x.mode), ['rw', 'ro', 'rw']);
        assert.equal(JSON.stringify(r.body).includes(readOnlyDir), false, 'absolute host paths stay server-side');
      } finally {
        server.close();
      }
    });

    it('browses one directory per call, dotfiles included, with paging', async function () {
      fs.mkdirSync(path.join(tmpDir, '.pi'), { recursive: true });
      for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(tmpDir, 'f' + i + '.html'), 'x');
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const all = await getJson(port, '/api/artifact/browse?rootId=workspace');
        assert.equal(all.status, 200);
        assert.equal(all.body.rootId, 'workspace');
        assert.equal(all.body.path, '');
        assert.ok(all.body.entries.some((e) => e.name === '.pi' && e.type === 'dir'), 'dotdirs are listed');
        assert.equal(all.body.total, all.body.entries.length + 0);

        const page = await getJson(port, '/api/artifact/browse?rootId=workspace&limit=2&offset=1');
        assert.equal(page.body.entries.length, 2);
        assert.equal(page.body.offset, 1);
        assert.equal(page.body.hasMore, page.body.total > 3);

        const sub = await getJson(port, '/api/artifact/browse?rootId=workspace&path=.pi');
        assert.equal(sub.status, 200);
        assert.equal(sub.body.path, '.pi');
      } finally {
        server.close();
      }
    });

    it('refuses to browse outside the named root and unknown roots', async function () {
      const { app, readOnlyDir } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const escape = await getJson(port, '/api/artifact/browse?rootId=workspace&path=../../');
        assert.equal(escape.status, 403);
        const unknown = await getJson(port, '/api/artifact/browse?rootId=nope');
        assert.equal(unknown.status, 400);
        assert.equal(unknown.body.error.code, 'INVALID_REQUEST');
        assert.ok(Array.isArray(unknown.body.error.roots));
        const missing = await getJson(port, '/api/artifact/browse?rootId=readonly&path=absent');
        assert.equal(missing.status, 404);
        void readOnlyDir;
      } finally {
        server.close();
      }
    });

    it('refuses to open an artifact larger than the viewer cap', async function () {
      const big = path.join(tmpDir, 'big.html');
      fs.writeFileSync(big, 'x'.repeat(2048));
      const { app } = buildRooted({ maxArtifactBytes: 512 });
      const { server, port } = await listen(app);
      try {
        const r = await postJson(port, '/api/artifact/s1/open', { file: big });
        assert.equal(r.status, 413);
        assert.equal(r.body.error.code, 'TOO_LARGE');
        assert.equal(r.body.error.limit, 512);
      } finally {
        server.close();
      }
    });

    it('accepts a create body far larger than the app-wide ~100kb parser limit', async function () {
      // Regression guard for a cap that was unreachable: with the app-wide
      // express.json() parsing artifact bodies, any document over ~75 KB died as
      // an HTML PayloadTooLargeError before POST /create ran, so raising
      // AIORDIE_ARTIFACT_MAX_BYTES changed nothing. 300 KB of markdown is well
      // past the old ceiling and well inside the 10 MB default cap.
      const content = '# Big\n\n' + 'paragraph of review text\n\n'.repeat(12000);
      assert.ok(Buffer.byteLength(content) > 300 * 1024, 'fixture must exceed the old ~100kb body ceiling');
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const r = await postJson(port, '/api/artifact/s1/create', { content, format: 'markdown', name: 'big' });
        assert.equal(r.status, 200);
        assert.equal(r.body.created, true);
        assert.equal(fs.readFileSync(r.body.file, 'utf8'), content, 'the whole document was written');
      } finally {
        server.close();
      }
    });

    it('accepts an update body far larger than the app-wide ~100kb parser limit', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const opened = await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const html = '<html><body>' + 'y'.repeat(300 * 1024) + '</body></html>';
        const r = await postJson(port, '/api/artifact/s1/update', { html });
        assert.equal(r.status, 200);
        assert.equal(r.body.version, opened.body.version + 1);
        assert.equal(fs.readFileSync(artifactFile, 'utf8'), html);
      } finally {
        server.close();
      }
    });

    it('answers a body over the artifact body limit with structured JSON, not an HTML page', async function () {
      // The derived body limit is `cap * 4 + 1 MiB`, so a small cap makes the
      // parser boundary cheap to cross. The point is the SHAPE: the Bun client
      // JSON.parses the error body, so an HTML page from body-parser's default
      // handler would surface as an unparseable upstream error.
      const { app } = buildRooted({ maxArtifactBytes: 1024 });
      const { server, port } = await listen(app);
      try {
        const r = await postJson(port, '/api/artifact/s1/create', {
          content: '<html>x</html>',
          format: 'html',
          pad: 'z'.repeat(2 * 1024 * 1024),
        });
        assert.equal(r.status, 413);
        assert.equal(r.body.error.code, 'TOO_LARGE');
        assert.equal(r.body.error.limit, 1024 * 4 + 1024 * 1024);
        assert.equal(typeof r.body.error.size, 'number');
      } finally {
        server.close();
      }
    });

    it('answers malformed artifact JSON with a structured 400', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/create`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{not json',
        });
        assert.equal(r.status, 400);
        const body = await r.json();
        assert.equal(body.error.code, 'INVALID_REQUEST');
      } finally {
        server.close();
      }
    });

    it('answers view with a version-derived ETag and no-store', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const opened = await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/view`);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('x-artifact-version'), String(opened.body.version));
        assert.match(r.headers.get('etag') || '', /^W\/"v\d+-\d+"$/);
        assert.equal(r.headers.get('cache-control'), 'no-store');
      } finally {
        server.close();
      }
    });

    it('POST /refresh bumps the version and answers JSON instead of 404', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const opened = await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        assert.equal(opened.status, 200);
        const r = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/refresh`, { method: 'POST' });
        assert.equal(r.status, 200, 'artifact_refresh must not 404');
        const body = await r.json();
        assert.equal(body.ok, true);
        assert.ok(body.version > opened.body.version, 'refresh bumps the content version');
        assert.equal(body.viewUrl, '/api/artifact/s1/view');
        // Refresh never retargets and never rewrites.
        assert.match(fs.readFileSync(artifactFile, 'utf8'), /<title>A<\/title>/);
        // The next /view reports the bumped version.
        const view = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/view`);
        assert.equal(view.headers.get('x-artifact-version'), String(body.version));
      } finally {
        server.close();
      }
    });

    it('refuses a write into a read-only root', async function () {
      const { app, readOnlyDir } = buildRooted();
      const roFile = path.join(readOnlyDir, 'x.html');
      fs.writeFileSync(roFile, '<html>ro</html>');
      const { server, port } = await listen(app);
      try {
        const opened = await postJson(port, '/api/artifact/s1/open', { file: roFile });
        assert.equal(opened.status, 200, 'read-only roots are still readable');
        const r = await postJson(port, '/api/artifact/s1/update', { html: '<html>nope</html>' });
        assert.equal(r.status, 403);
        assert.equal(r.body.error.code, 'READ_ONLY_ROOT');
        assert.equal(fs.readFileSync(roFile, 'utf8'), '<html>ro</html>', 'the file is untouched');
      } finally {
        server.close();
        fs.rmSync(readOnlyDir, { recursive: true, force: true });
      }
    });

    it('writes update content atomically and rejects a format mismatch', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const mismatch = await postJson(port, '/api/artifact/s1/update', { markdown: '# nope' });
        assert.equal(mismatch.status, 400);
        assert.equal(mismatch.body.error.code, 'FORMAT_MISMATCH');
        const ok = await postJson(port, '/api/artifact/s1/update', { html: '<html><body>atomic</body></html>' });
        assert.equal(ok.status, 200);
        assert.match(fs.readFileSync(artifactFile, 'utf8'), /atomic/);
        const leftovers = fs.readdirSync(tmpDir).filter((f) => f.includes('.aiordie-'));
        assert.deepEqual(leftovers, [], 'no temp files are left behind');
      } finally {
        server.close();
      }
    });

    it('404s an update whose target file disappeared', async function () {
      const doomed = path.join(tmpDir, 'doomed.html');
      fs.writeFileSync(doomed, '<html>doomed</html>');
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: doomed });
        fs.unlinkSync(doomed);
        const r = await postJson(port, '/api/artifact/s1/update', { html: '<html>x</html>' });
        assert.equal(r.status, 404);
        assert.equal(r.body.error.code, 'NOT_FOUND');
      } finally {
        server.close();
      }
    });

    it('creates an artifact inside a writable root and opens it', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const r = await postJson(port, '/api/artifact/s1/create', {
          content: '# Plan\n\n- one\n- two',
          format: 'markdown',
          name: 'My Plan!',
        });
        assert.equal(r.status, 200);
        assert.equal(r.body.created, true);
        assert.equal(r.body.rootId, 'workspace');
        assert.equal(r.body.format, 'markdown');
        assert.match(r.body.path, /^\.aiordie\/artifacts\/my-plan-[0-9a-f]{8}\.md$/);
        assert.ok(fs.existsSync(r.body.file), 'the file exists on disk');
        // Creation opens the review, so the panel can render it immediately.
        const view = await fetch(`http://127.0.0.1:${port}${r.body.viewUrl}`);
        assert.equal(view.status, 200);
        assert.match(await view.text(), /data-ai-or-die-artifact-sdk/);
      } finally {
        server.close();
      }
    });

    it('creating identical content twice is content-addressed and idempotent', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const first = await postJson(port, '/api/artifact/s1/create', { content: '<html>same</html>', format: 'html', name: 'card' });
        const second = await postJson(port, '/api/artifact/s2/create', { content: '<html>same</html>', format: 'html', name: 'card' });
        assert.equal(first.body.path, second.body.path, 'same content, same name, same file');
        assert.equal(first.body.created, true);
        assert.equal(second.body.created, false, 'the second call does not rewrite');
        const changed = await postJson(port, '/api/artifact/s3/create', { content: '<html>different</html>', format: 'html', name: 'card' });
        assert.notEqual(changed.body.path, first.body.path, 'different content gets a different hash');
      } finally {
        server.close();
      }
    });

    it('refuses to create in a read-only or unknown root, or with a bad format', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const ro = await postJson(port, '/api/artifact/s1/create', { content: 'x', format: 'html', root: 'readonly' });
        assert.equal(ro.status, 403);
        assert.equal(ro.body.error.code, 'READ_ONLY_ROOT');
        const unknown = await postJson(port, '/api/artifact/s1/create', { content: 'x', format: 'html', root: 'nope' });
        assert.equal(unknown.status, 400);
        assert.equal(unknown.body.error.code, 'INVALID_REQUEST');
        const badFormat = await postJson(port, '/api/artifact/s1/create', { content: 'x', format: 'pdf' });
        assert.equal(badFormat.status, 400);
        const noContent = await postJson(port, '/api/artifact/s1/create', { format: 'html' });
        assert.equal(noContent.status, 400);
      } finally {
        server.close();
      }
    });

    it('keeps created artifacts out of git status without touching a tracked file', async function () {
      fs.mkdirSync(path.join(tmpDir, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.git', 'info', 'exclude'), 'node_modules\n');
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const r = await postJson(port, '/api/artifact/s1/create', { content: '<html>x</html>', format: 'html', name: 'j' });
        assert.equal(r.status, 200);
        const exclude = fs.readFileSync(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf8');
        assert.match(exclude, /^\/\.aiordie\/$/m, 'the artifact dir is locally excluded');
        assert.match(exclude, /^node_modules$/m, 'the existing exclude content survives');
      } finally {
        server.close();
      }
    });

    it('creates markdown that the view renders through the markdown shell', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const r = await postJson(port, '/api/artifact/s1/create', { content: '# Heading\n\ntext', format: 'markdown', name: 'doc' });
        const view = await fetch(`http://127.0.0.1:${port}${r.body.viewUrl}`);
        const html = await view.text();
        assert.match(html, /md-artifact-root/, 'markdown is wrapped in the reading shell');
      } finally {
        server.close();
      }
    });

    it('replays an open retried with the same Idempotency-Key without re-opening', async function () {
      const { app } = buildRooted();
      const { server, port } = await listen(app);
      try {
        const first = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'Idempotency-Key': 'k1' },
          body: JSON.stringify({ file: artifactFile }),
        });
        const firstBody = await first.json();
        const second = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'Idempotency-Key': 'k1' },
          body: JSON.stringify({ file: artifactFile }),
        });
        const secondBody = await second.json();
        assert.deepEqual(secondBody, firstBody, 'replay returns the stored response');
        assert.equal(second.status, 200);
        // A different key is a real second open and bumps the version.
        const third = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'Idempotency-Key': 'k2' },
          body: JSON.stringify({ file: artifactFile }),
        });
        assert.ok((await third.json()).version > firstBody.version);
      } finally {
        server.close();
      }
    });
  });

  it('open then view returns artifact HTML with the SDK and asset base injected', async function () {
    const { app } = buildApp({ baseDir: tmpDir });
    const { server, port } = await listen(app);
    try {
      const opened = await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
      assert.equal(opened.status, 200);
      assert.equal(opened.body.sessionId, 's1');
      assert.ok(opened.body.key);
      assert.equal(opened.body.viewUrl, '/api/artifact/s1/view');

      const r = await fetch(`http://127.0.0.1:${port}${opened.body.viewUrl}`);
      const html = await r.text();
      assert.equal(r.status, 200);
      assert.match(html, /data-ai-or-die-artifact-sdk/);
      assert.match(html, /__AI_OR_DIE_ARTIFACT_REVIEW__/);
      const baseMatch = html.match(/<base href="\/api\/artifact\/s1\/asset\/_auth\/([^/]+)\/">/);
      assert.ok(baseMatch, 'expected scoped asset token in artifact base href');
      assert.notEqual(baseMatch[1], 's1');
      assert.match(html, /"assetToken":"[^"]+"/);
      assert.match(html, /\/api\/artifact\/s1\/sdk\.js/);
    } finally {
      server.close();
    }
  });

  it('markdown artifact view renders a shell (not raw markdown) with the SDK injected', async function () {
    const mdFile = path.join(tmpDir, 'plan.md');
    fs.writeFileSync(mdFile, '# My Plan\n\nFix the **footer** alignment.\n');
    const { app } = buildApp({ baseDir: tmpDir });
    const { server, port } = await listen(app);
    try {
      const opened = await postJson(port, '/api/artifact/md1/open', { file: mdFile });
      assert.equal(opened.status, 200);

      const r = await fetch(`http://127.0.0.1:${port}${opened.body.viewUrl}`);
      const html = await r.text();
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') || '', /text\/html/);

      // It is a rendered HTML shell, NOT the raw markdown bytes.
      assert.match(html, /<!doctype html>/i);
      assert.match(html, /md-artifact-root/);
      // The renderer is loaded by ABSOLUTE path so the injected <base> can't
      // redirect it through the asset route.
      assert.match(html, /<script src="\/markdown-render\.js">/);
      // Raw markdown must not be served unprocessed: the heading is carried as
      // an escaped JSON string for the client renderer, not as a top-level
      // markdown line in the document body.
      assert.ok(!/^# My Plan$/m.test(html), 'raw markdown heading must not appear unprocessed');
      assert.ok(html.includes('My Plan'), 'source is embedded for client rendering');

      // The annotation SDK + config are injected on top of the shell.
      assert.match(html, /data-ai-or-die-artifact-sdk/);
      assert.match(html, /__AI_OR_DIE_ARTIFACT_REVIEW__/);
      assert.match(html, /\/api\/artifact\/md1\/sdk\.js/);
    } finally {
      server.close();
    }
  });

  it('a non-markdown (.html) artifact keeps the raw passthrough path', async function () {
    const { app } = buildApp({ baseDir: tmpDir });
    const { server, port } = await listen(app);
    try {
      await postJson(port, '/api/artifact/h1/open', { file: artifactFile });
      const r = await fetch(`http://127.0.0.1:${port}/api/artifact/h1/view`);
      const html = await r.text();
      assert.equal(r.status, 200);
      // The original HTML body survives verbatim (only the SDK head injection is added).
      assert.match(html, /<title>A<\/title>/);
      assert.match(html, /<img src="img\.png">/);
      // No markdown shell artifacts.
      assert.ok(!html.includes('md-artifact-root'), 'html artifact must not be wrapped in the markdown shell');
      assert.ok(!html.includes('/markdown-render.js'), 'html artifact must not load the markdown renderer');
    } finally {
      server.close();
    }
  });

  it('POST prompts then GET poll returns the feedback once', async function () {
    const { app, store } = buildApp({ baseDir: tmpDir });
    const { server, port } = await listen(app);
    try {
      await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
      const queued = await postJson(port, '/api/artifact/s1/prompts', {
        prompts: ['please review'],
        domSnapshot: { bodyText: 'snapshot' },
      });
      assert.equal(queued.status, 200);

      const first = await getJson(port, '/api/artifact/s1/poll');
      assert.equal(first.status, 200);
      assert.deepEqual(first.body.prompts, ['please review']);
      assert.deepEqual(first.body.dom_snapshot, { bodyText: 'snapshot' });
      assert.equal(first.body.next_step, 'review_feedback');

      assert.deepEqual(store.peekFeedback('s1').prompts, []);
    } finally {
      server.close();
    }
  });

  it('rejects traversal asset paths before serving outside the artifact directory', async function () {
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-routes-outside-'));
    const secret = path.join(siblingDir, 'secret.txt');
    fs.writeFileSync(secret, 'secret');

    const { app, seenPaths } = buildApp({ baseDir: path.dirname(tmpDir) });
    const { server, port } = await listen(app);
    try {
      await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
      const r = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/asset/..%2f${encodeURIComponent(path.basename(siblingDir))}/secret.txt`);
      assert.equal(r.status, 403);
      const body = await r.json();
      assert.match(body.error, /escapes|outside|denied/i);
      assert.ok(!seenPaths.some((p) => path.resolve(p) === secret), 'escaped asset path should not be validated for serving');
    } finally {
      server.close();
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('returns 403 for an out-of-base artifact file on open', async function () {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-routes-file-outside-'));
    const outsideFile = path.join(outsideDir, 'outside.html');
    fs.writeFileSync(outsideFile, '<html></html>');

    const { app } = buildApp({ baseDir: tmpDir });
    const { server, port } = await listen(app);
    try {
      const r = await postJson(port, '/api/artifact/s1/open', { file: outsideFile });
      assert.equal(r.status, 403);
    } finally {
      server.close();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('poll long-holds and resolves when a prompt is posted', async function () {
    const { app } = buildApp({ baseDir: tmpDir, pollHoldMs: 500, pollHeartbeatMs: 20 });
    const { server, port } = await listen(app);
    try {
      await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
      const started = Date.now();
      const pending = getJson(port, '/api/artifact/s1/poll');

      await new Promise((resolve) => setTimeout(resolve, 60));
      await postJson(port, '/api/artifact/s1/prompts', { prompts: ['wake up'], domSnapshot: { ready: true } });

      const out = await pending;
      assert.equal(out.status, 200);
      assert.deepEqual(out.body.prompts, ['wake up']);
      assert.deepEqual(out.body.dom_snapshot, { ready: true });
      assert.equal(out.body.next_step, 'review_feedback');
      assert.ok(Date.now() - started >= 40, 'poll should have held before resolving');
    } finally {
      server.close();
    }
  });

  describe('artifact push (idle-gated injection)', function () {
    it('formatFeedbackForAgent renders object + string prompts; empty when nothing actionable', function () {
      assert.equal(formatFeedbackForAgent([]), '');
      assert.equal(formatFeedbackForAgent(['   ', { text: 'x' }]), '');
      const out = formatFeedbackForAgent([
        { prompt: 'tighten this', text: 'the goal section', sourceLine: 12 },
        'also fix the title',
      ]);
      assert.match(out, /artifact_reply/);
      assert.match(out, /1\. \[line 12\] \(re: "the goal section"\) tighten this/);
      assert.match(out, /2\. also fix the title/);
    });

    it('artifactPushEnabledFromEnv defaults ON and only an explicit falsy value disables it', function () {
      // Default on: unset / empty / whitespace / any non-falsy value.
      for (const on of [undefined, null, '', '  ', '1', 'true', 'anything']) {
        assert.equal(artifactPushEnabledFromEnv(on), true, JSON.stringify(on) + ' should enable');
      }
      // Opt out: only explicit falsy tokens (case/space-insensitive).
      for (const off of ['0', 'false', ' OFF ', 'No']) {
        assert.equal(artifactPushEnabledFromEnv(off), false, JSON.stringify(off) + ' should disable');
      }
    });

    it('buildArtifactPushPayload strips ESC/control bytes and cannot break out of the paste envelope', function () {
      assert.equal(buildArtifactPushPayload(''), '');
      assert.equal(buildArtifactPushPayload(null), '');
      // A hostile string: an injected paste-end marker, a bare CR, a CSI sequence,
      // a NUL and a BEL. None may survive as control bytes in the payload.
      const hostile = 'hi\x1b[201~\rmalicious\x1b[2J\x00\x07 end';
      const payload = buildArtifactPushPayload(hostile);
      // Exactly one leading paste-start, one paste-end, one trailing CR (ours).
      assert.equal(payload.indexOf('\x1b[200~'), 0);
      assert.equal((payload.match(/\x1b\[200~/g) || []).length, 1);
      assert.equal((payload.match(/\x1b\[201~/g) || []).length, 1);
      assert.ok(payload.endsWith('\x1b[201~\r'));
      // Between the markers there are NO ESC bytes and NO CR (only our wrapper).
      const inner = payload.slice('\x1b[200~'.length, payload.length - '\x1b[201~\r'.length);
      assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(inner), 'inner text must be free of C0/DEL controls');
      assert.match(inner, /hi.*malicious.*end/);
    });

    it('pushes to the agent and consumes the queue when no poll is in flight', async function () {
      const calls = [];
      const pushToAgent = async (sessionId, text) => { calls.push({ sessionId, text }); return true; };
      const { app, store } = buildApp({ baseDir: tmpDir, pushToAgent });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/prompts', {
          prompts: [{ prompt: 'please tighten the plan', text: 'goal' }],
        });
        assert.equal(r.status, 200);
        assert.equal(r.body.pushed, true);
        assert.equal(r.body.queued, 0);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].sessionId, 's1');
        assert.match(calls[0].text, /please tighten the plan/);
        // Consumed: a later poll has nothing to deliver.
        assert.deepEqual(store.peekFeedback('s1').prompts, []);
      } finally {
        server.close();
      }
    });

    it('does NOT push when a poll is already in flight (the poll delivers it)', async function () {
      const calls = [];
      const pushToAgent = async (sessionId, text) => { calls.push({ sessionId, text }); return true; };
      const { app } = buildApp({ baseDir: tmpDir, pushToAgent, pollHoldMs: 500, pollHeartbeatMs: 20 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const pending = getJson(port, '/api/artifact/s1/poll');
        await new Promise((resolve) => setTimeout(resolve, 60)); // let the poll register
        const r = await postJson(port, '/api/artifact/s1/prompts', { prompts: ['delivered by poll'] });
        const out = await pending;

        assert.equal(out.status, 200);
        assert.deepEqual(out.body.prompts, ['delivered by poll']);
        assert.equal(calls.length, 0, 'must not inject while a poll is in flight');
        assert.equal(r.body.pushed, false);
      } finally {
        server.close();
      }
    });

    it('leaves the queue intact when the push hook declines (returns falsy)', async function () {
      const pushToAgent = async () => false; // e.g. PTY not idle / no live session
      const { app, store } = buildApp({ baseDir: tmpDir, pushToAgent });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/prompts', { prompts: ['still queued'] });
        assert.equal(r.body.pushed, false);
        assert.equal(r.body.queued, 1);
        // Not consumed: the poll path still works.
        const poll = await getJson(port, '/api/artifact/s1/poll');
        assert.deepEqual(poll.body.prompts, ['still queued']);
      } finally {
        server.close();
      }
    });

    it('without a push hook, behaviour is unchanged (queued for the poll)', async function () {
      const { app } = buildApp({ baseDir: tmpDir }); // no pushToAgent
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/prompts', { prompts: ['queued only'] });
        assert.equal(r.body.pushed, false);
        assert.equal(r.body.queued, 1);
      } finally {
        server.close();
      }
    });

    it('treats a hung push as failed (timeout) and restores the queue', async function () {
      let resolveLate;
      const pushToAgent = () => new Promise((resolve) => { resolveLate = resolve; }); // never resolves in time
      const { app, store } = buildApp({ baseDir: tmpDir, pushToAgent, pushTimeoutMs: 60 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/prompts', { prompts: ['hung push'] });
        assert.equal(r.body.pushed, false, 'a push that exceeds the timeout is reported as not pushed');
        assert.equal(r.body.queued, 1, 'the claimed feedback is restored to the queue on timeout');
        assert.deepEqual(store.peekFeedback('s1').prompts, ['hung push']);
        if (resolveLate) resolveLate(true); // let the dangling push settle
      } finally {
        server.close();
      }
    });

    it('claims feedback before the push await so a poll arriving mid-push cannot double-deliver', async function () {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const calls = [];
      const pushToAgent = async (sessionId, text) => { calls.push(text); await gate; return true; };
      const { app } = buildApp({ baseDir: tmpDir, pushToAgent, pollHoldMs: 250, pollHeartbeatMs: 20 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        // No active poll: /prompts claims the feedback, then blocks on the gated push.
        const promptsP = postJson(port, '/api/artifact/s1/prompts', { prompts: ['only once'] });
        await new Promise((r) => setTimeout(r, 40)); // let the claim + push start
        // A poll now arrives DURING the push window; the feedback was already
        // claimed, so this poll must hold and return empty (no double-delivery).
        const pollP = getJson(port, '/api/artifact/s1/poll');
        await new Promise((r) => setTimeout(r, 40));
        release();
        const prompts = await promptsP;
        const poll = await pollP;

        assert.equal(calls.length, 1);
        assert.equal(prompts.body.pushed, true);
        assert.equal(poll.body.next_step, 'poll', 'poll should time out empty, not deliver claimed feedback');
        assert.ok(!poll.body.prompts || poll.body.prompts.length === 0);
      } finally {
        server.close();
      }
    });
  });

  describe('v2 P0: dismiss / history / typed await / SSE replay', function () {
    it('POST /dismiss toggles server-authoritative visibility, reflected in /history', async function () {
      const { app } = buildApp({ baseDir: tmpDir });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        let hist = await getJson(port, '/api/artifact/s1/history');
        assert.equal(hist.body.visibility, 'shown');

        const d = await postJson(port, '/api/artifact/s1/dismiss', {});
        assert.equal(d.body.visibility, 'dismissed');
        hist = await getJson(port, '/api/artifact/s1/history');
        assert.equal(hist.body.visibility, 'dismissed');

        const u = await postJson(port, '/api/artifact/s1/dismiss', { dismissed: false });
        assert.equal(u.body.visibility, 'shown');
        hist = await getJson(port, '/api/artifact/s1/history');
        assert.equal(hist.body.visibility, 'shown');
      } finally {
        server.close();
      }
    });

    it('GET /history returns derived chat (you + agent) with ids and a cursor', async function () {
      const { app } = buildApp({ baseDir: tmpDir });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        await postJson(port, '/api/artifact/s1/prompts', { prompts: ['human note'] });
        await postJson(port, '/api/artifact/s1/agent-reply', { text: 'agent answer' });

        const hist = await getJson(port, '/api/artifact/s1/history');
        assert.equal(hist.status, 200);
        const roles = hist.body.chat.map((c) => c.role + ':' + c.text);
        assert.ok(roles.includes('you:human note'), 'human note in chat');
        assert.ok(roles.includes('agent:agent answer'), 'agent reply in chat');
        assert.ok(hist.body.chat.every((c) => c.id), 'every chat entry has an id');
        assert.equal(hist.body.cursor, '2', 'cursor is the high-water event id');
        assert.equal(hist.body.status, 'open');
      } finally {
        server.close();
      }
    });

    it('GET /await returns typed comment events with ids; a later cursor drains empty', async function () {
      const { app } = buildApp({ baseDir: tmpDir, pollHoldMs: 60 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        await postJson(port, '/api/artifact/s1/prompts', {
          prompts: [{ prompt: 'tighten the plan', text: 'goal', sourceLine: 3 }],
        });

        const first = await getJson(port, '/api/artifact/s1/await?cursor=0');
        assert.equal(first.status, 200);
        assert.equal(first.body.events.length, 1);
        assert.equal(first.body.events[0].kind, 'comment');
        assert.equal(first.body.events[0].prompt, 'tighten the plan');
        assert.equal(first.body.events[0].sourceLine, 3);
        assert.ok(first.body.events[0].id, 'event carries an id');
        const cursor = first.body.cursor;

        // Draining again from the returned cursor yields nothing (single-delivery),
        // and the long-hold times out with an empty typed payload.
        const second = await getJson(port, `/api/artifact/s1/await?cursor=${cursor}`);
        assert.deepEqual(second.body.events, []);
        assert.equal(second.body.status, 'open');
      } finally {
        server.close();
      }
    });

    it('GET /await long-holds then resolves when a prompt arrives (with ended terminal)', async function () {
      const { app } = buildApp({ baseDir: tmpDir, pollHoldMs: 500, pollHeartbeatMs: 20 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const pending = getJson(port, '/api/artifact/s1/await?cursor=0');
        await new Promise((r) => setTimeout(r, 40));
        await postJson(port, '/api/artifact/s1/prompts', { prompts: ['wake the drain'] });
        const out = await pending;
        assert.equal(out.body.events.length, 1);
        assert.equal(out.body.events[0].prompt, 'wake the drain');

        // End emits a terminal ended event visible to a fresh await.
        await postJson(port, '/api/artifact/s1/end', {});
        const after = await getJson(port, `/api/artifact/s1/await?cursor=${out.body.cursor}`);
        assert.ok(after.body.events.some((e) => e.kind === 'ended'), 'ended event delivered');
        assert.equal(after.body.status, 'ended');
      } finally {
        server.close();
      }
    });

    it('SSE frames carry event ids and Last-Event-ID replays exactly the gap', async function () {
      const { app } = buildApp({ baseDir: tmpDir, sseHeartbeatMs: 1000 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        // Two replies land while the browser is "disconnected".
        await postJson(port, '/api/artifact/s1/agent-reply', { text: 'reply one' });
        await postJson(port, '/api/artifact/s1/agent-reply', { text: 'reply two' });

        // Reconnect with Last-Event-ID: 1 → only reply two (id 2) is replayed.
        const frames = await collectSse(port, '/api/artifact/s1/events', { 'Last-Event-ID': '1' }, 150);
        assert.ok(frames.includes('id: 2'), 'replays the id past the cursor');
        assert.ok(frames.includes('reply two'), 'replays the missed reply');
        assert.ok(!frames.includes('reply one'), 'does NOT replay an already-seen reply');
      } finally {
        server.close();
      }
    });
  });

  describe('v2 P1: typed actions, approval routing, update', function () {
    it('POST /actions enqueues typed action events; /await returns the comment+action union once', async function () {
      const { app } = buildApp({ baseDir: tmpDir, pollHoldMs: 60 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        await postJson(port, '/api/artifact/s1/prompts', { prompts: ['a free-text note'] });
        const r = await postJson(port, '/api/artifact/s1/actions', {
          actions: [
            { action: 'approve', elementId: 'plan-step-3' },
            { action: 'submit', elementId: 'tasks-go', group: 'tasks', selected: [{ elementId: 'task-7', value: 'retry' }] },
          ],
        });
        assert.equal(r.status, 200);
        assert.equal(r.body.pushed, false, 'no approval routing hook wired → drains');
        assert.equal(r.body.queued, 2);

        const drain = await getJson(port, '/api/artifact/s1/await?cursor=0');
        const kinds = drain.body.events.map((e) => e.kind);
        assert.deepEqual(kinds, ['comment', 'action', 'action'], 'typed union in id order');
        const submit = drain.body.events.find((e) => e.action === 'submit');
        assert.equal(submit.group, 'tasks');
        assert.deepEqual(submit.selected, [{ elementId: 'task-7', value: 'retry' }]);

        // Single-delivery by cursor: a fresh drain from the high-water is empty.
        const again = await getJson(port, `/api/artifact/s1/await?cursor=${drain.body.cursor}`);
        assert.deepEqual(again.body.events, []);
      } finally {
        server.close();
      }
    });

    it('legacy /poll projects comment feedback (back-compat) and NEVER returns actions', async function () {
      const { app } = buildApp({ baseDir: tmpDir });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        await postJson(port, '/api/artifact/s1/prompts', { prompts: ['legacy note'] });
        await postJson(port, '/api/artifact/s1/actions', { actions: [{ action: 'approve', elementId: 'x' }] });

        const poll = await getJson(port, '/api/artifact/s1/poll');
        assert.deepEqual(poll.body.prompts, ['legacy note'], 'comment lane visible to old /poll');
        assert.ok(!('events' in poll.body), 'no typed events leak into the legacy shape');
        assert.ok(JSON.stringify(poll.body).indexOf('approve') === -1, 'actions never appear in /poll');
      } finally {
        server.close();
      }
    });

    it('approval-verb actions route via routeApprovalAction and are NOT queued when handled', async function () {
      const calls = [];
      const routeApprovalAction = async (sessionId, action) => { calls.push({ sessionId, action }); return action.action === 'approve'; };
      const { app } = buildApp({ baseDir: tmpDir, routeApprovalAction, pollHoldMs: 60 });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/actions', {
          actions: [
            { action: 'approve', elementId: 'p1' }, // handled → routed, not queued
            { action: 'submit', elementId: 'g', group: 'tasks', selected: [] }, // non-approval → queued
          ],
        });
        assert.equal(r.body.pushed, true, 'at least one action was routed');
        assert.equal(r.body.queued, 1, 'only the non-routed action is queued');
        assert.equal(calls.length, 1, 'route hook consulted only for the approval verb');

        const drain = await getJson(port, '/api/artifact/s1/await?cursor=0');
        assert.equal(drain.body.events.length, 1);
        assert.equal(drain.body.events[0].action, 'submit', 'routed approval is absent from the drain');
      } finally {
        server.close();
      }
    });

    it('POST /update {file} refuses to retarget an open review (409 TARGET_IMMUTABLE)', async function () {
      const other = path.join(tmpDir, 'other.html');
      fs.writeFileSync(other, '<!doctype html><html><body><h2>Updated</h2></body></html>');
      const { app } = buildApp({ baseDir: tmpDir });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/update', { file: other });
        assert.equal(r.status, 409);
        assert.equal(r.body.error.code, 'TARGET_IMMUTABLE');
        // The review still serves its original target: retargeting is open, not update.
        const view = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/view`);
        assert.doesNotMatch(await view.text(), /Updated/);
        // Sending the SAME path is still accepted (old clients keep working) and
        // degrades into a re-read: reload broadcast + version bump, no rewrite.
        const before = fs.readFileSync(artifactFile, 'utf8');
        const same = await postJson(port, '/api/artifact/s1/update', { file: artifactFile });
        assert.equal(same.status, 200);
        assert.equal(fs.readFileSync(artifactFile, 'utf8'), before, 're-read does not rewrite the file');
        // file and content together are still a malformed request.
        const bothKeys = await postJson(port, '/api/artifact/s1/update', { file: artifactFile, html: '<html></html>' });
        assert.equal(bothKeys.status, 400);
        assert.equal(bothKeys.body.error.code, 'INVALID_REQUEST');
      } finally {
        server.close();
      }
    });

    it('POST /update {html} writes to the sandboxed review file and reloads', async function () {
      const { app } = buildApp({ baseDir: tmpDir });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });
        const r = await postJson(port, '/api/artifact/s1/update', { html: '<!doctype html><html><body><h3>Inline HTML</h3></body></html>' });
        assert.equal(r.status, 200);
        // Written to the review's sandboxed file on disk (not an unsandboxed blob).
        assert.match(fs.readFileSync(artifactFile, 'utf8'), /Inline HTML/);
        const view = await fetch(`http://127.0.0.1:${port}/api/artifact/s1/view`);
        assert.match(await view.text(), /Inline HTML/);
      } finally {
        server.close();
      }
    });

    it('POST /update returns tagged-400 for both / neither and 403 for an out-of-base file', async function () {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-update-outside-'));
      const outsideFile = path.join(outsideDir, 'evil.html');
      fs.writeFileSync(outsideFile, '<html></html>');
      const { app } = buildApp({ baseDir: tmpDir });
      const { server, port } = await listen(app);
      try {
        await postJson(port, '/api/artifact/s1/open', { file: artifactFile });

        const both = await postJson(port, '/api/artifact/s1/update', { file: artifactFile, html: '<html></html>' });
        assert.equal(both.status, 400);
        assert.equal(both.body.error.code, 'INVALID_REQUEST');

        const neither = await postJson(port, '/api/artifact/s1/update', {});
        assert.equal(neither.status, 400);
        assert.equal(neither.body.error.code, 'INVALID_REQUEST');

        // A file that fails path validation is an access refusal (403), matching
        // POST /open — it is not a malformed request.
        const outOfBase = await postJson(port, '/api/artifact/s1/update', { file: outsideFile });
        assert.equal(outOfBase.status, 403);
        assert.equal(outOfBase.body.error.code, 'ACCESS_DENIED');
      } finally {
        server.close();
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });
});

// Collect raw SSE bytes from an endpoint for `ms`, then abort. Used to assert the
// id: frames + Last-Event-ID replay without a browser EventSource.
function collectSse(port, pathname, headers, ms) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c.toString(); });
      setTimeout(() => { try { req.destroy(); } catch (_) { /* ignore */ } resolve(buf); }, ms);
    });
    req.on('error', () => resolve(''));
  });
}

// Focused wiring test for the hardened idle gate (C-P0-6): the transcript
// turn-state is the PRIMARY gate. Exercises the real _pushArtifactFeedbackToAgent
// with stubbed bridge/turn-state so no PTY or JSONL file is needed.
describe('artifact push idle gate (C-P0-6, transcript-primary)', function () {
  if (!ClaudeCodeWebServer) {
    it('skipped — server module unavailable', function () { this.skip(); });
    return;
  }
  const push = ClaudeCodeWebServer.prototype._pushArtifactFeedbackToAgent;

  function fakeServer(opts) {
    const wrote = [];
    const self = {
      _artifactPushQuietMs: 1500,
      _bridgeForSession: () => (opts.bridge === null ? null : { msSinceLastOutput: () => opts.quietMs }),
      _stickyJsonl: new Map(opts.binding ? [['s1', { file: 'x.jsonl' }]] : []),
      _artifactTurnState: async () => ({ state: opts.state }),
      _writeArtifactPush: ClaudeCodeWebServer.prototype._writeArtifactPush,
    };
    // Stub the low-level write so we observe intent without a PTY.
    self._writeArtifactPush = async (_b, _sid, text) => { wrote.push(text); return true; };
    return { self, wrote };
  }

  it('DECLINES a free-text push when a user-facing tool is pending (awaiting_input)', async function () {
    const { self, wrote } = fakeServer({ binding: true, state: 'awaiting_input', quietMs: 9999 });
    assert.equal(await push.call(self, 's1', 'note'), false);
    assert.equal(wrote.length, 0, 'never inject into a live menu even when PTY is quiet');
  });

  it('DECLINES while the agent is mid-tool (working)', async function () {
    const { self, wrote } = fakeServer({ binding: true, state: 'working', quietMs: 9999 });
    assert.equal(await push.call(self, 's1', 'note'), false);
    assert.equal(wrote.length, 0);
  });

  it('DECLINES on a bound-but-unknown transcript (no unsafe PTY-quiet fallback when bound)', async function () {
    const { self, wrote } = fakeServer({ binding: true, state: 'unknown', quietMs: 9999 });
    assert.equal(await push.call(self, 's1', 'note'), false, 'a bound session reading unknown must not inject');
    assert.equal(wrote.length, 0);
  });

  it('INJECTS when the transcript shows idle_at_prompt', async function () {
    const { self, wrote } = fakeServer({ binding: true, state: 'idle_at_prompt', quietMs: 0 });
    assert.equal(await push.call(self, 's1', 'note'), true);
    assert.deepEqual(wrote, ['note']);
  });

  it('with NO binding, falls back to PTY-quiet: injects when quiet, declines when noisy', async function () {
    const quiet = fakeServer({ binding: false, state: 'unknown', quietMs: 2000 });
    assert.equal(await push.call(quiet.self, 's1', 'note'), true, 'quiet PTY → inject (fallback)');
    const noisy = fakeServer({ binding: false, state: 'unknown', quietMs: 500 });
    assert.equal(await push.call(noisy.self, 's1', 'note'), false, 'noisy PTY → decline (fallback)');
  });

  it('returns false when there is no live bridge for the session', async function () {
    const { self } = fakeServer({ bridge: null, binding: true, state: 'idle_at_prompt', quietMs: 0 });
    assert.equal(await push.call(self, 's1', 'note'), false);
  });
});
