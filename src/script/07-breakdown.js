// ============================================================================
// BREAKDOWN-BY ABSTRACTION
// ============================================================================
// Single source of truth for splitting a row set by the global lens. Any chart
// that supports breakdown calls getBreakdownGroups(rows) and renders the
// returned groups in order, with stable group identities across every chart.
//
// Returns: [{ key, label, color, fill, rows, keys, isOther }]
//   key            stable identifier (used for animation keying)
//   label          user-visible name
//   color          opaque stroke / line / marker colour
//   fill           translucent fill for overlapping histograms / area charts
//   rows           rows belonging to this group (many-to-many for labels)
//   keys           the breakdown keys whose rows the group collects: [key], or every
//                  folded key for the Other bucket, none for the synthetic group
//   isOther        true for the long-tail bucket; charts can choose to
//                  de-emphasise it visually.
//
// When state.breakdownBy === 'none', returns a single synthetic group covering
// all rows in the lead-time mode's accent colour. This means consumers don't
// branch on "is breakdown active" — they always render N groups, sometimes N is
// 1. Saves a fork in every chart.
// The palette (BREAKDOWN_PALETTE, BREAKDOWN_OTHER) lives in the chart-theme seam,
// which stamps its colours from the --bd-*-rgb tokens.

// The uncollated [key, rows] groups for the current lens — shared by getBreakdownGroups
// (caps to top-N) and buildBreakdownColorMap (ranks the whole page cohort).
/**
 * @param {readonly NormalizedIssue[]} rows
 * @returns {[string, NormalizedIssue[]][]}
 */
function breakdownEntries(rows) {
  /** @type {Map<string, NormalizedIssue[]>} */
  const byKey = new Map();
  if (state.breakdownBy === 'type') {
    rows.forEach(r => { const k = r.type && r.type.trim() ? r.type.trim() : '(none)'; if (!byKey.has(k)) byKey.set(k, []); /** @type {NormalizedIssue[]} */ (byKey.get(k)).push(r); });
  } else if (state.breakdownBy === 'label') {
    rows.forEach(r => { const labels = (r.labels && r.labels.length) ? r.labels : ['(no label)']; labels.forEach(l => { if (!byKey.has(l)) byKey.set(l, []); /** @type {NormalizedIssue[]} */ (byKey.get(l)).push(r); }); });
  } else {
    return [];
  }
  return [...byKey.entries()];
}

/**
 * @param {readonly NormalizedIssue[]} rows
 * @returns {ForecastBreakdownGroup[]}
 */
function getBreakdownGroups(rows) {
  if (!rows || rows.length === 0) return [];

  // 'none' — single synthetic group, coloured with the brand accent blue.
  if (state.breakdownBy === 'none') {
    return [{
      key: '__all',
      label: 'All items',
      color: chartAccentHex(),
      fill:  chartAccentRgba(0.55),
      shape: 'circle', glyph: '●',
      rows: rows.slice(),
      keys: [],
      isOther: false,
    }];
  }

  // 'type' — one-to-one. Every row has at most one Issue Type; missing values
  // fall into a "(none)" bucket so we don't silently drop them.
  if (state.breakdownBy === 'type') {
    return collateBreakdownGroups(breakdownEntries(rows));
  }

  // 'label' — many-to-many. An item with labels [A, B] appears in BOTH the A
  // group and the B group, so summed group counts > total items. We compute
  // the chip-friendly "appears in N groups" number from the input rows, NOT
  // the post-collation top-N rows, so the chip is honest about the underlying
  // dataset rather than an artefact of group capping.
  if (state.breakdownBy === 'label') {
    return collateBreakdownGroups(breakdownEntries(rows));
  }

  return [];
}

// Stable page-wide colour: rank the whole page cohort (state.filtered) by count
// and give each group key a fixed palette slot, so a named group keeps ONE colour on every
// surface (strip legend / Lead+Cycle scatter / MC picker / CFD) instead of being re-coloured
// by each surface's local count-rank. Cheap to rebuild per call at our dataset sizes.
/** @returns {Map<string, BreakdownEntry>} */
function buildBreakdownColorMap() {
  const entries = breakdownEntries(state.filtered);
  entries.sort((a, b) => b[1].length - a[1].length);
  const pal = BREAKDOWN_PALETTE;
  /** @type {Map<string, BreakdownEntry>} */
  const map = new Map();
  entries.forEach(([key], i) => map.set(key, pal[i % pal.length]));
  return map;
}

// Cap on group count before we lump the long tail into an "Other" bucket.
// 6 chosen because the BREAKDOWN_PALETTE has 6 distinct entries and overlapping
// distributions get unreadable above ~4 groups anyway — the diagnostic value
// collapses if you can't tell the colours apart.
const BREAKDOWN_MAX_GROUPS = 6;

// Sort entries by row count desc, take top (max - 1) and lump the tail into
// "Other" — unless the tail is exactly one group, in which case we keep it
// named rather than disguising it as Other (so "Other (1)" never appears).
/**
 * @param {[string, NormalizedIssue[]][]} entries
 * @returns {ForecastBreakdownGroup[]}
 */
function collateBreakdownGroups(entries) {
  entries.sort((a, b) => b[1].length - a[1].length);
  const max = BREAKDOWN_MAX_GROUPS;
  /** @type {[string, NormalizedIssue[]][]} */
  let top;
  /** @type {[string, NormalizedIssue[]][]} */
  let overflow;
  if (entries.length <= max) {
    top = entries;
    overflow = [];
  } else {
    top = entries.slice(0, max - 1);
    overflow = entries.slice(max - 1);
  }
  const cmap = buildBreakdownColorMap();
  const pal = BREAKDOWN_PALETTE;
  const out =top.map(([key, gRows], i) => {
    const p = cmap.get(key) || pal[i % pal.length]; // stable page colour; local-rank fallback
    return {
      key,
      label: key,
      color: p.color,
      fill: p.fill,
      shape: p.shape, glyph: p.glyph,
      rows: gRows,
      keys: [key],
      isOther: false,
    };
  });
  if (overflow.length > 0) {
    // Concat without dedupe — Other inherits the same many-to-many shape as the
    // visible groups, which is the honest representation for label breakdowns.
    const otherRows = overflow.flatMap(([, r]) => r);
    out.push({
      key: '__other',
      label: `Other (${plural(overflow.length, 'group')})`,
      color: BREAKDOWN_OTHER.color,
      fill: BREAKDOWN_OTHER.fill,
      shape: BREAKDOWN_OTHER.shape, glyph: BREAKDOWN_OTHER.glyph,
      rows: otherRows,
      keys: overflow.map(([k]) => k),
      isOther: true,
    });
  }
  return out;
}

// Drop the groups the user has hidden via the chip legend (state.breakdownHidden).
// Safety valve: if the selection would hide EVERY group, ignore it and show all —
// the toggle handler also prevents hiding the last one, but a stale Set (e.g. a key
// that no longer exists) must never blank the charts.
/** @param {ForecastBreakdownGroup[]} groups @returns {ForecastBreakdownGroup[]} */
function visibleBreakdownGroups(groups) {
  const hidden = /** @type {Set<string>} */ (state.breakdownHidden);
  if (!hidden || hidden.size === 0) return groups;
  const vis = groups.filter(g => !hidden.has(g.key));
  return vis.length ? vis : groups;
}

// Pool the values of items whose breakdown group is currently VISIBLE, into one
// flat array — the single aggregate distribution the Lead/Cycle histograms draw.
// breakdown 'none' (or nothing hidden) → every value. For 'label' (many-to-many)
// an item in two visible groups is counted once (dedupe by _idx). `series` is the
// card's [{row, value}] cohort; values are returned in row order.
/** @param {readonly MetricSample[]} series @returns {number[]} */
function visibleBreakdownValues(series) {
  const hidden = /** @type {Set<string>} */ (state.breakdownHidden);
  if (state.breakdownBy === 'none' || !hidden || hidden.size === 0) {
    return series.map(s => s.value);
  }
  const groups = visibleBreakdownGroups(getBreakdownGroups(series.map(s => s.row)));
  /** @type {Set<number>} */
  const visIdx = new Set();
  groups.forEach(g => g.rows.forEach(r => visIdx.add(r._idx)));
  return series.filter(s => visIdx.has(s.row._idx)).map(s => s.value);
}

