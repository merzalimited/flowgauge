// ============================================================================
// CHART THEME — canvas colours read from the design tokens
// ============================================================================
// A canvas can't resolve var(), so every chart colour comes from here, read off the
// computed token blocks in 01-tokens.css, 02-light-theme.css and
// 03-colour-blind-and-base.css by refreshChartTheme(). It runs once below
// (the stylesheet precedes the scripts) and again from applyAppearance() after every
// [data-theme] / [data-cvd] change, so charts built afterwards follow the appearance.
// A token that resolves empty throws: a missing token must never paint as a guess.
/**
 * @typedef {{
 *   text: string, textDim: string, border: string, grid: string, accent2: string, opened: string, closed: string,
 *   usageFlowClaude: string, usageFlowCodex: string, usageFlowAntigravity: string, usageFlowUnknown: string, usageFlowMuted: string,
 *   neutral: string, neutralSoft: string, neutralSoftRgba(alpha: number|string): string,
 *   neutralException: string, neutralExceptionRgba(alpha: number|string): string
 * }} ChartTheme
 */
const chartTheme = /** @type {ChartTheme} */ ({});   // filled by refreshChartTheme(); read, never written elsewhere
/** @type {{color: string, grid: string, border: string, font: {family: string, size: number}}} */
const chartDefaults = { color: '', grid: '', border: '', font: { family: "'Inter Tight', sans-serif", size: 11 } };
// Monte-Carlo / SLE commitment surfaces are CONFIDENCE-keyed (the reverse of rank):
// 95% confidence = the SAFE quote (the p50/cool colour), 50% = the coin flip (the
// p95/hot colour) — matches ActionableAgile's legend.
/** @type {Readonly<Record<number, number>>} */
const MC_CONF_TO_PCT = { 50: 95, 70: 85, 85: 70, 95: 50 };
// The [r, g, b] channels behind the accessors below, refreshed with chartTheme.
/** @type {{pct: Record<number, number[]>, pctText: Record<number, string>, accent: number[], cat: Record<string, number[]>}} */
const chartChannels = { pct: {}, pctText: {}, accent: [], cat: {} };
// Breakdown groups: each entry pairs a colour with a distinct Chart.js pointStyle (shape)
// and a matching legend glyph, so groups are told apart by SHAPE as well as hue; colour
// alone is unreliable for CVD viewers when adjacent colours overlap on the scatter.
// shape ↔ glyph must stay paired. refreshChartTheme() stamps color/fill from
// --bd-1-rgb..--bd-6-rgb, whose categorical hues stay separate from the percentile ramp.
/** @typedef {{shape: string, glyph: string, color: string, fill: string}} BreakdownEntry */
const BREAKDOWN_PALETTE = /** @type {BreakdownEntry[]} */ ([
  { shape: 'circle',   glyph: '●' },
  { shape: 'triangle', glyph: '▲' },
  { shape: 'rect',     glyph: '■' },
  { shape: 'rectRot',  glyph: '◆' },
  { shape: 'star',     glyph: '★' },
  { shape: 'cross',    glyph: '✚' },
]);
// The "Other" bucket takes the neutral --bd-other-rgb so it visibly recedes: its job is
// to account for everything outside the top N, not to compete for attention.
const BREAKDOWN_OTHER = /** @type {BreakdownEntry} */ ({ shape: 'circle', glyph: '●' });

/** @param {string} name */
function chartToken(name) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!value) throw new Error(`chart theme token ${name} is empty`);
  return value;
}
/** @param {string} name */
const chartChannelsOf = (name) => chartToken(name).split(/\s+/).map(Number);   // '107 191 137' → [107, 191, 137]
/** @param {number[]} rgb */
const chartHexOf = (rgb) => '#' + rgb.map(c => c.toString(16).padStart(2, '0')).join('');
/** @param {number[]} rgb @param {number|string} a */
const chartRgbaOf = (rgb, a) => `rgba(${rgb.join(', ')}, ${a})`;

