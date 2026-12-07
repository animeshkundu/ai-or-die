# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Mesh sidecar auto-update (on by default, Win11-first): the manager
  verifies the lock-pinned binary on every start (promoting a staged build
  while the image is free) and re-checks every 24h (±15m jitter) for
  long-lived daemons. On drift it stages the verified download and recycles
  only the sidecar — server and sessions never drop, the same tailnet URL is
  re-established with no re-enroll. A second freshness tier tracks the newest
  `mesh-*` release (Tailscale bumps arrive within hours, manifest-verified
  against the full platform matrix); every staged build is pre-flighted
  (`--version` must report the expected hash) before the good child is
  touched, and the sidecar reports `MESH-VERSION <tsVersion> <hash>` with
  install provenance for status. Failed builds roll back to a `.prev`
  backup once (live-but-URL-less children are left alone) and are quarantined
  persistently (`mesh/quarantine.json`, 30-day TTL). Kill-switches:
  `AIORDIE_MESH_AUTO_UPDATE=0`, `AIORDIE_AUTO_UPDATE=0`. See ADR-0061 and
  `docs/specs/mesh.md`.
- Embedded Tailscale client v1.104.1 → **v1.106.4** (`mesh/go.mod`), which the
  auto-update machinery above ships to every running fleet with zero operator
  action. Brings the ML-KEM-768 hybrid post-quantum WireGuard handshake for
  tailnet traffic between v1.106+ peers, multi-peer Linux throughput work, and
  the Windows/macOS reliability fixes in 1.105/1.106. v1.106 raises no OS
  floor: the macOS 13 minimum dates from v1.104, and Windows/Linux are
  unchanged, so the published asset matrix (windows/linux/darwin ×
  amd64/arm64) is identical. `go 1.27.4` in `mesh/go.mod` matches what
  `tailscale.com v1.106.4` itself requires, so `actions/setup-go`
  (`go-version-file`) picks the same toolchain CI builds with.
- Artifact viewer root registry: the panel used to reach only `process.cwd()`,
  plus a hardcoded `~/.claude/plans` and an `AIORDIE_ARTIFACT_EXTRA_ROOTS`
  that was set nowhere in either repo, so the artifacts agents actually
  produce (repo dotdir plans, `~/.claude/plans/*.md` from the ExitPlanMode
  auto-open, skills, `~/.pi/`) sat out of bounds and the producer could only
  guess a path and eat a `403` it had no way to act on. Roots are now a
  registry built once at startup (`workspace` rw, `claude-plans` rw,
  `claude` ro, `pi` ro, `extra:N` ro), canonicalized with the server's own
  `_canonicalizePathSync` and compared lexically per request, with writes
  gated by a separate validator so reads can be wide while writes stay
  narrow. Two new routes make placement the server's decision instead of the
  model's: `GET /roots` + `GET /browse` for discovery, and
  `POST /:id/create` writing `<root>/.aiordie/artifacts/<slug>-<hash8>.<ext>`
  atomically, content-addressed, inside a readable root by construction.
  `GET /:id/view` is bounded and async behind a 4-slot gate; `POST
  /:id/refresh` is a version bump plus one reload broadcast rather than a
  second reader; `update`'s target is immutable (`409 TARGET_IMMUTABLE`,
  retarget = `open`); ended reviews age out on the existing eviction tick.
  The general file-browser sandbox is untouched. See ADR-0062 and
  `docs/history/artifact-viewer-root-registry-2026.md`.

### Fixed
- Short-landscape assistant chooser fits at first paint on any font stack.
  In the `max-height: 600px` range the chooser promises every tool card is
  visible at once, but card height came from the description line, which wraps
  differently per installed font: 55px rows on the 24.04 runner image, 67px on
  26.04, so the last card ended 7px below the fold and
  `76-client-visual-evidence` (which asserts the promise) went red on ubuntu
  alone. Cards now drop the description in that range, leaving icon and name at
  the 52px min-height. The full name and description stay in each card's
  `aria-label`, so assistive tech is unaffected.
- Playwright **1.60.0 → 1.61.0**, the first release whose platform registry
  carries `ubuntu26.04-x64`. `ubuntu-latest` now resolves to the `ubuntu-26.04`
  runner image, where 1.60.0 answers
  `Playwright does not support chromium on ubuntu26.04-x64` and every browser
  job died in the install step before a single test ran. 1.61.0 ships the
  `ubuntu26.04-x64` dependency table plus the matching Chromium and WebKit
  download paths. It also moves bundled Chromium 148 → 149 and WebKit
  26.4 → 26.5, so both versions were measured against the committed
  `09-visual-regression` baselines: identical outcome on each (same 4 pass,
  same 5 fail, pixel ratios within 0.1% of each other), which means no visual
  baseline churn is attributable to the bump. The floor in
  `test/playwright-version-floor.test.js` moves up with it so a dependency
  edit cannot walk back under the ubuntu-26.04 requirement.