// Strip-level stats for the legend chip. Returns:
//   { total: <unique row count>, doubleCounted: <rows in 2+ groups> }
// Only meaningful for 'label' breakdown — for 'type' and 'none', doubleCounted
// is always 0. Computed against the same row set the groups were built from.
/** @param {readonly NormalizedIssue[]} rows @returns {{total: number, doubleCounted: number}} */
function getBreakdownStats(rows) {
  if (state.breakdownBy !== 'label' || !rows || rows.length === 0) {
    return { total: rows ? rows.length : 0, doubleCounted: 0 };
  }
  let doubleCounted = 0;
  rows.forEach(r => {
    if (r.labels && r.labels.length > 1) doubleCounted++;
  });
  return { total: rows.length, doubleCounted };
}

// Raw choices remain available even when the filtered cohort is empty.
function updateBreakdownLegend() {
  const el = /** @type {HTMLElement} */ (document.getElementById('breakdownLegend'));
  const col = state.breakdownBy === 'type' ? 'type' : 'labels';
  const fcol = /** @type {FilterColumn} */ (state.filterableCols.find(f => f.key === col));  // absent => the legend is hidden and we return below
  if (el.dataset.dimension !== state.breakdownBy) closeBreakdownMenu();
  el.hidden = state.breakdownBy === 'none' || !fcol;
  if (el.hidden) return;
  const panel = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuPanel'));
  const options = /** @type {HTMLElement} */ (panel.querySelector('.bd-menu-options'));
  const values = Array.from(options.querySelectorAll('input')).map(input => input.value);
  const rebuild = el.dataset.dimension !== state.breakdownBy || values.length !== fcol.values.length || values.some((v, i) => v !== fcol.values[i]);
  const focusedValue = options.contains(document.activeElement) ? /** @type {HTMLInputElement} */ (document.activeElement).value : null;
  const body = /** @type {HTMLElement} */ (panel.querySelector('.bd-menu-body'));
  const scrollTop = body.scrollTop;
  if (rebuild) {
    options.replaceChildren();
    fcol.values.forEach((value, i) => {
      const row = document.createElement('label');
      row.className = 'bd-menu-row';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.id = `bd-choice-${i}`;
      input.value = value;
      const swatch = document.createElement('span');
      swatch.className = 'bd-legend-swatch';
      swatch.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'bd-menu-name';
      name.textContent = col === 'labels' && value === '(none)' ? '(no label)' : value;
      const note = document.createElement('span');
      note.className = 'bd-menu-note';
      row.append(input, swatch, name, note);
      options.append(row);
    });
  }
  el.dataset.dimension = state.breakdownBy;
  const selected = state.filters[col];
  const n = fcol.values.filter(value => selected.has(value)).length;
  const title = col === 'type' ? 'Types' : 'Labels';
  /** @type {HTMLElement} */ (document.getElementById('breakdownMenuCaption')).textContent = `${title} · ${n === fcol.values.length ? 'All' : `${n} of ${fcol.values.length}`}`;
  panel.setAttribute('aria-label', `${title} filters`);
  const source = state.filtered;
  const groups = getBreakdownGroups(source);
  const colors = buildBreakdownColorMap();
  const named = new Set(groups.filter(g => !g.isOther).map(g => g.key));
  options.querySelectorAll('.bd-menu-row').forEach(row => {
    const input = /** @type {HTMLInputElement} */ (row.querySelector('input'));
    const key = col === 'labels' && input.value === '(none)' ? '(no label)' : input.value;
    input.checked = selected.has(input.value);
    const present = colors.has(key);
    const other = present && !named.has(key);
    const swatch = /** @type {HTMLElement} */ (row.querySelector('.bd-legend-swatch'));
    swatch.classList.toggle('is-absent', !present);
    swatch.style.background = present ? (other ? BREAKDOWN_OTHER : /** @type {BreakdownEntry} */ (colors.get(key))).color : '';
    /** @type {HTMLElement} */ (row.querySelector('.bd-menu-note')).textContent = !present ? 'Not in current view' : other ? 'In Other' : '';
  });
  const other = groups.find(g => g.isOther);
  const otherKey = /** @type {HTMLElement} */ (panel.querySelector('.bd-menu-other'));
  otherKey.hidden = !other;
  /** @type {HTMLElement} */ (otherKey.querySelector('.bd-legend-swatch')).style.background = BREAKDOWN_OTHER.color;
  /** @type {HTMLElement} */ (otherKey.querySelector('.bd-menu-name')).textContent = other ? other.label : '';
  /** @type {HTMLElement} */ (panel.querySelector('.bd-menu-explanation')).textContent = source.length
    ? 'Colors show the current view; see chart legends for per-chart groups and counts.'
    : 'No items match the current filters. Select a choice or reset filters.';
  const stats = getBreakdownStats(source);
  const chip = /** @type {HTMLElement} */ (panel.querySelector('.bd-legend-chip'));
  chip.hidden = !stats.doubleCounted;
  chip.textContent = `${plural(stats.doubleCounted, 'item')} in multiple groups`;
  chip.dataset.iconTip = 'Items with more than one label are counted in each of their label groups. Group totals therefore sum to more than the underlying item count.';
  if (state.breakdownMenuOpen) positionBreakdownMenu();
  if (rebuild) {
    if (focusedValue !== null) {
      const replacement = Array.from(options.querySelectorAll('input')).find(input => input.value === focusedValue);
      (replacement || /** @type {HTMLElement} */ (document.getElementById('breakdownMenuBtn'))).focus({ preventScroll: true });
    }
    body.scrollTop = scrollTop;
  }
}

function positionBreakdownMenu() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuPanel'));
  if (phoneContentPriorityMedia.matches) {
    /** @type {('width'|'left'|'top'|'maxHeight')[]} */ (['width', 'left', 'top', 'maxHeight']).forEach(property => { panel.style[property] = ''; });
    return;
  }
  const wrapper = /** @type {HTMLElement} */ (document.getElementById('breakdownLegend'));
  const t = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuBtn')).getBoundingClientRect();
  const w = wrapper.getBoundingClientRect();
  const style = getComputedStyle(wrapper);
  const gutter = parseFloat(style.getPropertyValue('--space-4'));
  const gap = parseFloat(style.getPropertyValue('--space-1-5'));
  const width = Math.min(320, window.innerWidth - 2 * gutter);
  const x = Math.max(gutter, Math.min(t.right - width, window.innerWidth - gutter - width));
  panel.style.width = `${width}px`;
  panel.style.left = `${x - w.left}px`;
  panel.style.top = `${t.bottom + gap - w.top}px`;
  panel.style.maxHeight = `${Math.max(0, window.innerHeight - (t.bottom + gap) - gutter)}px`;
}

function openBreakdownMenu() {
  closeHeaderPopovers();
  const panel = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuPanel'));
  state.breakdownMenuOpen = true;
  panel.classList.add('open');
  /** @type {HTMLElement} */ (document.getElementById('breakdownMenuBtn')).setAttribute('aria-expanded', 'true');
  setPopoverInert(panel, true);
  positionBreakdownMenu();
  panel.querySelector('input')?.focus();
}

function closeBreakdownMenu() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuPanel'));
  state.breakdownMenuOpen = false;
  panel.classList.remove('open');
  const trigger = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuBtn'));
  trigger.setAttribute('aria-expanded', 'false');
  setPopoverInert(panel, false, trigger);
}

function initBreakdownMenu() {
  const wrapper = /** @type {HTMLElement} */ (document.getElementById('breakdownLegend'));
  const panel = /** @type {HTMLElement} */ (document.getElementById('breakdownMenuPanel'));
  /** @type {HTMLElement} */ (document.getElementById('breakdownMenuBtn')).addEventListener('click', () => {
    if (state.breakdownMenuOpen) closeBreakdownMenu();
    else openBreakdownMenu();
  });
  panel.addEventListener('change', e => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    if (!input.matches('input[type="checkbox"]')) return;
    const selected = state.filters[state.breakdownBy === 'type' ? 'type' : 'labels'];
    if (input.checked) selected.add(input.value);
    else selected.delete(input.value);
    buildFilters();
    refresh();
  });
  panel.addEventListener('click', e => {
    const action = /** @type {HTMLElement|null} */ (/** @type {Element} */ (e.target).closest('[data-bd-action]'));
    if (!action) return;
    const col = state.breakdownBy === 'type' ? 'type' : 'labels';
    const selected = state.filters[col];
    selected.clear();
    if (action.dataset.bdAction === 'all') /** @type {FilterColumn} */ (state.filterableCols.find(f => f.key === col)).values.forEach(v => selected.add(v));
    buildFilters();
    refresh();
  });
  document.addEventListener('click', e => {
    if (state.breakdownMenuOpen && !wrapper.contains(/** @type {Node|null} */ (e.target))) closeBreakdownMenu();
  });
  document.addEventListener('focusin', e => {
    if (state.breakdownMenuOpen && !wrapper.contains(/** @type {Node|null} */ (e.target))) closeBreakdownMenu();
  });
  window.addEventListener('resize', closeBreakdownMenu, { passive: true });
}

