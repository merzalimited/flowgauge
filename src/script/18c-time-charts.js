
// Populates the shared HTML legend above the Lead Time chart row. Reflects
// whatever groups the current breakdown produces; clicking a chip toggles the
// matching dataset on BOTH charts in lockstep so the histogram and scatter
// stay synchronised. Hidden chips fade + strike-through so the off-state is
// visually obvious. Empty (display:none) when no breakdown is active.
// Shared work-item-type chip legend for the Lead + Cycle cards. The selection is
// GLOBAL (state.breakdownHidden, a Set of hidden group keys) — toggling a chip on
// EITHER card re-pools both histograms (visibleBreakdownValues) and re-splits both
// scatters (visibleBreakdownGroups), then rebuilds both legends so they stay in sync.
// We enumerate the FULL group set (incl. hidden) so hidden chips remain clickable to
// re-show. `cohortRows` is the card's own cohort, so each legend shows that card's
// counts while sharing the same global keys.
/** @param {string} barId @param {readonly NormalizedIssue[]} cohortRows */
function renderBreakdownChips(barId, cohortRows) {
  const bar = document.getElementById(barId);
  if (!bar) return;
  if (state.breakdownBy === 'none') { bar.innerHTML = ''; return; }
  const groups = getBreakdownGroups(cohortRows || []);
  if (groups.length === 0) { bar.innerHTML = ''; return; }

  const focusedKey = bar.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.key : null;
  setHtml(bar, html`${groups.map(g => {
    const hidden = /** @type {Set<string>} */ (state.breakdownHidden).has(g.key);
    // The group's colour lives on the SWATCH only (data-ink — the category key,
    // paired with its shape glyph). The label text stays on the chip's CSS
    // `color: var(--text)` so labels keep readable neutral ink in every appearance;
    // categorical hues belong to the paired shape swatches.
    return html`<button class="lt-chip${hidden ? ' hidden' : ''}" data-key="${g.key}" type="button"
              aria-pressed="${!hidden}">
      <span class="lt-chip-swatch" style="color:${g.color}" aria-hidden="true">${g.glyph || '●'}</span>
      <span>${g.label}</span>
      <span class="lt-chip-count">${g.rows.length}</span>
    </button>`;
  })}`);

  /** @type {NodeListOf<HTMLElement>} */ (bar.querySelectorAll('.lt-chip')).forEach(chip => {
    chip.addEventListener('click', () => {
      const key = chip.dataset.key;
      if (key == null) return;
      if (!/** @type {Set<string>} */ (state.breakdownHidden).has(key)) {
        // Never hide the last visible group — that would blank both cards. The
        // safety valve in visibleBreakdownGroups would override it anyway, so
        // refuse the toggle here for clear UX rather than a silent no-op-then-fallback.
        const visibleCount = groups.filter(g => !/** @type {Set<string>} */ (state.breakdownHidden).has(g.key)).length;
        if (visibleCount <= 1) {
          // Refused (can't hide the last visible group — it would blank both cards).
          // Signal it: a tooltip + a brief pulse, so the control doesn't read as dead.
          chip.title = 'At least one group must stay visible';
          chip.classList.remove('refused');
          void chip.offsetWidth;            // reflow so the animation restarts on repeat clicks
          chip.classList.add('refused');
          return;
        }
        /** @type {Set<string>} */ (state.breakdownHidden).add(key);
      } else {
        /** @type {Set<string>} */ (state.breakdownHidden).delete(key);
      }
      rerenderBreakdownCards();
    });
  });
  if (focusedKey != null) {
    const replacement = Array.from(/** @type {NodeListOf<HTMLElement>} */ (bar.querySelectorAll('.lt-chip'))).find(chip => chip.dataset.key === focusedKey);
    if (replacement) replacement.focus({ preventScroll: true });
  }
}

// A chip toggle changed the global type selection — re-render the breakdown-aware
// cards (scatters re-split, histograms re-pool, Throughput re-stacks) and their legends.
// Only these cards depend on the selection; KPIs / CFD / aging stay global.
function rerenderBreakdownCards() {
  clearCoachHighlight();
  renderThroughputChart();
  renderLeadScatter();
  renderLeadHist();
  renderLeadTimeLegend();
  renderCycleTimeCard();   // rebuilds the cycle scatter, histogram, AND its chip legend
}

function renderLeadTimeLegend() {
  if (!state.charts.leadScatter && !state.charts.leadHist) {
    const bar = document.getElementById('leadLegendBar');
    if (bar) bar.innerHTML = '';
    return;
  }
  const { series } = getLeadTimeSeries(getChartRows('leadTime'));
  renderBreakdownChips('leadLegendBar', series.map(s => s.row));
}

/** @param {readonly MetricSample[]} series */
function renderCycleTimeLegend(series) {
  renderBreakdownChips('cycleLegendBar', (series || []).map(s => s.row));
}

// Gutter-tier rule (full/rank/none); the seam
// mechanics and their traps are this file's. A
// full gutter draws `50th · 20.7d`; rank draws `50th` alone; none draws the band
// LINE with no label. Percentile labels always stay OUTSIDE the plot
// area — a gutter too narrow for even the rank tier draws no label rather than
// painting over the dots. The drawer resolves its tier via scatterTierForChart,
// the same rule the build-time reservation measures against.
const SCATTER_LABEL_FONT = "600 11px 'JetBrains Mono', monospace";   // must equal the drawer's ctx.font
// Gutter-tier constants (plan §2). GAP is the offset from the plot edge to gutter
// text; PAD keeps text off the bitmap edge; GUTTER_MAX_SHARE caps reserved chrome
// at just over a fifth of the canvas so the plot stays dominant (house number,
// calibration in the plan). GAP, with SCATTER_LABEL_FONT above, is shared by BOTH
// the measurement helpers and the drawer on purpose, so the measurement side can
// never disagree with what the drawer paints; PAD is measurement-only (it never
// reaches the drawer) and GUTTER_MAX_SHARE is reservation-only.
const SCATTER_GUTTER_GAP = 8;
const SCATTER_GUTTER_PAD = 4;
// One gutter label row's pitch. Lines drawn closer than half of it share one label: any closer and
// de-overlapping would push a label more than half its height off its own line.
const PCTILE_LABEL_ROW = 13;
const PCTILE_MERGE_GAP = PCTILE_LABEL_ROW / 2;
const GUTTER_MAX_SHARE = 0.22;
// The combined canvas's beyond-the-axis caption sits in its own band above the plot, its
// baseline clear of a pinned dot's hover radius, so it meets neither dots nor gutter labels.
const SCATTER_CAPTION_BAND = 24;
const SCATTER_CAPTION_DOT_CLEARANCE = 12;
/** @typedef {{p: number, val: number, beyond?: boolean}} PctileBand */
/** @typedef {'full'|'rank'|'none'} ScatterLabelTier */
/** @typedef {{full: number, rank: number}} ScatterLabelNeeds */

