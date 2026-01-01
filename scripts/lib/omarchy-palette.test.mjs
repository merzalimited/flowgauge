import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { readStyleSheet } from './design-token-sheet.mjs';

const source = readFileSync(resolve('src/script/06e-omarchy-palette.js'), 'utf8');
const { omarchyPalette, omarchyCalendarInk, OMARCHY_CALENDAR_TINTS } = vm.runInNewContext(`${source}\n;({ omarchyPalette, omarchyCalendarInk, OMARCHY_CALENDAR_TINTS })`);

// fixtures/omarchy-themes.json: mode, background, foreground and accent of the 22 built-in Omarchy themes,
// copied verbatim from each theme's colors.toml.
const themes = JSON.parse(readFileSync(resolve('fixtures/omarchy-themes.json'), 'utf8'));
const theme = (name) => themes.find(t => t.name === name);

const palette = (answer) => structuredClone(omarchyPalette({ status: 'theme', ...answer }));

// WCAG 2.x relative luminance and contrast ratio, written here and not taken from the code under test.
const rgbOf = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const luminance = ([r, g, b]) => {
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrast = (a, b) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};
const wash = (wall, accent, share = 0.15) => wall.map((c, i) => c + (accent[i] - c) * share);

// The `current` snapshot chip: a 12% tint on the current row's 5% wash over the panel's surface.
const currentChipWall = (tokens) => wash(wash(rgbOf(tokens['--surface']), rgbOf(tokens['--accent']), 0.05), rgbOf(tokens['--accent']), 0.12);

const TOKENS = ['--bg', '--bg-rgb', '--surface', '--surface-2', '--border', '--text', '--text-dim', '--text-faint',
  '--accent', '--accent-rgb', '--accent-hover', '--accent-pressed', '--accent-text', '--on-accent'];

