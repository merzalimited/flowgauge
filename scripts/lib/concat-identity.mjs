// concat-identity.mjs — the four source-split invariants,
// expressed as plain Node checks: byte identity between concat(src/*) and the committed artifact,
// the time-charts piece order, PIECES/tracked-src coverage, and the build CLI actually writing the
// assembled bytes.
//
// Every check returns drift as a list of messages rather than throwing, so one run names every
// drift at once; a failure of the injected `exec` itself, such as `git show` failing, throws to
// the caller. The checker writes only inside an OS temp dir, so it never dirties the checkout it
// verifies. Each
// checkout-reading check runs whatever `exec` its caller injects (scripts/lib/concat-identity.test.mjs
// passes execFileSync).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PIECES, concatBytes } from '../build-concat.mjs';

// The time-charts piece sits between the CFD piece and the Cycle card. The pinned order is
// what makes the concatenation byte-deterministic, so a reorder is drift against the
// committed artifact, not a cosmetic change.
const ORDERED_TIME_CHART_PIECES = [
  'script/18a-cfd.js',
  'script/18b-mc-sampling.js',
  'script/18c-time-charts.js',
  'script/19-cycle-time-card.js',
  'script/19a-mc-results.js',
];

/** @typedef {(file: string, args: string[], options?: import('node:child_process').ExecFileSyncOptions) => Buffer} Exec */

/** @param {string} root */
function srcDir(root) {
  return path.join(root, 'src');
}

// The committed artifact is the baseline: the deploy job runs `cp dist/index.html index.html`
// before the suite, so a working file can be minified while src/ still concatenates to the
// committed source.
/** @param {{ root: string, exec: Exec }} checkout */
export function checkByteIdentity({ root, exec }) {
  const built = concatBytes(srcDir(root));
  const artifact = exec('git', ['show', 'HEAD:index.html'], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  if (Buffer.compare(built, artifact) === 0) return [];
  // Byte counts alone cannot locate a length-preserving edit, so name the first differing
  // offset and quote both sides around it.
  const offset = firstDifferingOffset(built, artifact);
  return [
    `concat(src/*) drifted from the committed index.html (built ${built.length} bytes, committed ${artifact.length} bytes)`
      + `; first difference at byte ${offset}: built ${excerptAt(built, offset)} vs committed ${excerptAt(artifact, offset)}`,
  ];
}

export const BYTE_IDENTITY_REMEDY = 'run `npm run build` and commit index.html';

/** @param {Buffer} built @param {Buffer} artifact */
function firstDifferingOffset(built, artifact) {
  const shared = Math.min(built.length, artifact.length);
  for (let index = 0; index < shared; index += 1) {
    if (built[index] !== artifact[index]) return index;
  }
  return shared;
}

/** @param {Buffer} buffer @param {number} offset */
function excerptAt(buffer, offset) {
  return JSON.stringify(buffer.subarray(offset, offset + 40).toString('utf8'));
}

export function checkPieceOrder() {
  const start = PIECES.indexOf(ORDERED_TIME_CHART_PIECES[0]);
  const actual = PIECES.slice(start, start + ORDERED_TIME_CHART_PIECES.length);
  if (actual.join(',') === ORDERED_TIME_CHART_PIECES.join(',')) return [];
  return [`PIECES order drifted: expected ${ORDERED_TIME_CHART_PIECES.join(', ')}, got ${actual.join(', ') || '(none)'}`];
}

// A tracked src/ code file absent from PIECES is dropped from the build with no other signal
// (the build and the byte check both iterate PIECES), so the filesystem is read here.
/** @param {{ root: string, exec: Exec }} checkout */
export function checkManifestCoverage({ root, exec }) {
  const tracked = exec('git', ['ls-files', 'src'], { cwd: root })
    .toString()
    .split('\n')
    .filter((file) => /\.(js|css|html)$/.test(file)); // code pieces only — a future src/.gitattributes is exempt
  const trackedSet = new Set(tracked);
  const manifestList = PIECES.map((rel) => `src/${rel}`);
  const manifest = new Set(manifestList);
  return [
    ...tracked.filter((file) => !manifest.has(file)).map((file) => `${file} is tracked but missing from the PIECES manifest`),
    ...[...manifest].filter((file) => !trackedSet.has(file)).map((file) => `${file} is in the PIECES manifest but not tracked`),
    ...duplicatesOf(manifestList).map((file) => `${file} appears more than once in the PIECES manifest`),
    ...duplicatesOf(tracked).map((file) => `${file} appears more than once in the tracked src listing (unmerged index?)`),
  ];
}

// Set membership alone cannot see a repeated entry: a repeated PIECES entry inlines the same
// piece twice into the artifact, and a repeated tracked entry means git listed one path once
// per merge stage. Both sides are therefore compared as multisets, not as sets.
/** @param {string[]} list */
function duplicatesOf(list) {
  return [...new Set(list.filter((file, index) => list.indexOf(file) !== index))];
}

// Exercises the real `npm run build` path — the argv guard and OUTFILE branch that an
// in-process concatBytes() call skips.
/** @param {{ root: string, exec: Exec }} checkout */
export function checkBuildCliOutput({ root, exec }) {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'fg-concat-'));
  try {
    const outFile = path.join(temporaryDirectory, 'index.html');
    // Both build inputs are neutralised AFTER the spread: OUTFILE is overwritten because an
    // ambient one could redirect the build into the verified checkout (or any other
    // operator-controlled path), and SRCDIR is removed so the child resolves its own default
    // rather than building from foreign pieces and reporting false drift.
    /** @type {NodeJS.ProcessEnv} */
    const childEnv = { ...process.env, OUTFILE: outFile };
    delete childEnv.SRCDIR;
    exec('node', ['scripts/build-concat.mjs'], {
      cwd: root,
      env: childEnv,
      stdio: 'pipe',
    });
    if (Buffer.compare(readFileSync(outFile), concatBytes(srcDir(root))) === 0) return [];
    return ['the build CLI wrote bytes that differ from concat(src/*)'];
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
