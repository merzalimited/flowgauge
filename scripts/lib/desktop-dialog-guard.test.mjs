import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

process.env.TZ = 'Europe/London';

const readJson = (...segments) => JSON.parse(readFileSync(resolve('src-tauri', ...segments), 'utf8'));

test('main window configuration requests work-area fitting and centering without changing default or minimum sizes', () => {
  const conf = readJson('tauri.conf.json');
  const main = conf.app.windows.find((window) => window.label === 'main');
  assert.equal(main.width, 1440);
  assert.equal(main.height, 920);
  assert.equal(main.minWidth, 900);
  assert.equal(main.minHeight, 600);
  assert.equal(main.preventOverflow, true);
  assert.equal(main.center, true);
});

// DESKTOP DIALOG GUARD — the desktop webview's capability set is the window bar's permissions alone, with no
// core:default: dragging on every platform, and minimise, maximise, close, the maximise button's state read and
// its resize listener on Linux and Windows only, where the page draws those buttons. With tauri-plugin-dialog registered, the webview's alert/confirm become IPC
// calls to plugin commands the capability denies: alert() rejects unhandled and confirm() returns a Promise,
// which is always truthy, so a future `if (confirm('Delete?'))` would silently proceed. `npm run lint` bans
// every spelling of those calls in page code (eslint.config.mjs); this test pins the other half, that no
// dialog permission is granted. Tauri loads every file in src-tauri/capabilities/ unless tauri.conf.json names
// capabilities under app.security.capabilities, so the whole folder and that key are pinned, not only one
// file, and each file's key set is pinned so a `remote`, `webviews` or `local` key cannot widen its audience.
// The Content Security Policy is pinned beside them: the window bar reaches the shell without widening it.
// Fix on red = replace the dialog call with in-page UI (NOT grant a dialog permission).
const CAPABILITIES_DIR = resolve('src-tauri', 'capabilities');

describe("desktop: the webview holds only the window bar's permissions", () => {
  test('the desktop capability set grants only the core commands the page and its drag region call', () => {
    assert.deepEqual(readdirSync(CAPABILITIES_DIR).sort(), ['default.json', 'window-controls.json']);
    const everyPlatform = readJson('capabilities', 'default.json');
    assert.deepEqual(everyPlatform.permissions, ['core:window:allow-start-dragging']);
    assert.deepEqual(everyPlatform.windows, ['main']);
    assert.deepEqual(Object.keys(everyPlatform).sort(), ['$schema', 'description', 'identifier', 'permissions', 'windows']);
    const controls = readJson('capabilities', 'window-controls.json');
    assert.deepEqual(controls.permissions, [
      'core:window:allow-minimize',
      'core:window:allow-toggle-maximize',
      'core:window:allow-close',
      'core:window:allow-is-maximized',
      'core:window:allow-internal-toggle-maximize',
      'core:event:allow-listen',
    ]);
    assert.deepEqual(controls.platforms, ['linux', 'windows']);
    assert.deepEqual(controls.windows, ['main']);
    assert.deepEqual(Object.keys(controls).sort(), ['$schema', 'description', 'identifier', 'permissions', 'platforms', 'windows']);
    const conf = readJson('tauri.conf.json');
    assert.ok(!Object.hasOwn(conf.app.security, 'capabilities'), 'tauri.conf.json must not name app.security.capabilities');
    assert.deepEqual(conf.app.security.csp, {
      'default-src': "'self'",
      'script-src': "'self'",
      'style-src': "'self' 'unsafe-inline'",
      'font-src': "'self' data:",
      'img-src': "'self' data:",
      'connect-src': "'self' ipc: http://ipc.localhost",
    });
    assert.deepEqual(conf.app.security.dangerousDisableAssetCspModification, ['style-src']);
  });
});
