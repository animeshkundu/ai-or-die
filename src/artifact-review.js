'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DEFAULT_POLL_HOLD_MS = 25000;
const DEFAULT_POLL_HEARTBEAT_MS = 5000;
const DEFAULT_SSE_HEARTBEAT_MS = 15000;
// Bound the artifact-push await so a stalled PTY write can't hold the /prompts
// HTTP response open. On timeout we treat the push as failed and re-queue.
const PUSH_TIMEOUT_MS = 4000;
// Bounded per-session event replay buffer (contract §2 / C-P0-4). Backs SSE
// Last-Event-ID reconnect replay, GET /history rehydrate, and the typed
// GET /await drain. Old events roll off once past the cap.
const MAX_REPLAY_EVENTS = 200;

function realpathOrResolve(file) {
  let resolved = path.resolve(file);
  try {
    resolved = fs.realpathSync(resolved);
  } catch (_) {
    /* keep resolved lexical path */
  }
  return resolved;
}

function artifactKeyForFile(file) {
  return crypto
    .createHash('sha256')
    .update(realpathOrResolve(file))
    .digest('hex')
    .slice(0, 16);
}

function createAssetTokenSigner(secret) {
  function mint(sessionId) {
    return crypto
      .createHmac('sha256', secret)
      .update(String(sessionId))
      .digest('base64url');
  }

  function verify(sessionId, token) {
    if (typeof token !== 'string') return false;
    try {
      const expected = Buffer.from(mint(sessionId));
      const actual = Buffer.from(token);
      if (expected.length !== actual.length) return false;
      return crypto.timingSafeEqual(expected, actual);
    } catch (_) {
      return false;
    }
  }

  return { mint, verify };
}

function cloneArray(value) {
  return Array.isArray(value) ? value.slice() : [];
}

function nowIso() {
  return new Date().toISOString();
}

function feedbackSnapshot(review) {
  const prompts = cloneArray(review.queuedPrompts);
  const layoutWarnings = cloneArray(review.layoutWarnings);
  return {
    prompts,
    layout_warnings: layoutWarnings,
    dom_snapshot: review.domSnapshot,
    _ack: {
      promptCount: prompts.length,
      promptsJson: JSON.stringify(prompts),
      warningsJson: JSON.stringify(layoutWarnings),
    },
  };
}

function feedbackHasData(snapshot) {
  return !!snapshot && (
    (Array.isArray(snapshot.prompts) && snapshot.prompts.length > 0) ||
    (Array.isArray(snapshot.layout_warnings) && snapshot.layout_warnings.length > 0)
  );
}

// Render queued human prompts into a single message suitable for injecting into
// the CLI as a new user turn (the artifact-push path). Pure + exported so the
// gate decision and wording are unit-testable without a live PTY. Accepts both
// the panel's prompt objects ({prompt, text, sourceLine}) and bare-string prompts
// (curl/legacy). Returns '' when there is nothing actionable to push (caller
// skips injection on empty).
function normalizeFeedbackPrompt(p) {
  if (typeof p === 'string') {
    return p.trim() ? { prompt: p.trim() } : null;
  }
  if (p && typeof p.prompt === 'string' && p.prompt.trim()) {
    return {
      prompt: p.prompt.trim(),
      text: typeof p.text === 'string' ? p.text : '',
      sourceLine: typeof p.sourceLine === 'number' ? p.sourceLine : undefined,
    };
  }
  return null;
}
function formatFeedbackForAgent(prompts) {
  const items = (Array.isArray(prompts) ? prompts : [])
    .map(normalizeFeedbackPrompt)
    .filter(Boolean);
  if (items.length === 0) return '';
  const lines = items.map((p, i) => {
    const quoted = p.text && p.text.trim()
      ? ' (re: "' + p.text.trim().slice(0, 160) + '")'
      : '';
    const where = typeof p.sourceLine === 'number' ? ' [line ' + p.sourceLine + ']' : '';
    return (i + 1) + '.' + where + quoted + ' ' + p.prompt;
  });
  return (
    'Human review feedback from the artifact panel (you were idle, so this was '
    + 'delivered as a new turn instead of through artifact_poll). Address these in '
    + 'the open artifact, then reply with the artifact_reply tool:\n'
    + lines.join('\n')
  );
}

// Build the raw bytes to inject into the CLI PTY for an artifact push. Pure +
// exported so the security-sensitive sanitization is unit-testable. Strips ALL
// C0 control bytes and DEL except TAB and LF (this removes ESC, so the bracketed-
// paste markers and any other escape/CSI sequence in the human text cannot
// survive), which also drops CR so the only submit is the trailing CR we add.
// Wraps in a bracketed paste so multi-line feedback enters the composer
// atomically; size-capped to bound a single injection.
function buildArtifactPushPayload(text) {
  if (!text || typeof text !== 'string') return '';
  const safe = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').slice(0, 4000);
  return '\x1b[200~' + safe + '\x1b[201~\r';
}

// Whether the artifact-push feature is enabled from its env var. Default ON:
// only an explicit falsy value (0 / false / off / no) disables it. Pure +
// exported so the default-on / opt-out contract is unit-tested.
function artifactPushEnabledFromEnv(raw) {
  return !/^(0|false|off|no)$/i.test(String(raw == null ? '' : raw).trim());
}

// Normalize an inbound structured action (contract §2/§4) into a stored `action`
// ArtifactEvent payload (id/at added by _appendEvent). Requires action+elementId.
// Carries value/group/selected/selector/sourceLine when present. Returns null for
// anything malformed so a bad item can't poison the event log.
function normalizeActionPayload(a) {
  if (!a || typeof a !== 'object') return null;
  const action = typeof a.action === 'string' ? a.action.trim() : '';
  const elementId = typeof a.elementId === 'string' ? a.elementId.trim() : '';
  if (!action || !elementId) return null;
  const payload = { kind: 'action', action, elementId };
  if (typeof a.value === 'string') payload.value = a.value;
  if (typeof a.group === 'string' && a.group) payload.group = a.group;
  if (Array.isArray(a.selected)) {
    payload.selected = a.selected
      .map((s) => {
        if (!s || typeof s !== 'object') return null;
        const id = typeof s.elementId === 'string' ? s.elementId : '';
        if (!id) return null;
        const item = { elementId: id };
        if (typeof s.value === 'string') item.value = s.value;
        return item;
      })
      .filter(Boolean);
  }
  if (typeof a.selector === 'string') payload.selector = a.selector;
  if (typeof a.sourceLine === 'number') payload.sourceLine = a.sourceLine;
  return payload;
}

// Whether an action verb corresponds to a menu-style approval that should route
// to the structured control-plane respond path (contract §5) rather than the
// drain — approve / reject / choose. Multi-select (check/submit) and custom verbs
// always drain.
function isApprovalActionVerb(verb) {
  return verb === 'approve' || verb === 'reject' || verb === 'choose';
}

class ArtifactReviewStore extends EventEmitter {
  constructor() {
    super();
    this._reviews = new Map();
  }

  open(aiSessionId, file, extra) {
    if (!aiSessionId || typeof aiSessionId !== 'string') {
      throw new TypeError('aiSessionId is required');
    }
    if (!file || typeof file !== 'string') {
      throw new TypeError('file is required');
    }
    const opts = extra && typeof extra === 'object' ? extra : {};

    const resolvedFile = realpathOrResolve(file);
    const existing = this._reviews.get(aiSessionId);
    const review = existing || {
      aiSessionId,
      file: resolvedFile,
      key: artifactKeyForFile(resolvedFile),
      status: 'open',
      queuedPrompts: [],
      layoutWarnings: [],
      domSnapshot: null,
      chat: [],
      // Typed, monotonically-id'd event log (contract §2). Holds agent-reply /
      // comment / ended events for SSE reconnect replay, /history rehydrate, and
      // the /await drain. Bounded to MAX_REPLAY_EVENTS.
      events: [],
      _seq: 0,
      // Panel visibility (contract §9). 'dismissed' hides the panel while the
      // review stays alive; server-authoritative so a reconnecting panel and the
      // artifact_dismiss tool agree.
      visibility: 'shown',
      presence: { connected: false, lastSeen: null },
      updatedAt: nowIso(),
    };

    const changedFile = existing ? existing.file !== resolvedFile : true;
    review.aiSessionId = aiSessionId;
    review.file = resolvedFile;
    review.key = artifactKeyForFile(resolvedFile);
    review.status = 'open';
    review.stale = false;
    // Which artifact root the target lives under (src/artifact-roots.js). Kept so
    // the write path can enforce root capabilities without re-resolving policy.
    if (typeof opts.rootId === 'string') review.rootId = opts.rootId;
    // Content version: bumped on every content change (open of a new target,
    // /update, /refresh). Drives the ETag /view answers with, so Express never
    // hashes a body it did not have to, and the panel can order reloads.
    if (typeof review.version !== 'number' || !Number.isFinite(review.version)) review.version = 0;
    review.version += 1;
    if (!Array.isArray(review.queuedPrompts)) review.queuedPrompts = [];
    if (!Array.isArray(review.layoutWarnings)) review.layoutWarnings = [];
    if (!Array.isArray(review.chat)) review.chat = [];
    if (!Array.isArray(review.events)) review.events = [];
    if (typeof review._seq !== 'number') review._seq = 0;
    if (review.visibility !== 'dismissed') review.visibility = 'shown';
    if (!review.presence || typeof review.presence !== 'object') {
      review.presence = { connected: false, lastSeen: null };
    }
    review.updatedAt = nowIso();
    // A re-open that swaps the target must not inherit the previous file's live
    // state (the panel would show one artifact's comments over another's HTML).
    if (existing && changedFile && Array.isArray(review.queuedPrompts)) {
      review.queuedPrompts = [];
      review.layoutWarnings = [];
      review.domSnapshot = null;
    }

    this._reviews.set(aiSessionId, review);
    return review;
  }

