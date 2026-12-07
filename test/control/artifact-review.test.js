'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ArtifactReviewStore } = require('../../src/artifact-review');

describe('ArtifactReviewStore', function () {
  let tmpDir;
  let file;

  beforeEach(function () {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-review-store-'));
    file = path.join(tmpDir, 'artifact.html');
    fs.writeFileSync(file, '<html></html>');
  });

  afterEach(function () {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('open creates a review keyed by session id with a realpath-derived asset key', function () {
    const store = new ArtifactReviewStore();
    const review = store.open('s1', file);
    const expectedKey = crypto
      .createHash('sha256')
      .update(fs.realpathSync(file))
      .digest('hex')
      .slice(0, 16);

    assert.equal(review.aiSessionId, 's1');
    assert.equal(review.file, fs.realpathSync(file));
    assert.equal(review.key, expectedKey);
    assert.equal(review.status, 'open');
    assert.deepEqual(review.queuedPrompts, []);
    assert.deepEqual(review.layoutWarnings, []);
    assert.deepEqual(store.get('s1'), review);
  });

  it('queuePrompts and takeFeedback are destructive for prompts and warnings', function () {
    const store = new ArtifactReviewStore();
    store.open('s1', file);
    store.queuePrompts('s1', ['first', 'second'], { bodyText: 'snapshot' });
    store.recordLayoutWarnings('s1', [{ selector: '#root', warning: 'overflow' }]);

    const first = store.takeFeedback('s1');
    assert.deepEqual(first, {
      prompts: ['first', 'second'],
      layout_warnings: [{ selector: '#root', warning: 'overflow' }],
      dom_snapshot: { bodyText: 'snapshot' },
    });

    const second = store.takeFeedback('s1');
    assert.deepEqual(second, {
      prompts: [],
      layout_warnings: [],
      dom_snapshot: { bodyText: 'snapshot' },
    });
  });

  it('addAgentReply and end emit events', function () {
    const store = new ArtifactReviewStore();
    store.open('s1', file);

    const events = [];
    store.on('agent-reply', (evt) => events.push(['agent-reply', evt.aiSessionId, evt.text]));
    store.on('ended', (evt) => events.push(['ended', evt.aiSessionId, evt.review.status]));

    const reply = store.addAgentReply('s1', 'Looks good.');
    const ended = store.end('s1');

    assert.equal(reply.text, 'Looks good.');
    assert.equal(ended.status, 'ended');
    assert.deepEqual(events, [
      ['agent-reply', 's1', 'Looks good.'],
      ['ended', 's1', 'ended'],
    ]);
  });

  it('recordLayoutWarnings emits feedback only for non-empty changed warning sets', function () {
    const store = new ArtifactReviewStore();
    store.open('s1', file);
    let feedbackCount = 0;
    store.on('feedback', () => feedbackCount++);

    store.recordLayoutWarnings('s1', []);
    store.recordLayoutWarnings('s1', [{ warning: 'too wide' }]);
    store.recordLayoutWarnings('s1', [{ warning: 'too wide' }]);
    store.recordLayoutWarnings('s1', []);

    assert.equal(feedbackCount, 1);
  });

  it('bumps a monotonic version on open and on demand', function () {
    const store = new ArtifactReviewStore();
    const first = store.open('s1', file);
    assert.equal(first.version, 1);
    assert.equal(store.bumpVersion('s1'), 2);
    assert.equal(store.bumpVersion('s1'), 3);
    // Re-opening the SAME target still bumps (the content may have changed).
    assert.equal(store.open('s1', file).version, 4);
    assert.equal(store.bumpVersion('missing'), null);
  });

  it('drops the previous target live state when a review is re-opened on another file', function () {
    const store = new ArtifactReviewStore();
    const other = path.join(tmpDir, 'other.html');
    fs.writeFileSync(other, '<html>other</html>');
    store.open('s1', file);
    store.queuePrompts('s1', ['keep me?']);
    store.recordLayoutWarnings('s1', [{ warning: 'stale' }]);

    store.open('s1', other);
    const review = store.get('s1');
    assert.equal(review.file, fs.realpathSync(other));
    assert.deepEqual(review.queuedPrompts, [], 'comments belong to the file they were left on');
    assert.deepEqual(review.layoutWarnings, []);
    assert.equal(review.domSnapshot, null);
    // The typed event log is per session, not per file, so it survives.
    assert.ok(review.events.length > 0);
  });

  it('sweep ages out ended reviews and keeps open ones', function () {
    const store = new ArtifactReviewStore();
    store.open('open-1', file);
    store.open('ended-1', file);
    store.end('ended-1');
    store.get('ended-1').updatedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const result = store.sweep({ endedTtlMs: 30 * 60 * 1000, maxEntries: 200 });
    assert.equal(result.removed, 1);
    assert.equal(store.get('ended-1'), null);
    assert.ok(store.get('open-1'), 'open reviews are never timed out');
  });

  it('sweep enforces a hard cap by evicting the least-recently-updated ended review', function () {
    const store = new ArtifactReviewStore();
    store.open('keep', file);
    for (const id of ['a', 'b', 'c']) {
      store.open(id, file);
      store.end(id);
    }
    store.get('a').updatedAt = '2020-01-01T00:00:00.000Z';
    store.get('b').updatedAt = '2021-01-01T00:00:00.000Z';
    store.get('c').updatedAt = '2022-01-01T00:00:00.000Z';

    const result = store.sweep({ endedTtlMs: 100 * 365 * 24 * 60 * 60 * 1000, maxEntries: 3 });
    assert.equal(result.size, 3);
    assert.equal(store.get('a'), null, 'oldest ended review is evicted first');
    assert.ok(store.get('b') && store.get('c') && store.get('keep'));
  });

  it('marks a review stale and clears the flag on demand', function () {
    const store = new ArtifactReviewStore();
    store.open('s1', file);
    assert.equal(store.get('s1').stale, false);
    assert.equal(store.markStale('s1', true).stale, true);
    assert.equal(store.markStale('s1', false).stale, false);
    assert.equal(store.markStale('nope', true), null);
  });
});
