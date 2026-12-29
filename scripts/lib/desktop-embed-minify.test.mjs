import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// The file-only half of the desktop-embed contract: build.rs's release staging, build-demo's
// missing-minifier refusal and the Tauri prerequisite hook. tests/desktop-embed-minify.spec.ts
// boots the built page.

describe('desktop embed — build.rs stages the built artifact in release', () => {
  // build.rs is the Rust gate that actually embeds the frontend into the binary, but it can't
  // run in the metered Chromium CI (compiling Tauri is expensive). The artifact specs prove
  // build-demo's OUTPUT works; this locks build.rs's load-bearing release contract by SOURCE,
  // so the merge-conflict / refactor vector (flipping the release branch back to raw
  // ../index.html, or dropping the fail-closed guard) can't ship the raw page past a green
  // suite. A source assertion is weak, but it is the right tool for a build script the CI
  // cannot execute, and it pins the exact regression named above.
  const BUILD_RS = readFileSync(resolve('src-tauri', 'build.rs'), 'utf8');

  test('release stages the minified dist/index.html, not raw ../index.html', () => {
    assert.ok(BUILD_RS.includes('../dist/index.html'), 'release index source must be ../dist/index.html');
    // The raw path is still legitimately present for the DEBUG branch; assert the release
    // SELECTION keys on the profile so a revert to unconditional-raw is caught.
    assert.match(BUILD_RS, /if\s+release\s*\{[^}]*dist\/index\.html/s);
  });

  test('release fails closed on a raw page (<!--)', () => {
    assert.match(BUILD_RS, /if release && rel\.as_path\(\) == index_rel \{\s*assert_release_index_built\(&source\);/);
    assert.match(BUILD_RS, /if bytes\.windows\(4\)\.any\(\|w\| w == b"<!--"\) \{\s*panic!/);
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

test('build-demo fails when the minifier is missing', (t) => {
  const fixtureRoot = mkdtempSync(resolve(tmpdir(), 'build-demo-fixture-'));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  mkdirSync(resolve(fixtureRoot, 'scripts'));
  copyFileSync(resolve('scripts', 'build-demo.mjs'), resolve(fixtureRoot, 'scripts', 'build-demo.mjs'));
  writeFileSync(resolve(fixtureRoot, 'index.html'), '<p>fixture</p>');

  const result = spawnSync(process.execPath, [resolve(fixtureRoot, 'scripts', 'build-demo.mjs')], {
    cwd: fixtureRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not installed/);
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