- Artifact content cap raised from 2 MiB to 10 MiB, and the real ceiling
  made reachable. The cap was enforced twice, in two places, with two
  unrelated numbers: the router compared against `maxArtifactBytes` while the
  app-wide `express.json()` (~100 KB) parsed `create`/`update` bodies first,
  so any document over ~75 KB died as an HTML `PayloadTooLargeError` no
  matter what `AIORDIE_ARTIFACT_MAX_BYTES` said. `/api/artifact` is now
  exempt from the app-wide parser and the router mounts its own derived from
  the cap (`artifactBodyLimitBytes(cap) = cap * 4 + 1 MiB`), so raising the
  env var raises both. The router's own 4-arg error handler answers an
  over-limit body as structured `413 TOO_LARGE` (`{size, limit}`) and a
  malformed one as `400 INVALID_REQUEST`, so a client's `JSON.parse` never
  sees an Express HTML page.

### Performance
- HOT-06 — TerminalBridge OSC 7: added a process-wide validated-path
  cache (LRU 256 entries, 5 s TTL) on top of the existing per-session
  same-raw fast-path. Eliminates redundant `validatePath` syscalls
  across multi-tab clients hitting the same cwd, and across
  intra-session prompt alternation (e.g. `pushd`/`popd`, multi-segment
  prompts). See `docs/audits/hot-01-osc7-dedupe.md`.
- HOT-07 — FileWatcher: moved MD5 hashing off the `_flush()` hot path
  into a bounded async queue (`fs.promises.readFile`, concurrency 8).
  Eliminates the synchronous `fs.readFileSync` that blocked the event
  loop for the duration of each disk read under bulk-edit storms
  (~600 ms cumulative for a 20-file burst). Per-path hash cache
  preserves `file-tabs.js`'s content-unchanged short-circuit for
  rapid same-mtime re-touches. See `docs/audits/hot-02-filewatcher-hash.md`.
- HOT-09 — Server attachment-dir size check: replaced the per-upload
  O(N) `readdirSync` + per-entry `statSync` scan with a per-dir
  `(bytes, mtimeMs)` cache. Freshness is verified by a single
  `fs.statSync(dir)` to compare mtimes; matching mtime returns cached
  bytes (no scan). Successful uploads incrementally update the cache;
  the sweep invalidates it. Eliminates the 50 ms event-loop block per
  upload on a 1000-file SSD dir (5-20 s on a network share). See
  `docs/audits/hot-04-attachment-scan.md`.
- HOT-10 — SessionStore: replaced the in-process bare `JSON.stringify`
  on the save hot path with a streaming serializer that stringifies
  each session entry on its own tick, yielding via `await
  setImmediate()` between entries. Per-session work is bounded at
  ~10 ms on a 512 KB output buffer, so the event-loop stays
  interruptible regardless of session count. Output is byte-identical
  to `JSON.stringify(data)` for the standard envelope shape (asserted
  by `test/session-store.test.js`); on-disk format unchanged. Picked
  this over the memo-recommended `worker_threads` offload because
  structured-clone of the data on the sender thread would re-introduce
  most of the block we're trying to eliminate. See
  `docs/audits/hot-05-sessionstore-stringify.md`.

### Security
- HOT-08 — Server WebSocket message handler: added a 1 MB
  application-layer size guard (`MAX_WS_MESSAGE_BYTES`) before
  `JSON.parse`. Oversized frames now receive
  `{type:'error', code:'message_too_large'}` and a WS-standard 1009
  close. Prevents a buggy or malicious client from blocking the event
  loop for tens-to-hundreds of ms per frame (the ws library's
  protocol-layer `maxPayload: 8 MB` was the only prior gate, and it
  doesn't prevent JSON.parse cost). See
  `docs/audits/hot-03-ws-frame-size.md`.

## [0.1.0] - 2025-02-06

### Added
- Multi-tool support: Claude, GitHub Copilot, Google Gemini, OpenAI Codex, and raw Terminal
- BaseBridge architecture for cross-platform CLI tool management
- Dynamic tool card UI — automatically detects installed tools
- Microsoft Dev Tunnels integration for secure remote access
- Real-time terminal streaming via xterm.js and WebSocket
- Multi-session support with persistent tabs
- Token-based authentication (auto-generated by default)
- Session persistence across server restarts
- Cross-platform support (Linux and Windows via ConPTY)
- Progressive Web App (PWA) with installable manifest
- Mobile-responsive design with touch-optimized controls
- Comprehensive documentation in docs/ (architecture, specs, ADRs, agent instructions)
- AI agent infrastructure with 5 specialized personas
- CI/CD pipeline with cross-platform test matrix
- Validation scripts for Linux and Windows
