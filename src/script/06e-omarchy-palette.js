// ============================================================================
// OMARCHY PALETTE — the desktop theme's three colours worked out into the design tokens
// ============================================================================
// Pure. The answer comes from the native theme reader and is checked again here, because this is the
// sink: only a #rrggbb colour and a known mode get through, and token names come from this file alone.
// A text colour keeps the theme's own value where it clears the contrast bar on every surface it
// sits on, and moves toward the mode's extreme in 2% steps where it does not. null means the standard look.
/**
 * @typedef {readonly [number, number, number]} OmarchyRgb
 * @typedef {'dark'|'light'} OmarchyMode
 * @typedef {{mode: OmarchyMode, tokens: Record<string, string>}} OmarchyPalette
 */
const OMARCHY_COLOUR_PATTERN = /^#[0-9a-f]{6}$/i;
const OMARCHY_BLACK = /** @type {OmarchyRgb} */ ([0, 0, 0]);
const OMARCHY_WHITE = /** @type {OmarchyRgb} */ ([255, 255, 255]);
// The 4.6 target sits above the 4.5 bar so that compositing rounding cannot drop a colour under it.
const OMARCHY_TEXT_CONTRAST = 4.6;
const OMARCHY_ON_ACCENT_CONTRAST = 4.5;
const OMARCHY_FALLBACK_STEPS = 50;
const OMARCHY_FALLBACK_STEP = 0.02;
// The Forecast calendar's day tints, in 06-forecast.css: the percentile each band lays over the card and at what alpha.
const OMARCHY_CALENDAR_TINTS = [{ rank: 95, alpha: 0.20 }, { rank: 85, alpha: 0.28 }, { rank: 70, alpha: 0.32 }, { rank: 50, alpha: 0.38 }];

/** @param {unknown} value @returns {OmarchyRgb|null} */
function omarchyColour(value) {
  if (typeof value !== 'string' || !OMARCHY_COLOUR_PATTERN.test(value)) return null;
  return [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5, 7), 16)];
}

/** @param {OmarchyRgb} rgb @returns {string} */
const omarchyHex = (rgb) => '#' + rgb.map(c => c.toString(16).padStart(2, '0')).join('');

/** @param {OmarchyRgb} from @param {OmarchyRgb} to @param {number} share @returns {OmarchyRgb} */
function omarchyMix(from, to, share) {
  const channel = (/** @type {number} */ i) => Math.round(from[i] + (to[i] - from[i]) * share);
  return [channel(0), channel(1), channel(2)];
}

