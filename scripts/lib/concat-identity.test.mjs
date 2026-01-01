// concat-identity.test.mjs — the concat-identity checks in scripts/lib/concat-identity.mjs: byte
// identity, manifest coverage, piece order, and build CLI output. Each runs once against the real
// repository with the real `execFileSync`, and once as a negative proof by direct call with an
// injected `exec` or a PIECES mutation restored in finally.
//
// Price tag: recurring cost is the direct check cases, of which the byte identity cases
// concatenate src/ four times, the manifest cases run two `git ls-files`, the build CLI case
// runs one real build into an OS temp dir, the output replacement case runs one real build and
// reads one Git blob, the permissions case runs one real build, and the derivation case copies
// src/ to an OS temp dir, lists its pieces once,
// concatenates it four times and runs one CLI build into that dir.
//
// Run: node --test scripts/lib/concat-identity.test.mjs   (or `npm run test:scripts`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, cpSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PIECES, concatBytes, piecesIn } from '../build-concat.mjs';
import {
  BYTE_IDENTITY_REMEDY,
  checkBuildCliOutput,
  checkByteIdentity,
  checkManifestCoverage,
  checkPieceOrder,
} from './concat-identity.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// The real context: git and the build command run for real against this repository. The piece
// order check takes no context, so its real-manifest assertion opens its negative-proof test below.
const REAL = { root: REPO_ROOT, exec: execFileSync };

test('source split: concat(src/*) matches the committed artifact', () => {
  assert.deepEqual(
    checkByteIdentity(REAL),
    [],
    `concat(src/*) drifted from the committed index.html — ${BYTE_IDENTITY_REMEDY}`,
  );
});

test('source split: every tracked src/ code file is in the PIECES manifest (no orphan / no missing)', () => {
  assert.deepEqual(checkManifestCoverage(REAL), []);
});

test('source split: the build CLI writes the assembled bytes to its OUTFILE', () => {
  assert.deepEqual(checkBuildCliOutput(REAL), []);
});