  /**
   * Bump the content version of a review (content changed on disk or over the
   * wire). Returns the new version, or null when the review is gone.
   */
  bumpVersion(aiSessionId) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;
    review.version = (typeof review.version === 'number' ? review.version : 0) + 1;
    review.updatedAt = nowIso();
    return review.version;
  }

  /** Flag a review whose live watcher was evicted, so the UI can re-arm on view. */
  markStale(aiSessionId, stale) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;
    review.stale = stale === true;
    return review;
  }

  /**
   * Bound the review map for a long-lived process.
   *
   * Ended reviews used to be retained forever: `end()` kept the entry and only
   * trimmed its payload, so a weeks-long server accumulated one immortal Map
   * entry per artifact ever reviewed. Ended entries now age out, and a hard cap
   * evicts the least-recently-updated entry (ended first) when the map is full.
   * Open reviews are never aged out by TTL; only the hard cap can evict one.
   */
  sweep(options) {
    const opts = options || {};
    const now = Date.now();
    const endedTtlMs = Number.isFinite(opts.endedTtlMs) ? opts.endedTtlMs : 30 * 60 * 1000;
    const maxEntries = Number.isFinite(opts.maxEntries) ? opts.maxEntries : 200;
    let removed = 0;
    const ended = [];
    for (const [id, review] of this._reviews) {
      if (review.status !== 'ended') continue;
      const updated = Date.parse(review.updatedAt || '');
      if (Number.isFinite(updated) && now - updated > endedTtlMs) {
        this._reviews.delete(id);
        removed += 1;
      } else {
        ended.push([id, review]);
      }
    }
    const size = this._reviews.size;
    if (size > maxEntries) {
      const evictable = Array.from(this._reviews.entries())
        .filter(([, review]) => review.status === 'ended')
        .sort((a, b) => Date.parse(a[1].updatedAt || 0) - Date.parse(b[1].updatedAt || 0));
      let excess = size - maxEntries;
      for (const [id] of evictable) {
        if (excess <= 0) break;
        this._reviews.delete(id);
        removed += 1;
        excess -= 1;
      }
    }
    return { removed, size: this._reviews.size };
  }


  // Append a typed event to the review's replay buffer, assigning the next
  // per-session monotonic id (contract §2). Bounded: oldest events roll off past
  // MAX_REPLAY_EVENTS. Returns the stored event (with id + at).
  _appendEvent(review, evt) {
    review._seq = (typeof review._seq === 'number' ? review._seq : 0) + 1;
    const stored = Object.assign({ id: String(review._seq), at: nowIso() }, evt);
    review.events.push(stored);
    if (review.events.length > MAX_REPLAY_EVENTS) {
      review.events.splice(0, review.events.length - MAX_REPLAY_EVENTS);
    }
    return stored;
  }

  // Derive the human-readable chat log from the typed event stream: agent-reply
  // -> {role:'agent'}, comment -> {role:'you'}. Single source of truth so a
  // reconnecting panel repaints exactly what happened.
  _deriveChat(review) {
    const out = [];
    for (const e of review.events) {
      if (e.kind === 'agent-reply') {
        out.push({ id: e.id, role: 'agent', text: e.text == null ? '' : String(e.text), at: e.at });
      } else if (e.kind === 'comment') {
        out.push({ id: e.id, role: 'you', text: String(e.prompt || e.text || ''), at: e.at });
      }
    }
    return out;
  }

  // Map a queued prompt (panel object or bare string) into a comment ArtifactEvent
  // payload (id/at added by _appendEvent).
  _commentPayloadFromPrompt(p) {
    if (typeof p === 'string') return { kind: 'comment', prompt: p, text: '', selector: '' };
    if (!p || typeof p !== 'object') return null;
    const payload = {
      kind: 'comment',
      prompt: typeof p.prompt === 'string' ? p.prompt : '',
      text: typeof p.text === 'string' ? p.text : '',
      selector: typeof p.selector === 'string' ? p.selector : '',
    };
    if (typeof p.sourceLine === 'number') payload.sourceLine = p.sourceLine;
    if (p.target && typeof p.target === 'object') payload.target = p.target;
    return payload;
  }

  // Snapshot for GET /history (browser reconnect/rehydrate) — contract §3.3.
  historySnapshot(aiSessionId) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;
    return {
      chat: this._deriveChat(review),
      events: cloneArray(review.events),
      status: review.status,
      cursor: String(review._seq || 0),
      visibility: review.visibility === 'dismissed' ? 'dismissed' : 'shown',
    };
  }

  // Typed events with id > cursor, filtered to the kinds a channel consumes.
  eventsSince(aiSessionId, cursor, kinds) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return [];
    const after = Number(cursor) || 0;
    const want = Array.isArray(kinds) ? kinds : null;
    return review.events.filter((e) => {
      if ((Number(e.id) || 0) <= after) return false;
      return !want || want.includes(e.kind);
    });
  }

  setVisibility(aiSessionId, visibility) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;
    review.visibility = visibility === 'dismissed' ? 'dismissed' : 'shown';
    review.updatedAt = nowIso();
    return review;
  }

  queuePrompts(aiSessionId, prompts, domSnapshot) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;

    const queued = cloneArray(prompts);
    if (queued.length > 0) {
      review.queuedPrompts.push(...queued);
      // Record each as a typed comment event for /history + /await (non-destructive;
      // independent of the destructive queuedPrompts/poll path).
      for (const p of queued) {
        const payload = this._commentPayloadFromPrompt(p);
        if (payload) this._appendEvent(review, payload);
      }
    }
    if (domSnapshot !== undefined) {
      review.domSnapshot = domSnapshot;
    }
    review.updatedAt = nowIso();

    if (queued.length > 0) {
      this.emit('feedback', { aiSessionId, kind: 'prompts', review });
    }
    return review;
  }

  // Enqueue structured action events (contract §2/§4). Actions live ONLY in the
  // typed event log (drain via /await + /history); they are NOT in the legacy
  // destructive queue, so /poll never sees them (new typed lane). Returns the
  // stored events (with ids). Emits 'feedback' so an in-flight /await resolves.
  enqueueAction(aiSessionId, actions) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;
    const list = Array.isArray(actions) ? actions : [actions];
    const stored = [];
    for (const a of list) {
      const payload = normalizeActionPayload(a);
      if (payload) stored.push(this._appendEvent(review, payload));
    }
    if (stored.length > 0) {
      review.updatedAt = nowIso();
      this.emit('feedback', { aiSessionId, kind: 'actions', review });
    }
    return stored;
  }

  recordLayoutWarnings(aiSessionId, warnings) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;

    const nextWarnings = cloneArray(warnings);
    const currentJson = JSON.stringify(review.layoutWarnings || []);
    const nextJson = JSON.stringify(nextWarnings);
    const changed = currentJson !== nextJson;

    if (changed) {
      review.layoutWarnings = nextWarnings;
      review.updatedAt = nowIso();
    }

    if (changed && nextWarnings.length > 0) {
      this.emit('feedback', { aiSessionId, kind: 'layout-warnings', review });
    }

    return { review, changed };
  }

  takeFeedback(aiSessionId) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;

    const snapshot = feedbackSnapshot(review);
    review.queuedPrompts = [];
    review.layoutWarnings = [];
    review.updatedAt = nowIso();

    return {
      prompts: snapshot.prompts,
      layout_warnings: snapshot.layout_warnings,
      dom_snapshot: snapshot.dom_snapshot,
    };
  }

  peekFeedback(aiSessionId) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;
    return feedbackSnapshot(review);
  }

  ackFeedback(aiSessionId, snapshot) {
    const review = this._reviews.get(aiSessionId);
    if (!review || !snapshot) return null;

    const ack = snapshot._ack || {};
    const promptCount = Number.isFinite(ack.promptCount)
      ? Math.max(0, ack.promptCount)
      : cloneArray(snapshot.prompts).length;
    const promptsJson = typeof ack.promptsJson === 'string'
      ? ack.promptsJson
      : JSON.stringify(cloneArray(snapshot.prompts));
    if (promptCount > 0 && JSON.stringify(review.queuedPrompts.slice(0, promptCount)) === promptsJson) {
      review.queuedPrompts.splice(0, promptCount);
    }

    const warningsJson = typeof ack.warningsJson === 'string'
      ? ack.warningsJson
      : JSON.stringify(cloneArray(snapshot.layout_warnings));
    if (warningsJson !== '[]' && JSON.stringify(review.layoutWarnings || []) === warningsJson) {
      review.layoutWarnings = [];
    }

    review.updatedAt = nowIso();
    return review;
  }

  // Restore prompts that were claimed (acked) for a push that then failed, back to
  // the FRONT of the queue so order is preserved (FIFO) ahead of any prompts that
  // arrived during the push window. Re-emits 'feedback' so an in-flight poll picks
  // them up. Used only by the artifact-push re-queue path.
  restoreClaimedFeedback(aiSessionId, snapshot) {
    const review = this._reviews.get(aiSessionId);
    if (!review || !snapshot) return null;
    const prompts = cloneArray(snapshot.prompts);
    if (prompts.length > 0) {
      review.queuedPrompts.unshift(...prompts);
      if (snapshot.dom_snapshot !== undefined && review.domSnapshot == null) {
        review.domSnapshot = snapshot.dom_snapshot;
      }
      review.updatedAt = nowIso();
      this.emit('feedback', { aiSessionId, kind: 'prompts', review });
    }
    return review;
  }

  addAgentReply(aiSessionId, text) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;

    const event = this._appendEvent(review, {
      kind: 'agent-reply',
      text: text == null ? '' : String(text),
    });
    const reply = { role: 'agent', text: event.text, at: event.at, id: event.id };
    review.chat.push(reply);
    review.updatedAt = nowIso();

    this.emit('agent-reply', { aiSessionId, id: event.id, text: reply.text, reply, review });
    return reply;
  }

  setPresence(aiSessionId, presence) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;

    review.presence = Object.assign({}, review.presence || {}, presence || {});
    review.updatedAt = nowIso();
    this.emit('presence', { aiSessionId, presence: review.presence, review });
    return review.presence;
  }

  end(aiSessionId) {
    const review = this._reviews.get(aiSessionId);
    if (!review) return null;

    review.status = 'ended';
    review.updatedAt = nowIso();
    // Payload shedding: once ended, drop the large DOM snapshot and trim chat history
    // to prevent ended reviews from acting as multi-megabyte memory retainers.
    review.domSnapshot = null;
    if (Array.isArray(review.chat) && review.chat.length > 50) {
      review.chat = review.chat.slice(-50);
    }
    const event = this._appendEvent(review, { kind: 'ended' });
    this.emit('ended', { aiSessionId, id: event.id, review });
    return review;
  }

  get(aiSessionId) {
    return this._reviews.get(aiSessionId) || null;
  }
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeJson(value) {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

function isMarkdownFile(file) {
  const lower = String(file || '').toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

// Artifacts are read whole into a string before the SDK is injected, so a cap is
// the difference between "a big plan" and "a permanent RSS step". ~/.claude holds
// agent transcripts (projects/**/*.jsonl) that are routinely 10s-100s of MB, and
// widening the artifact roots made those reachable. 10 MiB covers a real plan,
// report or dashboard with room to spare (the 2 MiB this started at refused
// artifacts people actually wanted reviewed); anything larger gets a structured
// TOO_LARGE instead of a multi-hundred-MB transient in a process that runs for
// weeks.
//
// This is the READ cap (stat, then read) and the CREATE/UPDATE inline-content cap.
// It is deliberately NOT the HTTP body limit: the body limit is derived from it
// (`artifactBodyLimitBytes`) so the two can never disagree. A cap above the body
// limit is unreachable by `create` and by `update`, which is a trap this file
// fell into once already.
const DEFAULT_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
// Bound concurrent whole-file reads so N panels cannot stack large reads at once.
const DEFAULT_READ_CONCURRENCY = 4;

/**
 * HTTP body limit for the artifact router, derived from the content cap.
 *
 * The artifact POST bodies carry the artifact itself (`create`/`update` send the
 * whole document inline), so a body limit below `maxArtifactBytes` makes the cap
 * unreachable: the request is rejected by the parser before any handler runs
 * and, if that parser is mounted OUTSIDE this router, the rejection is an HTML
 * `PayloadTooLargeError` page rather than this router's structured JSON.
 *
 * `maxArtifactBytes` counts UTF-8 bytes from a `stat` (and `content.length` for a
 * JS string, which under-counts multi-byte characters), so the body needs
 * headroom for JSON escaping: quotes, backslashes and newlines each escape to two
 * bytes. 4x the cap plus a fixed 1 MiB covers pathological escaping of an in-cap
 * document plus any small metadata field alongside it, while still bounding a
 * runaway request.
 */
function artifactBodyLimitBytes(maxArtifactBytes) {
  return maxArtifactBytes * 4 + 1024 * 1024;
}

/**
 * A tiny FIFO concurrency gate. `run(fn)` resolves with fn's value; the slot is
 * released when fn settles (either way). No timers, no unref'd handles, so a
 * weeks-long process holds nothing when the queue is empty.
 */
function createReadGate(limit) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1;
  let active = 0;
  const waiters = [];
  function drain() {
    while (active < max && waiters.length > 0) {
      const entry = waiters.shift();
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        drain();
      };
      entry(release);
    }
  }
  function run(fn) {
    return new Promise((resolve, reject) => {
      waiters.push((release) => {
        Promise.resolve()
          .then(fn)
          .then((value) => { release(); resolve(value); }, (err) => { release(); reject(err); });
      });
      drain();
    });
  }
  run.stats = () => ({ active, queued: waiters.length });
  return run;
}