/** @param {OmarchyRgb} rgb @returns {number} */
function omarchyLuminance(rgb) {
  const [r, g, b] = rgb.map(c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** @param {OmarchyRgb} a @param {OmarchyRgb} b @returns {number} */
function omarchyContrast(a, b) {
  const [light, dark] = [omarchyLuminance(a), omarchyLuminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

// `wall` with each share of the accent composited over it: the tinted backgrounds text renders on.
/** @param {OmarchyRgb} wall @param {OmarchyRgb} accent @param {readonly number[]} shares @returns {OmarchyRgb[]} */
const omarchyWashes = (wall, accent, shares) => shares.map(share => omarchyMix(wall, accent, share));

// The first colour on the way from `candidate` to `extreme` that clears `bar` on every wall: the
// candidate itself when it already does. null when even the extreme falls short.
/** @param {OmarchyRgb} candidate @param {OmarchyRgb} extreme @param {readonly OmarchyRgb[]} walls @param {number} bar @returns {OmarchyRgb|null} */
function omarchySolveInk(candidate, extreme, walls, bar) {
  for (let step = 0; step <= OMARCHY_FALLBACK_STEPS; step++) {
    const ink = omarchyMix(candidate, extreme, step * OMARCHY_FALLBACK_STEP);
    if (walls.every(wall => omarchyContrast(ink, wall) >= bar)) return ink;
  }
  return null;
}

// The Forecast calendar's day ink: `text` moved toward the mode's extreme until it clears the bar on every tint the
// days wear over `wall`, given the percentile channels the page shows. Both colours are #rrggbb. null when no ink does.
/** @param {string} text @param {string} wall @param {Record<number, readonly number[]>} channels @returns {string|null} */
function omarchyCalendarInk(text, wall, channels) {
  const ink = /** @type {OmarchyRgb} */ (omarchyColour(text)), card = /** @type {OmarchyRgb} */ (omarchyColour(wall));
  const extreme = omarchyLuminance(ink) > omarchyLuminance(card) ? OMARCHY_WHITE : OMARCHY_BLACK;
  const tints = OMARCHY_CALENDAR_TINTS.map(({ rank, alpha }) => omarchyMix(card, /** @type {OmarchyRgb} */ (channels[rank]), alpha));
  const solved = omarchySolveInk(ink, extreme, tints, OMARCHY_TEXT_CONTRAST);
  return solved && omarchyHex(solved);
}

// The 14 design tokens a theme sets, or null when the answer is not a usable theme.
/** @param {unknown} answer @returns {OmarchyPalette|null} */
function omarchyPalette(answer) {
  if (!answer || typeof answer !== 'object') return null;
  const { mode, background, foreground, accent } = /** @type {Record<string, unknown>} */ (answer);
  if (mode !== 'dark' && mode !== 'light') return null;
  const bg = omarchyColour(background), fg = omarchyColour(foreground), ac = omarchyColour(accent);
  if (!bg || !fg || !ac) return null;
  const dark = mode === 'dark';
  if (dark ? omarchyLuminance(bg) >= omarchyLuminance(fg) : omarchyLuminance(bg) <= omarchyLuminance(fg)) return null;

  const extreme = dark ? OMARCHY_WHITE : OMARCHY_BLACK;
  const surface = dark ? omarchyMix(bg, fg, 0.05) : omarchyMix(bg, OMARCHY_WHITE, 0.6);
  const surface2 = omarchyMix(bg, fg, dark ? 0.09 : 0.05);
  const border = omarchyMix(bg, fg, 0.18);
  const walls = [bg, surface, surface2];
  const textWalls = [...walls, ...omarchyWashes(bg, ac, [0.05, 0.07, 0.08]), ...omarchyWashes(surface, ac, [0.05, 0.08, 0.12]), ...omarchyWashes(surface2, ac, [0.12])];
  const textDimWalls = [...walls, ...omarchyWashes(bg, ac, [0.05, 0.07, 0.08]), ...omarchyWashes(surface, ac, [0.05, 0.08])];
  const textFaintWalls = [...walls, ...omarchyWashes(bg, ac, [0.05]), ...omarchyWashes(surface, ac, [0.05])];
  // The last wall is the `current` chip: its 12% tint stacks on the current snapshot row's 5% wash.
  const accentWalls = [...walls.flatMap(wall => [wall, omarchyMix(wall, ac, 0.15)]), omarchyMix(omarchyMix(surface, ac, 0.05), ac, 0.12)];
  const text = omarchySolveInk(fg, extreme, textWalls, OMARCHY_TEXT_CONTRAST);
  const textDim = omarchySolveInk(omarchyMix(fg, bg, 0.3), extreme, textDimWalls, OMARCHY_TEXT_CONTRAST);
  const textFaint = omarchySolveInk(omarchyMix(fg, bg, 0.4), extreme, textFaintWalls, OMARCHY_TEXT_CONTRAST);
  const accentText = omarchySolveInk(ac, extreme, accentWalls, OMARCHY_TEXT_CONTRAST);

  const ink = omarchyContrast(ac, OMARCHY_WHITE) >= omarchyContrast(ac, OMARCHY_BLACK) ? OMARCHY_WHITE : OMARCHY_BLACK;
  const awayFromInk = ink === OMARCHY_WHITE ? OMARCHY_BLACK : OMARCHY_WHITE;
  const onAccent = omarchySolveInk(bg, ink, [ac], OMARCHY_ON_ACCENT_CONTRAST);
  if (!text || !textDim || !textFaint || !accentText || !onAccent) return null;

  return {
    mode,
    tokens: {
      '--bg': omarchyHex(bg),
      '--bg-rgb': bg.join(' '),
      '--surface': omarchyHex(surface),
      '--surface-2': omarchyHex(surface2),
      '--border': omarchyHex(border),
      '--text': omarchyHex(text),
      '--text-dim': omarchyHex(textDim),
      '--text-faint': omarchyHex(textFaint),
      '--accent': omarchyHex(ac),
      '--accent-rgb': ac.join(' '),
      '--accent-hover': omarchyHex(omarchyMix(ac, awayFromInk, 0.12)),
      '--accent-pressed': omarchyHex(omarchyMix(ac, awayFromInk, 0.22)),
      '--accent-text': omarchyHex(accentText),
      '--on-accent': omarchyHex(onAccent),
    },
  };
}
