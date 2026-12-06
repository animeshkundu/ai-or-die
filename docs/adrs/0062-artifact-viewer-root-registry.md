# ADR-0062: Artifact viewer root registry, server-owned create, and bounded reads

## Status

**Accepted**

## Date

2026-12-06

**Supersedes:** ADR-0033, sandbox paragraph only ("Every artifact + sibling-asset path goes through
`validatePath()` (the `baseFolder` sandbox) ..."). Every other decision in ADR-0033 stands: the native
in-process loop, the destructive-read store, the asset path-token, the injected `postMessage` SDK, and the
github-router tool channel are unchanged.

**Extends:** ADR-0035 (panel split / push) and the frozen wire contract
(`docs/architecture/artifact-panel-v2-contract.md`).

## Context

ADR-0033 scoped every artifact path to `baseFolder`, the server's `process.cwd()`. That was correct for a
single-user loopback tool, and wrong for the way the panel is actually used now: the artifacts people want
reviewed are the ones the agent just produced, and those live wherever the agent's own tooling put them.

Four concrete breakages came out of that mismatch.

1. **The interesting files were all outside the base folder.** Repo dotdirs held plans and generated
   documents (`.pi/plans/`, `.github-router/plans/`), and the agent's own config trees held the rest
   (`~/.claude/plans/*.md` written by the ExitPlanMode auto-open hook, `~/.claude/` skills and agent
   definitions, `~/.pi/`). The only writable root the auto-open hook could reach was `~/.claude/plans`,
   which was bolted on as a second special case, and `AIORDIE_ARTIFACT_EXTRA_ROOTS` — the intended escape
   hatch — was set nowhere in either repo, so it had never been exercised.
2. **The producer had to guess paths.** github-router wrote an artifact somewhere it hoped the server could
   see and called `POST /open`. When the guess was wrong the model got a `403` it could not act on: it had
   no way to enumerate what the viewer could reach, and no way to ask the server to place the file.
3. **The read path was unbounded.** `GET /view` did a synchronous whole-file `readFileSync` in a process
   that is expected to stay up for weeks. Widening the roots without addressing that would have made
   `~/.claude/projects/**/*.jsonl` (routinely tens to hundreds of MB) renderable, one blocking read at a
   time, from an HTTP handler.
4. **The size cap was not the cap that ran.** `POST /create` and `/update` send the artifact AS the request
   body, and the app-wide `express.json()` (~100 KB) parsed those bodies before the artifact router ran.
   So a document over ~75 KB was rejected as an HTML `PayloadTooLargeError` no matter what
   `AIORDIE_ARTIFACT_MAX_BYTES` said: the configured cap was unreachable on the authoring paths, and the
   failure was not even in the artifact error vocabulary.

Widening also creates a real hazard the narrow sandbox did not have. `~/.claude/.credentials.json` holds a
live OAuth token, and the panel's injected SDK posts a DOM snapshot back to the agent on "Send" — so a
regex-level accident that renders a credentials file would put that token into model context.

## Decision

### 1. Replace the single sandbox with an explicit root registry (`src/artifact-roots.js`)

The artifact routes validate against an ordered list of roots, each carrying an id and a hard `mode`:

| id | dir | mode | why |
|---|---|---|---|
| `workspace` | `baseFolder` (`process.cwd()`) | `rw` | the repo under review, dotdirs included |
| `claude-plans` | `~/.claude/plans` | `rw` | the ExitPlanMode auto-open hook writes `<plan>.aiordie.html` beside the plan |
| `claude` | `~/.claude` | `ro` | skills, agent definitions, settings, plans |
| `pi` | `~/.pi` | `ro` | the pi harness's own trees |
| `extra:N` | `AIORDIE_ARTIFACT_EXTRA_ROOTS` entries | `ro` | operator escape hatch |

- Roots are canonicalized **once** at construction and compared **lexically** per request. The previous
  single-root implementation re-canonicalized the root on every validation, and an artifact request
  validates once for the target plus once per sibling asset; on Windows that is a
  `CreateFile`+`GetFinalPathName`+`Close` triple each time. The server injects its own
  `_canonicalizePathSync` so there is exactly one canonicalization implementation (it also expands 8.3
  short names and strips the `\\?\` prefix).
- Dedupe is by canonical dir, keeping the first id but **upgrading the mode to `rw`** when any later
  spelling grants it. This makes the "workspace IS `~/.claude/plans`" configuration keep the strictly
  greater capability instead of depending on candidate order.
- `mode` is enforced, not documentary. `POST /update` uses a write validator that requires the matched
  root to be `rw`, so widening reads to all of `~/.claude` cannot rewrite a skill, an agent definition, or
  a settings file.
- Basename deny-list (defence in depth, not the boundary): `.credentials.json`, `.credentials.json.lock`,
  `.aiordie-artifact.json`, `github_token`, `github_agent_token`, `workiq-token.json`, `id_rsa`,
  `id_ed25519`, `id_ecdsa`, and the extensions `.pem .key .p12 .pfx .keystore .jks`.

The general file-browser sandbox (`validatePath`, `baseFolder` only) is **not** widened. Uploads, browser
edits, and the editor keep their strict root: they are a write surface driven by the human's own UI, with
different blast radius. Two surfaces, two policies.

### 2. The server owns artifact placement (`POST /:id/create`)

The producer no longer writes a file and hopes. `POST /create` takes `{content, format, name?, root?}` and
the server writes to `<root>/.aiordie/artifacts/<slug>-<hash8>.<md|html>` inside a writable root of its own
choosing, then opens it. Consequences:

- The write is inside an allowed root **by construction**; the "guess the cwd" failure mode is gone.
- The name is content-addressed, so resending identical content is a no-op instead of one file per retry,
  and nothing accumulates on a clock or random name in a weeks-long process.
- The write is atomic (`<target>.aiordie-<pid>-<ts>.tmp` + `rename`), so a watcher reload can never render
  a half-written file, and the server's own write is marked so the watcher echo is suppressed (one reload
  per update, not two).
- `.aiordie/` is appended to `.git/info/exclude` best-effort. That failure is swallowed: a review must not
  fail because git metadata was unwritable.

### 3. Bound the read path

- `GET /view`, `POST /refresh`, `POST /create` and `POST /update` `stat` (or measure the inline body) first
  and return `413 TOO_LARGE` with `{size, limit}` above `AIORDIE_ARTIFACT_MAX_BYTES` (default 10 MiB)
  instead of rendering or writing.
- The read is asynchronous and gated by a 4-slot FIFO semaphore (`DEFAULT_READ_CONCURRENCY`), so a slow or
  cloud-hydrated file cannot block the event loop and N panels cannot stack whole-file reads. The gate uses
  no timers and no `unref`'d handles.
- The HTTP body ceiling is **derived from the content cap**, not configured beside it:
  `artifactBodyLimitBytes(cap) = cap * 4 + 1 MiB`. The artifact router mounts its own
  `express.json({ limit })` and `/api/artifact` is exempted from the app-wide `express.json()` (~100 KB),
  because a body ceiling below the content cap makes the cap unreachable: the request dies in the parser
  before any handler runs. Deriving one from the other means raising the cap raises the ceiling, and the
  router's own error handler answers an over-limit body as `413 TOO_LARGE` JSON rather than an HTML page.
- `ETag` is version-derived (`W/"v<N>-<size>"`) rather than Express's default body hash, which would be a
  second full pass over everything just read.

### 4. Separate the verbs instead of sharing a handler

`POST /refresh` answers JSON (`{ok, version, viewUrl, status, visibility}`) and bumps the version; it is
**not** a second reader. `GET /view` remains the only code path that reads and renders bytes. This is what
keeps "refresh" from drifting away from "view": refresh says "the content changed, repaint", and the next
view is what re-reads it.

`POST /update` has an **immutable target**: the review keeps the file it was opened on. A `file` argument is
accepted only when it canonicalizes to that same target (`409 TARGET_IMMUTABLE` otherwise); retargeting means
calling `open`. `{file}` alone degrades to a re-read. `html` against a markdown target (and vice versa) is
`400 FORMAT_MISMATCH` rather than a silent corrupt write. A target that no longer exists is `404 NOT_FOUND`
instead of a `200` followed by a broken `/view`.

### 5. Keep the store finite

Reviews are in-memory, and were never evicted: `POST /end` kept the entry and only trimmed its payload, so a
long-lived process accumulated one map entry per artifact ever reviewed. A sweep on the existing 5-minute
eviction tick now ages out **ended** reviews (`endedTtlMs` 30 min) under a hard cap (`maxEntries` 200) that
evicts the least-recently-used ended entry first. Open reviews never time out.

The watcher pool has its own cap (64). When the FIFO evicts a watcher the review is marked `stale` and a
`artifact_review_stale` frame is broadcast, so the panel shows that live reload stopped instead of going
quietly dead; the next `GET /view` re-arms it.

### 6. Idempotency on the non-idempotent POSTs

`open` and `update` honor an `Idempotency-Key` (10-minute TTL, 256-entry LRU, byte-bounded) and replay the
stored `{status, body}`. A replay never re-bumps the version, never re-arms the watcher, and never
re-broadcasts. The key is read from the header and from the body, so both callers work.

## Consequences

### Positive

- The panel can review what the agent actually produced, in the workspace or in its own config trees,
  without a special case per location.
- The producer has no path guesswork left: `artifact_create` writes inline content, `artifact_browse`
  enumerates what is reachable, and `artifact_open` points at a file that already exists.
- `~/.claude` and `~/.pi` stay read-only, so a review can never rewrite agent behaviour.
- A stock artifact cannot stall or balloon the process, and a weeks-long server does not accumulate review
  state.
- Failures are structured JSON with actionable codes, so the Bun client's `JSON.parse` never sees an
  Express HTML error page.

### Negative

- Two path policies now exist (artifact roots vs `baseFolder`). That is deliberate, but it means a reader
  must know which surface they are looking at; the spec names both.
- The cap refuses rather than truncates. A genuinely large artifact needs
  `AIORDIE_ARTIFACT_MAX_BYTES` raised, and the panel shows an error rather than a partial render.
- The basename deny-list is a heuristic. It stops the specific credential files we know about; the actual
  boundary is the root list and the `ro` modes.
- `~/.claude/plans` remains the single writable spot under `~/.claude`. Moving the auto-open output to
  `.aiordie/artifacts` would be cleaner, and is left as a follow-up because the hook's current behaviour is
  in use.

### Neutral

- `artifact_update({file})` retargeting is gone. The producer's `artifact_update` schema drops `file`
  entirely; it is a breaking change for any third-party producer, and the correct replacement is `open`.
- `validateArtifactPath` now delegates to a validator built once at startup. `isPathWithinRoot` remains for
  the general browser and is no longer on the artifact path.

## Notes

- Contract: `docs/architecture/artifact-panel-v2-contract.md`. The additive endpoints (`/roots`, `/browse`,
  `/create`, `/refresh`, the JSON `/update` shape, `413`/`409`/`403 READ_ONLY_ROOT` codes) are
  forward-compatible under the contract's §11 ignore rule: an older panel never calls them, and an unknown
  error code is expected to be surfaced verbatim rather than parsed.
- Browse error split: a `../` escape that lands in ANOTHER allowed root is `403 OUTSIDE_ROOT` (the request
  left the root it named); a path outside EVERY root fails the root check first and keeps the validator's
  own `403 OUTSIDE_ROOTS`. Both are 403 with the root list attached, so a client never has to branch on the
  distinction to recover.
- Tests: `test/control/artifact-roots.test.js`, `test/control/artifact-review.test.js`,
  `test/control/artifact-routes.test.js`, `test/control/artifact-extra-roots.test.js`.
