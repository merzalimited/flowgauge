import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';

// DESKTOP DIALOG GUARD — the desktop webview's capability set is the window bar's permissions alone, with no
// core:default: dragging on every platform, and minimise, maximise, close, the maximise button's state read and
// its resize listener on Linux and Windows only, where the page draws those buttons. With tauri-plugin-dialog registered, the webview's alert/confirm become IPC
// calls to plugin commands the capability denies: alert() rejects unhandled and confirm() returns a Promise,
// which is always truthy, so a future `if (confirm('Delete?'))` would silently proceed. `npm run lint` bans
// every spelling of those calls in page code (eslint.config.mjs); this spec pins the other half, that no
// dialog permission is granted. Tauri loads every file in src-tauri/capabilities/ unless tauri.conf.json names
// capabilities under app.security.capabilities, so the whole folder and that key are pinned, not only one
// file, and each file's key set is pinned so a `remote`, `webviews` or `local` key cannot widen its audience.
// The Content Security Policy is pinned beside them: the window bar reaches the shell without widening it.
// Fix on red = replace the dialog call with in-page UI (NOT grant a dialog permission).
const ROOT = path.resolve(__dirname, '..');
const CAPABILITIES_DIR = path.join(ROOT, 'src-tauri', 'capabilities');

const readJson = (...segments: string[]) => JSON.parse(readFileSync(path.join(ROOT, 'src-tauri', ...segments), 'utf8'));

test.describe("desktop: the webview holds only the window bar's permissions", () => {
  test('the desktop capability set grants only the core commands the page and its drag region call', () => {
    expect(readdirSync(CAPABILITIES_DIR).sort()).toEqual(['default.json', 'window-controls.json']);
    const everyPlatform = readJson('capabilities', 'default.json');
    expect(everyPlatform.permissions).toEqual(['core:window:allow-start-dragging']);
    expect(everyPlatform.windows).toEqual(['main']);
    expect(Object.keys(everyPlatform).sort()).toEqual(['$schema', 'description', 'identifier', 'permissions', 'windows']);
    const controls = readJson('capabilities', 'window-controls.json');
    expect(controls.permissions).toEqual([
      'core:window:allow-minimize',
      'core:window:allow-toggle-maximize',
      'core:window:allow-close',
      'core:window:allow-is-maximized',
      'core:window:allow-internal-toggle-maximize',
      'core:event:allow-listen',
    ]);
    expect(controls.platforms).toEqual(['linux', 'windows']);
    expect(controls.windows).toEqual(['main']);
    expect(Object.keys(controls).sort()).toEqual(['$schema', 'description', 'identifier', 'permissions', 'platforms', 'windows']);
    const conf = readJson('tauri.conf.json');
    expect(conf.app.security).not.toHaveProperty('capabilities');
    expect(conf.app.security.csp).toEqual({
      'default-src': "'self'",
      'script-src': "'self'",
      'style-src': "'self' 'unsafe-inline'",
      'font-src': "'self' data:",
      'img-src': "'self' data:",
      'connect-src': "'self' ipc: http://ipc.localhost",
    });
    expect(conf.app.security.dangerousDisableAssetCspModification).toEqual(['style-src']);
  });
});