/** Structured artifact-route error (JSON, never express's HTML error page). */
function sendArtifactError(res, status, code, message, extra) {
  const body = { error: { code, message } };
  if (extra && typeof extra === 'object') Object.assign(body.error, extra);
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

// Build a self-contained HTML shell that renders markdown SOURCE through the
// existing client renderer (window.markdownRender.renderInto). This is the
// fallback path for /view when an artifact is markdown rather than HTML — most
// plans arrive already-HTML, but a markdown plan must NEVER be shown as raw
// bytes. The shell is later passed through injectLavishSdk so the annotation
// SDK loads on top.
//
// Absolute script paths are load-bearing: injectLavishSdk inserts a
// <base href="/api/artifact/:id/asset/..."> and a path-relative
// "markdown-render.js" would resolve against that asset base (404). The renderer
// itself lazy-loads /vendor/marked.min.js + /vendor/purify.min.js with absolute
// paths too, so they survive the base. All three are served by the pre-auth
// express.static mount, so the sandboxed iframe loads them same-origin without a
// token.
function markdownArtifactShell(source, options) {
  options = options || {};
  const title = options.title ? String(options.title) : 'Markdown artifact';
  // Fleet path-mode: absolute script URL must carry the request prefix.
  const prefix = options.prefix && typeof options.prefix === 'string' ? options.prefix : '';
  const src = source == null ? '' : String(source);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + escapeAttr(title) + '</title>',
    '<style>',
    ':root{color-scheme:light}',
    'html,body{margin:0;padding:0;background:#fbfbfa;color:#1f2328}',
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Serif",Georgia,serif;',
    'font-size:16px;line-height:1.65;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}',
    '.md-reading-column{max-width:760px;margin:0 auto;padding:40px 28px 96px;box-sizing:border-box}',
    '.fb-markdown-rendered,.fb-md-fallback{overflow-wrap:break-word;word-break:break-word}',
    '.fb-markdown-rendered h1,.fb-markdown-rendered h2,.fb-markdown-rendered h3{line-height:1.25;font-weight:650;margin:1.6em 0 .6em}',
    '.fb-markdown-rendered h1{font-size:1.9em;border-bottom:1px solid #e2e2df;padding-bottom:.3em}',
    '.fb-markdown-rendered h2{font-size:1.45em;border-bottom:1px solid #e8e8e5;padding-bottom:.25em}',
    '.fb-markdown-rendered h3{font-size:1.2em}',
    '.fb-markdown-rendered p,.fb-markdown-rendered ul,.fb-markdown-rendered ol{margin:.7em 0}',
    '.fb-markdown-rendered code,.fb-markdown-rendered pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}',
    '.fb-markdown-rendered code{background:#f1f1ef;border-radius:4px;padding:.15em .35em;font-size:.88em}',
    '.fb-markdown-rendered pre{background:#f6f6f4;border:1px solid #e6e6e3;border-radius:8px;padding:14px 16px;overflow:auto;line-height:1.5}',
    '.fb-markdown-rendered pre code{background:none;padding:0;font-size:.86em}',
    '.fb-markdown-rendered blockquote{margin:.8em 0;padding:.1em 1em;border-left:3px solid #d7d7d3;color:#56595f}',
    '.fb-markdown-rendered table{border-collapse:collapse;margin:1em 0;display:block;overflow:auto}',
    '.fb-markdown-rendered th,.fb-markdown-rendered td{border:1px solid #e2e2df;padding:6px 12px}',
    '.fb-markdown-rendered img{max-width:100%}',
    '.fb-markdown-rendered a{color:#0b66c3}',
    '.fb-md-loading{color:#8a8d92;font-size:14px}',
    '.fb-md-feature-unavailable{color:#9a6b00;background:#fff7e0;border:1px solid #f0dca0;border-radius:6px;padding:8px 10px;font-size:13px;margin:0 0 10px}',
    '.fb-md-fallback pre{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;background:#f6f6f4;border:1px solid #e6e6e3;border-radius:8px;padding:14px 16px;margin:0}',
    '</style>',
    '</head>',
    '<body>',
    '<main class="md-reading-column"><div id="md-artifact-root" class="fb-md-loading">Rendering markdown...</div></main>',
    '<script type="application/json" id="md-artifact-source">' + safeJson(src) + '</script>',
    '<script src="' + escapeAttr(prefix + '/markdown-render.js') + '"></script>',
    '<script>(function(){',
    'function boot(){',
    'var root=document.getElementById("md-artifact-root");',
    'var raw=document.getElementById("md-artifact-source");',
    'var source="";try{source=JSON.parse(raw.textContent||\'""\');}catch(e){source=raw.textContent||"";}',
    'if(!root)return;',
    'if(window.markdownRender&&typeof window.markdownRender.renderInto==="function"){',
    'window.markdownRender.renderInto(root,source,{enableMermaid:true,enableKatex:true}).catch(function(){renderRaw(root,source);});',
    '}else{renderRaw(root,source);}',
    '}',
    'function renderRaw(root,source){',
    'while(root.firstChild)root.removeChild(root.firstChild);',
    'root.className="fb-md-fallback";',
    'var note=document.createElement("div");note.className="fb-md-feature-unavailable";',
    'note.textContent="Markdown renderer unavailable; showing source.";',
    'var pre=document.createElement("pre");pre.textContent=source;',
    'root.appendChild(note);root.appendChild(pre);',
    '}',
    'if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",boot,{once:true});}else{boot();}',
    '})();</script>',
    '</body>',
    '</html>',
  ].join('\n');
}

function injectLavishSdk(html, options) {
  options = options || {};
  const sessionId = options.sessionId;
  const key = options.key;
  const assetBase = options.assetBase;
  const sdkSrc = options.sdkSrc;
  const eventsUrl = options.eventsUrl;
  const assetToken = options.assetToken;
  const config = {
    sessionId,
    key,
    assetBase,
    assetToken: assetToken || null,
    eventsUrl,
    promptsMessageType: 'artifact-prompts',
    layoutWarningsMessageType: 'artifact-layout-warnings',
  };
  const tags = [
    '<meta name="ai-or-die-artifact-review" content="' + escapeAttr(sessionId || '') + '">',
    assetBase ? '<base href="' + escapeAttr(assetBase) + '">' : '',
    '<script data-ai-or-die-artifact-config>window.__AI_OR_DIE_ARTIFACT_REVIEW__=' + safeJson(config) + ';</script>',
    sdkSrc ? '<script data-ai-or-die-artifact-sdk src="' + escapeAttr(sdkSrc) + '"></script>' : '',
  ].filter(Boolean).join('\n');

  if (typeof html !== 'string') html = String(html || '');
  if (html.includes('data-ai-or-die-artifact-sdk')) return html;

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, '<head$1>\n' + tags + '\n');
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, '<html$1>\n<head>\n' + tags + '\n</head>\n');
  }
  return tags + '\n' + html;
}

function hasTraversalSegment(assetPath) {
  return String(assetPath).split(/[\\/]+/).some((segment) => segment === '..');
}

function isAbsoluteAssetPath(assetPath) {
  return path.isAbsolute(assetPath) ||
    path.posix.isAbsolute(assetPath) ||
    path.win32.isAbsolute(assetPath);
}

function decodeAssetPath(rawAssetPath) {
  let out = String(rawAssetPath || '');
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch (_) {
      break;
    }
  }
  return out;
}

function pathEscapes(baseDir, targetPath) {
  const relative = path.relative(baseDir, targetPath);
  return relative.startsWith('..') || path.isAbsolute(relative);
}

function resolveArtifactAsset(reviewFile, rawAssetPath, validatePath) {
  const assetPath = decodeAssetPath(rawAssetPath);
  if (!assetPath || assetPath.includes('\0')) {
    return { valid: false, status: 403, error: 'Invalid asset path' };
  }
  if (isAbsoluteAssetPath(assetPath) || hasTraversalSegment(assetPath)) {
    return { valid: false, status: 403, error: 'Asset path escapes artifact directory' };
  }

  const baseDir = path.dirname(reviewFile);
  const resolvedAsset = path.resolve(baseDir, assetPath);
  if (pathEscapes(baseDir, resolvedAsset)) {
    return { valid: false, status: 403, error: 'Asset path escapes artifact directory' };
  }

  const validation = validatePath(resolvedAsset);
  if (!validation || !validation.valid) {
    return {
      valid: false,
      status: 403,
      error: (validation && validation.error) || 'Access denied',
    };
  }

  let realBase = baseDir;
  try {
    realBase = fs.realpathSync(baseDir);
  } catch (_) {
    realBase = path.resolve(baseDir);
  }
  if (pathEscapes(realBase, validation.path)) {
    return { valid: false, status: 403, error: 'Asset path escapes artifact directory' };
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(validation.path);
  } catch (_) {
    realTarget = validation.path;
  }
  if (pathEscapes(realBase, realTarget)) {
    return { valid: false, status: 403, error: 'Asset path escapes artifact directory' };
  }

  return { valid: true, path: realTarget };
}

