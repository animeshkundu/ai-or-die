'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');

// Regression guard for a CI hazard, not for product behaviour.
//
// Two floors have applied here. The second supersedes the first without
// relaxing it, and both are recorded because the first is still true:
//
//   1.60.0 - Playwright releases before this download every browser byte and
//   then hang forever in extraction when run on Node >= 24.16
//   (microsoft/playwright#41000). Verified locally on Node 26.6.0: 1.58.2
//   hangs (killed at 240s), 1.60.0 completes.
//
//   1.61.0 - the first release that supports the ubuntu-26.04 runner image,
//   which is what `ubuntu-latest` resolves to since the 20261129 image
//   rollout. 1.60.0's registry carries no `ubuntu26.04-x64` entry at all, so
//   on that image `playwright install` fails immediately with
//     ERROR: Playwright does not support chromium on ubuntu26.04-x64
//   and every browser job dies in the install step before a single test runs.
//   1.61.0 ships the `ubuntu26.04-x64` dependency table plus the matching
//   chromium and webkit download paths.
//
// Pinning the floor here stops a future dependency edit from silently walking
// back under either one.
const MIN_PLAYWRIGHT = [1, 61, 0];

function parseVersion(range) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(range);
  assert.ok(match, `unparseable @playwright/test version range: ${range}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(actual, minimum) {
  for (let i = 0; i < minimum.length; i++) {
    if (actual[i] > minimum[i]) return true;
    if (actual[i] < minimum[i]) return false;
  }
  return true;
}

describe('Playwright version floor', () => {
  const repoRoot = path.join(__dirname, '..');

  it('package.json declares @playwright/test at or above the ubuntu-26.04 floor', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const range = pkg.devDependencies && pkg.devDependencies['@playwright/test'];
    assert.ok(range, '@playwright/test must stay a devDependency');
    assert.ok(
      atLeast(parseVersion(range), MIN_PLAYWRIGHT),
      `@playwright/test ${range} is below ${MIN_PLAYWRIGHT.join('.')}; ` +
        'the ubuntu-latest runner image has no browser build for it'
    );
  });

  it('the lockfile resolves @playwright/test at or above the floor', () => {
    const lockPath = path.join(repoRoot, 'package-lock.json');
    if (!fs.existsSync(lockPath)) return;
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const entry = lock.packages && lock.packages['node_modules/@playwright/test'];
    assert.ok(entry && entry.version, 'lockfile must resolve @playwright/test');
    assert.ok(
      atLeast(parseVersion(entry.version), MIN_PLAYWRIGHT),
      `lockfile pins @playwright/test ${entry.version}, below ${MIN_PLAYWRIGHT.join('.')}`
    );
  });
});