// NOTE: no Weibull-fit overlay ("Trend line") is drawn on the lead/cycle/MC
// histograms (RESEARCH-monte-carlo.md §5.3): it is a fitted
// parametric PDF mislabelled as a trend line, mis-scaled whenever zero-valued samples
// exist, the wrong family on the MC how-many chart, and no competitor draws any fitted
// curve — bars + percentile markers are the standard. Don't reintroduce a curve overlay; if the Magennis shape
// DIAGNOSTIC is ever wanted, build it as a readout (k + interpretation), not an overlay.

// The two coach detectors compare the last `windowDays` days with the `windowDays` before,
// a required count of days (the caller passes state.trendWindowDays).
/**
 * @param {number|undefined} windowDays @param {string} caller
 * @returns {asserts windowDays is number}
 */
function requireTrendWindowDays(windowDays, caller) {
  if (!Number.isInteger(windowDays) || /** @type {number} */ (windowDays) < 1) {
    throw new TypeError(`${caller} needs options.windowDays, the comparison window in days; got ${windowDays}`);
  }
}

// ============================================================================
// FAILURE-DEMAND DETECTOR (AI Flow Coach — Layer 1; card `failureDemandSpike`)
// ============================================================================
// "Failure demand" (Seddon) proxied as bug/defect/incident INTAKE share: of all
// items created in a period, what fraction are failure-demand types. A RISING share
// trailing-vs-baseline is the signal — the coaching move is "fix the source; rework
// extends the tail". No public canon defines a failure-demand rate or band, so the
// share definition + thresholds below are disclosed HOUSE defaults (tunable; not yet
// wired into the Tweaks panel — do that with the coach-panel slice, cf. the dc*
// thresholds). It's a bug-TYPE proxy, not true root-cause failure demand. Universal: reads only row.type
// (isBug) + r.created, so it computes on every import path (snapshot/transition/live);
// the reopen-rework variant (r.flow.reopenCount, transition-only) is a deferred
// enrichment — v1 is the bug-intake share.
const FAILURE_DEMAND = {
  minPoolN: 8,      // min intake (items created) pooled per window for a verdict
  flatTolPp: 2,     // |Δ| below this many percentage points reads as flat (share is noisy)
  minCurrShare: 10, // don't fire below a non-trivial current share — a 2%→4% rise is noise
};

// Per-period INTAKE buckets carrying {num: failure-demand created, den: all created,
// n: all created} on the shared gap-filled / DST-safe / keep-recent axis (mirrors
// arrivalBuckets, but two counts per bucket). A caller that hands in `cutoffMs` gets the axis
// extended with zero-intake periods to the last full period before it, so quiet recent periods
// count. `partial` drops the trailing incomplete intake period, exactly like the
// completion-side trends (buildKpiTrendBuckets).
/**
 * @param {readonly NormalizedIssue[]} [rows]
 * @param {{period?: unknown, cutoffMs?: number}} [options]
 * @returns {{buckets: ShareTrendBucket[], partial: boolean}}
 */
function buildFailureDemandBuckets(rows = state.filtered, { period = state.throughputPeriod, cutoffMs } = {}) {
  // bucketByPeriod fills interior quiet periods with zero-intake buckets and keeps the
  // most-recent MAX_PERIOD_BUCKETS, attaching buckets.dropped (front-truncation count)
  // in the >MAX_PERIOD_BUCKETS corner — the share TREND still never surfaces it (no
  // reader iterates the non-element .dropped prop; the coach panel could surface it
  // from the buckets if it ever needs to — the asymmetry with arrivalBuckets is deliberate).
  const buckets = bucketByPeriod(rows, r => r.created, period, (date, rowsIn) => {
    const den = rowsIn.length;
    return { date, num: rowsIn.filter(isBug).length, den, n: den };
  });
  if (cutoffMs != null && buckets.length > 0) {
    for (let start = periodEndMs(buckets[buckets.length - 1].date, period); periodEndMs(new Date(start), period) <= cutoffMs;
      start = periodEndMs(new Date(start), period)) {
      buckets.push({ date: new Date(start), num: 0, den: 0, n: 0 });
    }
  }
  // Drop a trailing INCOMPLETE intake period. The coverage cutoff (throughputCoverageCutoffMs when
  // none is handed in) is completion/activity-evidence based, but it's correct for intake too: every
  // row has created <= updated, so coverage end ≥ the newest created date — a fully-elapsed final
  // intake period is kept, one running past today/cutoff is dropped.
  const partial = lastBucketIsPartial(buckets, period, cutoffMs);
  return { buckets, partial };
}

// THE failure-demand detector (Layer-1 Signal | null). Trends the intake share on the
// shared engine over daily intake buckets, comparing the last `windowDays` days with the
// `windowDays` before (statKind 'share', goodWhenDown — rising = bad). `windowDays` is
// required: without it the engine would silently compare its default bucket count. Returns
// null below the trend gate (honest "not enough history"). `fires` = the card trigger: a
// regressing (rising) trend whose CURRENT share has reached a non-trivial level. Wired
// into the Flow Coach panel (runCoachDetectors, 07b-coach.js, card 'failureDemandSpike');
// also driven directly by scripts/lib/failure-demand.test.mjs.
/** @param {readonly NormalizedIssue[]} [rows] @param {{windowDays?: number}} [options] */
function computeFailureDemand(rows = state.filtered, { windowDays } = {}) {
  requireTrendWindowDays(windowDays, 'computeFailureDemand');
  const { buckets, partial } = buildFailureDemandBuckets(rows, { period: 'day', cutoffMs: throughputCoverageCutoffMs() });
  const trend = computeKpiTrend(buckets, {
    statKind: 'share', goodWhenDown: true, deltaMode: 'pp',
    window: windowDays, minPoolN: FAILURE_DEMAND.minPoolN,
    flatTol: FAILURE_DEMAND.flatTolPp, partial,
  });
  if (!trend) return null;
  const fires = trend.sentiment === 'regressing' && trend.currStat >= FAILURE_DEMAND.minCurrShare;
  return {
    currShare: trend.currStat, priorShare: trend.priorStat, deltaPp: trend.delta,
    direction: trend.direction, sentiment: trend.sentiment,
    currN: trend.currN, priorN: trend.priorN,
    period: state.throughputPeriod, fires, trend,
  };
}

// ============================================================================
// SLE-BREACH-RISK DETECTOR (AI Flow Coach — Layer 1; card `sleBreachRisk`)
// ============================================================================
// An SLE (Service Level Expectation, Kanban Method / Vacanti) is a percentile-based
// commitment read off your OWN historical distribution: "P% of items finish within Y
// days". The shipped SLE tile computes Y from CYCLE TIME (sleDays =
// ceil(percentile(cycleTimes, sleConf))); this detector is
// on the SAME Cycle Time basis, so the tile and this
// card cannot disagree on what the number means. The shipped tile is a current
// SNAPSHOT, with no time/target dimension. This detector adds that dimension: it trends
// the ATTAINMENT RATE — the share of items completing within the target Y —
// trailing-vs-baseline. A FALLING attainment is the signal; the coaching move is "your
// promise is slipping; re-baseline or intervene".
//
// CANON: SLE-as-target is canon-faithful (Atlassian/KU/
// Vacanti all define SLE as a data-derived percentile commitment — canonically over Cycle
// Time, not an arbitrary number). House call (no public canon defines a breach TOLERANCE
// band): the target is FROZEN from a baseline window (see the invariant below) and
// `breachTolPp` is a disclosed house default. The optional opts.targetDays / opts.targetPct
// is the seam for a future user-ENTERED promise (panel slice) — when absent we derive the
// target from the data.
//
// FREEZE INVARIANT (the load-bearing correctness point): Y is frozen from the BASELINE
// (prior) window and held fixed across both windows. It must NEVER be recomputed per window —
// a rolling Y makes attainment ≈ P by construction (the Pth-percentile of a window always has
// ~P% of that window at-or-below it), so a rolling target can never register a breach. Frozen
// Y, "trailing attainment fell below the committed P" is a true signal. Migrating the input
// series from lead to cycle time does not touch this: the freeze still slices the SAME
// windowed buckets, just built from cycle values instead of lead values.
//
// Gated on Cycle Time availability, mirroring the shipped tile (single-source via
// cycleUnavailableReason, 06a-metric-results.js) — STRICT, never a silent Lead fallback: when Cycle
// isn't computable (no [CHART] Time in Status / below the ≥30% availability gate / no To-Do
// category), buildSleAttainmentBuckets returns Yfrozen: null and the detector returns null,
// same as the tile showing "SLE unavailable". No UI wiring beyond the coach panel yet
// (runCoachDetectors fires it; card metadata in 07b-coach.js). Thresholds are house
// defaults, not yet in the Tweaks panel (wire with the coach-panel slice, like the
// dc*/FAILURE_DEMAND thresholds).
const SLE_BREACH = {
  minPoolN: 8,     // min completed items pooled per window for a verdict (enforced by computeKpiTrend)
  flatTolPp: 2,    // |Δ attainment| below this many percentage points reads as flat (share is noisy)
  breachTolPp: 5,  // don't fire unless current attainment is at least this many pp BELOW the committed P
};