// Pure measurement: how many px of gutter the FULL label vs the RANK-only label
// need, for this pooled overlay. Measures against `measureCtx` (never hardcoded)
// because the JetBrains Mono webfont can fail to load, changing fallback metrics.
// No bands -> {0, 0}: nothing to reserve for.
// Deliberately viewport-UNAWARE: filters only b.val != null && !isNaN(b.val), NOT
// the drawer's additional yPos-in-chartArea clip — a band
// scrolled out of the plot area is measured here but never drawn, so needs.full/
// .rank can only over-reserve, never under-reserve. Keep it that way: making this
// viewport-aware would let a clipped band shrink the gutter below what a later
// draw needs.
/**
 * @param {{bands: {p: number, val: number|null, beyond?: boolean}[]}[]} overlays
 * @param {CanvasRenderingContext2D} measureCtx @param {DurationUnit|undefined} unit @returns {ScatterLabelNeeds}
 */
function scatterLabelNeeds(overlays, measureCtx, unit) {
  const o = overlays[0];   // always the single pooled aggregate overlay
  const bands = /** @type {PctileBand[]} */ (o.bands.filter(b => b.val != null && !isNaN(b.val)));
  if (bands.length === 0) return { full: 0, rank: 0 };
  // The drawer passes its LIVE drawing context here, so this must leave the
  // font exactly as it found it.
  const prevFont = measureCtx.font;
  measureCtx.font = SCATTER_LABEL_FONT;
  let bandFull = 0, bandRank = 0;
  bands.forEach(b => {
    bandFull = Math.max(bandFull, measureCtx.measureText(scatterBandLabel(b, unit)).width);
    bandRank = Math.max(bandRank, measureCtx.measureText(`${b.p}th`).width);
  });
  // Every pair, not just the groups a draw forms, so the reservation never depends on pixel
  // positions. A merged rank row (`50–` over `95th`) is never wider than the widest `NNth`.
  const byRank = [...bands].sort((a, b) => a.p - b.p);
  byRank.forEach((lo, i) => byRank.slice(i + 1).forEach(hi => {
    pctileMergedRows(lo, hi, unit).forEach(row => { bandFull = Math.max(bandFull, measureCtx.measureText(row).width); });
  }));
  measureCtx.font = prevFont;
  return {
    full: Math.ceil(SCATTER_GUTTER_GAP + bandFull + SCATTER_GUTTER_PAD),
    rank: Math.ceil(SCATTER_GUTTER_GAP + bandRank + SCATTER_GUTTER_PAD),
  };
}

// Which tier a given gutter width earns. `>=` on both comparisons is the
// self-consistency invariant the plan depends on: reserving exactly `needs.full`
// (or `.rank`) at build time must earn that SAME tier back from the live draw-time
// gutter, never one below it. scatterLabelNeeds returns whole pixels for that
// reason: a fractional reservation comes back from Chart.js's layout
// (chart.width - chartArea.right) a rounding error short and would drop a tier.
// Guarded so a zero-need overlay (no bands) never claims a tier it doesn't need.
/** @param {number} gutterPx @param {ScatterLabelNeeds} needs @returns {ScatterLabelTier} */
function scatterLabelTier(gutterPx, needs) {
  if (needs.full > 0 && gutterPx >= needs.full) return 'full';
  if (needs.rank > 0 && gutterPx >= needs.rank) return 'rank';
  return 'none';
}

// The draw-time tier: the live gutter (chart.width minus the plot's right edge)
// feeding scatterLabelTier. `measureCtx` must be the drawer's LIVE drawing context —
// scatterLabelNeeds measures against it and restores ctx.font on exit. `capTier`
// ('rank', optional) clamps the DRAW-time result to match the panel's reservation
// cap — structural, not just arithmetic: a panel reserved at 'rank' can't resolve
// 'full' here even if the live gutter has since widened past needs.full.
/**
 * @param {MountedChart} chart @param {ScatterOverlay[]} overlays @param {CanvasRenderingContext2D} measureCtx
 * @param {'rank'} [capTier] @param {DurationUnit} [unit] @returns {ScatterLabelTier}
 */
function scatterTierForChart(chart, overlays, measureCtx, capTier, unit) {
  const needs = scatterLabelNeeds(overlays, measureCtx, unit);
  const tier = scatterLabelTier(chart.width - chart.chartArea.right, needs);
  return (capTier === 'rank' && tier === 'full') ? 'rank' : tier;
}

