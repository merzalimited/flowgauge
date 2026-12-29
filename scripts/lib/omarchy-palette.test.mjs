import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource } from './page-source.mjs';

const { omarchyPalette } = loadPage(pageSource(['06e-omarchy-palette']), ['omarchyPalette']).page;

// fixtures/omarchy-themes.json: mode, background, foreground and accent of the 22 built-in Omarchy themes,
// copied verbatim from each theme's colors.toml.
const themes = JSON.parse(readFileSync(resolve('fixtures/omarchy-themes.json'), 'utf8'));
const theme = (name) => themes.find(t => t.name === name);

const palette = (answer) => structuredClone(omarchyPalette({ status: 'theme', ...answer }));

describe('omarchyPalette', () => {
  test('Omarchy retains only the validated mode and accent', () => {
    assert.equal(themes.length, 22);
    for (const t of themes) {
      const accent = [...Buffer.from(t.accent.slice(1), 'hex')];
      assert.deepEqual(palette(t), { mode: t.mode, accent }, t.name);
    }
  });

  test('omarchyPalette returns null for a value that is not a colour', () => {
    const notColours = ['url(https://example.invalid/x)', 'red', '#fff', '#12345g', '#1234567', '#12345678',
      '#123456 url(https://example.invalid/x)', '#123456;x', '#123456\n', 'var(--x)', '', 7, null, undefined, ['#123456']];
    for (const key of ['background', 'foreground', 'accent']) {
      for (const value of notColours) {
        assert.equal(palette({ ...theme('nord'), [key]: value }), null, `${key}: ${JSON.stringify(value)}`);
      }
    }
    for (const mode of ['auto', 'Dark', '', undefined]) {
      assert.equal(palette({ ...theme('nord'), mode }), null, `mode: ${JSON.stringify(mode)}`);
    }
    assert.equal(structuredClone(omarchyPalette({ status: 'unavailable' })), null);
    assert.equal(structuredClone(omarchyPalette(null)), null);
  });

  test('omarchyPalette returns null when the mode contradicts the colours', () => {
    assert.equal(palette({ ...theme('nord'), mode: 'light' }), null);
    assert.equal(palette({ ...theme('rose-pine'), mode: 'dark' }), null);
    assert.equal(palette({ ...theme('nord'), foreground: theme('nord').background }), null);
  });
});