function publicFeedback(snapshot) {
  const out = {
    prompts: cloneArray(snapshot && snapshot.prompts),
    layout_warnings: cloneArray(snapshot && snapshot.layout_warnings),
  };
  if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'dom_snapshot')) {
    out.dom_snapshot = snapshot.dom_snapshot;
  }
  return out;
}

function tokenQuery(req) {
  const token = req && req.query && req.query.token;
  if (!token || typeof token !== 'string') return '';
  return '?token=' + encodeURIComponent(token);
}

function fleetPrefix(req) {
  return (req && typeof req._fleetPrefix === 'string') ? req._fleetPrefix : '';
}

function artifactPath(sessionId, suffix, req) {
  return fleetPrefix(req) + '/api/artifact/' + encodeURIComponent(sessionId) + suffix + tokenQuery(req);
}

/**
 * Directory (relative to an artifact root) where server-created artifacts live.
 * A dotdir so it sorts out of the way, and a single stable location so the
 * producer never has to guess where the viewer can reach a file.
 */
const CREATED_ARTIFACT_DIR = '.aiordie';
const CREATED_ARTIFACT_SUBDIR = 'artifacts';
const CREATED_ARTIFACT_NAME_MAX = 48;

/** Slug a human title into a filename-safe stem (never empty). */
function slugifyArtifactName(raw) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, CREATED_ARTIFACT_NAME_MAX)
    .replace(/-+$/g, '');
  return cleaned || 'artifact';
}

/**
 * Best-effort: keep server-created artifacts out of `git status` in the user's
 * repo. Writes `.git/info/exclude` (LOCAL, never committed) and never fails the
 * request — a repo-less workspace, a worktree with a file at `.git`, or a
 * read-only checkout all just skip it.
 */
function excludeCreatedArtifactsFromGit(workspaceDir) {
  const entry = '/' + CREATED_ARTIFACT_DIR + '/';
  try {
    const gitDir = path.join(workspaceDir, '.git');
    const infoDir = path.join(gitDir, 'info');
    let isDir = false;
    try { isDir = fs.statSync(gitDir).isDirectory(); } catch (_) { return; }
    if (!isDir) return;
    try { fs.mkdirSync(infoDir, { recursive: true }); } catch (_) { /* exists or read-only */ }
    const excludeFile = path.join(infoDir, 'exclude');
    let existing = '';
    try { existing = fs.readFileSync(excludeFile, 'utf8'); } catch (_) { /* absent */ }
    if (existing.split(/\r?\n/).some((line) => line.trim() === entry)) return;
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludeFile, sep + '# ai-or-die artifact panel (server-written review artifacts)\n' + entry + '\n');
  } catch (_) { /* best effort only */ }
}

function artifactAssetBase(sessionId, assetToken) {
  const base = '/api/artifact/' + encodeURIComponent(sessionId) + '/asset/';
  if (assetToken && typeof assetToken === 'string') {
    return base + '_auth/' + encodeURIComponent(assetToken) + '/';
  }
  return base;
}

// Prefix-aware variant for <base href> in served artifact HTML: the base tag
// resolves relative asset URLs, so it must carry the fleet prefix.
function artifactAssetBaseForReq(sessionId, assetToken, req) {
  return fleetPrefix(req) + artifactAssetBase(sessionId, assetToken);
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  try {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
  } catch (_) {
    return false;
  }
}