function refreshChartTheme() {
  [50, 70, 85, 95].forEach(rank => {
    chartChannels.pct[rank] = chartChannelsOf(`--p${rank}-rgb`);
    chartChannels.pctText[rank] = chartToken(`--p${rank}`).toLowerCase();
  });
  chartChannels.accent = chartChannelsOf('--accent-4-rgb');
  ['todo', 'active', 'wait', 'done', 'abandoned'].forEach(cat => { chartChannels.cat[cat] = chartChannelsOf(`--cat-${cat}-rgb`); });
  const neutral = chartChannelsOf('--chart-neutral-rgb');
  const neutralSoft = chartChannelsOf('--chart-neutral-soft-rgb');
  const neutralException = chartChannelsOf('--chart-neutral-exception-rgb');
  Object.assign(chartTheme, {
    text: chartToken('--standard-text'),
    textDim: chartToken('--standard-text-dim'),
    border: chartToken('--standard-border'),
    grid: chartToken('--chart-grid'),
    accent2: chartToken('--accent-2'),
    opened: chartToken('--chart-opened').toLowerCase(),
    closed: chartToken('--chart-closed').toLowerCase(),
    usageFlowClaude: chartToken('--usage-flow-claude'),
    usageFlowCodex: chartToken('--usage-flow-codex'),
    usageFlowAntigravity: chartToken('--usage-flow-antigravity'),
    usageFlowUnknown: chartToken('--usage-flow-unknown'),
    usageFlowMuted: chartToken('--usage-flow-muted'),
    neutral: chartHexOf(neutral),
    neutralSoft: chartHexOf(neutralSoft),
    neutralSoftRgba: (/** @type {number|string} */ a) => chartRgbaOf(neutralSoft, a),
    neutralException: chartHexOf(neutralException),
    neutralExceptionRgba: (/** @type {number|string} */ a) => chartRgbaOf(neutralException, a),
  });
  BREAKDOWN_PALETTE.forEach((entry, i) => {
    const rgb = chartChannelsOf(`--bd-${i + 1}-rgb`);
    entry.color = chartHexOf(rgb);
    entry.fill = chartRgbaOf(rgb, 0.35);
  });
  const other = chartChannelsOf('--bd-other-rgb');
  BREAKDOWN_OTHER.color = chartHexOf(other);
  BREAKDOWN_OTHER.fill = chartRgbaOf(other, 0.28);
  chartDefaults.color = chartTheme.textDim;
  chartDefaults.grid = chartTheme.grid;
  chartDefaults.border = chartTheme.border;
  Chart.defaults.color = chartDefaults.color;
  Chart.defaults.font = chartDefaults.font;
  Chart.defaults.borderColor = chartDefaults.border;
}

// Percentile ramp, rank-keyed (50 = best/coolest … 95 = worst/hottest). The hex and
// rgba forms are data ink (lines, dots, bins, zone fills); pctText is text-grade
// ink for canvas labels and opaque flow bars, tuned by the light and colour-blind
// blocks for contrast against their surfaces.
/** @param {number} rank */
function pctHex(rank) { return chartHexOf(chartChannels.pct[rank]); }
/** @param {number} rank @param {number|string} alpha */
function pctRgba(rank, alpha) { return chartRgbaOf(chartChannels.pct[rank], alpha); }
/** @param {number} rank */
function pctText(rank) { return chartChannels.pctText[rank]; }
/** @param {number} conf */
function mcConfColor(conf) { return pctHex(MC_CONF_TO_PCT[conf]); }
/** @param {number} conf */
function mcConfText(conf) { return pctText(MC_CONF_TO_PCT[conf]); }
// The Monte Carlo data blue (--accent-4): bar fills, brush and window overlays,
// scatter dots. Not the brand --accent, which is retuned independently.
function chartAccentHex() { return chartHexOf(chartChannels.accent); }
/** @param {number|string} alpha */
function chartAccentRgba(alpha) { return chartRgbaOf(chartChannels.accent, alpha); }
/** @param {string} cat */
function catRgb(cat) {
  const rgb = chartChannels.cat[cat];
  if (!rgb) throw new Error(`unknown chart category ${cat}`);
  return rgb;
}
/** @param {string} cat */
function catHex(cat) { return chartHexOf(catRgb(cat)); }
/** @param {string} cat @param {number|string} alpha */
function catRgba(cat, alpha) { return chartRgbaOf(catRgb(cat), alpha); }

refreshChartTheme();
