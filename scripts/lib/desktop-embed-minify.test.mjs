import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// The file-only half of the desktop-embed code-protection contract; tests/desktop-embed-minify.spec.ts
// keeps the checks that need the minified build.

// Stable top-level GLOBAL names a release embed must mangle away. Mirror of the TOPLEVEL_SENTINELS array
// in build.rs, and of the pool in the spec, so a single future rename can't silently void either side.
const TOPLEVEL_POOL = ['renderKPIs', 'normalizeRows', 'getCycleTime', 'monteCarloHowMany',
                       'effectiveStatusCategory', 'getCompletionDate', 'getLeadTimeSeries'];

describe('desktop embed — forward-safety guard (cheap, no build)', () => {
  // Protects the top-level-mangle invariant for ALL future work, including the AI coach: a
  // global referenced by a name terser can't rename in lockstep breaks under the mangle. The
  // OTHER such construct — inline on* handlers — is already held at zero by
  // tests/desktop-no-inline-handlers.spec.ts (the desktop-CSP invariant, with a broader regex),
  // so it isn't re-checked here. This covers the remaining one: window['name'] string lookups,
  // scanning the committed index.html (static markup AND innerHTML-injected strings alike).
  test("no window['name'] string lookups of globals (terser can't rename the string)", () => {
    // The COMMITTED source = exactly what a release build minifies + embeds (immune to any
    // working-tree swap, matching tests/demo-build.spec.ts).
    const source = execFileSync('git', ['show', 'HEAD:index.html'], { maxBuffer: 64 * 1024 * 1024 }).toString();
    const lookups = source.match(/window\s*\[\s*['"]/g) || [];
    assert.equal(lookups.length, 0, `found window['…'] lookups: ${lookups.join(', ')}`);
  });
});

describe('desktop embed — build.rs stages the protected artifact in release', () => {
  // build.rs is the Rust gate that actually embeds the frontend into the binary, but it can't
  // run in the metered Chromium CI (compiling Tauri is expensive). The artifact specs prove build-demo's OUTPUT is protected; this locks build.rs's
  // load-bearing release contract by SOURCE, so the merge-conflict / refactor vector — flipping
  // the release branch back to raw ../index.html, or dropping a fail-closed guard — can't
  // re-ship readable source past a green suite. A source assertion is weak, but it is the right
  // tool for a build script the CI cannot execute, and it pins the exact regression named above.
  const BUILD_RS = readFileSync(resolve('src-tauri', 'build.rs'), 'utf8');

  test('release stages the minified dist/index.html, not raw ../index.html', () => {
    assert.ok(BUILD_RS.includes('../dist/index.html'), 'release index source must be ../dist/index.html');
    // The raw path is still legitimately present for the DEBUG branch; assert the release
    // SELECTION keys on the profile so a revert to unconditional-raw is caught.
    assert.match(BUILD_RS, /if\s+release\s*\{[^}]*dist\/index\.html/s);
  });

  test('release fails closed on un-minified (<!--) AND un-mangled (POOL of sentinel globals)', () => {
    assert.ok(BUILD_RS.includes('assert_release_index_protected'));
    assert.ok(BUILD_RS.includes('<!--'));                      // un-minified guard
    // The top-level-mangle guard keys on a POOL, not one symbol, so a single future rename
    // can't silently void it. Require ≥3 of the JS-side pool to appear in the Rust guard.
    const guardSentinels = TOPLEVEL_POOL.filter((g) => BUILD_RS.includes(g));
    assert.ok(guardSentinels.length >= 3);
  });
});


test('desktop build prerequisite creates only the staging directory', () => {
  const config = JSON.parse(readFileSync(resolve('src-tauri', 'tauri.conf.json'), 'utf8'));
  const hook = config.build.beforeBuildCommand;
  const roots = [];
  const fixture = () => {
    const root = mkdtempSync(resolve(tmpdir(), 'desktop-prerequisite-'));
    roots.push(root);
    mkdirSync(resolve(root, 'src-tauri'));
    mkdirSync(resolve(root, 'dist'));
    mkdirSync(resolve(root, 'scripts'));
    copyFileSync(resolve('scripts', 'ensure-desktop-frontend-dir.mjs'), resolve(root, 'scripts', 'ensure-desktop-frontend-dir.mjs'));
    writeFileSync(resolve(root, 'index.html'), 'raw root sentinel');
    writeFileSync(resolve(root, 'dist', 'index.html'), 'raw dist sentinel');
    return root;
  };
  const runHook = (root) => hook ? spawnSync(hook, { cwd: root, shell: true }) : { status: 0 };

  try {
    const root = fixture();
    const frontend = resolve(root, 'src-tauri', 'frontend');
    assert.equal(existsSync(frontend), false);
    assert.equal(runHook(root).status, 0);
    assert.ok(existsSync(frontend), 'the hook must create the frontend directory');
    assert.ok(statSync(frontend).isDirectory());
    assert.deepEqual(readdirSync(frontend), []);
    const sentinel = resolve(frontend, 'index.html');
    writeFileSync(sentinel, 'staged sentinel');
    const stagedBytes = readFileSync(sentinel);
    assert.equal(runHook(root).status, 0);
    assert.deepEqual(readFileSync(sentinel), stagedBytes);

    const blockedRoot = fixture();
    const blocked = resolve(blockedRoot, 'src-tauri', 'frontend');
    writeFileSync(blocked, 'blocking sentinel');
    const blockedBytes = readFileSync(blocked);
    assert.notEqual(runHook(blockedRoot).status, 0);
    assert.deepEqual(readFileSync(blocked), blockedBytes);
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test('build-demo leaves no derived minify config behind when the minifier is missing', (t) => {
  const fixtureRoot = mkdtempSync(resolve(tmpdir(), 'build-demo-fixture-'));
  const childTmp = mkdtempSync(resolve(tmpdir(), 'build-demo-tmpdir-'));
  t.after(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    rmSync(childTmp, { recursive: true, force: true });
  });
  mkdirSync(resolve(fixtureRoot, 'scripts'));
  for (const file of ['build-demo.mjs', 'mangle-toplevel.mjs', 'minify-config.json']) {
    copyFileSync(resolve('scripts', file), resolve(fixtureRoot, 'scripts', file));
  }
  writeFileSync(resolve(fixtureRoot, 'index.html'), '<p>fixture</p>');

  const result = spawnSync(process.execPath, [resolve(fixtureRoot, 'scripts', 'build-demo.mjs'), '--toplevel'], {
    cwd: fixtureRoot,
    env: { ...process.env, TMPDIR: childTmp },
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not installed/);
  assert.deepEqual(readdirSync(childTmp), []);
});

// Tauri CLI 2.12.2 runs the hook on Windows as `cmd /S /C <script>` (crates/tauri-cli/src/helpers/mod.rs run_hook), and
// Rust escapes inner quotes as `\"`, which cmd passes through literally, so any `"` breaks the Windows build.
test("desktop build prerequisite holds no double quote, which Tauri's Windows runner passes to cmd unescaped", () => {
  const config = JSON.parse(readFileSync(resolve('src-tauri', 'tauri.conf.json'), 'utf8'));
  const hook = config.build.beforeBuildCommand;
  assert.equal(typeof hook, 'string');
  assert.ok(hook.length > 0);
  assert.equal(hook.includes('"'), false, "Tauri's Windows runner runs the hook as cmd /S /C, which passes a double quote through unescaped and splits the command");
});