function assetTokenFromRawPath(rawAssetPath) {
  const raw = String(rawAssetPath || '');
  if (!raw.startsWith('_auth/')) return '';
  const rest = raw.slice('_auth/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return '';
  return rest.slice(0, slash);
}

function stripAssetAuthPrefix(rawAssetPath, req) {
  const raw = String(rawAssetPath || '');
  if (!req || !req.artifactAssetPathToken || !raw.startsWith('_auth/')) return raw;
  const rest = raw.slice('_auth/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return '';
  return rest.slice(slash + 1);
}

function pollPayload(review, snapshot, nextStep) {
  const feedback = publicFeedback(snapshot || {});
  const payload = {
    status: review ? review.status : 'missing',
    prompts: feedback.prompts,
    next_step: nextStep,
  };
  if (feedback.layout_warnings.length > 0 || nextStep !== 'poll') {
    payload.layout_warnings = feedback.layout_warnings;
  }
  if (Object.prototype.hasOwnProperty.call(feedback, 'dom_snapshot')) {
    payload.dom_snapshot = feedback.dom_snapshot;
  }
  return payload;
}

function sendJsonWithAck(res, store, sessionId, payload, snapshot) {
  if (snapshot && feedbackHasData(snapshot)) {
    res.once('finish', () => {
      store.ackFeedback(sessionId, snapshot);
    });
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.end(JSON.stringify(payload));
}

function createArtifactReviewRouter(options) {
  options = options || {};
  const store = options.store;
  const validatePath = options.validatePath;
  const mintAssetToken = options.mintAssetToken;
  const broadcastToSession = typeof options.broadcastToSession === 'function'
    ? options.broadcastToSession
    : () => {};
  const pollHoldMs = typeof options.pollHoldMs === 'number'
    ? options.pollHoldMs
    : DEFAULT_POLL_HOLD_MS;
  const pollHeartbeatMs = typeof options.pollHeartbeatMs === 'number'
    ? options.pollHeartbeatMs
    : DEFAULT_POLL_HEARTBEAT_MS;
  const sseHeartbeatMs = typeof options.sseHeartbeatMs === 'number'
    ? options.sseHeartbeatMs
    : DEFAULT_SSE_HEARTBEAT_MS;
  // Optional artifact-push hook (default off). When provided, panel feedback that
  // arrives while NO agent poll is in flight is pushed into the CLI as a new turn
  // (so an idle agent reacts without the human switching to the terminal). The
  // server supplies this only when AIORDIE_ARTIFACT_PUSH is enabled; it returns a
  // truthy value when it actually injected, so we can consume the queued prompts.
  const pushToAgent = typeof options.pushToAgent === 'function'
    ? options.pushToAgent
    : null;
  const pushTimeoutMs = typeof options.pushTimeoutMs === 'number' && options.pushTimeoutMs > 0
    ? options.pushTimeoutMs
    : PUSH_TIMEOUT_MS;
  // Optional structured-approval routing hook (contract §5 / C-P1-4). Given an
  // approval-style action (approve/reject/choose) it attempts to deliver it via
  // the control-plane respond path (answering a pending ExitPlanMode/AskUser/
  // permission menu). Returns truthy when it actually responded; then the action
  // is NOT enqueued for the drain (no double-apply). Absent → all actions drain.
  const routeApprovalAction = typeof options.routeApprovalAction === 'function'
    ? options.routeApprovalAction
    : null;
  // Read-side bounds. `maxArtifactBytes` caps the whole-file read /view performs
  // (widening the roots to ~/.claude made 100 MB transcripts reachable);
  // `readGate` bounds how many such reads can be in flight across all sessions.
  const maxArtifactBytes = typeof options.maxArtifactBytes === 'number' && options.maxArtifactBytes > 0
    ? options.maxArtifactBytes
    : DEFAULT_MAX_ARTIFACT_BYTES;
  // Body parser for the artifact POSTs, sized from the cap (see
  // artifactBodyLimitBytes). Mounted HERE rather than in server.js so the two
  // numbers cannot drift, and so an oversize body is answered in this router's
  // JSON envelope instead of an HTML body-parser page. server.js exempts
  // /api/artifact from its global ~100kb parser for the same reason.
  const artifactJsonParser = express.json({ limit: artifactBodyLimitBytes(maxArtifactBytes) });
  const readGate = createReadGate(
    typeof options.readConcurrency === 'number' && options.readConcurrency > 0
      ? options.readConcurrency
      : DEFAULT_READ_CONCURRENCY
  );
  // Optional write validator: same roots, but the matched root must be writable
  // (~/.claude and ~/.pi are read-only; the workspace and the plans dir are not).
  // Absent → the read validator is used for writes too (back-compat for callers
  // that only supply validatePath).
  const validateWritePath = typeof options.validateWritePath === 'function'
    ? options.validateWritePath
    : validatePath;
  // Root registry (src/artifact-roots.js), already canonicalized by the caller.
  // Used by GET /roots (id + mode only) and GET /browse (needs the dir).
  const artifactRoots = Array.isArray(options.roots) ? options.roots : [];
  const rootsByIdMap = new Map();
  for (const root of artifactRoots) {
    if (root && typeof root.id === 'string' && typeof root.dir === 'string') {
      rootsByIdMap.set(root.id, root);
    }
  }
  function rootsById() {
    const out = {};
    for (const [id, root] of rootsByIdMap) out[id] = root;
    return out;
  }
  // Root list surfaced on a 403 so the producer/model can see WHERE it may open
  // a file instead of guessing a path and reading "Access denied". Ids and modes
  // only: absolute host paths stay server-side.
  const describeRoots = typeof options.describeRoots === 'function'
    ? options.describeRoots
    : () => Array.from(rootsByIdMap.values()).map((root) => ({ id: root.id, mode: root.mode }));
  function listRootSecurity() {
    try {
      return describeRoots();
    } catch (_) {
      return [];
    }
  }
  // Paths we wrote ourselves, with the time we wrote them. Used to swallow the
  // watcher event our own write produces: /update broadcasts the reload AND the
  // chokidar watcher fires on the same write, which made the panel fetch the
  // artifact twice per update for no benefit.
  const SELF_WRITE_WINDOW_MS = 250;
  const selfWrites = new Map(); // canonical path -> ms timestamp
  function markSelfWrite(file) {
    const now = Date.now();
    selfWrites.set(file, now);
    // Opportunistic prune so the map cannot grow across a long-lived process.
    if (selfWrites.size > 32) {
      for (const [key, at] of selfWrites) {
        if (now - at > SELF_WRITE_WINDOW_MS) selfWrites.delete(key);
      }
    }
  }
  function isSelfWrite(file) {
    const at = selfWrites.get(file);
    if (at === undefined) return false;
    if (Date.now() - at > SELF_WRITE_WINDOW_MS) { selfWrites.delete(file); return false; }
    return true;
  }
  // Idempotency: the producer sends an Idempotency-Key on open/update and retries
  // it on a transient failure. Without a server-side record a retry re-ran the
  // side effects (a second reload broadcast, a second version bump), which made
  // the panel flicker and the version counter lie. Store the RESPONSE, not the
  // body, and bound the map so a long-lived process cannot accumulate keys.
  const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
  const IDEMPOTENCY_MAX = 256;
  const idempotency = new Map(); // `${sessionId}:${key}` -> { at, status, body }
  function idempotencyGet(sessionId, key) {
    if (!key || typeof key !== 'string') return null;
    const k = sessionId + ':' + key;
    const hit = idempotency.get(k);
    if (!hit) return null;
    if (Date.now() - hit.at > IDEMPOTENCY_TTL_MS) { idempotency.delete(k); return null; }
    // Refresh recency so the LRU order tracks use, not insertion.
    idempotency.delete(k);
    idempotency.set(k, hit);
    return hit;
  }
  function idempotencyPut(sessionId, key, status, body) {
    if (!key || typeof key !== 'string') return;
    const k = sessionId + ':' + key;
    idempotency.delete(k);
    idempotency.set(k, { at: Date.now(), status, body });
    while (idempotency.size > IDEMPOTENCY_MAX) {
      const oldest = idempotency.keys().next().value;
      if (oldest === undefined) break;
      idempotency.delete(oldest);
    }
  }
  function requestIdempotencyKey(req) {
    const raw = req.get ? req.get('Idempotency-Key') : req.headers['idempotency-key'];
    return typeof raw === 'string' && raw.length > 0 && raw.length <= 200 ? raw : '';
  }

  // Count of in-flight long-poll requests per session. Non-zero means the agent
  // is actively waiting on artifact_poll, so a queued prompt is delivered by that
  // poll and must NOT be injected (injecting mid-turn would race the CLI's TUI).
  const activePolls = new Map();
  function pollDelta(sessionId, delta) {
    const next = (activePolls.get(sessionId) || 0) + delta;
    if (next > 0) activePolls.set(sessionId, next);
    else activePolls.delete(sessionId);
  }

  if (!store) throw new TypeError('Artifact review store is required');
  if (typeof validatePath !== 'function') throw new TypeError('validatePath is required');
  if (typeof mintAssetToken !== 'function') throw new TypeError('mintAssetToken is required');

  // Auto live-reload: one chokidar watcher per session, scoped to the canonical
  // artifact file. On a settled write we broadcast a reload SIGNAL (the panel
  // cache-busts the iframe; the feedback box lives outside it and survives).
  // Capped, replaced on re-open, and torn down on /end. Best-effort: chokidar
  // is loaded lazily so tests/headless runs without it degrade to no reload.
  const MAX_WATCHERS = 64;
  const watchers = new Map(); // sessionId -> { watcher, file }
  function stopWatch(sessionId) {
    const w = watchers.get(sessionId);
    if (!w) return;
    watchers.delete(sessionId);
    try { w.watcher.close(); } catch (_) { /* already closed */ }
  }
  function startWatch(sessionId, file) {
    const existing = watchers.get(sessionId);
    if (existing) { if (existing.file === file) return; stopWatch(sessionId); }
    if (watchers.size >= MAX_WATCHERS) {
      // Evicting the oldest watcher used to be silent, so the affected panel just
      // stopped receiving auto-reloads while its review stayed live — a
      // correctness bug that presents as drift. Flag the victim instead: the next
      // /view re-arms its watcher and the panel can tell it went stale.
      const first = watchers.keys().next().value;
      if (first) {
        stopWatch(first);
        if (store.markStale) store.markStale(first, true);
        broadcastToSession(first, { type: 'artifact_review_stale', sessionId: first });
      }
    }
    let chokidar;
    try { chokidar = require('chokidar'); } catch (_) { return; }
    let watcher;
    // Canonicalize before chokidar/libuv sees the path. A Windows 8.3 short
    // name (artifacts live under os.tmpdir(), which is C:\Users\RUNNER~1\... on
    // CI) fails libuv's LONG-name prefix compare and trips a native assertion
    // that ABORTS the process. Shared helper so every watch site agrees.
    let watchTarget = file;
    try { watchTarget = require('./utils/file-watcher').canonicalizeForWatch(file); }
    catch (_) { /* fall back to the raw path rather than lose the watcher */ }
    try {
      watcher = chokidar.watch(watchTarget, {
        ignoreInitial: true,
        depth: 0,
        awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 30 },
      });
    } catch (_) { return; }
    const onChange = () => {
      if (!store.get(sessionId)) { stopWatch(sessionId); return; }
      // Skip the echo of our own /update write: we already broadcast for it.
      if (isSelfWrite(file)) return;
      broadcastToSession(sessionId, { type: 'artifact_review_reload', sessionId });
    };
    watcher.on('change', onChange);
    watcher.on('add', onChange);
    watcher.on('error', () => stopWatch(sessionId));
    watchers.set(sessionId, { watcher, file });
  }

  const router = express.Router();

  // Parse JSON bodies for every artifact route. Idempotent with a parser further
  // up the stack (body-parser no-ops when `req._body` is already set), so this is
  // safe when the caller mounted one, and load-bearing when the caller's parser
  // is the app-wide ~100kb default that would reject the artifact itself.
  router.use(artifactJsonParser);

  /**
   * GET /roots — the artifact-viewer root registry.
   *
   * Exists so the producer (github-router) can place an artifact where this
   * process is guaranteed to reach it, instead of guessing `cwd` and discovering
   * the guess was wrong via a 403. Ids and modes only: no absolute host paths, so
   * a token-bearing client learns WHERE it may write, not where the machine
   * keeps things.
   */
  router.get('/roots', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ roots: listRootSecurity() });
  });

  /**
   * GET /browse?rootId=&path=&limit=&offset= — one directory listing.
   *
   * Deliberately narrow: one directory per call, no recursion, no per-entry stat
   * (`readdir` with `withFileTypes` gives the type for free, and a directory of
   * 10k entries would otherwise be 10k syscalls per request). Dotfiles are
   * INCLUDED — the workspace dotdirs (.pi/, .claude/, .copilot/) and ~/.claude
   * are exactly what this endpoint is for, and they are already inside an
   * allowed root, so hiding them would only hide the targets.
   */
  router.get('/browse', async (req, res) => {
    const rootId = typeof req.query.rootId === 'string' ? req.query.rootId : '';
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const root = rootsById()[rootId];
    if (!root) return sendArtifactError(res, 400, 'INVALID_REQUEST', 'unknown rootId', { roots: listRootSecurity() });

    const target = relPath ? path.resolve(root.dir, relPath) : root.dir;
    const validation = validatePath(target);
    if (!validation || !validation.valid) {
      return sendArtifactError(res, 403, (validation && validation.code) || 'ACCESS_DENIED',
        (validation && validation.error) || 'Access denied', { allowedRoots: listRootSecurity() });
    }
    // resolve()+validatePath accepts `../` because it lands somewhere legal; the
    // BROWSE contract is a path INSIDE rootId, so traversal out of it is a 403
    // even when the destination is another allowed root.
    const relFromRoot = path.relative(root.dir, validation.path);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      return sendArtifactError(res, 403, 'OUTSIDE_ROOT', 'path escapes rootId');
    }

    let entries;
    try {
      const dirents = await readGate(() => fs.promises.readdir(validation.path, { withFileTypes: true }));
      entries = dirents
        .map((d) => ({
          name: d.name,
          type: d.isDirectory() ? 'dir' : (d.isFile() ? 'file' : 'other'),
        }))
        .sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
    } catch (err) {
      if (err && err.code === 'ENOENT') return sendArtifactError(res, 404, 'NOT_FOUND', 'directory not found');
      if (err && (err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
        return sendArtifactError(res, 400, 'INVALID_REQUEST', 'path is not a directory');
      }
      return sendArtifactError(res, 500, 'INTERNAL', 'readdir failed: ' + err.message);
    }

    const total = entries.length;
    const page = entries.slice(offset, offset + limit);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      rootId: root.id,
      path: relFromRoot === '' ? '' : relFromRoot.split(path.sep).join('/'),
      entries: page,
      offset,
      limit,
      total,
      hasMore: offset + page.length < total,
    });
  });


  router.post('/:sessionId/open', (req, res) => {
    const sessionId = req.params.sessionId;
    const file = req.body && req.body.file;
    if (!file || typeof file !== 'string') {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'file is required');
    }

    const idemKey = requestIdempotencyKey(req);
    const replay = idempotencyGet(sessionId, idemKey);
    if (replay) {
      // A retry that lands after the first attempt already succeeded: answer with
      // the same body, and do NOT re-open (which would bump the version, re-arm
      // the watcher and broadcast a second opened event).
      res.setHeader('Cache-Control', 'no-store');
      return res.status(replay.status).json(replay.body);
    }

    const validation = validatePath(file);
    if (!validation || !validation.valid) {
      return sendArtifactError(
        res,
        403,
        (validation && validation.code) || 'ACCESS_DENIED',
        (validation && validation.error) || 'Access denied',
        { allowedRoots: listRootSecurity() }
      );
    }

    try {
      const stat = fs.statSync(validation.path);
      if (!stat.isFile()) return sendArtifactError(res, 400, 'INVALID_REQUEST', 'file must be a regular file');
      if (stat.size > maxArtifactBytes) {
        return sendArtifactError(res, 413, 'TOO_LARGE',
          'artifact is larger than the viewer limit; open a smaller file or raise AIORDIE_ARTIFACT_MAX_BYTES',
          { size: stat.size, limit: maxArtifactBytes });
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') return sendArtifactError(res, 404, 'NOT_FOUND', 'file not found');
      return sendArtifactError(res, 500, 'INTERNAL', 'stat failed: ' + err.message);
    }

    const review = store.open(sessionId, validation.path, {
      rootId: validation.root && validation.root.id,
    });
    startWatch(sessionId, validation.path);
    const viewUrl = artifactPath(sessionId, '/view', req);
    broadcastToSession(sessionId, {
      type: 'artifact_review_opened',
      sessionId,
      key: review.key,
      file: review.file,
      viewUrl,
      version: review.version,
    });
    const body = { sessionId, key: review.key, viewUrl, version: review.version, rootId: review.rootId };
    idempotencyPut(sessionId, idemKey, 200, body);
    res.json(body);
  });

  /**
   * POST /create — write a NEW artifact where this process is guaranteed to be
   * able to read it, then open it.
   *
   * The producer used to guess: it wrote a file somewhere and called /open, and
   * when the guess was outside the artifact roots the model got a 403 it could
   * not act on. Here the SERVER owns the location, so the write is inside a
   * writable root by construction and the response says where it landed.
   *
   * Content-addressed: the filename carries a hash of the body, so re-creating an
   * identical artifact is a no-op rather than a new file per retry, and there is
   * no clock/random name to accumulate in a weeks-long process.
   */
  router.post('/:sessionId/create', async (req, res) => {
    const sessionId = req.params.sessionId;
    const body = req.body || {};
    const content = typeof body.content === 'string' ? body.content : null;
    if (content === null) {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'content is required');
    }
    if (content.length > maxArtifactBytes) {
      return sendArtifactError(res, 413, 'TOO_LARGE',
        'artifact is larger than the viewer limit; raise AIORDIE_ARTIFACT_MAX_BYTES',
        { size: content.length, limit: maxArtifactBytes });
    }
    const format = body.format === 'markdown' || body.format === 'md' ? 'markdown'
      : body.format === 'html' ? 'html'
        : null;
    if (!format) {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'format must be "html" or "markdown"');
    }

    const requestedRootId = typeof body.root === 'string' && body.root ? body.root : 'workspace';
    const root = rootsById()[requestedRootId];
    if (!root) {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'unknown root', { roots: listRootSecurity() });
    }
    if (root.mode !== 'rw') {
      return sendArtifactError(res, 403, 'READ_ONLY_ROOT',
        'root "' + root.id + '" is read-only; artifacts cannot be created there',
        { allowedRoots: listRootSecurity() });
    }

    const slug = slugifyArtifactName(body.name || body.title);
    const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);
    const ext = format === 'markdown' ? '.md' : '.html';
    const relDir = path.join(CREATED_ARTIFACT_DIR, CREATED_ARTIFACT_SUBDIR);
    const targetPath = path.join(root.dir, relDir, slug + '-' + hash + ext);

    const validation = validateWritePath(targetPath);
    if (!validation || !validation.valid) {
      return sendArtifactError(res, 403, (validation && validation.code) || 'ACCESS_DENIED',
        (validation && validation.error) || 'Access denied', { allowedRoots: listRootSecurity() });
    }

    let created = true;
    try {
      await fs.promises.mkdir(path.dirname(validation.path), { recursive: true, mode: 0o755 });
      let existing = null;
      try { existing = await fs.promises.readFile(validation.path, 'utf8'); } catch (_) { /* new file */ }
      if (existing === content) {
        created = false;
      } else {
        const tmpPath = validation.path + '.aiordie-' + process.pid + '-' + Date.now() + '.tmp';
        await readGate(() => fs.promises.writeFile(tmpPath, content, 'utf8'));
        fs.renameSync(tmpPath, validation.path);
        markSelfWrite(validation.path);
      }
    } catch (err) {
      return sendArtifactError(res, 500, 'INTERNAL', 'write failed: ' + err.message);
    }
    excludeCreatedArtifactsFromGit(root.dir);

    const review = store.open(sessionId, validation.path, { rootId: root.id });
    startWatch(sessionId, validation.path);
    const viewUrl = artifactPath(sessionId, '/view', req);
    broadcastToSession(sessionId, {
      type: 'artifact_review_opened',
      sessionId,
      key: review.key,
      file: review.file,
      viewUrl,
      version: review.version,
    });
    res.json({
      ok: true,
      created,
      sessionId,
      key: review.key,
      version: review.version,
      viewUrl,
      rootId: review.rootId,
      // Root-relative so the producer/model never needs the host path to refer to
      // it again; the panel and /open accept either form.
      path: path.relative(root.dir, validation.path).split(path.sep).join('/'),
      file: validation.path,
      format,
    });
  });

  /**
  /**
   * Read + render the review's artifact. The single reader for the panel: GET
   * /view is a peek, POST /refresh bumps the version first. One reader means the
   * two verbs cannot drift apart.
   */
  async function serveView(req, res) {
    const sessionId = req.params.sessionId;
    const review = store.get(sessionId);
    if (!review) return sendArtifactError(res, 404, 'NOT_FOUND', 'artifact review not found');

    const validation = validatePath(review.file);
    if (!validation || !validation.valid) {
      return sendArtifactError(
        res,
        403,
        (validation && validation.code) || 'ACCESS_DENIED',
        (validation && validation.error) || 'Access denied',
        { allowedRoots: listRootSecurity() }
      );
    }

    let html;
    let size = 0;
    try {
      const stat = fs.statSync(validation.path);
      if (!stat.isFile()) return sendArtifactError(res, 400, 'INVALID_REQUEST', 'file must be a regular file');
      size = stat.size;
      if (size > maxArtifactBytes) {
        return sendArtifactError(res, 413, 'TOO_LARGE',
          'artifact is larger than the viewer limit; open a smaller file or raise AIORDIE_ARTIFACT_MAX_BYTES',
          { size, limit: maxArtifactBytes });
      }
      // Async + gated: a slow or cloud-hydrated file must not block the event
      // loop, and N panels must not stack whole-file reads.
      const raw = await readGate(() => fs.promises.readFile(validation.path, 'utf8'));
      review.file = validation.path;
      // Markdown FALLBACK: a .md/.markdown artifact is wrapped in a self-contained
      // renderer shell (never shown as raw bytes). HTML and everything else keep
      // the raw path. Both then flow through injectLavishSdk so annotation works.
      html = isMarkdownFile(validation.path)
        ? markdownArtifactShell(raw, { title: path.basename(validation.path), prefix: fleetPrefix(req) })
        : raw;
    } catch (err) {
      if (err && err.code === 'ENOENT') return sendArtifactError(res, 404, 'NOT_FOUND', 'file not found');
      return sendArtifactError(res, 500, 'INTERNAL', 'read failed: ' + err.message);
    }

    // Re-arm a watcher that was evicted by the FIFO cap: viewing is the natural
    // moment to restore live reload for this session.
    if (review.stale) {
      store.markStale(sessionId, false);
      startWatch(sessionId, validation.path);
    }

    const assetToken = mintAssetToken(sessionId);
    const injected = injectLavishSdk(html, {
      sessionId,
      key: review.key,
      assetBase: artifactAssetBaseForReq(sessionId, assetToken, req),
      assetToken,
      sdkSrc: artifactPath(sessionId, '/sdk.js', req),
      eventsUrl: artifactPath(sessionId, '/events', req),
    });
    store.setPresence(sessionId, { viewedAt: nowIso() });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // Version-derived ETag: Express otherwise hashes the whole body with its
    // default weak ETag, i.e. a second full pass over everything we just read.
    res.setHeader('ETag', 'W/"v' + String(review.version || 0) + '-' + String(size) + '"');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Artifact-Version', String(review.version || 0));
    res.send(injected);
  }

  router.get('/:sessionId/view', (req, res) => {
    serveView(req, res).catch(() => {
      if (!res.headersSent) sendArtifactError(res, 500, 'INTERNAL', 'view failed');
    });
  });

  /**
   * POST /refresh — the explicit "the file changed on disk, re-read it" verb that
   * the producer's artifact_refresh tool calls. It never existed on this router,
   * so artifact_refresh always failed UPSTREAM_ERROR(404); the panel's own ↻ was a
   * client-side `iframe.src + ?_r=Date.now()` cache-bust, i.e. the two sides
   * disagreed about what "refresh" means.
   *
   * It answers JSON (the producer contract) and pushes a reload broadcast so a
   * visible panel actually repaints. The panel's next GET /view is what re-reads
   * the bytes, so there is exactly one reader and the two verbs cannot drift.
   */
  router.post('/:sessionId/refresh', (req, res) => {
    const sessionId = req.params.sessionId;
    const review = store.get(sessionId);
    if (!review) return sendArtifactError(res, 404, 'NOT_FOUND', 'artifact review not found');

    const validation = validatePath(review.file);
    if (!validation || !validation.valid) {
      return sendArtifactError(res, 403, (validation && validation.code) || 'ACCESS_DENIED',
        (validation && validation.error) || 'Access denied', { allowedRoots: listRootSecurity() });
    }
    try {
      const stat = fs.statSync(validation.path);
      if (!stat.isFile()) return sendArtifactError(res, 400, 'INVALID_REQUEST', 'file must be a regular file');
      if (stat.size > maxArtifactBytes) {
        return sendArtifactError(res, 413, 'TOO_LARGE',
          'artifact is larger than the viewer limit; open a smaller file or raise AIORDIE_ARTIFACT_MAX_BYTES',
          { size: stat.size, limit: maxArtifactBytes });
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') return sendArtifactError(res, 404, 'NOT_FOUND', 'file not found');
      return sendArtifactError(res, 500, 'INTERNAL', 'stat failed: ' + err.message);
    }

    const version = store.bumpVersion ? store.bumpVersion(sessionId) : (review.version || 0);
    broadcastToSession(sessionId, { type: 'artifact_review_reload', sessionId, version });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      version,
      viewUrl: artifactPath(sessionId, '/view', req),
      status: review.status,
      visibility: review.visibility === 'dismissed' ? 'dismissed' : 'shown',
    });
  });

  router.get('/:sessionId/sdk.js', (req, res) => {
    const review = store.get(req.params.sessionId);
    if (!review) return res.status(404).type('text/plain').send('artifact review not found');
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'artifact-sdk-client.js'));
  });

  router.get('/:sessionId/asset/*', (req, res) => {
    const sessionId = req.params.sessionId;
    const review = store.get(sessionId);
    if (!review) return res.status(404).json({ error: 'artifact review not found' });

    const fileValidation = validatePath(review.file);
    if (!fileValidation || !fileValidation.valid) {
      return res.status(403).json({ error: (fileValidation && fileValidation.error) || 'Access denied' });
    }

    const rawAssetPath = String(req.params[0] || '');
    if (rawAssetPath.startsWith('_auth/')) {
      const assetToken = assetTokenFromRawPath(rawAssetPath);
      if (!assetToken ||
          !req.artifactAssetPathToken ||
          !safeEqualString(assetToken, req.artifactAssetPathToken) ||
          !safeEqualString(assetToken, mintAssetToken(sessionId))) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }

    const assetPath = stripAssetAuthPrefix(rawAssetPath, req);
    const resolved = resolveArtifactAsset(fileValidation.path, assetPath, validatePath);
    if (!resolved.valid) {
      return res.status(resolved.status || 403).json({ error: resolved.error || 'Access denied' });
    }

    try {
      const stat = fs.statSync(resolved.path);
      if (!stat.isFile()) return res.status(404).json({ error: 'asset not found' });
    } catch (err) {
      if (err && err.code === 'ENOENT') return res.status(404).json({ error: 'asset not found' });
      return res.status(500).json({ error: 'stat failed', message: err.message });
    }
    res.sendFile(resolved.path);
  });

  router.post('/:sessionId/prompts', async (req, res) => {
    const sessionId = req.params.sessionId;
    if (!store.get(sessionId)) return res.status(404).json({ error: 'artifact review not found' });

    const prompts = req.body && req.body.prompts;
    if (!Array.isArray(prompts)) return res.status(400).json({ error: 'prompts must be an array' });

    // Snapshot whether a poll is in flight BEFORE queuing: queuePrompts emits
    // 'feedback' synchronously, which makes an in-flight poll deliver + tear down
    // (decrementing the count to 0) before we could observe it. Reading the count
    // first is the correct "was the agent waiting when this arrived?" signal.
    const hadActivePoll = (activePolls.get(sessionId) || 0) > 0;

    const review = store.queuePrompts(sessionId, prompts, req.body ? req.body.domSnapshot : undefined);

    // Artifact push (default off; pushToAgent is null unless enabled). If the
    // agent was NOT waiting on a poll, the queued feedback would otherwise sit
    // until the agent next polls. Push it into the CLI as a new turn so an idle
    // agent reacts. When a poll WAS in flight the queue path already delivers it,
    // so we never inject then (injecting mid-turn would race the TUI).
    //
    // We CLAIM the feedback (ackFeedback) synchronously BEFORE the await, so a
    // poll that arrives during the push window sees an empty queue and cannot
    // also deliver the same feedback (no double-delivery). If the push then fails
    // or times out we re-queue exactly what we claimed, so feedback is never lost
    // and the poll path still works. The server hook applies its own PTY-quiet
    // idle check and may decline.
    let pushed = false;
    if (pushToAgent && !hadActivePoll) {
      const snapshot = store.peekFeedback(sessionId);
      const text = feedbackHasData(snapshot) ? formatFeedbackForAgent(snapshot.prompts) : '';
      if (text) {
        store.ackFeedback(sessionId, snapshot); // claim before await
        try {
          pushed = !!(await Promise.race([
            Promise.resolve(pushToAgent(sessionId, text)),
            new Promise((resolve) => setTimeout(() => resolve(false), pushTimeoutMs)),
          ]));
        } catch (_) {
          pushed = false;
        }
        if (!pushed) {
          // Re-queue what we claimed (to the FRONT, preserving order) so the poll
          // path still delivers it.
          store.restoreClaimedFeedback(sessionId, snapshot);
        }
      }
    }

    res.json({
      ok: true,
      pushed,
      queued: pushed ? 0 : (review ? review.queuedPrompts.length : 0),
    });
  });

  router.post('/:sessionId/layout-warnings', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!store.get(sessionId)) return res.status(404).json({ error: 'artifact review not found' });

    const warnings = req.body && req.body.layout_warnings;
    if (!Array.isArray(warnings)) return res.status(400).json({ error: 'layout_warnings must be an array' });

    const result = store.recordLayoutWarnings(sessionId, warnings);
    res.json({ ok: true, changed: !!(result && result.changed) });
  });

  // Structured action feedback (human→agent) — contract §3/§4. Actions are a typed
  // lane distinct from free-text /prompts: they are NEVER bracketed-paste-injected.
  // Approval-style actions (approve/reject/choose) route to the control-plane
  // respond path when a menu is pending (contract §5); everything else is enqueued
  // as a typed `action` event for the /await drain. Returns { ok, pushed, queued }.
  router.post('/:sessionId/actions', async (req, res) => {
    const sessionId = req.params.sessionId;
    if (!store.get(sessionId)) return res.status(404).json({ error: 'artifact review not found' });

    const actions = req.body && req.body.actions;
    if (!Array.isArray(actions)) return res.status(400).json({ error: 'actions must be an array' });

    let routed = 0;
    const toQueue = [];
    for (const raw of actions) {
      const norm = normalizeActionPayload(raw);
      if (!norm) continue;
      let handled = false;
      if (routeApprovalAction && isApprovalActionVerb(norm.action)) {
        try {
          handled = !!(await routeApprovalAction(sessionId, norm));
        } catch (_) {
          handled = false;
        }
      }
      if (handled) routed += 1;
      else toQueue.push(norm); // not routed (no live menu) → deliver via the drain so
                               // the human's intent is never lost. routed and drained
                               // are mutually exclusive per action, so no double-apply.
    }
    if (toQueue.length > 0) store.enqueueAction(sessionId, toQueue);

    res.json({ ok: true, pushed: routed > 0, queued: toQueue.length });
  });

  // Agent replaces the review's content (contract §1.1/§3.2). `file` (validatePath)
  // is re-read; `html` is written to the review's EXISTING sandboxed file, then a
  // reload is broadcast (never render an unsandboxed over-the-wire blob). Exactly
  // one of file|html; violations return the tagged-400 INVALID_REQUEST wire signal.
  /**
   * Write an artifact in place.
   *
   * Contract change: the review's target is IMMUTABLE after open. The old route
   * let a `file` body re-point a live review at another path, which meant
   * "update this artifact" could silently become "rewrite that file" -- and it
   * did: opening ~/.claude/plans/x.md and then sending {html} overwrote the plan
   * source. A retarget is now `open`, not `update`.
   *
   * The route also used to answer 200 for a `file` that did not exist, leaving the
   * store pointing at nothing until the next /view 404'd. Missing target is 404.
   *
   * Writes are atomic (tmp + rename): a panel reload that lands mid-write must
   * never render a half-written artifact.
   */
  router.post('/:sessionId/update', async (req, res) => {
    const sessionId = req.params.sessionId;
    const review = store.get(sessionId);
    if (!review) return sendArtifactError(res, 404, 'NOT_FOUND', 'artifact review not found');

    const idemKey = requestIdempotencyKey(req);
    const replay = idempotencyGet(sessionId, idemKey);
    if (replay) {
      // Replayed retry: same body, and crucially no second write, no second
      // version bump and no second reload broadcast.
      res.setHeader('Cache-Control', 'no-store');
      return res.status(replay.status).json(replay.body);
    }

    const file = req.body && req.body.file;
    const html = req.body && req.body.html;
    const markdown = req.body && req.body.markdown;
    const hasFile = typeof file === 'string' && file.length > 0;
    const contentKeys = [html, markdown].filter((v) => typeof v === 'string').length;
    if (hasFile && contentKeys > 0) {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'file and content are mutually exclusive');
    }
    // `{file}` alone is a re-read request (reload + version bump, no write); it is
    // what the previous retarget shape degraded into once targets became fixed.
    if (!hasFile && contentKeys !== 1) {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'exactly one of html|markdown[|file] is required');
    }

    // The target is fixed at open time; `file` is only accepted when it names that
    // same target (so callers that still send it keep working) and is ignored
    // otherwise with an explicit 409 instead of a silent retarget.
    if (!review.file) return sendArtifactError(res, 400, 'INVALID_REQUEST', 'review has no target file; open an artifact first');
    const targetValidation = validateWritePath(review.file);
    if (!targetValidation || !targetValidation.valid) {
      return sendArtifactError(
        res,
        403,
        (targetValidation && targetValidation.code) || 'ACCESS_DENIED',
        (targetValidation && targetValidation.error) || 'Access denied',
        { allowedRoots: listRootSecurity(), target: review.file }
      );
    }

    if (hasFile) {
      const candidate = validatePath(file);
      if (!candidate || !candidate.valid) {
        return sendArtifactError(res, 403, (candidate && candidate.code) || 'ACCESS_DENIED',
          (candidate && candidate.error) || 'Access denied', { allowedRoots: listRootSecurity() });
      }
      if (candidate.path !== targetValidation.path) {
        return sendArtifactError(res, 409, 'TARGET_IMMUTABLE',
          'an open review keeps its target file; call artifact_open to retarget',
          { target: review.file });
      }
    }

    const isMarkdownTarget = isMarkdownFile(targetValidation.path);
    if (typeof html === 'string' && isMarkdownTarget) {
      return sendArtifactError(res, 400, 'FORMAT_MISMATCH',
        'target is markdown; send markdown= instead of html= (open a .html target for HTML)',
        { target: review.file });
    }
    if (typeof markdown === 'string' && !isMarkdownTarget) {
      return sendArtifactError(res, 400, 'FORMAT_MISMATCH',
        'target is not markdown; send html= instead of markdown=', { target: review.file });
    }

    try {
      const stat = fs.statSync(targetValidation.path);
      if (!stat.isFile()) return sendArtifactError(res, 400, 'INVALID_REQUEST', 'target is not a regular file');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return sendArtifactError(res, 404, 'NOT_FOUND', 'target file no longer exists; re-open the artifact', { target: review.file });
      }
      return sendArtifactError(res, 500, 'INTERNAL', 'stat failed: ' + err.message);
    }

    const body = typeof html === 'string' ? html : markdown;
    const targetPath = targetValidation.path;
    if (typeof body === 'string') {
      const tmpPath = targetPath + '.aiordie-' + process.pid + '-' + Date.now() + '.tmp';
      try {
        await readGate(() => fs.promises.writeFile(tmpPath, body, 'utf8'));
        fs.renameSync(tmpPath, targetPath);
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing left to clean */ }
        return sendArtifactError(res, 500, 'INTERNAL', 'write failed: ' + err.message);
      }
      // Our own write is about to reach the watcher: swallow that one event (we
      // broadcast below) so the panel reloads once per update instead of twice.
      markSelfWrite(targetPath);
    }

    review.file = targetPath;
    const version = store.bumpVersion ? store.bumpVersion(sessionId) : null;
    broadcastToSession(sessionId, { type: 'artifact_review_reload', sessionId, version });
    const responseBody = { ok: true, viewUrl: artifactPath(sessionId, '/view', req), version };
    idempotencyPut(sessionId, idemKey, 200, responseBody);
    res.json(responseBody);
  });

  router.get('/:sessionId/events', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!store.get(sessionId)) return res.status(404).json({ error: 'artifact review not found' });

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let closed = false;
    function send(event, obj, id) {
      if (closed) return;
      try {
        if (id != null) res.write('id: ' + id + '\n');
        res.write('event: ' + event + '\n');
        res.write('data: ' + JSON.stringify(obj) + '\n\n');
      } catch (_) {
        cleanup();
      }
    }
    function onAgentReply(evt) {
      if (!evt || evt.aiSessionId !== sessionId) return;
      send('agent-reply', { type: 'agent-reply', id: evt.id, text: evt.text, reply: evt.reply }, evt.id);
    }
    function onPresence(evt) {
      if (!evt || evt.aiSessionId !== sessionId) return;
      send('presence', { type: 'presence', presence: evt.presence });
    }
    function onEnded(evt) {
      if (!evt || evt.aiSessionId !== sessionId) return;
      send('ended', { type: 'ended', status: 'ended', id: evt.id }, evt.id);
      cleanup();
      try { res.end(); } catch (_) { /* ignore */ }
    }
    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      store.removeListener('agent-reply', onAgentReply);
      store.removeListener('presence', onPresence);
      store.removeListener('ended', onEnded);
    }

    store.on('agent-reply', onAgentReply);
    store.on('presence', onPresence);
    store.on('ended', onEnded);
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch (_) { cleanup(); }
    }, sseHeartbeatMs);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    // Reconnect replay (C-P0-4): the browser's EventSource resends the last id it
    // saw via Last-Event-ID; replay exactly the gap (agent-reply / ended events
    // with a higher id) so a dropped SSE never loses a delivered reply. A fresh
    // connection (no header) replays nothing; the panel rehydrates via /history.
    const lastEventId = req.headers['last-event-id'];
    if (lastEventId != null && String(lastEventId).trim() !== '') {
      const missed = store.eventsSince(sessionId, lastEventId, ['agent-reply', 'ended']);
      for (const e of missed) {
        if (e.kind === 'agent-reply') {
          send('agent-reply', { type: 'agent-reply', id: e.id, text: e.text, reply: { role: 'agent', text: e.text, at: e.at, id: e.id } }, e.id);
        } else if (e.kind === 'ended') {
          send('ended', { type: 'ended', status: 'ended', id: e.id }, e.id);
        }
      }
    }

    const presence = store.setPresence(sessionId, { connected: true, lastSeen: nowIso() });
    send('presence', { type: 'presence', presence });

    req.on('close', () => {
      cleanup();
      store.setPresence(sessionId, { connected: false, lastSeen: nowIso() });
    });
  });

  router.post('/:sessionId/end', (req, res) => {
    const sessionId = req.params.sessionId;
    const review = store.end(sessionId);
    stopWatch(sessionId);
    if (!review) return res.status(404).json({ error: 'artifact review not found' });
    broadcastToSession(sessionId, { type: 'artifact_review_ended', sessionId });
    res.json({ ok: true, status: review.status });
  });

  // Hide/show the panel without ending the review (contract §9). Server-authoritative
  // visibility so a reconnecting panel and the artifact_dismiss tool agree. Body
  // { dismissed?: boolean } defaults true; the panel sends dismissed:false to
  // re-open. The review stays alive and the feedback channel stays open.
  router.post('/:sessionId/dismiss', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!store.get(sessionId)) return res.status(404).json({ error: 'artifact review not found' });
    const dismissed = !(req.body && req.body.dismissed === false);
    store.setVisibility(sessionId, dismissed ? 'dismissed' : 'shown');
    broadcastToSession(sessionId, { type: 'artifact_review_dismissed', sessionId, dismissed });
    res.json({ ok: true, visibility: dismissed ? 'dismissed' : 'shown' });
  });

  // Browser-only rehydrate/replay (contract §3.3). Returns the derived chat, the
  // typed event buffer, status, high-water cursor, and panel visibility.
  router.get('/:sessionId/history', (req, res) => {
    const sessionId = req.params.sessionId;
    const snapshot = store.historySnapshot(sessionId);
    if (!snapshot) return res.status(404).json({ error: 'artifact review not found' });
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.json(snapshot);
  });

  // Typed drain (contract §1/§2). Long-polls like /poll, but returns
  // { events: ArtifactEvent[], status, cursor } — comment + ended events with
  // id > cursor. Single-delivery is by cursor (the agent passes the returned
  // cursor next call), so this is non-destructive w.r.t. the legacy /poll queue.
  // Counts as an active poll so concurrent /prompts feedback is delivered here,
  // never injected into the PTY.
  router.get('/:sessionId/await', (req, res) => {
    const sessionId = req.params.sessionId;
    const review = store.get(sessionId);
    if (!review) return res.status(404).json({ error: 'artifact review not found' });

    const cursor = req.query && req.query.cursor != null ? String(req.query.cursor) : '0';
    const requestedHold = Number(req.query && req.query.timeoutMs);
    const holdMs = Number.isFinite(requestedHold) && requestedHold > 0
      ? Math.min(requestedHold, pollHoldMs)
      : pollHoldMs;

    function awaitPayload() {
      const current = store.get(sessionId) || review;
      const events = store.eventsSince(sessionId, cursor, ['comment', 'action', 'ended']);
      const highWater = events.reduce((m, e) => Math.max(m, Number(e.id) || 0), Number(cursor) || 0);
      return { events, status: current ? current.status : 'missing', cursor: String(highWater) };
    }

    const immediate = awaitPayload();
    if (immediate.events.length > 0 || review.status === 'ended') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      return res.end(JSON.stringify(immediate));
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let pollCounted = true;
    pollDelta(sessionId, 1);
    let done = false;
    let timeout = null;
    let heartbeat = null;
    function cleanup() {
      if (pollCounted) { pollCounted = false; pollDelta(sessionId, -1); }
      if (timeout) clearTimeout(timeout);
      if (heartbeat) clearInterval(heartbeat);
      store.removeListener('feedback', onFeedback);
      store.removeListener('agent-reply', onAny);
      store.removeListener('ended', onAny);
    }
    function finish(payload) {
      if (done) return;
      done = true;
      cleanup();
      try { res.end(JSON.stringify(payload)); } catch (_) { /* client gone */ }
    }
    function tick() {
      const payload = awaitPayload();
      if (payload.events.length > 0) finish(payload);
    }
    function onFeedback(evt) { if (evt && evt.aiSessionId === sessionId) tick(); }
    function onAny(evt) { if (evt && evt.aiSessionId === sessionId) tick(); }

    req.once('close', () => { if (!done) cleanup(); });
    timeout = setTimeout(() => finish(awaitPayload()), holdMs);
    heartbeat = setInterval(() => { try { res.write(' '); } catch (_) { cleanup(); } }, pollHeartbeatMs);
    if (typeof timeout.unref === 'function') timeout.unref();
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    store.on('feedback', onFeedback);
    store.on('agent-reply', onAny);
    store.on('ended', onAny);
  });

  router.get('/:sessionId/poll', (req, res) => {
    const sessionId = req.params.sessionId;
    const review = store.get(sessionId);
    if (!review) return res.status(404).json({ error: 'artifact review not found' });

    const immediate = store.peekFeedback(sessionId);
    if (feedbackHasData(immediate)) {
      return sendJsonWithAck(
        res,
        store,
        sessionId,
        pollPayload(review, immediate, 'review_feedback'),
        immediate
      );
    }
    if (review.status === 'ended') {
      return sendJsonWithAck(res, store, sessionId, pollPayload(review, null, 'ended'), null);
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    // This request is now an in-flight poll; mark the agent as actively waiting
    // so concurrent /prompts feedback is delivered HERE (not injected into the
    // PTY). Decremented exactly once on teardown.
    let pollCounted = true;
    pollDelta(sessionId, 1);

    let done = false;
    let snapshotToAck = null;
    let timeout = null;
    let heartbeat = null;
    function cleanup() {
      if (pollCounted) { pollCounted = false; pollDelta(sessionId, -1); }
      if (timeout) clearTimeout(timeout);
      if (heartbeat) clearInterval(heartbeat);
      store.removeListener('feedback', onFeedback);
      store.removeListener('ended', onEnded);
    }
    function finish(payload, snapshot) {
      if (done) return;
      done = true;
      snapshotToAck = snapshot || null;
      cleanup();
      try { res.end(JSON.stringify(payload)); } catch (_) { /* client already gone */ }
    }
    function onFeedback(evt) {
      if (!evt || evt.aiSessionId !== sessionId) return;
      const snapshot = store.peekFeedback(sessionId);
      if (!feedbackHasData(snapshot)) return;
      const current = store.get(sessionId) || review;
      finish(pollPayload(current, snapshot, 'review_feedback'), snapshot);
    }
    function onEnded(evt) {
      if (!evt || evt.aiSessionId !== sessionId) return;
      const current = store.get(sessionId) || review;
      finish(pollPayload(current, null, 'ended'), null);
    }

    res.once('finish', () => {
      if (snapshotToAck && feedbackHasData(snapshotToAck)) {
        store.ackFeedback(sessionId, snapshotToAck);
      }
      cleanup();
    });
    req.once('close', () => {
      if (!done) cleanup();
    });

    timeout = setTimeout(() => {
      const current = store.get(sessionId) || review;
      finish(pollPayload(current, null, 'poll'), null);
    }, pollHoldMs);
    heartbeat = setInterval(() => {
      try { res.write(' '); } catch (_) { cleanup(); }
    }, pollHeartbeatMs);
    if (typeof timeout.unref === 'function') timeout.unref();
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    store.on('feedback', onFeedback);
    store.on('ended', onEnded);
  });

  router.post('/:sessionId/agent-reply', (req, res) => {
    const sessionId = req.params.sessionId;
    if (!store.get(sessionId)) return res.status(404).json({ error: 'artifact review not found' });

    const text = req.body && req.body.text;
    if (typeof text !== 'string') return res.status(400).json({ error: 'text is required' });

    // Render is SSE-only (contract §5 / C-P0-1): addAgentReply emits 'agent-reply'
    // which the /events stream delivers. We deliberately do NOT also broadcast a WS
    // artifact_agent_reply — that second path double-rendered the chat bubble.
    const reply = store.addAgentReply(sessionId, text);
    res.json({ ok: true, reply });
  });

  // Body-parser errors for THIS router (4-arg, so it must stay last). The router's
  // own artifactJsonParser rejects a body over artifactBodyLimitBytes before any
  // handler runs; without this the error escapes to Express's default handler,
  // which answers with an HTML page the Bun client cannot parse into an
  // artifact error. Erroring here keeps the contract "every artifact error is
  // JSON with a code" true even for a body that never reached a route.
  router.use((err, req, res, next) => {
    if (res.headersSent || !err || !err.type) return next(err);
    if (err.type === 'entity.too.large') {
      return sendArtifactError(res, 413, 'TOO_LARGE',
        'request body is larger than the artifact limit; send a smaller document or raise AIORDIE_ARTIFACT_MAX_BYTES',
        { size: err.length, limit: err.limit });
    }
    if (err.type === 'entity.parse.failed' || err.type === 'encoding.unsupported'
        || err.type === 'charset.unsupported' || err.type === 'entity.verify.failed') {
      return sendArtifactError(res, 400, 'INVALID_REQUEST', 'request body is not valid JSON');
    }
    return next(err);
  });

  return router;
}

module.exports = {
  ArtifactReviewStore,
  artifactBodyLimitBytes,
  artifactKeyForFile,
  createAssetTokenSigner,
  createArtifactReviewRouter,
  feedbackHasData,
  formatFeedbackForAgent,
  buildArtifactPushPayload,
  artifactPushEnabledFromEnv,
  normalizeActionPayload,
  isApprovalActionVerb,
  injectLavishSdk,
  isMarkdownFile,
  markdownArtifactShell,
  resolveArtifactAsset,
};
