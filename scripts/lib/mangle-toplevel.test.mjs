// mangle-toplevel.test.mjs — mutation-proof unit tests for the MANGLE_TOPLEVEL env parse.
// Run: node --test scripts/lib/   (or `npm run test:scripts`)
//
// Guards a bare-truthy regression: `!!process.env.MANGLE_TOPLEVEL` would read
// MANGLE_TOPLEVEL=0 or MANGLE_TOPLEVEL=false as ENABLED (any non-empty string is truthy),
// silently mangling top-level globals in the desktop embed path and breaking the
// Playwright suite's by-name evals if that build ever became a test target.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldMangleToplevel } from '../mangle-toplevel.mjs';

test('shouldMangleToplevel: "0" is disabled, not truthy (the bare-truthy bug)', () => {
  // The load-bearing assertion: a bare `!!envVal` reads '0' as truthy → this goes red
  // if the parse regresses to that form.
  assert.equal(shouldMangleToplevel('0'), false);
});

test('shouldMangleToplevel: "false" is disabled', () => {
  assert.equal(shouldMangleToplevel('false'), false);
});

test('shouldMangleToplevel: unset/empty is disabled', () => {
  assert.equal(shouldMangleToplevel(undefined), false);
  assert.equal(shouldMangleToplevel(''), false);
});

test('shouldMangleToplevel: "1" and "true" enable it', () => {
  assert.equal(shouldMangleToplevel('1'), true);
  assert.equal(shouldMangleToplevel('true'), true);
});

test('shouldMangleToplevel: "TRUE" enables it (case-insensitive)', () => {
  assert.equal(shouldMangleToplevel('TRUE'), true);
});
