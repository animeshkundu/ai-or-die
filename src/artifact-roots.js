'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Artifact-viewer read roots.
 *
 * The artifact review panel is a HUMAN review surface for a file the agent
 * already has Read access to: the session workspace, plus the agent's own
 * configuration trees (~/.claude, ~/.pi). The general file-browser sandbox
 * (`validatePath`, baseFolder only) is a different surface and is NOT widened
 * here -- uploads and browser edits keep their strict root.
 *
 * Two properties matter for a process that runs for weeks:
 *
 *  1. Roots are canonicalized ONCE at construction. The previous single-root
 *     implementation re-canonicalized the root on every `validateArtifactPath`
 *     call (`_canonicalizePathSync` on both sides inside `isPathWithinRoot`),
 *     and the artifact routes validate once per request -- plus once more per
 *     sibling asset. With more than one root that becomes a real per-request
 *     syscall tax on Windows, where `realpathSync.native` is a
 *     CreateFile+GetFinalPathName+Close triple.
 *
 *  2. A canonicalized candidate is compared LEXICALLY against those roots. No
 *     directory walk, no per-request stat of the roots.
 *
 * `mode` is a hard capability, not documentation: `ro` roots are refused for
 * the write paths (`POST /update`), so widening reads to all of ~/.claude
 * cannot rewrite a skill, an agent definition, or a settings file.
 */