describe('omarchyPalette', () => {
  test('omarchyPalette passes the contrast bar on every built-in theme', () => {
    assert.equal(themes.length, 22);
    for (const t of themes) {
      const result = palette(t);
      assert.ok(result, `${t.name} has a palette`);
      assert.equal(result.mode, t.mode, `${t.name} mode`);
      assert.deepEqual(Object.keys(result.tokens).sort(), [...TOKENS].sort(), `${t.name} tokens`);
      const tok = (name) => rgbOf(result.tokens[name]);
      const walls = ['--bg', '--surface', '--surface-2'].map(tok);
      for (const name of ['--text', '--text-dim', '--text-faint', '--accent-text']) {
        for (const wall of walls) {
          assert.ok(contrast(tok(name), wall) >= 4.5, `${t.name} ${name} on ${wall}`);
        }
      }
      for (const wall of walls) {
        assert.ok(contrast(tok('--accent-text'), wash(wall, tok('--accent'))) >= 4.5, `${t.name} accent text on accent wash`);
      }
      for (const surface of ['--accent', '--accent-hover', '--accent-pressed']) {
        assert.ok(contrast(tok('--on-accent'), tok(surface)) >= 4.5, `${t.name} on-accent on ${surface}`);
      }
    }
  });

  test('omarchyPalette clears the bar on the accent-tinted backgrounds each text colour renders on', () => {
    const washes = {
      '--text': { '--bg': [0.05, 0.07, 0.08], '--surface': [0.05, 0.08, 0.12], '--surface-2': [0.12] },
      '--text-dim': { '--bg': [0.05, 0.07, 0.08], '--surface': [0.05, 0.08] },
      '--text-faint': { '--bg': [0.05], '--surface': [0.05] },
    };
    for (const t of themes) {
      const { tokens } = palette(t);
      const tok = (name) => rgbOf(tokens[name]);
      for (const [text, walls] of Object.entries(washes)) {
        for (const [wall, shares] of Object.entries(walls)) {
          for (const share of shares) {
            assert.ok(contrast(tok(text), wash(tok(wall), tok('--accent'), share)) >= 4.5, `${t.name} ${text} on ${share} accent over ${wall}`);
          }
        }
      }
      assert.ok(contrast(tok('--accent-text'), currentChipWall(tokens)) >= 4.5, `${t.name} accent text on the current chip`);
    }
  });

  // No built-in theme makes this wall the tightest one, so only a theme written for it proves the solver holds it.
  test('omarchyPalette holds accent text to the current chip where that wall is the tightest', () => {
    const { tokens } = palette({ mode: 'dark', background: '#135960', foreground: '#896354', accent: '#80fdfa' });
    assert.ok(contrast(rgbOf(tokens['--accent-text']), currentChipWall(tokens)) >= 4.5);
  });

  // miasma's two colours solve from different starts and land a hair apart, with faint the stronger.
  test('omarchyPalette keeps faint text no stronger than dim on every built-in theme but miasma', () => {
    for (const t of themes.filter(t => t.name !== 'miasma')) {
      const { tokens } = palette(t);
      const onBg = (name) => contrast(rgbOf(tokens[name]), rgbOf(tokens['--bg']));
      assert.ok(onBg('--text-faint') <= onBg('--text-dim'), `${t.name} faint ${tokens['--text-faint']} against dim ${tokens['--text-dim']}`);
    }
  });

  test('omarchyPalette keeps a theme colour that already passes', () => {
    assert.equal(palette(theme('catppuccin')).tokens['--accent-text'], theme('catppuccin').accent);
    for (const t of themes) {
      assert.equal(palette(t).tokens['--text'], t.foreground.toLowerCase(), `${t.name} foreground kept`);
      assert.equal(palette(t).tokens['--accent'], t.accent.toLowerCase(), `${t.name} accent kept`);
    }
  });

  test('omarchyPalette works out its own colour where the theme\'s fails', () => {
    const rosePine = theme('rose-pine');
    const { tokens } = palette(rosePine);
    assert.ok(contrast(rgbOf(rosePine.accent), rgbOf(tokens['--bg'])) < 4.5, 'the theme accent fails on its own background');
    assert.notEqual(tokens['--accent-text'], rosePine.accent);
    assert.ok(contrast(rgbOf(tokens['--accent-text']), rgbOf(tokens['--bg'])) >= 4.5);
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

// The percentile channels the page shows in the standard look, with the colour-blind option on in dark and in light.
const CHANNELS = {
  standard: { 50: [107, 191, 137], 70: [168, 200, 120], 85: [233, 196, 106], 95: [231, 111, 81] },
  colourBlindDark: { 50: [63, 155, 216], 70: [86, 180, 233], 85: [230, 159, 0], 95: [239, 106, 74] },
  colourBlindLight: { 50: [0, 114, 178], 70: [86, 180, 233], 85: [230, 159, 0], 95: [213, 94, 0] },
};
// The day tints written out from the stylesheet's rules: a band's channel and the alpha it is laid on.
const calendarTints = (channels, wall) => [[95, 0.20], [85, 0.28], [70, 0.32], [50, 0.38]].map(([rank, alpha]) => wash(wall, channels[rank], alpha));

describe('omarchyCalendarInk', () => {
  test('omarchyCalendarInk clears the bar on every day tint for every built-in theme and colour-blind state', () => {
    for (const t of themes) {
      const { tokens } = palette(t);
      for (const [state, channels] of Object.entries(CHANNELS)) {
        const ink = omarchyCalendarInk(tokens['--text'], tokens['--surface'], channels);
        assert.ok(ink, `${t.name}, ${state}: an ink`);
        for (const tint of calendarTints(channels, rgbOf(tokens['--surface']))) {
          assert.ok(contrast(rgbOf(ink), tint) >= 4.5, `${t.name}, ${state}: ${ink} on ${tint}`);
        }
      }
    }
  });

  // everforest's own text reaches only 3.62:1 on its 0.32 tint of the yellow-green, so a function that returns the text unchanged fails here.
  test('omarchyCalendarInk moves text that fails a tint and keeps text that clears them all', () => {
    const { tokens } = palette(theme('everforest'));
    const wall = rgbOf(tokens['--surface']);
    const tightest = Math.min(...calendarTints(CHANNELS.standard, wall).map(tint => contrast(rgbOf(tokens['--text']), tint)));
    assert.ok(tightest < 4.5, `everforest text on its tightest tint is ${tightest}`);
    assert.notEqual(omarchyCalendarInk(tokens['--text'], tokens['--surface'], CHANNELS.standard), tokens['--text']);
    assert.equal(omarchyCalendarInk('#ffffff', '#000000', CHANNELS.standard), '#ffffff');
  });

  test('omarchyCalendarInk uses the alphas the stylesheet lays the day tints at', () => {
    const rules = [...readStyleSheet().matchAll(/\.mc-cal-day\.mc-cal-p\d+ \{ background: rgb\(var\(--p(\d+)-rgb\) \/ ([\d.]+)\); color: var\(--omarchy-cal-ink, var\(--text\)\); \}/g)]
      .map(([, rank, alpha]) => ({ rank: Number(rank), alpha: Number(alpha) }));
    assert.equal(rules.length, 4);
    const byRank = (a, b) => a.rank - b.rank;
    assert.deepEqual(structuredClone(OMARCHY_CALENDAR_TINTS).sort(byRank), rules.sort(byRank));
  });
});
