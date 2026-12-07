# ubuntu-latest became ubuntu-26.04, and Playwright 1.60.0 has no browser for it (2026)

Status: fixed by raising the Playwright floor to 1.61.0.

## Symptom

Every `ubuntu-latest` browser job went red within about 30 seconds, and the
`smoke (ubuntu-latest)` longevity job with it. No test ever ran:

```
browser (chromium-client-redesign+3, ubuntu-latest)   fail  30s
browser (chromium-client-redesign-mobile+3, ubuntu-latest)  fail  34s
...
prewarm chromium (ubuntu-latest)                      fail  26s
prewarm webkit   (ubuntu-latest)                      fail  23s
smoke (ubuntu-latest)                                 fail  29s
```

All the `windows-latest` cells of the same matrix were green. `npm audit`,
`test (ubuntu-latest)`, `build-binary`, and the Go sidecar job were green too,
which is the tell: only jobs that install a browser were failing.

The annotation named the failing step and nothing else useful:

```
X Playwright install failed for 'chromium'. Partial progress was cached; a re-run resumes from it.
```

## Root cause

Two facts sat on opposite sides of a version boundary, and nothing in the repo
connected them.

**1. The runner image moved.** `Set up job` reports `Ubuntu 26.04.1 LTS`,
`Image: ubuntu-26.04`, image version `20261129.15.1`. `ubuntu-latest` had
re-pointed to the 26.04 image (the `ubuntu26/20261129.15` release).

**2. Playwright 1.60.0 predates that platform.** Its registry has no
`ubuntu26.04-x64` entry at all - zero occurrences in
`playwright-core/lib/coreBundle.js`, versus sixteen in 1.61.0 (the
`hostRequirements` entry plus the Chromium and WebKit download paths). Given a
platform it has no "desktop" entry for, `_downloadURLs` returns an empty list
and the installer throws before touching the network:

```
BEWARE: your OS is not officially supported by Playwright; installing dependencies for ubuntu26.04-x64 as a fallback.
Cannot install dependencies for ubuntu26.04-x64 with Playwright 1.60.0!
Failed to install browsers
Error: ERROR: Playwright does not support chromium on ubuntu26.04-x64
```

It fails in under half a second, which is why both attempts plus the 5 s
backoff finished in 5 s and the whole job died at ~30 s.

`package.json` said `"@playwright/test": "^1.60.0"`, so the caret already
permitted 1.61+. `package-lock.json` pinned 1.60.0 and `npm ci` installs what
the lock says. This was the same shape as the earlier
`microsoft/playwright#41000` extraction hang (see
`docs/history/` entry for the 2026-08-04 CI repair): `package.json` allowed the
fix, the lockfile held the broken version, and the failure appeared only in CI.

The retry loop could not have rescued it either. A retry is for a transient
cause; this is deterministic, and the second attempt failed 34 ms earlier than
the first.

## Fix

Raise the floor to `1.61.0` in `package.json`, `package-lock.json`, and
`test/playwright-version-floor.test.js` (which asserts both files so a later
dependency edit cannot walk back under it). 1.61.0 is the *first* release with
ubuntu-26.04 support, so it is the minimum rather than a preference - jumping to
`latest` (1.65.x) buys nothing here and moves the bundled browsers further.

`ubuntu-latest` is deliberately **not** pinned to `ubuntu-24.04`. Pinning would
have been a one-line change with no browser churn, but 24.04 is on the same
retirement clock that just removed 22.04, and the next re-point would produce
this identical failure with the diagnosis already forgotten. The label is also
what branch protection, `scripts/ci-cache-keys.js`, and the audit docs all key
on, so renaming it is a repo-wide diff for a deferral.

`package-lock.json` was hand-edited to the three entries that actually change
(`@playwright/test`, `playwright`, `playwright-core`, plus the root range)
instead of regenerating the whole lock. A full `npm install` on a different npm
major rewrites unrelated metadata - `peer` flags and `libc` arrays on optional
binary packages - which turns a three-package bump into 43 lines of noise in a
file nobody reads closely.

## Verification

**The bump does not move the visual baselines.** Bundled Chromium goes
148 (rev 1223) to 149 (rev 1228) and WebKit 26.4 to 26.5, so both versions were
measured against the same committed snapshots on the same machine:

| Case | 1.60.0 | 1.61.0 |
|---|---|---|
| active tab / settings modal / tool card available / context menu items | pass | pass |
| context menu visible | fail ~21,300 px (0.03) | fail ~21,200 px (0.03) |
| multiple tabs open | fail ~20,600 px (0.03) | fail ~20,500 px (0.03) |
| terminal active with shell prompt | fail ~19,700 px (0.03) | fail ~19,550 px (0.03) |
| tool card installable | fail 931 px (0.04) | fail 931 px (0.04) |
| welcome screen with tool cards | fail 17,384 px (0.02) | fail 17,384 px (0.02) |

The same four pass and the same five fail on both versions, with ratios that
differ by under 0.1% of an image. Pixel counts are not bit-stable across runs
of the *same* version either - repeated 1.61.0 runs moved by a few hundred
pixels on the terminal and tab cases - which is why the table gives the ratio
and an approximate count rather than pretending the number is a fingerprint.
Those five failures are pre-existing on the `win32` baselines and are unrelated
to this bump; the point of running both versions is that the bump changes
nothing about them.

**The failure is repo-wide, and that is the diagnosis.** The same
`Playwright does not support chromium on ubuntu26.04-x64` line appears in
`.github/workflows/longevity-smoke.yml`'s ubuntu cell and in the untouched
`feat/health-doctor` branch's CI run (`46237526612`), so this was not introduced
by any one PR - `main` itself had not had a green CI run since 2026-05-28, three
months before the image re-point.

**Local:** `npx mocha test/playwright-version-floor.test.js` 2 passing;
`node scripts/ci-browser-matrix.js --check` and `node scripts/ci-cache-keys.js
--check` both exit 0 (neither keys on a specific ubuntu label, which is why
neither had to change).

## Known limits

The five pre-existing visual-regression failures above are still red on
`win32` baselines and are not addressed here. They failed identically before
this change on a machine that never had a green run of that project, so
"before the bump" is a measurement, not a baseline: the honest statement is
that the bump is neutral on them, not that they are correct.
