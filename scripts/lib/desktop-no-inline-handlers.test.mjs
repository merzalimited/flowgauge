import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inlineEventHandlers } from './artifact-html.mjs';

process.env.TZ = 'Europe/London';

// DESKTOP CSP INVARIANT — index.html must contain ZERO inline on*= event-handler
// attributes. This is the inverse of the retired desktop-csp-hash.spec.ts: that
// spec made the Tauri CSP carry a sha256 under 'unsafe-hashes' for every inline
// handler; once the last one (onclick="resetFilters();") became an
// addEventListener we dropped 'unsafe-hashes' entirely. But a future inline
// handler — including one buried in a JS template literal, which renders
// eventually — would silently DIE in the desktop webview: Tauri nonce-injects the
// page's own scripts, CSP3 then ignores 'unsafe-inline', and with neither a hash
// nor 'unsafe-hashes' the attribute never fires. The Chromium suite runs WITHOUT
// that CSP, so it can never catch this; this static check does, mirroring the
// offline self-contained guard. demo-build.test.mjs runs the same scan on the minified page.
// Fix on red = wire the handler via addEventListener (NOT re-add 'unsafe-hashes' — see
// docs/desktop-shell.md).
describe('desktop CSP: no inline event handlers may slip back in', () => {
  test('index.html has zero inline on*= handler attributes', () => {
    const html = readFileSync(resolve('index.html'), 'utf8');
    const handlers = inlineEventHandlers(html);
    assert.deepEqual(
      handlers,
      [],
      `inline event-handler attribute(s) found — wire them via addEventListener so they survive the Tauri CSP:\n${handlers.join('\n')}`,
    );
  });

  test('the inline-handler reader finds double-quoted and single-quoted handlers', () => {
    const html = `<button onclick="save()">Save</button><input oninput='filter("x")'>`;
    assert.deepEqual(inlineEventHandlers(html), ['onclick="save()"', `oninput='filter("x")'`]);
  });

  test("the Tauri CSP no longer carries 'unsafe-hashes' (it has nothing to cover)", () => {
    const conf = JSON.parse(
      readFileSync(resolve('src-tauri', 'tauri.conf.json'), 'utf8'),
    );
    const scriptSrc = conf.app.security.csp['script-src'];
    // If a contributor reintroduces an inline handler and "fixes" it by re-adding
    // 'unsafe-hashes' instead of converting it, the test above stays green but this
    // one trips — forcing the conscious choice back to addEventListener.
    assert.ok(!scriptSrc.includes('unsafe-hashes'), "script-src should not contain 'unsafe-hashes'");
  });
});