// Daily ATTAINMENT buckets carrying {num: completed within Yfrozen, den: completed, n:
// completed} — a thin transform over the completion-side adapter buildKpiTrendBuckets (so the
// gap-fill / partial-drop / getCompletionDate bucketing is reused verbatim, never re-implemented).
// Yfrozen is the SLE target in days, frozen from the prior/baseline window of opts.windowDays
// days (see SLE_BREACH header), or opts.targetDays when a promise is supplied. opts.windowDays is
// required. Returns {buckets, partial, Yfrozen, targetPct};
// Yfrozen is null (→ detector returns null) when there isn't a baseline window to freeze from,
// OR when Cycle Time itself isn't available (checked first, below).
/**
 * @param {readonly NormalizedIssue[]} [rows]
 * @param {{windowDays?: number, targetDays?: number, targetPct?: number}} [opts]
 * @returns {{buckets: ShareTrendBucket[], partial: boolean, Yfrozen: number|null, targetPct: number}}
 */
function buildSleAttainmentBuckets(rows = state.filtered, opts = {}) {
  requireTrendWindowDays(opts.windowDays, 'buildSleAttainmentBuckets');
  const cycleStats = getCycleTimeSeries({ rows });
  // STRICT cycle-availability gate, mirroring the shipped SLE tile (13b-headline-figures.js)
  // — same resolver, so this detector can never fire off a board the tile calls unavailable.
  if (cycleUnavailableReason(cycleStats) != null) {
    return { buckets: [], partial: false, Yfrozen: null, targetPct: opts.targetPct != null ? opts.targetPct : (state.sleConfidence || 85) };
  }
  const { series } = cycleStats;
  // 'median' buckets carry the raw per-day cycle-time arrays (values[]) bucketed by
  // getCompletionDate on the shared daily extend-to-coverage grid; partial flags the trailing
  // export-edge day. We reuse those arrays to count attainment per day.
  // Per-refresh memoisation: when called over the GLOBAL cohort during a refresh, reuse the
  // extend grid renderKPIs already built (cohort-ref-guarded) instead of rebuilding the priciest
  // grid — this is the live path (the Flow Coach panel). A subset/standalone caller misses the
  // guard and self-builds its grid. The shared grid opens at the first covered day, a self-built
  // one at its first sample, so a standalone caller can withhold a comparison the live path
  // shows; any comparison both show is the same value.
  const extendGrid = state._kpiExtendGrid;
  const sharedGrid = (extendGrid && extendGrid.ref === rows) ? extendGrid.grid : undefined;
  const { buckets, partial } = buildKpiTrendBuckets(series, { statKind: 'median', grid: sharedGrid, period: 'day' });
  const w = opts.windowDays;
  // CONTRACT — a promise is "targetPct% within targetDays days": supply the PAIR together.
  // targetPct does double duty — the percentile Y is derived AT (when no targetDays) AND the
  // committed attainment level the fires-gate compares `currStat` against. So a caller passing
  // ONLY targetDays leaves the gate falling back to the user's SLE-confidence picker
  // (state.sleConfidence). That fallback is deliberate (the picker IS the user's committed
  // confidence) but it COUPLES the breach threshold to that global control — change the picker
  // and the gate silently shifts. The future coach-panel explicit-promise slice MUST thread
  // BOTH targetDays and targetPct (don't expose a days-only input).
  const targetPct = opts.targetPct != null ? opts.targetPct : (state.sleConfidence || 85);
  // Mirror computeKpiTrend's window slicing EXACTLY (drop trailing partial, then the prior
  // window is the w days before the current w) so the frozen Y is computed over the same
  // baseline the trend will compare against. The alignment is PINNED by the fires/equal
  // goldens (priorAttainment + targetDays both assume prior == wk0-3) — drift in either
  // slicing turns a golden red, so the hand-mirror can't silently decouple.
  const b = partial ? buckets.slice(0, -1) : buckets;
  /** @type {number|null} */
  let Yfrozen = null;
  if (opts.targetDays != null) {
    Yfrozen = opts.targetDays;
  } else if (b.length >= 2 * w) {
    const prior = b.slice(b.length - 2 * w, b.length - w);
    const pooledPrior = prior.flatMap(x => x.values); // values are pre-filtered valid (>=0) by getCycleTimeSeries + buildKpiTrendBuckets
    if (pooledPrior.length) Yfrozen = Math.ceil(/** @type {number} */ (percentile(pooledPrior, targetPct)));
  }
  if (Yfrozen == null) return { buckets: [], partial, Yfrozen: null, targetPct };
  const attBuckets = buckets.map(x => {
    const den = x.values.length;
    const num = x.values.reduce((a, v) => a + (v <= Yfrozen ? 1 : 0), 0); // v === Yfrozen COUNTS (within the SLE)
    return { date: x.date, num, den, n: den };
  });
  return { buckets: attBuckets, partial, Yfrozen, targetPct };
}

// THE SLE-breach detector (Layer-1 Signal | null). Trends the attainment share on the shared
// per-period engine (statKind 'share', goodWhenDown:false — a FALLING attainment is the
// regression). Returns null below the trend gate (honest "not enough history") or when there's
// no baseline window to freeze a target from. `fires` = the card trigger: a regressing (falling)
// attainment whose CURRENT level has dropped meaningfully (breachTolPp) below the committed P.
// Now wired into the Flow Coach panel (runCoachDetectors, 07b-coach.js, card 'sleBreachRisk',
// called with only opts.windowDays so the frozen data-derived baseline is used); also driven
// directly by scripts/lib/sle-breach-risk.test.mjs.
/** @param {readonly NormalizedIssue[]} [rows] @param {{windowDays?: number, targetDays?: number, targetPct?: number}} [opts] */
function computeSleBreachRisk(rows = state.filtered, opts = {}) {
  const { buckets, partial, Yfrozen, targetPct } = buildSleAttainmentBuckets(rows, opts);
  if (Yfrozen == null) return null;
  const trend = computeKpiTrend(buckets, {
    statKind: 'share', goodWhenDown: false, deltaMode: 'pp',
    window: /** @type {number} */ (opts.windowDays), minPoolN: SLE_BREACH.minPoolN,   // buildSleAttainmentBuckets above has already required it
    flatTol: SLE_BREACH.flatTolPp, partial,
  });
  if (!trend) return null;
  const fires = trend.sentiment === 'regressing' && trend.currStat < (targetPct - SLE_BREACH.breachTolPp);
  return {
    currAttainment: trend.currStat, priorAttainment: trend.priorStat, deltaPp: trend.delta,
    targetDays: Yfrozen, targetPct,
    direction: trend.direction, sentiment: trend.sentiment,
    currN: trend.currN, priorN: trend.priorN,
    period: state.throughputPeriod, fires, trend,
  };
}