// Credential-shaped names that the viewer will not render even inside an
// allowed root. Defense-in-depth, not the boundary: the boundary is the root
// list. This exists because widening to all of ~/.claude otherwise makes the
// panel able to display a live OAuth token, and the panel's SDK posts DOM
// snapshots back on "Send" -- which would put that token into model context.
const DENIED_BASENAMES = new Set([
  '.credentials.json',
  '.credentials.json.lock',
  '.aiordie-artifact.json',
  'github_token',
  'github_agent_token',
  'workiq-token.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);

const DENIED_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks']);

/** True when the basename is credential-shaped and must not be rendered. */
function isDeniedArtifactBasename(basename) {
  if (!basename || typeof basename !== 'string') return false;
  const lower = basename.toLowerCase();
  if (DENIED_BASENAMES.has(lower)) return true;
  const dot = lower.lastIndexOf('.');
  if (dot > 0 && DENIED_EXTENSIONS.has(lower.slice(dot))) return true;
  return false;
}

function resolveDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch (_) {
    return path.resolve(dir);
  }
}

/**
 * Build the ordered root list. Order is priority: the first matching root wins,
 * so the workspace is checked before the (much broader) dotdirs.
 *
 * @param {object} options
 * @param {string} options.baseFolder      session workspace
 * @param {string} options.homedir
 * @param {string[]} [options.extraRoots]  AIORDIE_ARTIFACT_EXTRA_ROOTS entries (read-only)
 * @param {(p: string) => string} [options.canonicalize]  injected so the caller
 *        can keep ONE canonicalization implementation (the server's also expands
 *        Windows 8.3 short names and strips the `\\?\` long-path prefix).
 * @returns {Array<{id: string, dir: string, mode: 'rw'|'ro'}>}
 */
function buildArtifactRoots(options) {
  const opts = options || {};
  const homedir = opts.homedir || os.homedir();
  const canonicalize = typeof opts.canonicalize === 'function' ? opts.canonicalize : resolveDir;
  const candidates = [];

  function push(id, dir, mode) {
    if (!dir || typeof dir !== 'string') return;
    candidates.push({ id, dir: String(dir), mode });
  }

  push('workspace', opts.baseFolder, 'rw');
  push('claude-plans', path.join(homedir, '.claude', 'plans'), 'rw');
  push('claude', path.join(homedir, '.claude'), 'ro');
  push('pi', path.join(homedir, '.pi'), 'ro');

  const extra = Array.isArray(opts.extraRoots) ? opts.extraRoots : [];
  extra.forEach((dir, index) => {
    if (!dir || typeof dir !== 'string' || !dir.trim()) return;
    push('extra:' + index, dir.trim(), 'ro');
  });

  // Canonicalize once. Dedupe by canonical dir, keeping the FIRST id (priority
  // order) but upgrading the mode to `rw` if any later entry grants it -- so a
  // root reachable through two spellings (workspace === ~/.claude/plans when the
  // workspace IS the plans dir) keeps the strictly greater capability.
  const byDir = new Map();
  const roots = [];
  for (const candidate of candidates) {
    const dir = canonicalize(candidate.dir);
    if (typeof dir !== 'string' || !dir) continue;
    const existing = byDir.get(dir);
    if (existing) {
      if (candidate.mode === 'rw') existing.mode = 'rw';
      continue;
    }
    const entry = { id: candidate.id, dir, mode: candidate.mode };
    byDir.set(dir, entry);
    roots.push(entry);
  }
  return roots;
}

/** True when `canonicalPath` is `root` itself or a descendant. Lexical only. */
function isWithinRoot(canonicalPath, rootDir) {
  if (!canonicalPath || !rootDir) return false;
  const relative = path.relative(rootDir, canonicalPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** First root containing `canonicalPath`, or null. Lexical only (roots are canonical). */
function matchArtifactRoot(roots, canonicalPath) {
  if (!Array.isArray(roots) || !canonicalPath) return null;
  for (const root of roots) {
    if (isWithinRoot(canonicalPath, root.dir)) return root;
  }
  return null;
}

/**
 * Build the validator used by the artifact router.
 *
 * @param {object} options
 * @param {Array} options.roots
 * @param {(p: string) => string} [options.canonicalize]  injected so the caller
 *        keeps ONE canonicalization implementation (the server's handles Windows
 *        8.3 short names and the `\\?\` prefix).
 * @param {(basename: string) => boolean} [options.isDenied]
 */
function createArtifactPathValidator(options) {
  const opts = options || {};
  const roots = Array.isArray(opts.roots) ? opts.roots : [];
  const canonicalize = typeof opts.canonicalize === 'function'
    ? opts.canonicalize
    : (p) => resolveDir(p);
  const isDenied = typeof opts.isDenied === 'function'
    ? opts.isDenied
    : isDeniedArtifactBasename;

  /** Canonicalize a target that may not exist yet (leaf resolved via its parent). */
  function canonicalizeTarget(target) {
    const out = canonicalize(target);
    return typeof out === 'string' && out ? out : path.resolve(String(target));
  }

  /**
   * Validate a read target.
   * @returns {{valid: true, path: string, root: object} | {valid: false, error: string, code?: string}}
   */
  function validate(target) {
    if (!target || typeof target !== 'string') {
      return { valid: false, error: 'Path is required', code: 'INVALID_REQUEST' };
    }
    const canonicalPath = canonicalizeTarget(target);
    const root = matchArtifactRoot(roots, canonicalPath);
    if (!root) {
      return {
        valid: false,
        error: 'Access denied: Path is outside the allowed artifact roots',
        code: 'OUTSIDE_ROOTS',
      };
    }
    if (isDenied(path.basename(canonicalPath))) {
      return {
        valid: false,
        error: 'Access denied: credential-shaped file is never rendered in the artifact panel',
        code: 'DENIED_FILE',
      };
    }
    return { valid: true, path: canonicalPath, root };
  }

  /** Validate a WRITE target: same as `validate`, plus the root must be `rw`. */
  function validateWrite(target) {
    const base = validate(target);
    if (!base.valid) return base;
    if (base.root.mode !== 'rw') {
      return {
        valid: false,
        error: 'Access denied: root "' + base.root.id + '" is read-only for the artifact panel',
        code: 'READ_ONLY_ROOT',
        root: base.root,
      };
    }
    return base;
  }

  return { validate, validateWrite, canonicalizeTarget, roots };
}

module.exports = {
  buildArtifactRoots,
  createArtifactPathValidator,
  isDeniedArtifactBasename,
  isWithinRoot,
  matchArtifactRoot,
  DENIED_BASENAMES,
  DENIED_EXTENSIONS,
};