// Build-time reserved gutter, budgeted at GUTTER_MAX_SHARE of the card's available
// width so annotation chrome never crowds out the plot. An unknown/0 availWidth
// (e.g. a canvas read before Chart.js sizes it) can't verify any budget, so this
// branch refuses the expensive full tier — but still reserves the minimal rank
// gutter so labels degrade to ranks rather than vanishing entirely (returning 0
// would mean no labels at all). This branch is defensive only: every live call
// site resolves a laid-out element, because renderers are tab-gated
// (src/script/11b-refresh.js:43), and the degraded tier self-heals on the next
// resize via the `resize` hook below.
// `capTier` (optional, only 'rank' supported) lets a panel reserve at most a rank
// gutter — panels never show the day value, only the rank, so they
// must not claim the full tier even when they can afford it.
/** @param {number} availWidth @param {ScatterLabelNeeds} needs @param {'rank'} [capTier] @returns {number} */
function scatterGutterFor(availWidth, needs, capTier) {
  if (!availWidth) return needs.rank;
  const budget = availWidth * GUTTER_MAX_SHARE;
  if (capTier !== 'rank' && budget >= needs.full) return needs.full;
  if (budget >= needs.rank) return needs.rank;
  return 0;
}

// ONE derivation of the reserved gutter from a live canvas — used by both the
// build sites and the resize hook, so a window resize can never reserve
// on a different rule than the first build did.
/** @param {HTMLCanvasElement} canvas @param {ScatterOverlay[]} overlays @param {'rank'} [capTier] @param {DurationUnit} [unit] @returns {number} */
function scatterGutterForCanvas(canvas, overlays, capTier, unit) {
  const host = canvas.parentElement;
  return scatterGutterFor(host ? host.clientWidth : 0,
    scatterLabelNeeds(overlays, /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d')), unit), capTier);
}

/** @param {number} gutter @param {string} [caption] @returns {{right: number, top?: number}} */
function scatterLayoutPadding(gutter, caption) {
  return caption ? { right: gutter, top: SCATTER_CAPTION_BAND } : { right: gutter };
}

// Percentile lines too close to tell apart share one label. `items` arrive ordered by `pos(item)`,
// the drawn pixel position, in either direction; each is compared with its neighbour, so a run of
// close lines is one group however far its ends are apart. Returns the groups, order preserved.
/** @template T @param {T[]} items @param {(item: T) => number} pos @returns {T[][]} */
function groupCloseBands(items, pos) {
  /** @type {T[][]} */
  const groups = [];
  items.forEach((item, i) => {
    if (i > 0 && Math.abs(pos(item) - pos(items[i - 1])) < PCTILE_MERGE_GAP) groups[groups.length - 1].push(item);
    else groups.push([item]);
  });
  return groups;
}

// Two formatted values as one range; a unit suffix both share is written once, at the end.
/** @param {string} lo @param {string} hi @returns {string} */
function pctileRangeText(lo, hi) {
  return lo === hi ? hi : (lo.slice(-1) === hi.slice(-1) ? lo.slice(0, -1) : lo) + '–' + hi;
}

// A percentile band's value in the scatter's display unit ('days' when absent). A band above the
// plotted ceiling (capScatterOverlays) keeps its true value, in days.
/** @param {PctileBand} b @param {DurationUnit|undefined} unit @returns {string} */
function scatterBandValue(b, unit) {
  return b.beyond ? fmtDuration(b.val, 'days') + 'd' : fmtDuration(b.val, /** @type {DurationUnit} */ (unit)) + (unit === 'hours' ? 'h' : 'd');
}

// A percentile band's full gutter label. A band above the plotted ceiling carries an up arrow; the
// canvas aria-label names it in words.
/** @param {PctileBand} b @param {DurationUnit|undefined} unit @returns {string} */
function scatterBandLabel(b, unit) {
  return `${b.p}th · ${scatterBandValue(b, unit)}${b.beyond ? ' ↑' : ''}`;
}

// The full-tier rows of a merged label spanning bands `lo` to `hi`: the percentile span over the value range.
/** @param {PctileBand} lo @param {PctileBand} hi @param {DurationUnit|undefined} unit @returns {string[]} */
function pctileMergedRows(lo, hi, unit) {
  return [`${lo.p}–${hi.p}th`, pctileRangeText(scatterBandValue(lo, unit), scatterBandValue(hi, unit)) + (hi.beyond ? ' ↑' : '')];
}

// The gutter label rows, top to bottom, for one group of close lines at a gutter tier. A merged value
// row can be wider than any single label, so scatterLabelNeeds measures these rows for every band pair.
/** @param {PctileBand[]} group @param {DurationUnit|undefined} unit @param {ScatterLabelTier} tier @returns {string[]} */
function pctileGroupRows(group, unit, tier) {
  if (tier === 'none') return [];
  const lo = group.reduce((a, b) => (b.p < a.p ? b : a));
  const hi = group.reduce((a, b) => (b.p > a.p ? b : a));
  if (group.length === 1) return [tier === 'full' ? scatterBandLabel(lo, unit) : `${lo.p}th`];
  if (tier === 'rank') return [`${lo.p}–`, `${hi.p}th`];
  return pctileMergedRows(lo, hi, unit);
}

// ── SCATTER DOT CLUSTERING (Lead + Cycle scatters) ─────────────────────────
// Co-located completions overplot: items finishing the same day with
// near-equal durations stack into ONE visible dot, so the tooltip names one
// item and the click opens one item's detail — the rest are invisible and
// unreachable. These helpers collapse such stacks into a
// single slightly-larger dot with a count badge; clicking a multi-item dot
// opens a scoped list panel (openScatterClusterPanel) and each row drills into
// the normal single-item detail. Clustering is a RENDERING concern only: the
// percentile bands (buildScatterOverlays) and every KPI keep reading
// the raw unclustered points, so no statistic moves.

// Pure + deterministic (unit-tested via script scope). Buckets points by LOCAL
// calendar day, sorts each day by (y, key), then anchor-merges: a point joins
// the open cluster while its y is within thr of the cluster's FIRST (anchor)
// point — bounding each cluster's vertical span to ≤ thr — otherwise it starts
// a new cluster. Anchor-bounding (NOT chaining on the previous point) stops
// clusters daisy-chaining into a smear wider than a dot. thr = ySpan/60 ≈ one
// dot diameter at a typical chart height; degenerate ySpan → thr 0 → only
// exactly-stacked points merge. Every output is the uniform
// {x, y, key, row, count, items} shape: count===1 keeps the original point's
// exact x/y; count>1 sits at the members' centroid while `items` keeps every
// original point — zero information loss for drill-down. Output order is
// (day asc, anchor y asc): independent of input order, so re-renders and
// tests are reproducible. No randomness anywhere.
/** @param {ScatterPoint[]} points @param {number} ySpan @returns {ScatterPoint[]} */
function clusterScatterPoints(points, ySpan) {
  const thr = (Number.isFinite(ySpan) && ySpan > 0 ? ySpan : 0) / 60;
  // LOCAL day bucket (same convention as openPeriodListPanel's date labels —
  // toISOString() would shift every day in a UTC+ timezone).
  /** @type {Map<string, {t: number|null, k: string, pts: ScatterPoint[]}>} */
  const days = new Map();
  for (const p of points) {
    const isDate = p.x instanceof Date && !isNaN(+p.x);
    const k = isDate ? `${/** @type {Date} */ (p.x).getFullYear()}-${/** @type {Date} */ (p.x).getMonth()}-${/** @type {Date} */ (p.x).getDate()}` : `s:${String(p.x)}`;
    let b = days.get(k);
    if (!b) { b = { t: isDate ? new Date(/** @type {Date} */ (p.x).getFullYear(), /** @type {Date} */ (p.x).getMonth(), /** @type {Date} */ (p.x).getDate()).getTime() : null, k, pts: [] }; days.set(k, b); }
    b.pts.push(p);
  }
  const buckets = [...days.values()].sort((a, b) => {
    if (a.t == null && b.t == null) return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
    if (a.t == null) return 1;
    if (b.t == null) return -1;
    return a.t - b.t;
  });
  const makeCluster = (/** @type {ScatterPoint[]} */ items) => {
    if (items.length === 1) return { ...items[0], count: 1, items: [items[0]] };
    const meanMs = items.reduce((s, p) => s + (+p.x), 0) / items.length;
    const meanY = items.reduce((s, p) => s + p.y, 0) / items.length;
    return { x: new Date(meanMs), y: meanY, key: items[0].key, row: items[0].row, count: items.length, items };
  };
  /** @type {ScatterPoint[]} */
  const out = [];
  for (const b of buckets) {
    // (y, key) sort = a deterministic total order (keys unique within a group).
    b.pts.sort((a, c) => (a.y - c.y) || (/** @type {string} */ (a.key) < /** @type {string} */ (c.key) ? -1 : /** @type {string} */ (a.key) > /** @type {string} */ (c.key) ? 1 : 0));
    /** @type {ScatterPoint[]|null} */
    let cluster = null;
    for (const p of b.pts) {
      if (cluster && p.y - cluster[0].y <= thr) { cluster.push(p); continue; }
      if (cluster) out.push(makeCluster(cluster));
      cluster = [p];
    }
    if (cluster) out.push(makeCluster(cluster));
  }
  return out;
}

// The cluster threshold span for one scatter = the max y of its OWN visible points.
// Each scatter scales its y-axis independently (Lead and Cycle do not share a
// ceiling — Cycle ≤ Lead would always pin Cycle to Lead's tall outliers and crush its
// dots), so the merge threshold (ySpan/60) tracks each chart's own auto-fit axis. One
// helper so the derivation can't drift between the two renderers.
/** @param {ScatterPoint[]} points @returns {number} */
function clusterYSpan(points) {
  let max = 0;
  for (const p of points) if (p.y > max) max = p.y;
  return max;
}

// Small-multiples shared y-cap (shared y-scale capped at the pooled
// P98, clipped points disclosed rather than hidden). `groups` = the visible scatter
// groups (buildVisibleScatterGroups output); pools every visible point's y across
// ALL groups and returns the pooled P98 (reusing percentile() — never a second
// implementation) as the cap. Pure — reads nothing off `state`. Empty pool (no
// visible groups/points) returns a null cap; callers treat null as "don't clip".
/** @param {ScatterGroup[]} groups @returns {{cap: number|null}} */
function sharedScatterCap(groups) {
  // Same _idx dedupe as buildScatterOverlays: under a Label breakdown (many-to-
  // many) a multi-label item appears in EACH of its labels' groups, and a naive
  // flatMap would weight it once per label — dragging the pooled P98 away from
  // the population the bands read (the "same read" contract). Synthetic points
  // with no `.row` (unit tests) pass through.
  const seen = new Set();
  /** @type {number[]} */
  const pooledYs = [];
  groups.forEach(g => g.points.forEach(p => {
    const idx = p.row ? p.row._idx : null;
    if (idx != null) { if (seen.has(idx)) return; seen.add(idx); }
    pooledYs.push(p.y);
  }));
  if (pooledYs.length === 0) return { cap: null };
  return { cap: /** @type {number} */ (percentile(pooledYs, 98)) };
}

// True when `point` sits above the shared cap and would be visually clipped at the
// small-multiples' common y-scale ceiling. `cap === null` (sharedScatterCap's empty-
// pool case) means "no cap" — nothing is clipped.
/** @param {ScatterPoint} point @param {number|null|undefined} cap @returns {boolean} */
function pointClipped(point, cap) {
  return typeof cap === 'number' && point.y > cap;
}

// Clusters `points` for a scatter plotted under `cap`, merging dots by where they are
// DRAWN: a point beyond the cap draws at it, so points cluster within `span` on
// min(y, cap), and an item on the cap merges with a pinned item at the same instant.
// Members keep their real durations. A dot with any member beyond the cap is pinned at
// the cap (`_clipped`) with its members' real mean on `_rawY`. With nothing beyond the
// cap this is plain clustering.
/** @param {ScatterPoint[]} points @param {number} span @param {number} [cap] @returns {ScatterPoint[]} */
function clusterUnderCap(points, span, cap) {
  if (!points.some(p => pointClipped(p, cap))) return clusterScatterPoints(points, span);
  /** @type {Map<ScatterPoint, ScatterPoint>} */
  const originalOf = new Map();
  const drawn = points.map(p => { const d = { ...p, y: Math.min(p.y, /** @type {number} */ (cap)) }; originalOf.set(d, p); return d; });
  return clusterScatterPoints(drawn, span).map(pt => {
    const items = /** @type {ScatterPoint[]} */ (pt.items).map(d => /** @type {ScatterPoint} */ (originalOf.get(d)));
    const dot = { ...pt, items };
    if (!items.some(p => pointClipped(p, cap))) return dot;
    return { ...dot, _rawY: items.reduce((s, p) => s + p.y, 0) / items.length, y: /** @type {number} */ (cap), _clipped: true };
  });
}

// The distinct items (same _idx dedupe as sharedScatterCap) plotted above the hours-mode
// ceiling. No ceiling (either scatter in days) means nothing is beyond it.
/** @param {ScatterGroup[]} groups @param {number} [ceiling] @returns {ScatterPoint[]} */
function scatterItemsBeyond(groups, ceiling) {
  if (typeof ceiling !== 'number') return [];
  const seen = new Set();
  /** @type {ScatterPoint[]} */
  const beyond = [];
  groups.forEach(g => g.points.forEach(p => {
    const idx = p.row ? p.row._idx : null;
    if (idx != null) { if (seen.has(idx)) return; seen.add(idx); }
    if (p.y > ceiling) beyond.push(p);
  }));
  return beyond;
}

// Scriptable radius pair shared by both scatters: multi-item dots grow with
// sqrt(count) (capped at 9px) so a stack reads as "more than one" at a glance;
// single dots keep the legacy split/unsplit radii exactly. Guarded so a
// synthetic raw without `count` (tests probe callbacks that way) gets the
// legacy radius. Hit detection uses the resolved per-point radius, so bigger
// clusters get bigger click targets for free. pointStyle stays a STATIC
// dataset value on purpose (the a11y spec maps it per dataset).
/** @param {boolean} isSplit */
function scatterClusterRadii(isSplit) {
  const base = isSplit ? 3.5 : 4;
  const radiusOf = (/** @type {ScatterPoint|undefined} */ raw) => {
    const n = (raw && raw.count) || 1;
    return n > 1 ? Math.min(base + 1.5 * Math.sqrt(n - 1), 9) : base;
  };
  return {
    pointRadius: (/** @type {{raw?: ScatterPoint}} */ ctx) => radiusOf(ctx.raw),
    pointHoverRadius: (/** @type {{raw?: ScatterPoint}} */ ctx) => ((ctx.raw && ctx.raw.count) || 1) > 1 ? radiusOf(ctx.raw) + 2 : 6,
  };
}

// The cluster noun a scatter's tooltip and beyond-axis sentence use unless its options name
// their own (`opts.nouns`).
/** @type {ScatterNouns} */
const ITEM_NOUNS = { one: 'item', many: 'items' };

// Shared tooltip-label body for every time scatter. count>1 → list up to 3 member
// keys + overflow, naming `opts.nouns`, with the click hint only when the scatter has
// a click (`opts.clickContext`); count===1 (or a count-less raw — tests probe the callback
// with synthetic objects) → the byte-identical legacy string. `opts.tooltipSuffix` is the
// per-scatter affordance hint appended to the single-item label. `_rawY` wins
// over `.y` when present — a small-multiples panel clamps `.y` to the
// shared cap for PLOTTING but must never lie in the tooltip; unclipped points
// (and every point on the single-canvas path) have no `_rawY` and fall back.
// The ONE "true y" read for user-facing values: a small-multiples panel clamps a
// clipped point's plotted .y to the shared cap and keeps the real value on _rawY —
// every tooltip/detail read must go through here, never the plotted y.
/** @param {ScatterPoint} point @returns {number} */
function scatterTrueY(point) {
  return point._rawY != null ? point._rawY : point.y;
}

/** @typedef {MountDataset<ScatterPoint> & {__group?: ScatterGroup}} ScatterDataset */
/** @typedef {{chart: MountedChart<ScatterPoint>, datasetIndex: number, raw: ScatterPoint}} ScatterTooltipContext */
/** @param {ScatterTooltipContext} c @param {ScatterRenderOptions} opts @returns {string} */
function scatterTooltipLabel(c, opts) {
  const ds = /** @type {ScatterDataset|undefined} */ (c.chart.data.datasets[c.datasetIndex]);
  const groupName = ds && ds.__group && !ds.__group.key.startsWith('__') ? `${ds.__group.label} · ` : '';
  const n = (c.raw && c.raw.count) || 1;
  if (n > 1) {
    const keys = /** @type {ScatterPoint[]} */ (c.raw.items).slice(0, 3).map(p => p.key).join(', ');
    const more = n > 3 ? ` (+${n - 3} more)` : '';
    return `${groupName}${n} ${(opts.nouns || ITEM_NOUNS).many}: ${keys}${more}${opts.clickContext ? ' · click to list' : ''}`;
  }
  // A dot pinned beyond the axis reads days, like every other value past the chart's edge.
  const shownUnit = c.raw._clipped ? 'days' : /** @type {DurationUnit} */ (opts.unit);
  return `${groupName}${c.raw.key}: ${fmtDuration(scatterTrueY(c.raw), shownUnit)} ${shownUnit}${opts.tooltipSuffix}`;
}

// Shared onClick factory for both scatters. Single-item dots keep the legacy
// behaviour — straight to the item detail, ranked against the pooled
// visible-selection percentiles (the same values the on-chart bands draw).
// Multi-item cluster dots open the scoped co-located list instead
// (openScatterClusterPanel), so every stacked item is reachable. scatterTrueY
// keeps the item-detail headline on the true value, never a small-multiples
// panel's cap-clamped plot position.
/** @typedef {{p50: number|null, p70: number|null, p85: number|null, p95: number|null}} ScatterPercentiles */
/**
 * @param {string} context @param {ScatterPercentiles} visiblePercentiles
 * @returns {(event: unknown, elements: {datasetIndex: number, index: number}[], chart: MountedChart<ScatterPoint>) => void}
 */
function makeScatterPointClick(context, visiblePercentiles) {
  const daysKey = context === 'cycletime' ? 'cycleTimeDays' : 'leadTimeDays';
  return (event, elements, chart) => {
    if (!elements || elements.length === 0) return;
    const el = elements[0];
    const ds = /** @type {ScatterDataset|undefined} */ (chart.data.datasets[el.datasetIndex]);
    const point = ds && ds.data[el.index];
    if (!point || !point.row) return;
    if ((point.count || 1) > 1) {
      openScatterClusterPanel({
        items: point.items, context, percentiles: visiblePercentiles,
        groupLabel: ds.__group && !ds.__group.key.startsWith('__') ? ds.__group.label : '',
      });
    } else {
      openItemDetail(point.row, visiblePercentiles, { context, [daysKey]: scatterTrueY(point) });
    }
  };
}

// List items beside a Lead or Cycle scatter: the dots are canvas-only, so this button is the
// keyboard and touch route to every item they plot (each once, as the bands count it), shown only
// while dots are drawn. The percentiles come from the same pooled read the dot click passes;
// capping the overlays is display only, so the uncapped read holds the same values. Assigned
// (not added) so a re-render never stacks a second handler.
/** @param {string} btnId @param {ScatterGroup[]} groups @param {string} context */
function syncScatterListButton(btnId, groups, context) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.hidden = groups.length === 0;
  btn.onclick = () => {
    const seen = new Set();
    /** @type {ScatterPoint[]} */
    const items = [];
    groups.forEach(g => g.points.forEach(p => {
      if (seen.has(/** @type {NormalizedIssue} */ (p.row)._idx)) return;
      seen.add(/** @type {NormalizedIssue} */ (p.row)._idx);
      items.push(p);
    }));
    openScatterItemsPanel({ items, context, percentiles: pooledVisiblePercentiles(buildScatterOverlays(groups)) });
  };
}

// Overlay-hook body: writes each multi-item dot's count beside it. Registered as
// the LAST inline plugin on both scatters — the hook runs in registration
// order, so badges paint OVER the dashed percentile band lines (an
// afterDatasetsDraw hook would paint UNDER them). Reads the resolved per-point
// radius off the element so the offset tracks the count-scaled dot size; skips
// anything outside the plot area (the right gutter belongs to the
// percentile labels).
/** @param {MountedChart<ScatterPoint>} chart */
function drawScatterClusterBadges(chart) {
  const { ctx, chartArea } = chart;
  ctx.save();
  ctx.font = "9px 'JetBrains Mono', monospace";
  ctx.fillStyle = chartDefaults.color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  chart.data.datasets.forEach((ds, di) => {
    const meta = chart.getDatasetMeta(di);
    if (!meta || meta.hidden) return;
    ds.data.forEach((p, i) => {
      if (!p || (p.count || 1) <= 1) return;
      const el = meta.data[i];
      if (!el) return;
      if (el.x < chartArea.left || el.x > chartArea.right || el.y < chartArea.top || el.y > chartArea.bottom) return;
      const r = (el.options && el.options.radius) || 4;
      ctx.fillText(String(p.count), el.x + r + 1, el.y - r - 1);
    });
  });
  ctx.restore();
}

// The coach chat's item ring, registered last on the Lead, Cycle and Aging charts: a 2px --text
// stroke 4px outside each dot whose item a Show me press named, or around a cluster holding one.
// Fill, shape and data stay as they are, so the ring adds no figure. It reads state.coachHighlight
// at draw time, as the overlays read chartRenderPayload, so a morph or a deferred build draws the
// current highlight. `chartName` is the base name, shared by every panel of a split scatter.
/** @param {string} chartName @returns {{id: string, afterDatasetsDraw(chart: MountedChart<ScatterPoint>): void}} */
function coachHighlightPlugin(chartName) {
  return {
    id: 'coachHighlight',
    afterDatasetsDraw(chart) {
      const h = state.coachHighlight;
      if (!h || h.chart !== chartName || !h.keys.length) return;
      const keys = new Set(h.keys);
      const { ctx, chartArea } = chart;
      ctx.save();
      ctx.strokeStyle = chartTheme.text;
      ctx.lineWidth = 2;
      chart.data.datasets.forEach((ds, di) => {
        const meta = chart.getDatasetMeta(di);
        if (meta.hidden) return;
        ds.data.forEach((p, i) => {
          const el = meta.data[i];
          if (!p || !el || !(p.items || [p]).some(item => keys.has(/** @type {string} */ (item.key)))) return;
          if (el.x < chartArea.left || el.x > chartArea.right || el.y < chartArea.top || el.y > chartArea.bottom) return;
          ctx.beginPath();
          ctx.arc(el.x, el.y, (el.options.radius || 4) + 4, 0, 2 * Math.PI);
          ctx.stroke();
        });
      });
      ctx.restore();
    },
  };
}

// Redraws one chart, every panel of a split scatter included, so its ring follows
// state.coachHighlight. A chart not built yet draws the state when it builds.
/** @param {string} chartName */
function coachHighlightRedraw(chartName) {
  Object.entries(state.charts).forEach(([name, chart]) => {
    if (chart && (name === chartName || name.startsWith(`${chartName}::`))) chart.update('none');
  });
}

// The reader moved on: the ring goes, and the chart that carried it is redrawn without it.
// Called first in refresh(), on a breakdown chip toggle and with a new conversation. The chat
// window is repainted too, because a chip toggle repaints nothing else and the window's outcome
// line would otherwise still report the ring.
function clearCoachHighlight() {
  const h = state.coachHighlight;
  if (!h) return;
  state.coachHighlight = null;
  coachHighlightRedraw(h.chart);
  renderCoachAiPanel();
}

// Build the per-group scatter point arrays for the visible breakdown selection
// — shared by the Lead + Cycle scatters (3rd extraction). `series` is a
// getLeadTimeSeries/getCycleTimeSeries series array ({row, value}). Carries the
// full row reference into each point so onClick can open the item detail panel
// without rebuilding the row lookup. x = completion date: Resolved, falling
// back to Status Category Changed — the same rule getCompleted()/get*TimeSeries
// use to admit the row. Without the fallback an SCC-only completion (blank
// Resolved) lands at x:null and is dropped/mispositioned on the time axis.
// Per-group point arrays let each group become its own scatter dataset with its
// own colour; the 'none' breakdown collapses to a single synthetic group (see
// getBreakdownGroups) reproducing the single-colour look.
// visibleBreakdownGroups drops types the user hid via the chip legend; the
// result is pre-filtered to groups with at least one visible point.
/** @param {readonly MetricSample[]} series @returns {ScatterGroup[]} */
function buildVisibleScatterGroups(series) {
  const allPoints = series.map(s => ({ x: /** @type {Date} */ (getCompletionDate(s.row)), y: s.value, key: s.row.key, row: s.row }));
  const groupedRows = visibleBreakdownGroups(getBreakdownGroups(series.map(s => s.row)));
  // Indexed lookup: row._idx -> point. Many-to-many (Label) means the same
  // point can land in multiple datasets, which is exactly what we want.
  /** @type {Map<number, ScatterPoint>} */
  const pointByIdx = new Map();
  allPoints.forEach(p => { pointByIdx.set(p.row._idx, p); });
  return groupedRows.map(g => {
    /** @type {ScatterPoint[]} */
    const pts = [];
    g.rows.forEach(r => { const p = pointByIdx.get(r._idx); if (p) pts.push(p); });
    return { ...g, points: pts };
  }).filter(g => g.points.length > 0);
}

// The click-to-detail panel must rank the clicked dot against the SAME pool the
// on-chart dashed bands draw — the VISIBLE breakdown selection, not the full
// cohort. Read the 50/70/85/95 straight off the overlay so there is ONE source
// for the pooled percentiles: the panel's band classification can never disagree
// with the bands the user sees. Looked up by p, not band index, so inserting a
// percentile can't silently shift which value lands in which key. The ONE lookup
// for both scatter modes (single canvas + small-multiples panels) — the key set
// diverging between modes is exactly the drift this helper exists to prevent.
/** @param {ScatterOverlay[]} overlays @returns {ScatterPercentiles} */
function pooledVisiblePercentiles(overlays) {
  const bandVal = (/** @type {number} */ p) => { const b = overlays[0].bands.find(x => x.p === p); return b ? b.val : null; };
  return { p50: bandVal(50), p70: bandVal(70), p85: bandVal(85), p95: bandVal(95) };
}

// The scatter chart options both display modes share — the chart's IDENTITY
// (time x-axis, hidden legend, tooltip + click wiring, y basis) declared ONCE so
// the single-canvas and small-multiples views can't drift apart on an axis or
// tooltip tweak. Returns a FRESH object per call: Chart.js mutates config
// objects, so panel charts must never share one. Per-mode deltas ride on `extra`
// as independent spreads: `gutter` (sized by scatterGutterFor — the single canvas
// uncapped, a panel capped at 'rank') and a panel's shared y-cap
// (`yMax`) — both can be present at once, so no signature change was needed here.
// `ySpan` (days) is the top of the plotted range, sizing the hours-mode tick step;
// `caption` (the combined canvas's clippedCaption) reserves the band above the plot.
/**
 * @param {ScatterRenderOptions} opts @param {ScatterPercentiles} visiblePercentiles
 * @param {{gutter?: number, yMax?: number, ySpan?: number, caption?: string}} [extra] @returns {MountOptions}
 */
function scatterBaseOptions(opts, visiblePercentiles, extra = {}) {
  return {
    responsive: true, maintainAspectRatio: false,
    ...(extra.gutter || extra.caption ? { layout: { padding: scatterLayoutPadding(/** @type {number} */ (extra.gutter), extra.caption) } } : {}),
    // Click handler: single-item dots open the item detail side panel with the
    // clickContext (headline = the chart's own time value); multi-item cluster
    // dots open the scoped co-located list (openScatterClusterPanel). A scatter
    // with no clickContext has no item behind its dots, so it sets no click.
    ...(opts.clickContext ? { onClick: makeScatterPointClick(opts.clickContext, visiblePercentiles) } : {}),
    plugins: {
      // Chart.js's built-in legend is always hidden — the chip legend above the
      // card (#leadLegendBar / #cycleLegendBar) is the real group→colour key.
      legend: { display: false },
      tooltip: { callbacks: { label: (/** @type {ScatterTooltipContext} */ c) => scatterTooltipLabel(c, opts) } },
    },
    scales: {
      x: { type: 'time', time: { unit: 'week' }, ticks: { autoSkip: true, maxTicksLimit: 8 }, grid: { color: chartDefaults.grid }, title: { display: true, text: opts.xTitle || 'Resolved date', color: chartDefaults.color, font: { size: 11 } } },
      y: {
        beginAtZero: true,
        title: { display: true, text: opts.yTitle, color: chartDefaults.color, font: { size: 11 } },
        grid: { color: chartDefaults.grid },
        ...(typeof extra.yMax === 'number' ? { max: extra.yMax } : {}),
        // Hours mode relabels only: points stay in days, so the step is a whole number of
        // hours expressed in days.
        ...(opts.unit === 'hours' ? {
          ticks: { stepSize: niceStep(/** @type {number} */ (extra.ySpan) * 24 / 8) / 24, callback: (/** @type {number} */ v) => `${fmtDuration(v, 'hours')}h` },
        } : {}),
      }
    }
  };
}

// keeps each card's header Combined|Split toggle honest on every render
// pass. Ownership lives HERE, not the click listener (11-rendering.js) or the
// card shells — renderTimeScatter is the ONE place that knows the visible
// group count per card, and it must stay in sync even on the 0-group empty path
// (a stale visible/pressed toggle must not survive a filter that dropped to ≤1
// group). `name` is the registry key ('leadScatter' | 'cycleScatter'), and the
// toggle id derives from it like `${name}Host` does.
/** @param {ScatterPayloadKey} name @param {number} groupCount */
function syncScatterViewToggle(name, groupCount) {
  const toggle = document.getElementById(`${name}ViewToggle`);
  if (!toggle) return;
  toggle.hidden = !(groupCount > 1);
  setScatterViewButtons(state.scatterSplitView);
}

// Split-group dot fill: the group's translucent band fill (07-breakdown.js's
// rgba strings — 0.35 for palette groups, 0.28 for the "Other" bucket) with
// the alpha rewritten to an opaque-enough 0.65 for dots on the dark background.
// Alpha-agnostic on purpose: a literal /0\.35\)/ would silently no-op on
// Other's 0.28. ONE site for the bump so the two scatter modes can't drift.
/** @param {ScatterGroup} g @returns {string} */
function splitDotFill(g) { return g.fill.replace(/[\d.]+\)\s*$/, '0.65)'); }