// ============================================================================
// MULTI-MODAL LEAD-TIME-DISTRIBUTION DETECTOR (AI Flow Coach — Layer 1; card `multiModalLTD`)
// ============================================================================
// A pure SHAPE read of the whole lead-time distribution (LTD) — NOT a trend like the
// two siblings above (no time/baseline windows, no computeKpiTrend). It flags two
// distinct shape pathologies the canon (Vacanti/ActionableAgile "Lead Time
// Distributions") teaches to read off the histogram, and routes EACH to its own
// coaching move:
//   • BIMODAL / multimodal (>=2 humps separated by a real valley): the chart is hiding
//     two+ populations whose natural lead times differ (classically bugs-fast vs
//     stories-slow). The pooled median/SLE then describes no real category of work.
//     MOVE: "split by work-item type / class of service" — point at the Issue-Type/Label
//     breakdown lens, which re-pools the histogram per selection (visibleBreakdownValues).
//     The detector runs over the CURRENT filtered set, so if a user already filtered to
//     one type and it STILL reads bimodal, that confirms the mixing is WITHIN the type
//     (split further by label / class of service).
//   • HEAVY-TAIL (single hump, a FEW items stretch far past the body): variability /
//     special-cause, NOT a second population — outliers to investigate, not to split out.
//     MOVE: "chase the variability" — point at the Lead/Cycle SCATTER, where the slow
//     dots are clickable for a team retro. The heavy-tail Signal carries `threshold` so
//     that card recovers the exact slow items by filtering the lead-time series
//     (value > threshold) — same items, no re-derivation.
// primary='bimodal' takes precedence (disaggregate FIRST): a clearly-separated cluster
// that also reads heavy routes to "split by type", not "hunt special-cause".
//
// CANON: (a) Atlassian/Jira documents no LTD shape diagnostic and no threshold. (b)
// Vacanti/AA read the LTD via the 50/85/95 percentile ladder and teach the two pathologies
// QUALITATIVELY (no published "how bimodal"/"how heavy" cutoff); all are explicitly
// anti-parametric — so NO distribution fit (mirrors the deliberate Weibull-overlay removal,
// RESEARCH-monte-carlo.md §5.3-5.4). (c) We MATCH the empirical, fit-free read (peak/valley
// counts on the SAME computeAdaptiveHistogram bins the user sees + raw-value percentile
// ratios) and EXCEED it by automating it into a deterministic detector that distinguishes
// the two moves — something no competitor ships. Because there is NO public band, every
// firing threshold below is a disclosed HOUSE default (the FAILURE_DEMAND/SLE_BREACH/
// CFD_ADVISORY idiom; not yet in the Tweaks panel — wire with the coach-panel slice; sweep
// against fixtures/_real before the panel freezes them).
//
// Two structural correctness points (the false-positive traps a real LTD springs):
//   1. RIGHT-SKEW GUARD IS STRUCTURAL, not a tuned constant. A healthy LTD is naturally
//      right-skewed (the common case). After width-3 smoothing, a monotone-non-increasing
//      bin sequence has exactly ONE local max and no interior antimode -> zero peak-pairs
//      -> bimodal=false regardless of any threshold. The skew can't false-fire by design.
//   2. HEAVY-TAIL NEEDS THREE gates, not two. tailRatio (P95/P50) and tailShare RISE
//      TOGETHER across the ordinary fatter-than-exponential range (Weibull k~0.8, the
//      NORMAL LTD shape) — so ratio-AND-share alone gives no discrimination and false-fires
//      healthy-but-variable boards. The independent discriminator is tail CONCENTRATION:
//      the canon's actual claim is "a FEW items dominate the tail", so genuine special-cause
//      is a small minority carrying disproportionate mass (tailCountFrac <= TAIL_CONC_MAX);
//      broad fat skew spreads the mass across many items and must NOT fire.
//
// Universal: reads ONLY lead time (getLeadTimeSeries) -> computes on every import path
// (snapshot/transition/live), same basis as the shipped Lead-Time histogram (the SLE tile
// is on a Cycle Time basis, so this detector shares the
// histogram's basis, not SLE's).
// No UI / coach wiring yet (test-only; reused by no app caller until the coach panel slice,
// cf. computeFailureDemand / computeSleBreachRisk / hasActiveTime).
const MULTIMODAL_LTD = {
  minN: 40,          // below this many completed items -> null (honest "not enough to read the shape";
                     //   sits at/above the ~30-bin histogram target so an antimode is real mass, not a gap)
  peakFrac: 0.30,    // a kept secondary peak must reach >= this fraction of the global-peak height
  valleyFrac: 0.65,  // antimode between a kept-peak pair must drop to <= this fraction of the lower flank
                     //   (< 2/3, so the width-3 smoother's floor for a 1-bin gap already rejects adjacent
                     //   spikes — no separate min-separation knob is needed)
  tailK: 3,          // tail = items beyond tailK * MEDIAN (median-relative, robust to the tail itself)
  ratioGate: 7.0,    // heavy-tail: P95/P50 must be >= this (fires only on the genuinely-heavy regime, k<=~0.7)
  shareGate: 0.55,   // heavy-tail: tail-mass share of total lead time must be >= this
  tailConcMax: 0.15, // heavy-tail: the tail items must be <= this fraction of all items ("a FEW dominate")
  minTailItems: 2,   // heavy-tail: at least this many tail items (one fluke must not fire)
};

// Width-3 moving average with clamped edges (each cell = mean of the available neighbours in
// [i-1, i+1]). Fixed kernel = deterministic + integer-stable + hand-computable; the
// deterministic degenerate of KDE without any bandwidth search.
/** @param {readonly number[]} counts @returns {number[]} */
function smoothCounts(counts) {
  const n = counts.length, out = new Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0, cnt = 0;
    for (let j = i - 1; j <= i + 1; j++) { if (j >= 0 && j < n) { sum += counts[j]; cnt++; } }
    out[i] = sum / cnt;
  }
  return out;
}

// Bimodality over the SAME computeAdaptiveHistogram bins the user sees (drop the >=visibleMax
// "Nth+" overflow slot — it would fake a right-edge peak). Smooth, find local maxima
// (left-favouring tie-break), keep peaks >= peakFrac of the global peak, then require a REAL
// antimode (<= valleyFrac of the lower flank) between ANY pair of kept peaks.
// Returns { is, modeCount, peakDays:[lower-bound days of EVERY participating peak], antimodeDepthRatio }.
/** @param {readonly number[]} values @returns {{is: boolean, modeCount: number, peakDays: number[], antimodeDepthRatio: number|null}} */
function ltdBimodalShape(values) {
  const M = MULTIMODAL_LTD;
  const { binSize, numVisibleBins, bins } = computeAdaptiveHistogram(values);
  const counts = bins.slice(0, numVisibleBins);
  const none = { is: false, modeCount: 0, peakDays: [], antimodeDepthRatio: null };
  if (counts.length === 0) return none;                    // guard: never Math.max(...[])
  const s = smoothCounts(counts);
  const globalPeak = Math.max(...s);
  if (!(globalPeak > 0)) return none;                      // all-zero visible bins (e.g. all values in overflow)
  const peaks = [];
  for (let i = 0; i < s.length; i++) {
    const left = i > 0 ? s[i - 1] : -Infinity;
    const right = i < s.length - 1 ? s[i + 1] : -Infinity;
    if (s[i] > left && s[i] >= right) peaks.push(i);       // left-favouring: a plateau yields its leftmost cell
  }
  const kept = peaks.filter(i => s[i] >= M.peakFrac * globalPeak);
  /** @type {Set<number>} */
  const participating = new Set();
  let bestDepth = Infinity;                                // deepest (clearest) valley across firing pairs
  // ALL pairs of kept peaks, not just adjacent ones: a tall-medium-tall trimodal otherwise masks
  // itself — the medium hump raises both ADJACENT valleys above valleyFrac, while the genuinely
  // separated OUTER pair (the one with the real deep valley) would never get checked.
  for (let a = 0; a < kept.length; a++) {
    for (let b = a + 1; b < kept.length; b++) {
      const i = kept[a], j = kept[b];
      let antimode = Infinity;
      for (let k = i + 1; k < j; k++) antimode = Math.min(antimode, s[k]);
      const flank = Math.min(s[i], s[j]);                  // > 0: both are kept peaks and globalPeak > 0
      if (antimode <= M.valleyFrac * flank) {
        participating.add(i); participating.add(j);
        bestDepth = Math.min(bestDepth, antimode / flank);
      }
    }
  }
  // participating.size < 2 -> no pair cleared the valley gate: ONE effective mode (even if several
  // local maxima survived the height filter, none are separated by a real antimode).
  if (participating.size < 2) return { is: false, modeCount: 1, peakDays: [], antimodeDepthRatio: null };
  const peakDays = [...participating].sort((a, b) => a - b).map(i => i * binSize);
  return { is: true, modeCount: participating.size, peakDays, antimodeDepthRatio: bestDepth };
}

// Heavy-tail over RAW values (never the histogram — the overflow bin clips exactly the tail
// we measure). Three-way AND of percentile RATIO (P95/P50), tail-mass SHARE, and tail
// CONCENTRATION (count fraction), plus a minimum tail-item floor. p50<=0 short-circuits
// (a zero median = over-half same-day items, not a tail story — and it guards the divide
// without an EPS fudge). Returns { is, tailRatio, tailShare, tailCount, tailCountFrac, threshold, k }.
/**
 * @param {readonly number[]} values @param {number} p50 @param {number} p95
 * @returns {{is: boolean, tailRatio: number|null, tailShare: number|null, tailCount: number, tailCountFrac: number, threshold: number|null, k: number}}
 */
