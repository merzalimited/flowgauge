// The native answer is untrusted. Its foreground and background only validate the mode.
/**
 * @typedef {readonly [number, number, number]} OmarchyRgb
 * @typedef {'dark'|'light'} OmarchyMode
 * @typedef {{mode: OmarchyMode, accent: OmarchyRgb}} OmarchyPalette
 */
const OMARCHY_COLOUR_PATTERN = /^#[0-9a-f]{6}$/i;
const OMARCHY_BLACK = /** @type {OmarchyRgb} */ ([0, 0, 0]);
const OMARCHY_WHITE = /** @type {OmarchyRgb} */ ([255, 255, 255]);
// The 4.6 target sits above the 4.5 bar so that compositing rounding cannot drop a colour under it.
const OMARCHY_TEXT_CONTRAST = 4.6;
const OMARCHY_MARK_CONTRAST = 3;
const OMARCHY_FALLBACK_STEPS = 50;
const OMARCHY_FALLBACK_STEP = 0.02;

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

// The first colour on the way from `candidate` to `extreme` that clears `bar` on every wall: the
// candidate itself when it already does. Standard surfaces and washes always admit the mode's extreme.
/** @param {OmarchyRgb} candidate @param {OmarchyRgb} extreme @param {readonly OmarchyRgb[]} walls @param {number} bar @returns {OmarchyRgb} */
function omarchySolveInk(candidate, extreme, walls, bar) {
  for (let step = 0; step < OMARCHY_FALLBACK_STEPS; step++) {
    const ink = omarchyMix(candidate, extreme, step * OMARCHY_FALLBACK_STEP);
    if (walls.every(wall => omarchyContrast(ink, wall) >= bar)) return ink;
  }
  return extreme;
}

/** @param {unknown} answer @returns {OmarchyPalette|null} */
function omarchyPalette(answer) {
  if (!answer || typeof answer !== 'object') return null;
  const { mode, background, foreground, accent } = /** @type {Record<string, unknown>} */ (answer);
  if (mode !== 'dark' && mode !== 'light') return null;
  const bg = omarchyColour(background), fg = omarchyColour(foreground), ac = omarchyColour(accent);
  if (!bg || !fg || !ac) return null;
  const dark = mode === 'dark';
  if (dark ? omarchyLuminance(bg) >= omarchyLuminance(fg) : omarchyLuminance(bg) <= omarchyLuminance(fg)) return null;

  return { mode, accent: ac };
}