// The ONE active/aria-pressed sync for every Combined|Split button (both cards
// — the buttons always agree because the state is shared). Called by the header
// click listener (11-rendering.js) for immediate feedback and by
// syncScatterViewToggle on every scatter render pass.
/** @param {string} view */
function setScatterViewButtons(view) {
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.scatter-view-toggle button[data-scatterview]')).forEach(b => {
    const on = b.dataset.scatterview === view;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

// THE lead-scatter aria-label for a display unit — interpolated into 11-rendering.js's
// markup AND passed through opts so ensureSingleScatterCanvas restores a
// byte-identical canvas after a prior small-multiples split.
/** @param {DurationUnit} unit @returns {string} */
function leadScatterAriaLabel(unit) {
  return `Lead time scatter plot: each completed item's lead time in ${unit}, by completion date. Percentile summaries are in the Lead Time KPI tiles.`;
}

function renderLeadScatter() {
  // Rebuild also restores the shared legend, which reads state.charts.leadScatter
  // (or state.charts.leadHist, its split-mode-safe fallback — see
  // renderLeadTimeLegend).
  if (deferChartBuild('leadScatter')) return;
  const rows = beginChartRender('leadTime');  // scatter owns the Lead Time control
  const { series } = getLeadTimeSeries(rows);
  const unit = durationDisplayUnit(getLeadTimeSeries().series);
  if (series.length === 0) {
    // This early path bypasses renderTimeScatter, so hide the Combined|Split
    // toggle through its one owner here — an empty card must not keep a live
    // toggle from a previous >1-group render.
    syncScatterViewToggle('leadScatter', 0);
    syncScatterListButton('leadTimeListBtn', [], 'leadtime');
    renderScatterEmpty('leadScatter', leadTimeEmptyMessage(rows));
    return;
  }
  const groups = buildVisibleScatterGroups(series);
  syncScatterListButton('leadTimeListBtn', groups, 'leadtime');
  renderTimeScatter('leadScatter', groups, {
    emptyMsg: NO_COMPLETED_ITEMS_MESSAGE,
    yTitle: `Lead time (${unit})`,
    unit,
    tooltipSuffix: ' · click for details',
    clickContext: 'leadtime',
    idPrefix: 'lead',
    ariaLabel: leadScatterAriaLabel(unit),
    // Hours mode shows the first day, like the histogram's 24h+ overflow; longer items pin at the top.
    ceiling: unit === 'hours' ? HOURS_BELOW_DAYS : undefined,
  });
}

function renderLeadHist() {
  if (deferChartBuild('leadHist')) return;
  const rows = getChartRows('leadTime');  // same window as the scatter
  const { series } = getLeadTimeSeries(rows);
  const ctx = /** @type {HTMLCanvasElement} */ (document.getElementById('leadHist'));
  if (series.length === 0) {
    renderDiagnosticTakeaway('leadDiagnosticTakeaway', null);
    renderEmpty('leadHist', ctx, leadTimeEmptyMessage(rows));
    return;
  }
  // Pool ONLY the visible breakdown groups into one aggregate distribution. With
  // breakdown 'none' (or nothing hidden) that's every item — byte-for-byte the legacy
  // single distribution. Under "by issue type" the histogram does NOT colour-split; it
  // shows the selected type(s) pooled, percentiles recomputed on the selection (the
  // canonical filter-to-subset pattern — Nave/ActionableAgile). Per-type comparison
  // lives in the scatter (coloured dots), not here. See visibleBreakdownValues.
  const lts = visibleBreakdownValues(series).filter(x => x != null && x >= 0);
  const unit = durationDisplayUnit(getLeadTimeSeries().series);
  const { values, binRange } = durationHistogramBins(lts, unit);
  renderTimeHist('leadHist', ctx, values, {
    emptyMsg: NO_COMPLETED_ITEMS_MESSAGE,
    xTitle: `Lead time bucket (${unit})`,
    takeawayId: 'leadDiagnosticTakeaway',
    unit,
    binRange,
    takeawayDescription: '85% of delivered work was completed within this time from creation',
    ariaLabel: `Lead time distribution histogram. Stacked labels show the ${unit.slice(0, -1)} value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range.`,
  });
}

function updateLeadTimeChrome() {
  const subtitle = document.getElementById('leadTimeSubtitle');
  if (!subtitle) return;
  // Click hint is contextual: scatter points are always clickable; legend
  // chips become clickable too when a breakdown is active. We chain both
  // hints so the user sees the interactivity they have access to right now.
  const legendHint = state.breakdownBy !== 'none' ? ' \u00b7 click the chips above to hide/show groups' : '';
  const clickHint = ' \u00b7 click any point for item details' + legendHint;
  subtitle.textContent = 'The full time on the calendar from work item creation to delivery \u00b7 what the requester waited from the moment the item was filed' + clickHint;
}