function ltdHeavyTail(values, p50, p95) {
  const M = MULTIMODAL_LTD;
  const base = { is: false, tailRatio: null, tailShare: null, tailCount: 0, tailCountFrac: 0, threshold: null, k: M.tailK };
  if (!(p50 > 0)) return base;
  const tailRatio = p95 / p50;
  const threshold = M.tailK * p50;
  const tailItems = values.filter(v => v > threshold);
  const tailCount = tailItems.length;
  const tailCountFrac = tailCount / values.length;
  const total = values.reduce((a, v) => a + v, 0);
  const tailMass = tailItems.reduce((a, v) => a + v, 0);
  const tailShare = total > 0 ? tailMass / total : 0;
  const is = tailRatio >= M.ratioGate && tailShare >= M.shareGate
    && tailCount >= M.minTailItems && tailCountFrac <= M.tailConcMax;
  return { is, tailRatio, tailShare, tailCount, tailCountFrac, threshold, k: M.tailK };
}

// THE pure shape core (Signal | null) over a lead-time VALUE array — the hand-goldenable
// unit (validate-math drives this directly). null below minN (honest "not enough to read the
// shape") or when neither pathology fires (the siblings' null-when-ungated contract).
/** @param {readonly number[]|null|undefined} values */
function detectMultiModalShape(values) {
  if (!values || values.length < MULTIMODAL_LTD.minN) return null;
  const [p50, p85, p95] = percentiles(values, [50, 85, 95]);
  const bimodal = ltdBimodalShape(values);
  const heavyTail = ltdHeavyTail(values, p50, p95);
  if (!bimodal.is && !heavyTail.is) return null;
  return {
    fires: true,
    primary: bimodal.is ? 'bimodal' : 'heavy-tail',   // disaggregate before hunting special-cause
    bimodal, heavyTail, p50, p85, p95, n: values.length,
  };
}

// THE multi-modal-LTD detector (rows -> Signal | null). Reads only lead time via
// getLeadTimeSeries (already filtered to value != null), so it degrades to every
// import path. Now wired into the Flow Coach panel (runCoachDetectors, 07b-coach.js, card
// 'multiModalLTD'); also driven directly by scripts/lib/multi-modal-ltd.test.mjs.
/** @param {readonly NormalizedIssue[]} [rows] */
function computeMultiModalLTD(rows = state.filtered) {
  const values = getLeadTimeSeries(rows).series.map(x => x.value);
  return detectMultiModalShape(values);
}

// ============================================================================
// BLOCKER-CLUSTER DETECTOR (AI Flow Coach — Layer 1; card `agingBlockerCluster`)
// ============================================================================
// Flags currently-flagged work in progress that has been STANDING a long time and
// clusters it by cause, so the coach can name the worst pile and the first move. Fires
// only when at least one flagged WIP item has been in progress >= BLOCKER_CLUSTER.standingDays
// (a single fresh flag isn't "piling up"; a 14-day standing impediment IS the canon's
// standing list). Severity is the card's static 'alert' — a flagged AND 14-day-standing item
// satisfies both gates by construction (mirrors the blocker card's "14+ days" escalation row).
//
// CANON: (a) Jira ships the Flagged/Impediment
// marker but NO aging-blocker analytic (no standing list, no per-cause cluster, no
// cumulative-delay quantification). (b) Blocker Clustering is a published practice (Klaus
// Leopold; Troy Magennis): group blockers by cause, quantify each cause's cumulative delay,
// attack the biggest. There is NO canon day-threshold for "standing". (c) We MATCH the
// practice and EXCEED the on-screen card by ranking clusters by cumulative days-blocked when
// live changelog data exists (getBlockedTime), falling back honestly to item count (disclosed
// via rankBy), and by surfacing the single worst cluster as the move. The 14-day anchor is a
// HOUSE default matching the blocker card's own "14+ days" bucket — ours, not canon.
//
// Cohort + clock MIRROR the blocker card so the detector and the card can never disagree:
//   • cohort = flaggedWipRows(rows)        (the shared flagged-WIP predicate, 05-filtering.js)
//   • age    = (now - r.created)/86400000  (the same calendar age the card's age buckets and
//                                           oldestFlaggedDays tile use, 13b-headline-figures.js)
// Pure-over-state via the rows arg; the registry stubs it like the siblings.
const BLOCKER_CLUSTER = { standingDays: 14, sparkTop: 10 };
/** @param {NormalizedIssue} row @returns {string[]} */
function blockedCauseLabels(row) {
  const labels = Array.isArray(row.labels) ? row.labels : [];
  return isGithubRow(row) ? labels.filter(l => !githubIsBlockedLabel(l)) : labels;
}

/** @param {readonly NormalizedIssue[]} [rows] */
function computeBlockerClusters(rows = state.filtered) {
  const flagged = flaggedWipRows(rows || []);
  if (flagged.length === 0) return null;
  const now = new Date();
  /** @param {NormalizedIssue} r */
  const ageOf = r => (r.created ? (+now - +r.created) / MS_PER_DAY : null);   // null = undateable -> never "standing"
  const standing = flagged.filter(r => { const a = ageOf(r); return a != null && a >= BLOCKER_CLUSTER.standingDays; });
  if (standing.length === 0) return null;   // nothing standing past the threshold -> don't fire

  // Cluster the STANDING list (not all flagged): the card is about the 14-day standing items,
  // and the move is "work the standing list, group by cause" — so every count in the signal
  // (standingCount, cluster counts, top.count) describes the SAME cohort. Clustering all flagged
  // would let top.count exceed standingCount and read as contradictory.

  // Cumulative days-blocked per item, when the live changelog gave flag history (live path
  // only; every CSV export carries just the CURRENT flag, so getBlockedTime returns null and
  // we rank by count instead — the honest, disclosed degrade).
  /** @param {NormalizedIssue} r */
  const blockedDaysOf = r => { const b = /** @type {BlockedTime|null} */ (getBlockedTime(r)); return b ? (b.totalBlockedDays || 0) : null; };
  const blockedTimeAvailable = standing.some(r => blockedDaysOf(r) != null)
    && !standing.some(r => isDamagedBlockedRecord(getBlockedTime(r)))
    && standing.every(r => !isGithubRow(r) || getBlockedTime(r) !== null);

  // Cluster by cause: explicit label tags when any standing item carries them (many-to-many,
  // like the renderer's label section), else the current status (the column they're stuck in).
  const clusterBy = standing.some(r => blockedCauseLabels(r).length) ? 'label' : 'status';
  /** @type {Map<string, NormalizedIssue[]>} */
  const groups = new Map();
  standing.forEach(r => {
    const keys = clusterBy === 'label'
      ? (blockedCauseLabels(r).length ? blockedCauseLabels(r) : ['(unlabelled)'])
      : [r.status || '(unknown)'];
    keys.forEach(k => { if (!groups.has(k)) groups.set(k, []); /** @type {NormalizedIssue[]} */ (groups.get(k)).push(r); });
  });

  const rankBy = blockedTimeAvailable ? 'days-blocked' : 'count';
  const clusters = [...groups.entries()].map(([key, items]) => {
    /** @type {{key: string, count: number, days?: number}} */
    const cl = { key, count: items.length };
    if (blockedTimeAvailable) cl.days = items.reduce((s, r) => s + (blockedDaysOf(r) || 0), 0);
    return cl;
  }).sort((a, b) => rankBy === 'days-blocked' ? (/** @type {number} */ (b.days) - /** @type {number} */ (a.days)) : (b.count - a.count));

  return {
    fires: true,
    flaggedCount: flagged.length,
    standingCount: standing.length,
    standingDays: BLOCKER_CLUSTER.standingDays,
    // oldest over STANDING (not flagged), so every count in the signal describes the same
    // cohort the comment above promises. Value is identical today (a standing item's age is
    // >= 14d, so it always holds the max over flagged), but this keeps the invariant literal.
    oldest: Math.max(...standing.map(r => ageOf(r) || 0)),
    clusterBy, rankBy,
    top: clusters[0],
    clusters,
    blockedTimeAvailable,
  };
}

