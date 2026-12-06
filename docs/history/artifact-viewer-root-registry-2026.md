# Artifact viewer: root registry, server-owned create, bounded reads, reachable size cap

## What happened

The artifact review panel could only reach `process.cwd()`, so the artifacts people actually wanted reviewed
were out of bounds. Repo dotdirs held plans (`.pi/plans/`, `.github-router/plans/`) and the agent's config
trees held the rest (`~/.claude/plans/*.md` from the ExitPlanMode auto-open hook, skills, `~/.pi/`).
`~/.claude/plans` had been bolted on as a second special case, `AIORDIE_ARTIFACT_EXTRA_ROOTS` was set nowhere
in either repo, and the producer's only move was to guess a path and eat a `403` it could not act on.

Five defects surfaced while probing the shipped code, all confirmed by request:

- `POST /:id/update` with `{file}` silently retargeted a live review (it rewrote a
  `~/.claude/plans/*.md` out from under the panel).
- `POST /:id/update` with `{file: "….nope.html"}` returned `200` and left `/view` answering `404`.
- No `/refresh` route existed at all, so `artifact_refresh` always failed `UPSTREAM_ERROR(404)`; the panel's
  own refresh button was a client-side `iframe.src` cache-bust, so the two sides disagreed about the verb.
- `GET /view` did an unbounded synchronous `readFileSync`, and the review map never evicted an entry.
- The content cap was set beside a second, smaller, invisible cap. `create` and `update` send the artifact as
  the request body, and the app-wide `express.json()` (~100 KB) parsed them before the artifact router ran,
  so any document over ~75 KB died as an HTML `PayloadTooLargeError` regardless of
  `AIORDIE_ARTIFACT_MAX_BYTES`. The cap looked configurable and was not.

## Root cause

One root plus a synchronous read, in a process that runs for weeks, on a surface whose useful files were all
outside that root. Widening the root without fixing the read would have made `~/.claude/projects/**/*.jsonl`
(routinely tens to hundreds of MB) renderable, one blocking read at a time, from an HTTP handler. And the
producer was acting as the authorization boundary: it decided where files went, which is exactly the
decision it had no information to make.

The size cap had a second root cause of its own: it was enforced twice, in two places, with two different
numbers and no relationship between them. The artifact router compared against `maxArtifactBytes`; the
app-wide body parser bounded the same documents at its default. The narrower one ran first, so the
configured cap was never the effective cap on the authoring paths.

## Fix

- **Root registry** (`src/artifact-roots.js`): `workspace` rw, `claude-plans` rw, `claude` ro, `pi` ro,
  `extra:N` ro. Roots are canonicalized once at construction with the server's own
  `_canonicalizePathSync` and compared lexically per request (the old code re-canonicalized the root on
  every validation, plus once per sibling asset). Dedupe is by canonical dir, upgrading the mode to `rw` if
  any later spelling grants it. `mode` is enforced by a separate write validator, so reads can be wide while
  writes stay narrow. A basename deny-list covers credential-shaped files as defence in depth.
- **Server-owned placement** (`POST /:id/create`): writes `<root>/.aiordie/artifacts/<slug>-<hash8>.<ext>`
  atomically, content-addressed, best-effort `.git/info/exclude`, then opens it. The write is inside a
  readable root by construction.
- **Discovery** (`GET /roots`, `GET /browse`): ids and modes only (never host paths), one directory per call,
  no per-entry `stat`, dotfiles included, paged to 200, `403 OUTSIDE_ROOT` on a `../` escape even into
  another allowed root (a destination outside every root fails the root check first and answers
  `403 OUTSIDE_ROOTS`).
- **Bounded reads**: `413 TOO_LARGE` above `AIORDIE_ARTIFACT_MAX_BYTES` (10 MiB default), async read behind
  a 4-slot FIFO gate, version-derived `ETag` instead of Express's body hash.
- **The body ceiling is derived, not configured**: the artifact router mounts its own
  `express.json({ limit: artifactBodyLimitBytes(cap) })` with `cap * 4 + 1 MiB`, and `/api/artifact` is
  exempted from the app-wide parser. Raising `AIORDIE_ARTIFACT_MAX_BYTES` now raises the body limit with it,
  and the router's own 4-arg error handler answers an over-limit body as `413 TOO_LARGE` JSON and a malformed
  one as `400 INVALID_REQUEST` instead of letting body-parser's HTML page reach the Bun client's `JSON.parse`.
- **Separated verbs**: `/refresh` answers JSON and bumps a version; `/view` stays the single reader.
  `/update`'s target became immutable (`409 TARGET_IMMUTABLE`, retarget = `open`), `{file}` alone degrades
  to a re-read, a format that does not match the target is `400 FORMAT_MISMATCH`, and the write is atomic
  (tmp + rename) with the watcher echo suppressed so the panel reloads once.
- **Finite store**: `sweep({endedTtlMs, maxEntries})` on the existing 5-minute eviction tick ages out ended
  reviews and caps the map; watcher FIFO eviction marks the review `stale` and broadcasts, so live reload
  degrading is visible instead of silent.
- **Idempotency**: `Idempotency-Key` on `open`/`update`, byte-bounded LRU with a 10-minute TTL; a replay
  never re-bumps the version, re-arms the watcher, or re-broadcasts.

The general file-browser sandbox (`validatePath`, `baseFolder` only) is untouched: uploads, browser edits,
and the editor are a write surface with a different blast radius.

## Producer side (github-router)

`artifact_create` (inline content, server picks the location, with a workspace fallback for an ai-or-die that
predates `POST /create`), `artifact_browse` (roots then directories, paged), `artifact_update` reduced to
`html` XOR `markdown` with no `file`, `artifact_open` gaining path hygiene plus the `rootId`/`version` echo,
and 403s enriched with `allowedRoots` and a hint. `artifactPathForServer` expands `~` and deliberately leaves
relative paths relative so the SERVER resolves them against its own base folder, not the proxy's cwd.

## Tests

`test/control/artifact-roots.test.js` (12), `artifact-review.test.js` (9), `artifact-routes.test.js` (52),
plus the pre-existing `artifact-extra-roots.test.js` (2); all 75 green. The four new route cases pin the body
ceiling: a 300 KB `create`, a 300 KB `update`, an over-limit body answering structured `TOO_LARGE`, and
malformed JSON answering a structured `400`. The test harness mirrors `server.js` by exempting
`/api/artifact` from its own `express.json()`, so it cannot pass with a body path the server does not ship.
The symlink-escape case uses a directory junction on Windows so it no longer needs elevation and no longer
skips. Producer: `tests/artifact/*` and `tests/isolated/claude-md-injection.test.ts` (54) green,
`bun run typecheck` and `bun run lint` clean.

## Known limits

The cap refuses rather than truncating. The deny-list is a heuristic; the root list is the boundary.
`~/.claude/plans` stays the one writable spot under `~/.claude` because the ExitPlanMode hook writes there.
The body ceiling is generous (4x the cap) to absorb JSON escaping; it is not a second, independent knob, so a
caller who wants to accept a genuinely larger document raises the one variable that governs both.