test('the build CLI preserves an open reader during output replacement', () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'concat-replacement-'));
  try {
    const outFile = join(temporaryDirectory, 'index.html');
    const previousBytes = Buffer.from('<!doctype html>previous build\n');
    const childEnv = { ...process.env, OUTFILE: outFile };
    delete childEnv.SRCDIR;

    writeFileSync(outFile, previousBytes);
    const reader = openSync(outFile, 'r');
    try {
      execFileSync(process.execPath, ['scripts/build-concat.mjs'], {
        cwd: REPO_ROOT,
        env: childEnv,
      });
      assert.ok(readFileSync(reader).equals(previousBytes), 'open reader must retain the previous build bytes');
    } finally {
      closeSync(reader);
    }

    const committedBytes = execFileSync('git', ['show', 'HEAD:index.html'], {
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.ok(readFileSync(outFile).equals(committedBytes), 'fresh reader must get the complete build bytes');
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('the build CLI preserves existing output permissions', {
  skip: process.platform === 'win32' ? 'Windows does not support POSIX file mode bits' : false,
}, () => {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'concat-permissions-'));
  try {
    const outFile = join(temporaryDirectory, 'index.html');
    const childEnv = { ...process.env, OUTFILE: outFile };
    delete childEnv.SRCDIR;

    writeFileSync(outFile, 'previous build');
    chmodSync(outFile, 0o640);
    execFileSync(process.execPath, ['scripts/build-concat.mjs'], {
      cwd: REPO_ROOT,
      env: childEnv,
    });
    assert.equal(statSync(outFile).mode & 0o777, 0o640);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

// The pinned order is the check's own constant, so a reorder is provoked on the real manifest and
// restored in finally. The index guard matters because an indexOf of -1 would splice the LAST
// entry out and leave PIECES corrupted for every later test rather than failing here.
function withTimeChartsPieceMovedLast(fn) {
  const at = PIECES.indexOf('script/18c-time-charts.js');
  assert.notEqual(at, -1, 'script/18c-time-charts.js must be in PIECES for the reorder protocol');

  PIECES.splice(at, 1);
  PIECES.push('script/18c-time-charts.js');
  try {
    fn();
  } finally {
    PIECES.pop();
    PIECES.splice(at, 0, 'script/18c-time-charts.js');
  }
}

test('the concat-identity check rejects a committed artifact that drifted from the source pieces', () => {
  // The real concatenation is the independent expected value; the injected exec answers the
  // committed-artifact query with it, then with bytes that differ, so HEAD is never touched.
  const committed = (bytes) => ({ root: REPO_ROOT, exec: () => bytes });

  assert.deepEqual(
    checkByteIdentity(committed(concatBytes())),
    [],
    'a committed artifact equal to concat(src/*) must verify',
  );
  assert.match(
    checkByteIdentity(committed(Buffer.from('<!doctype html>drifted'))).join('\n'),
    /^concat\(src\/\*\) drifted from the committed index\.html/,
    'a committed artifact that differs from concat(src/*) must be reported',
  );
});

test('the concat-identity check rejects a source piece missing from the build manifest', () => {
  // The real tracked listing is the independent expected value; the injected exec replays it
  // with one file added or removed, which is the orphan/missing shape the manifest check owns.
  const tracked = execFileSync('git', ['ls-files', 'src'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const listing = (files) => ({ root: REPO_ROOT, exec: () => `${files.join('\n')}\n` });

  assert.deepEqual(
    checkManifestCoverage(listing(tracked)),
    [],
    'the committed src/ tree must already satisfy the PIECES manifest',
  );
  assert.match(
    checkManifestCoverage(listing([...tracked, 'src/script/99-orphan.js'])).join('\n'),
    /src\/script\/99-orphan\.js/,
    'a tracked src/ file absent from PIECES must be named as an orphan',
  );
  assert.match(
    checkManifestCoverage(listing([...tracked, 'src/style/99-orphan.css'])).join('\n'),
    /src\/style\/99-orphan\.css/,
    'a tracked style file absent from PIECES must be named as an orphan',
  );
  assert.match(
    checkManifestCoverage(listing(tracked.filter((file) => file !== 'src/script/18c-time-charts.js'))).join('\n'),
    /src\/script\/18c-time-charts\.js/,
    'a PIECES entry with no tracked file must be named as missing',
  );

  // An unmerged index lists a conflicted path once per stage, which a sorted-array
  // comparison rejects; a set-based tracked side does not.
  assert.match(
    checkManifestCoverage(listing([...tracked, 'src/script/18c-time-charts.js'])).join('\n'),
    /src\/script\/18c-time-charts\.js appears more than once in the tracked src listing/,
    'a repeated tracked src/ entry must be named',
  );

  // A repeated PIECES entry inlines the same piece twice yet leaves both tracked/manifest
  // sets equal, so it is provoked on the real manifest and restored in finally.
  PIECES.push('script/18c-time-charts.js');
  try {
    assert.match(
      checkManifestCoverage(listing(tracked)).join('\n'),
      /src\/script\/18c-time-charts\.js appears more than once/,
      'a duplicated PIECES entry must be named',
    );
  } finally {
    PIECES.pop();
  }
});

test('the concat-identity check rejects a time-charts piece moved out of its pinned slot', () => {
  assert.deepEqual(checkPieceOrder(), [], 'the committed PIECES order must already be pinned');

  withTimeChartsPieceMovedLast(() => {
    assert.match(
      checkPieceOrder().join('\n'),
      /^PIECES order drifted: expected script\/18a-cfd\.js, script\/18b-mc-sampling\.js, script\/18c-time-charts\.js, script\/19-cycle-time-card\.js, script\/19a-mc-results\.js, got script\/18a-cfd\.js, script\/18b-mc-sampling\.js, script\/19-cycle-time-card\.js,/,
      'a time-charts piece no longer between CFD and the Cycle card must be named',
    );
  });
});

test('the concat-identity check rejects a build CLI that writes bytes other than concat(src/*)', () => {
  // The injected exec stands in for the build subprocess and writes to the OUTFILE the check
  // chose, which is the only channel a real build has to report its bytes back.
  const writeWrongBytes = (_command, _args, options) => {
    writeFileSync(options.env.OUTFILE, '<!doctype html>not the assembled bytes');
  };

  assert.deepEqual(
    checkBuildCliOutput({ root: REPO_ROOT, exec: writeWrongBytes }),
    ['the build CLI wrote bytes that differ from concat(src/*)'],
    'a build CLI whose OUTFILE differs from concat(src/*) must be reported',
  );
});

test('the build derives its pieces from the files, placing valid additions by name and naming a misnamed or unexpected one', () => {
  // A copy of the real src/ is the fixture: it must build the same bytes before any file is
  // added, so a failure afterwards is the added file's and not the copy's.
  const copy = mkdtempSync(join(tmpdir(), 'concat-derivation-'));
  try {
    const copiedSrc = join(copy, 'src');
    cpSync(resolve(REPO_ROOT, 'src'), copiedSrc, { recursive: true });
    assert.ok(concatBytes(copiedSrc).equals(concatBytes()), 'an untouched copy of src/ must build the same bytes');

    // Valid additions that sort before and after every real style and every real script. The expected
    // list is written out from the known names, so a build that ignored discovered files cannot match it.
    for (const [dir, ext] of [['style', 'css'], ['script', 'js']]) {
      writeFileSync(join(copiedSrc, dir, `00-aaa-first.${ext}`), '/* first */\n');
      writeFileSync(join(copiedSrc, dir, `99-zzz-last.${ext}`), '/* last */\n');
    }
    const styleOpen = PIECES.indexOf('shell/02a-style-open.html') + 1;
    const shellEnd = PIECES.indexOf('shell/03-shell.html') + 1;
    const expected = [
      ...PIECES.slice(0, styleOpen),
      'style/00-aaa-first.css',
      ...PIECES.slice(styleOpen, shellEnd - 1),
      'style/99-zzz-last.css',
      'shell/03-shell.html',
      'script/00-aaa-first.js',
      ...PIECES.slice(shellEnd, -1),
      'script/99-zzz-last.js',
      'shell/99-foot.html',
    ];
    assert.deepEqual(piecesIn(copiedSrc), expected, 'valid added style and script files must be placed by name');
    const expectedBytes = Buffer.concat(expected.map((rel) => readFileSync(join(copiedSrc, rel))));
    assert.ok(
      concatBytes(copiedSrc).equals(expectedBytes),
      'the added files must be built in that order with no glue bytes',
    );

    // Only the real CLI prints the piece count it built, so its stdout and OUTFILE are the observers.
    const stdout = execFileSync('node', [resolve(REPO_ROOT, 'scripts/build-concat.mjs')], {
      env: { ...process.env, SRCDIR: copiedSrc, OUTFILE: join(copy, 'index.html') },
      encoding: 'utf8',
    });
    assert.ok(
      stdout.includes(`from ${expected.length} pieces`),
      'the build CLI must report the piece count of the folder it built',
    );
    assert.ok(
      readFileSync(join(copy, 'index.html')).equals(expectedBytes),
      'the build CLI must write the added files in that order to OUTFILE',
    );

    writeFileSync(join(copiedSrc, 'style', '7-bad.css'), '');
    assert.throws(() => concatBytes(copiedSrc), /style\/7-bad\.css/, 'a misnamed style file must be named');
    rmSync(join(copiedSrc, 'style', '7-bad.css'));

    writeFileSync(join(copiedSrc, 'script', '7-bad.js'), '');
    assert.throws(() => concatBytes(copiedSrc), /script\/7-bad\.js/, 'a misnamed script file must be named');
    rmSync(join(copiedSrc, 'script', '7-bad.js'));

    writeFileSync(join(copiedSrc, 'shell', 'extra.html'), '');
    assert.throws(() => concatBytes(copiedSrc), /shell\/extra\.html/, 'an unexpected shell file must be named');
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