// ============================================================================
// BLOCKER CLUSTERING OVER A WINDOW (Risk tab card + coach card `blockerClusteringCost`)
// ============================================================================
// The practice as taught (Klaus Leopold; the Blocker Clustering cadence): collect EVERY
// blocked episode over a period, resolved ones included, group by cause, and read the
// RANGE of time-to-resolve per cause, because a few long blockers cost more than many short
// ones. This is the historical reading; computeBlockerClusters above stays the "what is
// blocked right now" triage reading, a different question.
//
// A blocked episode is one stretch from a Flagged add to its remove on one item
// (row.flow.blocked.intervals, reconstructed by jiraFlagsToBlockedIntervals on the live
// path only; an open episode is capped there at the item's completion or the pull time).
// An episode belongs to the window when it OVERLAPS it (bounds inclusive; a null bound is
// open) and is measured IN FULL, never clipped: clipping a 40-day block that ends inside
// the window to 5 days would fabricate a short resolve time. The renderer discloses this.
//
// Cause has three sources, many-to-many like labels: the item's Jira labels at pull
// time ('label'; Jira has no per-flag cause field), the cause tags a team typed on the
// episode inside Flowgauge ('tag', keyed by blockedEpisodeId, never written to Jira), and a
// pull-time "is blocked by" issue link on the item ('dependency', one fixed DEPENDENCY_KEY
// cluster, the blocking ticket named on the episode). An episode with none of the three
// forms the NO_CAUSE_KEY cluster. Status is never a cause (it is "where"). A key that is
// both a label and a tag is one cluster; each cluster records its `sources`.
// Openness is read from the interval's own `open` mark (set by the reconstruction on the
// interval it capped at the pull or completion), never off the clock. A snapshot saved
// before that mark existed falls back to "last interval of a currently-flagged row".
//
// Links ride the blocked blob as `links: { count, dependsOn: [{ key, summary }] } | null`
// (attached by the live pull beside the intervals, so every carrier of row.flow.blocked
// persists them). null or absent means the pull returned no links field for that row;
// `links.available` is true when at least one row carried one (pull-wide: a row outside the
// window still proves the field was returned), while `links.itemsWithLinks` counts only the
// items that contributed an episode to the window, so the card's "N items carry links, none of
// the blocked-by kind" can never be said of items whose episodes are not in view, and
// `links.itemsUnavailable` counts the in-view items that returned no links field at all so a
// partly-covered pull is disclosed rather than read as complete. So "no dependencies" and
// "links unavailable" are never confused. `blockers` ranks the blocking tickets by the
// blocked days of the episodes that waited on them, whole episodes, an episode waiting on
// two tickets counting in full under each (the labels rule).
//
// PURE over its arguments; the card and the coach detector both read this one function so
// they cannot disagree. rows: any rows; win: { from: Date|null, to: Date|null };
// causeTags: { [episodeId]: string[] } (state.causeTags at the call sites).
/**
 * @typedef {{row: NormalizedIssue, id: string, start: number, end: number, days: number, open: boolean,
 *   beganBeforeWindow: boolean, tags: string[], dependsOn: {key: string, summary: string}[]}} BlockedEpisode
 * @typedef {{key: string, count: number, totalDays: number, shortest: number, median: number, longest: number,
 *   sources: string[], episodes: BlockedEpisode[]}} BlockerEpisodeCluster
 * @typedef {{key: string, summary: string, count: number, itemCount: number, totalDays: number, episodes: BlockedEpisode[]}} BlockerTicketCluster
 * @typedef {{available: boolean, window: ForecastDateWindow, episodeCount: number, itemCount: number, openCount: number,
 *   beganBeforeCount: number, episodeDaysTotal: number, malformed: number, clusters: BlockerEpisodeCluster[],
 *   links: {available: boolean, itemsWithLinks: number, itemsUnavailable: number}, malformedLinks: number,
 *   blockers: BlockerTicketCluster[]}} BlockerClusterScan
 * @typedef {BlockerClusterScan & {available: true}} BlockerClusteringAvailable
 * @typedef {{available: false, reason: 'github-label-history'|'no-window'|'no-rows'|'no-flag-history'}|BlockerClusteringAvailable} BlockerClusteringResult
 */
const NO_CAUSE_KEY = '(no cause recorded)';
const DEPENDENCY_KEY = '(dependency)';
const BLOCKER_COST = { materialDays: 14 };   // house line for the coach card, not canon: the same 14-day anchor the triage card uses
// The one identity of a blocked episode: item key plus the flag's start (a Jira changelog
// timestamp, or the created date for a create-already-flagged synthesis), both Jira-owned
// and stable across re-pulls. The cause-tag store keys on it; the drill-in reads `e.id`.
/** @param {string} key @param {number} startMs */
const blockedEpisodeId = (key, startMs) => `${key}@${startMs}`;
// The one validity rule for a persisted interval, shared by the clustering and the window
// anchor so a corrupt entry the clustering skips can never move the window either.
/** @param {BlockedInterval|null|undefined} iv */
const isBlockedInterval = iv => !!iv && Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start;
/**
 * @param {readonly NormalizedIssue[]|null|undefined} rows
 * @param {ForecastDateWindow} win
 * @param {Record<string, string[]>} [causeTags]
 * @returns {BlockerClusterScan}
 */
function clusterBlockedEpisodes(rows, win, causeTags = {}) {
  const fromMs = win.from ? new Date(win.from).getTime() : null;
  const toMs = win.to ? new Date(win.to).getTime() : null;
  let available = false;
  let malformed = 0;
  let linksAvailable = false;
  /** @type {Set<NormalizedIssue>} */
  const itemsWithLinks = new Set();
  /** @type {Set<NormalizedIssue>} */
  const itemsUnavailable = new Set();   // in-window items whose pull returned no links field: their dependencies are unknown
  let malformedLinks = 0;
  const tags = causeTags && typeof causeTags === 'object' ? causeTags : {};
  /** @type {BlockedEpisode[]} */
  const episodes = [];
  (rows || []).forEach(r => {
    const b = /** @type {JiraBlockedTime|null} */ (getBlockedTime(r));
    if (!b) return;
    available = true;
    // The links blob is persisted too, so it is untrusted on the same terms as the intervals:
    // a present object must carry a finite count and an array; entries without a key are dropped.
    /** @type {{key: string, summary: string}[]} */
    let dependsOn = [];
    let hasLinks = false;   // a validated links record with count > 0 (counted per in-window item below)
    if (b.links != null) {
      if (typeof b.links !== 'object' || !Number.isFinite(b.links.count) || !Array.isArray(b.links.dependsOn)) {
        malformedLinks++;
      } else {
        linksAvailable = true;
        hasLinks = b.links.count > 0;
        // Deduplicated by key here as well as in the adapter: a persisted blob is untrusted, and a
        // repeated key would count the episode twice under one ticket in the ranking.
        const seenKeys = new Set();
        b.links.dependsOn.forEach(l => {
          if (!l || typeof l.key !== 'string' || !l.key.trim() || seenKeys.has(l.key)) return;
          seenKeys.add(l.key);
          dependsOn.push({ key: l.key, summary: typeof l.summary === 'string' ? l.summary : '' });
        });
      }
    }
    // row.flow.blocked is persisted and restored from snapshots, so treat its intervals as
    // untrusted input: skip anything that is not a finite, positive span and count the skip.
    if (!Array.isArray(b.intervals)) { malformed++; return; }
    b.intervals.forEach((iv, i) => {
      if (!isBlockedInterval(iv)) { malformed++; return; }
      const { start, end } = iv;
      if (fromMs != null && end < fromMs) return;
      if (toMs != null && start > toMs) return;
      const id = blockedEpisodeId(r.key, start);
      if (hasLinks) itemsWithLinks.add(r);
      if (b.links == null) itemsUnavailable.add(r);
      episodes.push({
        row: r, id, start, end,
        days: (end - start) / MS_PER_DAY,
        open: iv.open != null ? !!iv.open : (!!b.currentlyFlagged && i === b.intervals.length - 1),
        beganBeforeWindow: fromMs != null && start < fromMs,
        tags: Array.isArray(tags[id]) ? tags[id] : [],
        dependsOn,
      });
    });
  });

  // key -> { episodes, sources }; an episode is pushed once per distinct key however many
  // sources name it, so a label that is also a tag counts its episode once.
  /** @type {Map<string, {eps: BlockedEpisode[], sources: Set<string>, seen: Set<BlockedEpisode>}>} */
  const groups = new Map();
  /** @param {string} key @param {BlockedEpisode} e @param {string} source */
  const add = (key, e, source) => {
    if (!groups.has(key)) groups.set(key, { eps: [], sources: new Set(), seen: new Set() });
    const g = /** @type {{eps: BlockedEpisode[], sources: Set<string>, seen: Set<BlockedEpisode>}} */ (groups.get(key));
    g.sources.add(source);
    if (!g.seen.has(e)) { g.seen.add(e); g.eps.push(e); }
  };
  episodes.forEach(e => {
    const labels = blockedCauseLabels(e.row);
    labels.forEach(k => add(k, e, 'label'));
    e.tags.forEach(k => add(k, e, 'tag'));
    if (e.dependsOn.length) add(DEPENDENCY_KEY, e, 'dependency');
    if (!labels.length && !e.tags.length && !e.dependsOn.length) add(NO_CAUSE_KEY, e, 'none');
  });
  const clusters = [...groups.entries()].map(([key, g]) => {
    const lengths = g.eps.map(e => e.days);
    return {
      key,
      count: g.eps.length,
      totalDays: lengths.reduce((s, v) => s + v, 0),
      shortest: Math.min(...lengths),
      median: percentile(lengths, 50),
      longest: Math.max(...lengths),
      sources: [...g.sources].filter(s => s !== 'none').sort(),
      episodes: g.eps,
    };
  }).sort((a, b) => (b.totalDays - a.totalDays) || (b.count - a.count) || a.key.localeCompare(b.key));

  /** @type {Map<string, {key: string, summary: string, episodes: BlockedEpisode[]}>} */
  const byTicket = new Map();
  episodes.forEach(e => e.dependsOn.forEach(l => {
    if (!byTicket.has(l.key)) byTicket.set(l.key, { key: l.key, summary: l.summary, episodes: [] });
    /** @type {{episodes: BlockedEpisode[]}} */ (byTicket.get(l.key)).episodes.push(e);
  }));
  const blockers = [...byTicket.values()].map(b => ({
    key: b.key,
    summary: b.summary,
    count: b.episodes.length,
    itemCount: new Set(b.episodes.map(e => e.row)).size,
    totalDays: b.episodes.reduce((s, e) => s + e.days, 0),
    episodes: b.episodes,
  })).sort((a, b) => (b.totalDays - a.totalDays) || (b.count - a.count) || a.key.localeCompare(b.key));

  return {
    available,
    window: { from: win.from || null, to: win.to || null },
    episodeCount: episodes.length,
    itemCount: new Set(episodes.map(e => e.row)).size,
    openCount: episodes.filter(e => e.open).length,
    beganBeforeCount: episodes.filter(e => e.beganBeforeWindow).length,
    episodeDaysTotal: episodes.reduce((s, e) => s + e.days, 0),
    malformed,
    clusters,
    links: { available: linksAvailable, itemsWithLinks: itemsWithLinks.size, itemsUnavailable: itemsUnavailable.size },
    malformedLinks,
    blockers,
  };
}

// The latest blocked-episode timestamp across rows (ms), or null when none carries one.
/** @param {readonly NormalizedIssue[]|null|undefined} rows @returns {number|null} */
function latestBlockedEventMs(rows) {
  /** @type {number|null} */
  let max = null;
  (rows || []).forEach(r => {
    const b = /** @type {BlockedTime|null} */ (getBlockedTime(r));
    if (!b || !Array.isArray(b.intervals)) return;
    b.intervals.forEach(iv => {
      if (isBlockedInterval(iv) && (max == null || iv.end > max)) max = iv.end;
    });
  });
  return max;
}

// The card's own window: an explicit per-chart override (the bound-less 'all' included),
// else the shared "Last 30 days" preset anchored on the dataset's latest ACTIVITY, else null
// when nothing can anchor it (an empty or undateable dataset). The anchor is the later of
// the dataset's latest flow event (the anchor every other preset uses) and the latest
// blocked-episode timestamp: a flag added after the last created or completed date is real
// blocker activity, and a window ending at the flow event would silently drop it.
/** @param {readonly NormalizedIssue[]} [rows] @returns {(ForecastDateWindow & {preset?: string|null})|null} */
function blockerClusteringWindow(rows = state.filteredNoDate) {
  const override = chartWindow('blockerClustering');
  if (override) return override;
  const flowMax = datasetMaxEventDate();
  const blockedMax = latestBlockedEventMs(rows);
  const anchor = blockedMax != null && (!flowMax || blockedMax > flowMax.getTime()) ? new Date(blockedMax) : flowMax;
  if (!anchor) return null;
  return /** @type {{range: (max: Date) => ForecastDateWindow|null}} */ (CHART_DATE_PRESETS.find(p => p.key === '30d')).range(anchor);
}

// The card's data. Unavailable with a named reason rather than a silent all-time or empty
// clustering: 'no-window' when nothing anchors a window, 'no-rows' when the global filters
// leave nothing to cluster (the Exclude sub-tasks toggle included; saying "no flag
// history" there would blame the data for a filter), 'no-flag-history' on every CSV path
// (a CSV carries only the current flag, so getBlockedTime is null for every row).
/**
 * @param {readonly NormalizedIssue[]} [rows] @param {ForecastDateWindow|null} [win] @param {Record<string, string[]>} [causeTags]
 * @returns {BlockerClusteringResult}
 */
function computeBlockerClustering(rows = state.filteredNoDate, win = blockerClusteringWindow(rows), causeTags = state.causeTags) {
  if (!win) return { available: false, reason: 'no-window' };
  if (!rows || rows.length === 0) return { available: false, reason: 'no-rows' };
  if (rows.some(r => isGithubRow(r) && getBlockedTime(r) === null)) return { available: false, reason: 'github-label-history' };
  const out = clusterBlockedEpisodes(rows, win, causeTags);
  if (!out.available) return { available: false, reason: 'no-flag-history' };
  return /** @type {BlockerClusteringAvailable} */ (out);
}

// Coach detector (card `blockerClusteringCost`): fires when the costliest cause reached
// BLOCKER_COST.materialDays of blocked time over the card's window. Null when the clustering
// is unavailable, when no episode touched the window (a clean live board must not throw:
// runCoachDetectors runs uncaught on every refresh), or below the line.
/** @param {readonly NormalizedIssue[]} [rows] @param {ForecastDateWindow|null} [win] @param {Record<string, string[]>} [causeTags] */
function computeBlockerClusteringCost(rows = state.filteredNoDate, win = blockerClusteringWindow(rows), causeTags = state.causeTags) {
  const c = computeBlockerClustering(rows, win, causeTags);
  if (!c.available || c.clusters.length === 0 || c.clusters[0].totalDays < BLOCKER_COST.materialDays) return null;
  return { fires: true, ...c, top: c.clusters[0] };
}

// ============================================================================
// LOW-FLOW-EFFICIENCY DETECTOR (AI Flow Coach, Layer 1; card `lowFlowEfficiency`)
// ============================================================================
// Flags when too little of the cycle time is active work rather than waiting: Flow
// Efficiency below FLOW_EFF.watch (15%). Level-bearing: Act below FLOW_EFF.act (10%),
// else Watch (10 to <15%). At or above 15% it does not fire; FLOW_EFF.healthy (40%) is
// the prose anchor for "good", not a firing boundary.
//
// CANON: (a) Atlassian/Jira ships no
// flow-efficiency metric or alert. (b) Flow Efficiency = Active ÷ Cycle is canonical
// (Vacanti/ActionableAgile; David J. Anderson's "Kanban"). Anderson's public floor puts
// ~15% as common-but-low and ~40% as healthy. The ASOS study (n=63, avg ~35%, argues "low"
// is below 20%) is documented counter-evidence, so 15% is a DEFENSIBLE anchor, not a proven
// boundary. (c) We MATCH the canon ratio and EXCEED the bare FE tile by grading it into a
// fired signal with the canonical first move (attack the wait states / queues).
//
// Single-source guarantee: reads the SAME flowEfficiencyAggregate() the FE tile reads (no
// rows arg, unlike the sibling detectors, since matching the tile's global completed cohort +
// unfiltered cycle series is the whole point, so a card and the tile can never disagree).
const FLOW_EFF = { act: 10, watch: 15, healthy: 40 };
function computeFlowEfficiency() {
  const agg = flowEfficiencyAggregate();
  if (!agg.computable) return null;            // cycle unavailable or n < 3 → no honest FE
  if (agg.pct >= FLOW_EFF.watch) return null;  // 15%+ → not flagged (healthy/acceptable)
  return {
    fires: true,
    pct: agg.pct,
    n: agg.n,
    level: agg.pct < FLOW_EFF.act ? 'act' : 'watch',
    healthy: FLOW_EFF.healthy,
  };
}
