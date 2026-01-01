// ============================================================================
// EXPORT (CSV of computed fields)
// ============================================================================
// The honest BI substitute: a raw Jira CSV export has no lead/cycle time,
// completion date, or resolved status category — those are Flowgauge's own
// computed columns. This exports the CURRENTLY FILTERED items (state.filtered)
// enriched with them, via the already-bundled PapaParse (Papa.unparse) — zero
// new runtime dependency. Available on BOTH web and desktop (unlike Snapshots,
// which is a paid-desktop persistence feature) — export has no persistence, so
// there's nothing to gate.
//
// CSP note: the page's CSP has no `blob:` allowance (img-src 'self' data: only,
// default-src 'none'), so a download MUST go via a data: URL — never
// URL.createObjectURL/blob:. A data: URL with a download attribute triggers a
// download and is CSP-clean. triggerDownload is the shared anchor-trigger for
// any already-built data: URL (the CSV text below, and — Slice B — a chart's
// own toBase64Image() PNG data: URL).
/** @param {string} filename @param {string} href */
function triggerDownload(filename, href) {
  const a = document.createElement('a');
  a.href = href; a.download = filename;
  document.body.appendChild(a);
  // The anchor lives outside .export-panel, so its synthetic click event
  // bubbles to the document-level "click outside closes the popover"
  // listener (initExportSystem) — stop it there so a popover-triggered
  // download (e.g. a chart-chip click) doesn't close the
  // panel out from under the user mid-download.
  a.addEventListener('click', e => e.stopPropagation());
  a.click(); a.remove();
}
/** @param {string} filename @param {string} mime @param {string} text */
function downloadTextFile(filename, mime, text) {
  triggerDownload(filename, `data:${mime};charset=utf-8,` + encodeURIComponent(text));
}

const EXPORT_HEADERS = [
  'Key', 'Type', 'Summary', 'Status', 'Status Category', 'Assignee', 'Labels',
  'Created', 'Completed', 'Lead Time (days)', 'Cycle Time (days)'
];

/** @param {number} v */
function round1(v) { return Math.round(v * 10) / 10; }

// CSV formula-injection guard: a cell whose text begins with = + - @ (or a
// leading tab/CR) is executed as a formula by Excel/Sheets, so a Jira ticket
// titled `=HYPERLINK(...)` or `=cmd|'/c calc'!A1` would run on open. PapaParse
// quotes for delimiters but does NOT neutralise this, so we prefix a single
// quote (the OWASP mitigation — Excel/Sheets render it as literal text). Only
// user-derived string cells (summary/assignee/labels/key/…) need it; our own
// ISO dates and numbers can't start with a trigger char.
/** @param {unknown} v */
function csvSafe(v) {
  return typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

function buildMetricsCsv(rows = state.filtered) {
  // Cycle Time is read from the series, which holds the no-To-Do gate the
  // per-item calculation lacks: without it this column would export Lead Time.
  const cycleTimeByRow = new Map(getCycleTimeSeries({ rows }).series.map(s => [s.row, s.value]));
  return Papa.unparse({
    fields: EXPORT_HEADERS,
    data: rows.map(r => {
      // Completed / Lead Time / Cycle Time are completion metrics — they exist
      // ONLY for a delivered item. getCompletionDate + r.leadTime are non-null
      // for an in-flight row that carries a statusCategoryChanged (that SCC is
      // entry-into-current-category / live aging, NOT a completion), so a
      // whole-dataset caller MUST gate on Done-category itself — else
      // a WIP row exports a bogus Completed date + Lead Time that reads in Excel
      // as a delivered item. isCompleted is the same cohort predicate the metrics
      // use (getCompleted); a non-completed row leaves these three columns blank.
      const done = isCompleted(r);
      const completed = done ? getCompletionDate(r) : null;
      const cycleTime = cycleTimeByRow.get(r);
      return [
        csvSafe(r.key),
        csvSafe(r.type),
        csvSafe(r.summary),
        csvSafe(r.status),
        csvSafe(effectiveStatusCategory(r)),
        csvSafe(r.assignee),
        csvSafe((r.labels || []).join(', ')),
        r.created ? r.created.toISOString() : '',
        completed ? completed.toISOString() : '',
        done && r.leadTime != null ? round1(r.leadTime) : '',
        cycleTime != null ? round1(cycleTime) : ''
      ];
    })
  });
}

function exportMetricsCsv() {
  if (!state.filtered.length) return;
  // ﻿ = UTF-8 BOM. Windows Excel decodes a BOM-less CSV with the ANSI
  // codepage, garbling non-ASCII (accented names in real Jira exports); the
  // BOM is its UTF-8 signal. Sheets/LibreOffice ignore it. Prepended at the
  // download seam, NOT in buildMetricsCsv — the CSV text itself stays clean.
  downloadTextFile('flowgauge-metrics.csv', 'text/csv', '﻿' + buildMetricsCsv());
}

// ============================================================================
// EXPORT (per-chart PNG)
// ============================================================================
// state.charts is the ONE registry of live Chart.js instances (17c-chart-lifecycle.js)
// — only charts that have actually built appear there, so listing its keys is
// exactly "what's on screen". The on-screen label is read from the chart's own
// card, not hardcoded, so it can never drift from what the user is looking at.

// The visibility/eligibility gate for a chart's export: null for a chart with
// no card, whose card isn't currently visible (offsetParent === null — an
// off-tab card), or that opts out via data-export-exclude (the Forecast
// card's two INPUT canvases — mcThroughputStrip/throughputHist). A non-null
// return is just "this chart may be exported" — its display NAME/kind now
// come from EXPORT_CHART_REGISTRY (exportChartPresentation), not from this
// card-title text; the title is still read here as the FALLBACK name source
// for an unregistered chart (see exportChartPresentation).
/** @param {string} name */
function chartExportLabel(name) {
  const chart = state.charts[name];
  if (!chart || !chart.canvas) return null;
  if (chart.canvas.hasAttribute('data-export-exclude')) return null;
  const card = /** @type {HTMLElement|null} */ (chart.canvas.closest('.card'));
  if (!card || card.offsetParent === null) return null;
  const titleEl = card.querySelector('.card-title');
  const label = titleEl ? titleEl.textContent.trim() : null;
  return label || null;
}

// A card can hold more than one exportable chart (Lead/Cycle Time each pair a
// scatter with a distribution histogram under ONE .card-title) — used by
// chartExportKind's fallback path to tell the two apart when a chart isn't in
// EXPORT_CHART_REGISTRY.
/** @param {MountedChart|undefined} chart */
function chartQualifier(chart) {
  const aria = (chart && chart.canvas && chart.canvas.getAttribute('aria-label') || '').toLowerCase();
  if (aria.includes('scatter')) return 'scatter';
  if (aria.includes('histogram') || aria.includes('distribution')) return 'distribution';
  return null;
}

// Any two registry entries CAN legitimately share a display name (Lead time /
// Cycle time each have a Scatter + a Distribution chip — that's the curated
// design, not a collision to hide), so filenames are disambiguated by name+kind
// together (listExportableCharts), never the bare name. This guard exists only
// for the residual case: two charts that land on the identical name+kind slug
// (e.g. a future unregistered chart falling back to the same card title) — a
// duplicate gets a numeric suffix so downloads never overwrite each other.
/** @template {{filename: string}} T @param {T[]} items */
function ensureUniqueFilenames(items) {
  /** @type {Record<string, number>} */
  const seen = {};
  items.forEach(c => {
    seen[c.filename] = (seen[c.filename] || 0) + 1;
    if (seen[c.filename] > 1) c.filename = `${c.filename}-${seen[c.filename]}`;
  });
  return items;
}

function listExportableCharts() {
  const items = Object.keys(state.charts)
    .filter(name => chartExportLabel(name) != null)
    .map(name => {
      const p = exportChartPresentation(name);
      return {
        name,
        display: p.name,
        kind: p.kind,
        glyph: p.glyph,
        filename: slugify(`${p.name} ${p.kind}`),
      };
    });
  return ensureUniqueFilenames(items);
}

// ============================================================================
// EXPORT (popover chart-chip grid — Option B)
// ============================================================================
// The ONE download doorway to downloadChartPng (per-chart copy lives in each
// card's header) — no new export logic, just a click-through grid for whichever
// charts are currently on screen (docs/design/export-options.html
// Option B frame, lines 486-593).

// The chip's kind line: chartQualifier (scatter/distribution — a card holding
// two canvases under one title) wins; otherwise derived from the chart's own
// Chart.js type. A stacked/filled line (the CFD) reads as 'Area', not 'Lines'.
/** @param {MountedChart} chart */
function chartExportKind(chart) {
  const q = chartQualifier(chart);
  if (q === 'scatter') return 'Scatter';
  if (q === 'distribution') return 'Distribution';
  const type = chart.config && chart.config.type;
  if (type === 'scatter') return 'Scatter';
  if (type === 'bar') return 'Bars';
  if (type === 'line') return chart.data.datasets.some(d => d.fill) ? 'Area' : 'Lines';
  return 'Chart';
}

// One glyph per chart, straight from the design's curated set (docs/design/
// export-options.html, Option B frame lines 488-590), coloured via the
// container's `color: rgb(var(--accent-rgb))` — every mock fill/stroke hex
// becomes currentColor (the coral #e5989b becomes rgb(var(--p95-rgb)), the
// run-chart trend line's #e6edf3 becomes var(--text)) so light/dark theming
// stays automatic. Each is constant SVG with no data, so it is marked as trusted markup.
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_DOTS = trustedHtml('<svg viewBox="0 0 100 26"><circle cx="8" cy="18" r="2" fill="currentColor" opacity="0.8"/><circle cx="20" cy="10" r="2" fill="currentColor" opacity="0.6"/><circle cx="31" cy="20" r="2" fill="currentColor" opacity="0.75"/><circle cx="44" cy="14" r="2" fill="currentColor" opacity="0.9"/><circle cx="56" cy="7" r="2" fill="currentColor" opacity="0.5"/><circle cx="68" cy="17" r="2" fill="currentColor" opacity="0.7"/><circle cx="80" cy="12" r="2" fill="currentColor" opacity="0.6"/><circle cx="91" cy="19" r="2" fill="currentColor" opacity="0.8"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_BARS = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="2" y="16" width="9" height="10" rx="1" fill="currentColor" opacity="0.9"/><rect x="14" y="8" width="9" height="18" rx="1" fill="currentColor" opacity="0.75"/><rect x="26" y="2" width="9" height="24" rx="1" fill="currentColor" opacity="0.6"/><rect x="38" y="10" width="9" height="16" rx="1" fill="currentColor" opacity="0.45"/><rect x="50" y="16" width="9" height="10" rx="1" fill="currentColor" opacity="0.35"/><rect x="62" y="20" width="9" height="6" rx="1" fill="currentColor" opacity="0.28"/><rect x="74" y="22" width="9" height="4" rx="1" fill="currentColor" opacity="0.22"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_LINE = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><path d="M2 20 C 20 16, 40 8, 96 6" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.8"/><path d="M2 23 C 25 21, 50 16, 96 12" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.55"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_AREA = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><path d="M0 26 L0 20 C 25 18, 50 14, 100 4 L100 26 Z" fill="currentColor" opacity="0.35"/><path d="M0 26 L0 23 C 30 22, 60 19, 100 13 L100 26 Z" fill="currentColor" opacity="0.6"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_CYCLE_SCATTER = trustedHtml('<svg viewBox="0 0 100 26"><circle cx="10" cy="20" r="2" fill="currentColor"/><circle cx="22" cy="14" r="2" fill="currentColor" opacity="0.7"/><circle cx="30" cy="21" r="2" fill="currentColor" opacity="0.8"/><circle cx="42" cy="9" r="2" fill="currentColor" opacity="0.6"/><circle cx="53" cy="17" r="2" fill="currentColor" opacity="0.9"/><circle cx="63" cy="6" r="2" fill="currentColor" opacity="0.5"/><circle cx="74" cy="13" r="2" fill="currentColor" opacity="0.75"/><circle cx="87" cy="10" r="2" fill="currentColor" opacity="0.65"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_CYCLE_DIST = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="2" y="12" width="9" height="14" rx="1" fill="currentColor" opacity="0.9"/><rect x="14" y="4" width="9" height="22" rx="1" fill="currentColor" opacity="0.7"/><rect x="26" y="9" width="9" height="17" rx="1" fill="currentColor" opacity="0.55"/><rect x="38" y="15" width="9" height="11" rx="1" fill="currentColor" opacity="0.4"/><rect x="50" y="19" width="9" height="7" rx="1" fill="currentColor" opacity="0.3"/><rect x="62" y="22" width="9" height="4" rx="1" fill="currentColor" opacity="0.24"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_RUN_CHART = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="3" y="12" width="8" height="14" rx="1" fill="currentColor" opacity="0.5"/><rect x="15" y="16" width="8" height="10" rx="1" fill="currentColor" opacity="0.5"/><rect x="27" y="8" width="8" height="18" rx="1" fill="currentColor" opacity="0.5"/><rect x="39" y="14" width="8" height="12" rx="1" fill="currentColor" opacity="0.5"/><rect x="51" y="6" width="8" height="20" rx="1" fill="currentColor" opacity="0.5"/><rect x="63" y="11" width="8" height="15" rx="1" fill="currentColor" opacity="0.5"/><rect x="75" y="9" width="8" height="17" rx="1" fill="currentColor" opacity="0.5"/><path d="M4 17 C 25 15, 55 12, 96 10" fill="none" stroke="var(--text)" stroke-width="1.5" opacity="0.7"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_DOT_PLOT = trustedHtml('<svg viewBox="0 0 100 26"><circle cx="12" cy="21" r="2.2" fill="currentColor" opacity="0.7"/><circle cx="12" cy="14" r="2.2" fill="currentColor" opacity="0.5"/><circle cx="34" cy="19" r="2.2" fill="currentColor" opacity="0.8"/><circle cx="34" cy="12" r="2.2" fill="currentColor" opacity="0.6"/><circle cx="34" cy="5" r="2.2" fill="rgb(var(--p95-rgb))" opacity="0.85"/><circle cx="56" cy="20" r="2.2" fill="currentColor" opacity="0.7"/><circle cx="78" cy="17" r="2.2" fill="currentColor" opacity="0.65"/><circle cx="78" cy="9" r="2.2" fill="currentColor" opacity="0.5"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_ABANDONED = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="4" y="20" width="9" height="6" rx="1" fill="currentColor" opacity="0.4"/><rect x="20" y="23" width="9" height="3" rx="1" fill="currentColor" opacity="0.35"/><rect x="36" y="14" width="9" height="12" rx="1" fill="currentColor" opacity="0.55"/><rect x="52" y="21" width="9" height="5" rx="1" fill="currentColor" opacity="0.4"/><rect x="68" y="18" width="9" height="8" rx="1" fill="currentColor" opacity="0.45"/><rect x="84" y="24" width="9" height="2" rx="1" fill="currentColor" opacity="0.3"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_MC_HOWMANY = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="6" y="22" width="7" height="4" rx="1" fill="currentColor" opacity="0.3"/><rect x="17" y="16" width="7" height="10" rx="1" fill="currentColor" opacity="0.45"/><rect x="28" y="8" width="7" height="18" rx="1" fill="currentColor" opacity="0.65"/><rect x="39" y="3" width="7" height="23" rx="1" fill="currentColor" opacity="0.85"/><rect x="50" y="6" width="7" height="20" rx="1" fill="currentColor" opacity="0.7"/><rect x="61" y="13" width="7" height="13" rx="1" fill="currentColor" opacity="0.5"/><rect x="72" y="19" width="7" height="7" rx="1" fill="currentColor" opacity="0.38"/><rect x="83" y="23" width="7" height="3" rx="1" fill="currentColor" opacity="0.28"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_MC_WHEN = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="6" y="18" width="7" height="8" rx="1" fill="currentColor" opacity="0.4"/><rect x="17" y="9" width="7" height="17" rx="1" fill="currentColor" opacity="0.7"/><rect x="28" y="4" width="7" height="22" rx="1" fill="currentColor" opacity="0.85"/><rect x="39" y="9" width="7" height="17" rx="1" fill="currentColor" opacity="0.65"/><rect x="50" y="15" width="7" height="11" rx="1" fill="currentColor" opacity="0.5"/><rect x="61" y="20" width="7" height="6" rx="1" fill="currentColor" opacity="0.38"/><rect x="72" y="23" width="7" height="3" rx="1" fill="currentColor" opacity="0.28"/><line x1="46" y1="1" x2="46" y2="26" stroke="rgb(var(--p95-rgb))" stroke-width="1.5" stroke-dasharray="3 2" opacity="0.8"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_HBARS = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><rect x="2" y="3" width="58" height="5" rx="1.5" fill="currentColor" opacity="0.75"/><rect x="2" y="11" width="38" height="5" rx="1.5" fill="currentColor" opacity="0.55"/><rect x="2" y="19" width="22" height="5" rx="1.5" fill="currentColor" opacity="0.4"/></svg>');
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_TWO_LINES = trustedHtml('<svg viewBox="0 0 100 26" preserveAspectRatio="none"><path d="M2 20 C 20 16, 40 8, 96 6" fill="none" stroke="rgb(var(--p95-rgb))" stroke-width="1.6" opacity="0.8"/><path d="M2 23 C 25 21, 50 16, 96 12" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.9"/></svg>');
// The KPI chip's own glyph (not a chart kind, so it never goes through the
// registry/fallback below) — a 2x2 grid of rounded tiles standing in for the
// KPI-row layout it exports.
// eslint-disable-next-line no-restricted-syntax -- constant SVG with no data
const EXPORT_GLYPH_TILES = trustedHtml('<svg viewBox="0 0 100 26"><rect x="2" y="2" width="44" height="10" rx="2" fill="currentColor" opacity="0.85"/><rect x="54" y="2" width="44" height="10" rx="2" fill="currentColor" opacity="0.55"/><rect x="2" y="16" width="44" height="10" rx="2" fill="currentColor" opacity="0.65"/><rect x="54" y="16" width="44" height="10" rx="2" fill="currentColor" opacity="0.4"/></svg>');

// The curated per-chart name + kind + glyph (Option B spec), keyed by the
// chart's registry name (the key in state.charts — 17c-chart-lifecycle.js). This
// is deliberately NOT derived from the card title or Chart.js config type: a
// generic derivation can't tell a Lead-time scatter from a Cycle-time scatter,
// or label the Forecast outputs as anything but the raw shared card title.
/** @type {Record<string, {name: string, kind: string, glyph: SafeHtml}|undefined>} */
const EXPORT_CHART_REGISTRY = {
  leadScatter:    { name: 'Lead time',              kind: 'Scatter',      glyph: EXPORT_GLYPH_DOTS },
  leadHist:       { name: 'Lead time',              kind: 'Distribution', glyph: EXPORT_GLYPH_BARS },
  cycleScatter:   { name: 'Cycle time',             kind: 'Scatter',      glyph: EXPORT_GLYPH_CYCLE_SCATTER },
  cycleHist:      { name: 'Cycle time',             kind: 'Distribution', glyph: EXPORT_GLYPH_CYCLE_DIST },
  throughput:     { name: 'Throughput',             kind: 'Run chart',    glyph: EXPORT_GLYPH_RUN_CHART },
  cfd:            { name: 'Cumulative flow',        kind: 'Area',         glyph: EXPORT_GLYPH_AREA },
  aging:          { name: 'Aging WIP',              kind: 'Dot plot',     glyph: EXPORT_GLYPH_DOT_PLOT },
  abandoned:      { name: 'Abandoned items',        kind: 'Bars',         glyph: EXPORT_GLYPH_ABANDONED },
  mcHowManyChart: { name: 'Forecast — how many',    kind: 'Monte Carlo',  glyph: EXPORT_GLYPH_MC_HOWMANY },
  mcWhenChart:    { name: 'Forecast — when',        kind: 'Monte Carlo',  glyph: EXPORT_GLYPH_MC_WHEN },
  bugStatus:      { name: 'Open bugs by status',    kind: 'Bars',         glyph: EXPORT_GLYPH_HBARS },
  bugs:           { name: 'Bugs opened vs closed',  kind: 'Lines',        glyph: EXPORT_GLYPH_TWO_LINES },
};

// Fallback glyph for a chart NOT in EXPORT_CHART_REGISTRY (future chart, not
// yet curated) — never a silent drop, just a generic kind-shaped glyph.
/** @param {string} kind */
function exportChipGlyph(kind) {
  if (kind === 'Scatter') return EXPORT_GLYPH_DOTS;
  if (kind === 'Lines') return EXPORT_GLYPH_LINE;
  if (kind === 'Area') return EXPORT_GLYPH_AREA;
  return EXPORT_GLYPH_BARS;   // Bars, Distribution, and the 'Chart' fallback
}

// The single seam listExportableCharts/renderExportChips read for a chart's
// display name + kind + glyph: the curated registry entry when one exists,
// else a generically-derived fallback (card title / Chart.js type / a
// kind-shaped glyph) — so an unregistered/future chart still renders, never
// silently drops out of the grid.
/** @param {string} name */
function exportChartPresentation(name) {
  const entry = EXPORT_CHART_REGISTRY[name];
  if (entry) return entry;
  const kind = chartExportKind(/** @type {MountedChart} */ (state.charts[name]));
  return { name: chartExportLabel(name), kind, glyph: exportChipGlyph(kind) };
}

// Rebuilt every time the popover opens — the visible chart set changes with
// the active tab/dataset. An empty result hides the eyebrow/grid/foot rather
// than leaving a silent blank section (the "no silent empty" rule applies to
// this secondary UI too, not just the main charts). The KPI chip
// is prepended whenever data is loaded, so with a CSV loaded the grid is
// never actually empty — the chart-chip count alone does not decide the
// hide, "any chips at all" does.
function renderExportChips() {
  const grid = document.getElementById('exportChipGrid');
  const eyebrow = document.getElementById('exportEyebrow');
  const foot = document.getElementById('exportFoot');
  if (!grid || !eyebrow || !foot) return;
  const charts = listExportableCharts();
  const hasData = !!(state.filtered && state.filtered.length);
  const show = (hasData || charts.length > 0) ? '' : 'none';
  eyebrow.style.display = show; grid.style.display = show; foot.style.display = show;
  const kpiChip = hasData
    ? html`<button type="button" class="export-chip" data-export-kpis><div class="export-chip-glyph">${EXPORT_GLYPH_TILES}</div><div class="export-chip-name">KPIs</div><div class="export-chip-kind">Summary card</div></button>`
    : '';
  const chartChips = charts.map(c =>
    html`<button type="button" class="export-chip" data-chart-name="${c.name}"><div class="export-chip-glyph">${c.glyph}</div><div class="export-chip-name">${c.display}</div><div class="export-chip-kind">${c.kind}</div></button>`
  );
  setHtml(grid, html`${kpiChip}${chartChips}`);
}

// lowercase, non-alphanumeric runs → single '-', trim leading/trailing '-'.
/** @param {string} label */
function slugify(label) {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// The Chart.js canvas is TRANSPARENT — exported raw, a dark-theme chart's
// light labels vanish on a white Word/PowerPoint page. Composite onto the
// current mode's standard card surface (--standard-surface — the colour behind the chart
// on screen in the standard look, and what canvas ink is tuned for) so the PNG carries its background with it. ONE seam for both
// the download and copy paths.
function themeSurfaceColor() {
  return getComputedStyle(document.documentElement).getPropertyValue('--standard-surface').trim();
}
// A chart whose subtitle has lines but does not display them (the page holds them as text) has them drawn under
// the plot of its image; a chart that shows its subtitle, or has none, adds nothing.
/** @param {MountedChart} chart @returns {string[]} */
function chartExportNotes(chart) {
  const subtitle = /** @type {{subtitle?: {display?: boolean, text: string|string[]}}|undefined} */ (chart.options.plugins)?.subtitle;
  return subtitle?.display === false ? [subtitle.text].flat().filter(Boolean) : [];
}
const EXPORT_NOTE_PX = 11, EXPORT_NOTE_LINE = 1.4, EXPORT_NOTE_GAP_PX = 8;
/** @param {MountedChart} chart */
function chartExportCanvas(chart) {
  const notes = chartExportNotes(chart);
  const scale = chart.currentDevicePixelRatio;
  const rowH = EXPORT_NOTE_PX * EXPORT_NOTE_LINE * scale;
  const swatch = EXPORT_NOTE_PX * scale;
  const pad = EXPORT_NOTE_GAP_PX * scale;
  const c = document.createElement('canvas');
  c.width = chart.canvas.width;
  const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
  const noteFont = `${EXPORT_NOTE_PX * scale}px ${chartDefaults.font.family}`;
  // The split Throughput chart's key is HTML chips the canvas lacks, so its image draws one beneath the plot.
  g.font = noteFont;
  let x = 0, row = 0;
  const key = chart.data.datasets.filter(d => /** @type {{stack?: string}} */ (d).stack === THROUGHPUT_TYPE_STACK).map(d => {
    const label = String(d.label ?? '');
    const w = swatch + pad / 2 + g.measureText(label).width;
    if (x && x + w > c.width) { x = 0; row++; }
    const entry = { label, color: String(d.borderColor), x, row };
    x += w + pad;
    return entry;
  });
  const keyH = key.length ? Math.ceil(pad + (row + 1) * rowH) : 0;
  c.height = chart.canvas.height + keyH + (notes.length ? Math.ceil(pad + notes.length * rowH) : 0);
  g.fillStyle = themeSurfaceColor();
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(chart.canvas, 0, 0);
  g.font = noteFont;
  g.textBaseline = 'top';
  key.forEach(k => {
    const y = chart.canvas.height + pad + k.row * rowH;
    g.fillStyle = k.color;
    g.fillRect(k.x, y, swatch, swatch);
    g.fillStyle = chartDefaults.color;
    g.fillText(k.label, k.x + swatch + pad / 2, y);
  });
  g.fillStyle = chartDefaults.color;
  notes.forEach((line, i) => g.fillText(line, 0, chart.canvas.height + keyH + pad + i * rowH));
  return c;
}

/** @param {string} name */
function downloadChartPng(name) {
  const chart = state.charts[name];
  if (!chart) return;
  // Use the DISAMBIGUATED filename (listExportableCharts, name+kind slugged)
  // so a scatter and its sibling histogram don't both save as
  // flowgauge-lead-time.png.
  const entry = listExportableCharts().find(c => c.name === name);
  const filename = entry ? entry.filename : slugify(chartExportLabel(name) || name);
  triggerDownload('flowgauge-' + filename + '.png', chartExportCanvas(chart).toDataURL('image/png'));
}

// ============================================================================
// EXPORT (KPI summary-card PNG)
// ============================================================================
// #kpiRow is pure DOM (no <canvas>), so "KPI as image" can't come from a
// Chart.js canvas the way the chart PNGs above do. Instead this PURPOSE-DRAWS
// a canvas summary card that consumes the SAME KPI model renderKPIs consumes
// — computeKpiContext() + the four build*Kpis functions (13c-headline-tiles.js, 13d-metric-tiles.js)
// — so an exported number can never drift from what's on screen. Only the PAINT is new here; no metric math is duplicated.

// A KPI value or diagnostic is plain text (a number or string) or SafeHtml markup
// (the SLE qualifier, the Net Flow colour, the Abandoned diagnostic). Markup's text
// nodes are joined with a space so adjacent value markup keeps word spacing.
/** @param {string|number|SafeHtml} value */
function stripHtml(value) {
  if (!(value instanceof SafeHtml)) return String(value);
  const d = document.createElement('div');
  setHtml(d, value);
  const walker = document.createTreeWalker(d, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walker.nextNode()) parts.push(walker.currentNode.nodeValue);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// Binary-search the longest prefix (+ ellipsis) of text that fits maxWidth at
// the context's current font, so a long context line degrades to "…" instead
// of overflowing the card (canvas text never wraps on its own).
/** @param {CanvasRenderingContext2D} g @param {string} text @param {number} maxWidth */
function truncateToWidth(g, text, maxWidth) {
  if (g.measureText(text).width <= maxWidth) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (g.measureText(text.slice(0, mid) + '…').width <= maxWidth) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, lo) + '…';
}

// Manual letter-spacing for the eyebrow (mirrors its CSS `letter-spacing:
// 0.1em`) — canvas text doesn't support it consistently across every target
// renderer (the desktop shell ships WebKit), so space characters out by hand
// rather than rely on the newer CanvasRenderingContext2D.letterSpacing.
/** @param {CanvasRenderingContext2D} g @param {string} text @param {number} x @param {number} y @param {number} spacing */
function fillTextSpaced(g, text, x, y, spacing) {
  let cx = x;
  for (const ch of text) {
    g.fillText(ch, cx, y);
    cx += g.measureText(ch).width + spacing;
  }
}

// The row text for one KPI tile — mirrors renderKpi's two branches
// (renderKPIs, 13c-headline-tiles.js) but as a single-line plain string
// instead of DOM: a distribution tile's five percentile markers become
// "P50 3.2d · P70 5.1d · ..." in the tile's unit, degrading to distEmptyMsg (same empty guard as
// renderDistributionTile: !d || d.p95 == null || d.p95 === 0) when there's no
// data — never a fabricated number. A standard tile's value can itself be
// SafeHtml (the SLE tile's qualifier span, Net Flow's coloured span), hence
// stripHtml; a null/undefined value mirrors the on-screen degraded "—" state.
/** @param {MetricTile} k */
function kpiRowText(k) {
  if (k.distribution !== undefined) {
    const d = k.distribution;
    if (!d || d.p95 == null || d.p95 === 0) {
      return { text: k.distEmptyMsg || 'No lead-time data in this window', faint: true };
    }
    const text = /** @type {(keyof PercentileLadder)[]} */ (['p50', 'p70', 'p85', 'p95', 'p98'])
      .filter(id => d[id] != null)
      .map(id => `${id.toUpperCase()} ${fmtDuration(d[id], /** @type {DurationUnit} */ (k.unit))}${k.unit[0]}`)
      .join(' · ');
    return { text, faint: false };
  }
  const val = k.value == null ? '—' : stripHtml(k.value);
  return { text: k.unit ? `${val} ${k.unit}` : val, faint: false };
}

const KPI_CARD_WIDTH = 1080;
const KPI_CARD_PAD = 56;
const KPI_CARD_SCALE = 2;

// Lays out the card top-to-bottom and returns absolute draw commands + the
// total height, so buildKpiExportCanvas can size the canvas BEFORE drawing —
// resizing a canvas after drawing clears it. Geometry only, no text
// measurement here: context-line truncation happens at draw time against the
// real canvas's font metrics, and doesn't change row height, only which
// characters fit on the line.
/**
 * @typedef {{type: 'divider', y: number}|{type: 'title'|'scope'|'eyebrow'|'row-label'|'row-value'|'row-value-faint'|'context', text: string, y: number}} KpiCardCommand
 * @param {{label: string, kpis: MetricTile[]}[]} groups @param {string} scopeText @param {string[]} [sourceNotes]
 */
function planKpiCard(groups, scopeText, sourceNotes = []) {
  /** @type {KpiCardCommand[]} */
  const commands = [];
  let y = KPI_CARD_PAD;

  y += 26;
  commands.push({ type: 'title', text: 'Flow KPIs', y });
  commands.push({ type: 'scope', text: scopeText, y });
  y += 34;

  groups.forEach((group, gi) => {
    if (gi > 0) {
      y += 12;
      commands.push({ type: 'divider', y });
      y += 20;
    }
    y += 11;
    commands.push({ type: 'eyebrow', text: group.label, y });
    y += 22;
    group.kpis.forEach(k => {
      const row = kpiRowText(k);
      y += 18;
      commands.push({ type: 'row-label', text: k.label, y });
      commands.push({ type: row.faint ? 'row-value-faint' : 'row-value', text: row.text, y });
      const contextText = k.context || '';
      if (contextText) {
        y += 20;
        commands.push({ type: 'context', text: contextText, y });
      }
      y += 14;
    });
  });
  if (sourceNotes.length) y += 20;
  for (const text of sourceNotes) { y += 20; commands.push({ type: 'context', text, y }); }
  y += KPI_CARD_PAD;
  return { commands, totalHeight: y };
}

// Draws the planned commands onto a 2x-scaled context. Colours + fonts are
// resolved ONCE by the caller from the LIVE CSS custom properties (never
// hardcoded), so the card is dark-on-dark-theme / light-on-light-theme
// automatically, matching whatever the user is looking at when they export.
/**
 * @param {CanvasRenderingContext2D} g @param {ReturnType<typeof planKpiCard>} plan
 * @param {{text: string, dim: string, faint: string, border: string}} colors @param {{ui: string, display: string, mono: string}} fonts
 */
function drawKpiCard(g, plan, colors, fonts) {
  const left = KPI_CARD_PAD;
  const right = KPI_CARD_WIDTH - KPI_CARD_PAD;
  // A row's value is right-aligned into the space after its label; a long
  // percentile ladder (4-digit-day tails) could otherwise overrun the label.
  let lastLabelWidth = 0;
  g.textBaseline = 'alphabetic';
  plan.commands.forEach(cmd => {
    switch (cmd.type) {
      case 'title':
        g.textAlign = 'left';
        g.font = `600 26px ${fonts.display}`;
        g.fillStyle = colors.text;
        g.fillText(cmd.text, left, cmd.y);
        break;
      case 'scope':
        g.textAlign = 'right';
        g.font = `11px ${fonts.mono}`;
        g.fillStyle = colors.faint;
        g.fillText(cmd.text.toUpperCase(), right, cmd.y);
        break;
      case 'divider':
        g.strokeStyle = colors.border;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(left, cmd.y + 0.5);
        g.lineTo(right, cmd.y + 0.5);
        g.stroke();
        break;
      case 'eyebrow':
        g.font = `600 11px ${fonts.mono}`;
        g.fillStyle = colors.faint;
        fillTextSpaced(g, cmd.text.toUpperCase(), left, cmd.y, 1.2);
        break;
      case 'row-label':
        g.textAlign = 'left';
        g.font = `14px ${fonts.ui}`;
        g.fillStyle = colors.dim;
        lastLabelWidth = g.measureText(cmd.text).width;
        g.fillText(cmd.text, left, cmd.y);
        break;
      case 'row-value':
      case 'row-value-faint':
        g.textAlign = 'right';
        g.font = `600 18px ${fonts.ui}`;
        g.fillStyle = cmd.type === 'row-value-faint' ? colors.faint : colors.text;
        g.fillText(truncateToWidth(g, cmd.text, right - left - lastLabelWidth - 24), right, cmd.y);
        break;
      case 'context':
        g.textAlign = 'left';
        g.font = `12px ${fonts.ui}`;
        g.fillStyle = colors.faint;
        g.fillText(truncateToWidth(g, cmd.text, right - left), left, cmd.y);
        break;
    }
  });
}

// Builds the summary card. SAME four groups, SAME order, SAME builder
// functions renderKPIs uses (13c-headline-tiles.js, 13d-metric-tiles.js) — the exported numbers
// can't drift from what's on screen because they're the identical model.
function buildKpiExportCanvas() {
  const kpiCtx = computeKpiContext();
  const groups = [
    { label: 'Predictability', kpis: buildPredictabilityKpis(kpiCtx) },
    { label: 'Volume',         kpis: buildVolumeKpis(kpiCtx) },
    { label: 'Speed',          kpis: buildSpeedKpis(kpiCtx) },
    { label: 'Waste',          kpis: buildWasteKpis(kpiCtx) },
  ];
  const scopeText = `${state.filtered.length} issues · filtered`;
  const sourceNotes = state.githubRepository ? [
    ...GITHUB_REPOSITORY_STAGE_NOTES,
    `Arrivals and backlog mean issues filed in ${'kind' in state.githubRepository ? 'these repositories' : 'this repository'}.`,
    ...('kind' in state.githubRepository ? (state.githubRepository.qualityLimits || []).map(limit => {
      const member = /** @type {GithubSingleRepositorySource} */ (/** @type {GithubRepositoriesSource} */ (state.githubRepository).repositories.find(entry => entry.id === limit.repositoryId));
      return `${member.nameWithOwner}: ${githubRepositoryQualityLimitNote(limit)}`;
    }) : []),
  ] : [];
  const plan = planKpiCard(groups, scopeText, sourceNotes);

  const root = getComputedStyle(document.documentElement);
  const cssVar = (/** @type {string} */ name) => root.getPropertyValue(name).trim();
  const colors = { text: cssVar('--standard-text'), dim: cssVar('--standard-text-dim'), faint: cssVar('--standard-text-faint'), border: cssVar('--standard-border') };
  const fonts = { ui: cssVar('--font-ui') || 'sans-serif', display: cssVar('--font-display') || 'serif', mono: cssVar('--font-mono') || 'monospace' };

  const canvas = document.createElement('canvas');
  canvas.width = KPI_CARD_WIDTH * KPI_CARD_SCALE;
  canvas.height = Math.ceil(plan.totalHeight) * KPI_CARD_SCALE;
  const g = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  g.scale(KPI_CARD_SCALE, KPI_CARD_SCALE);
  g.fillStyle = themeSurfaceColor();   // same surface seam chartExportCanvas uses
  g.fillRect(0, 0, KPI_CARD_WIDTH, plan.totalHeight);
  drawKpiCard(g, plan, colors, fonts);
  return canvas;
}

function downloadKpiPng() {
  if (!state.filtered.length) return;
  triggerDownload('flowgauge-kpis.png', buildKpiExportCanvas().toDataURL('image/png'));
}

// ============================================================================
// EXPORT (per-card header copy button)
// ============================================================================
// Downloads live ONLY in the Export
// panel (its chip grid already covers every chart — tests/export-panel-grid.
// spec.ts); copy stays in-context in the card's HEADER controls
// slot, ALWAYS visible (no hover reveal), one button per CARD (not per wrap —
// the Lead/Cycle Time cards each hold two canvases under one .card-title, and
// a single header button copies BOTH as one side-by-side image). The icon is
// the shared COPY_ICON (20-helpers.js).

// Called from upsertChart (17c-chart-lifecycle.js) after every mount/morph —
// idempotent (bails if the card already has one) and fully guarded so a
// malformed chart/DOM shape never breaks a render. Per-CARD: resolves to the
// card's `.card-header .card-header-controls`, creating that controls div if
// the card doesn't already have one (e.g. Aging Work in Progress).
/** @param {string} name */
function ensureChartCopyButton(name) {
  const chart = state.charts[name];
  if (!chart || !chart.canvas) return;
  const wrap = chart.canvas.closest('.chart-wrap, .chart-wrap-tall');
  if (!wrap) return;   // excludes KPI sparklines / non-standard canvases
  const card = chart.canvas.closest('.card');
  if (!card || !card.querySelector('.card-title')) return;   // titled chart cards only
  if (!navigator.clipboard || !window.ClipboardItem) return;   // no copy affordance without the API
  if (card.querySelector('.chart-copy-btn')) return;   // idempotent — one button per card
  const header = card.querySelector('.card-header');
  if (!header) return;
  let controls = header.querySelector('.card-header-controls');
  if (!controls) {
    controls = document.createElement('div');
    controls.className = 'card-header-controls';
    header.appendChild(controls);
  }
  const btn = document.createElement('button');
  btn.className = 'btn btn-ghost btn-icon chart-copy-btn';
  btn.type = 'button';
  btn.title = 'Copy chart image';
  btn.setAttribute('aria-label', 'Copy chart image');
  setHtml(btn, COPY_ICON);
  controls.appendChild(btn);   // rightmost — after any existing controls
}

// Counterpart to ensureChartCopyButton — called from destroyChart (17c-chart-
// lifecycle.js) after a chart is torn down. Once a card holds no LIVE registry
// chart its header copy button is a dead affordance (the concrete case:
// renderCycleTimeCard's "unavailable" flip destroys both cycleScatter and
// cycleHist but leaves the card header, and swaps in a message body). A card
// that still holds at least one live chart (Lead/Cycle Time each hold two)
// keeps its button. Fully guarded — never throws on a detached/null canvas.
/** @param {HTMLCanvasElement} canvas */
function removeOrphanedCopyButton(canvas) {
  const card = canvas && canvas.closest ? canvas.closest('.card') : null;
  if (!card) return;
  const live = Array.from(card.querySelectorAll('.chart-wrap canvas, .chart-wrap-tall canvas'))
    .some(cv => Object.keys(state.charts).some(n => state.charts[n] && state.charts[n].canvas === cv));
  if (!live) card.querySelector('.chart-copy-btn')?.remove();
}

// Copies a card's chart(s) as a single PNG to the clipboard (feature-gated —
// Clipboard API image writes aren't universal). A blocked/failed copy stays
// silent (catch) rather than surfacing an error for a nice-to-have action.
// A card can hold more than one canvas (Lead/Cycle Time's scatter + histogram
// pair) — those composite side by side into ONE image, never two separate
// copies from one button.
/** @param {Element} card */
function copyCardPng(card) {
  if (!card || !navigator.clipboard || !window.ClipboardItem) return;
  const canvases = card.querySelectorAll('.chart-wrap canvas, .chart-wrap-tall canvas');
  // A chart's registry NAME isn't always its canvas id — resolve by identity.
  const charts = Array.from(canvases)
    .map(cv => Object.keys(state.charts).find(n => state.charts[n] && state.charts[n].canvas === cv))
    .filter(Boolean)
    .map(n => /** @type {MountedChart} */ (state.charts[/** @type {string} */ (n)]));
  if (!charts.length) return;
  const exportCanvases = charts.map(chartExportCanvas);
  /** @type {HTMLCanvasElement} */
  let finalCanvas;
  if (exportCanvases.length === 1) {
    finalCanvas = /** @type {HTMLCanvasElement} */ (exportCanvases[0]);
  } else {
    const gap = 16;
    const width = exportCanvases.reduce((sum, c) => sum + c.width, 0) + gap * (exportCanvases.length - 1);
    const height = Math.max(...exportCanvases.map(c => c.height));
    finalCanvas = document.createElement('canvas');
    finalCanvas.width = width;
    finalCanvas.height = height;
    const g = /** @type {CanvasRenderingContext2D} */ (finalCanvas.getContext('2d'));
    g.fillStyle = themeSurfaceColor();
    g.fillRect(0, 0, width, height);
    let x = 0;
    exportCanvases.forEach(c => { g.drawImage(c, x, 0); x += c.width + gap; });
  }
  // clipboard.write must run inside the click's transient user activation.
  // toBlob is async, so writing from its callback can fall OUTSIDE that window
  // and silently reject. Passing a Blob PROMISE to ClipboardItem keeps the
  // write() call itself synchronous (the composite drawing above already ran
  // synchronously) while the blob resolves in the background.
  const item = new ClipboardItem({ 'image/png': new Promise(resolve => finalCanvas.toBlob(/** @type {BlobCallback} */ (resolve), 'image/png')) });
  navigator.clipboard.write([item]).then(() => {
    const btn = card.querySelector('.chart-copy-btn');
    // Skip if already flashing the check — a second copy mid-flash would capture
    // the check as the icon. Restore to the ICON CONSTANT, never a captured innerHTML.
    if (!btn || btn.classList.contains('copied')) return;
    setHtml(btn, COPY_DONE_ICON);
    btn.classList.add('copied');
    setTimeout(() => { setHtml(btn, COPY_ICON); btn.classList.remove('copied'); }, 1000);
  }).catch(() => {});
}

function openExportPanel() {
  const panel = document.getElementById('exportPanel');
  const btn = document.getElementById('exportBtn');
  if (!panel || !btn) return;
  closeHeaderPopovers();     // mutually exclusive header popovers — see closeHeaderPopovers
  anchorPopoverToButton(panel, btn, 340);   // matches .export-panel width (design Option B)
  panel.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');   // mirror the sibling popovers' ARIA contract
  setPopoverInert(panel, true);
  const scopeEl = document.getElementById('exportScope');
  if (scopeEl) scopeEl.textContent = (state.filtered ? state.filtered.length : 0) + ' issues';
  renderExportChips();   // charts change with tabs/dataset — render at open time
  /** @type {HTMLElement} */ (document.getElementById('exportCsvBtn')).focus();
}

function closeExportPanel() {
  const panel = document.getElementById('exportPanel');
  panel?.classList.remove('open');
  document.getElementById('exportBtn')?.setAttribute('aria-expanded', 'false');
  if (panel) setPopoverInert(panel, false, document.getElementById('exportBtn'));
}

// ============================================================================
// EXPORT (print / Save as PDF)
// ============================================================================
// The zero-dependency PDF path — window.print() is native, so
// it sidesteps the "flag for vendor/offline sign-off" gate a PDF library
// would trigger. Closes the popover first (so it isn't captured in the print
// output) then opens the browser's native print dialog; the @media print
// stylesheet (21-print.css) hides the app chrome so only the dashboard
// content prints.
function exportPrint() {
  closeExportPanel();
  window.print();
}

// Wire up the Export button + close-on-outside-click/Escape. Mirrors
// initSnapshotSystem's pattern exactly, minus the IS_DESKTOP gate — export has
// no persistence, so it's available on both web and desktop.
function initExportSystem() {
  const btn = document.getElementById('exportBtn');
  const panel = document.getElementById('exportPanel');
  const csvBtn = document.getElementById('exportCsvBtn');
  if (!btn || !panel || !csvBtn) return;

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) closeExportPanel();
    else openExportPanel();
  });
  panel.addEventListener('click', e => {
    e.stopPropagation();
    // Chart-chip grid + the KPI summary chip —
    // clicking a chip downloads its PNG. Panel stays open: the user may want to grab several in
    // one visit.
    if (!(e.target instanceof Element)) return;
    const chip = /** @type {HTMLElement|null} */ (e.target.closest('.export-chip'));
    if (!chip) return;
    if (chip.hasAttribute('data-export-kpis')) downloadKpiPng();
    else downloadChartPng(/** @type {string} */ (chip.dataset.chartName));
  });
  document.addEventListener('click', e => {
    if (!panel.classList.contains('open')) return;
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    if (e.target.closest('.export-panel') || e.target.closest('#exportBtn')) return;
    closeExportPanel();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.classList.contains('open')) closeExportPanel();   // setPopoverInert restores focus to the trigger
  });
  // Both tiles are one-shot actions and close the popover; the
  // chip grid below them stays open for grabbing several images in one visit.
  csvBtn.addEventListener('click', () => { exportMetricsCsv(); closeExportPanel(); });
  document.getElementById('exportPrintBtn')?.addEventListener('click', exportPrint);

  // Per-card header copy button — one delegated listener for every
  // .chart-copy-btn on the page (they're added/removed as charts mount, so a
  // per-button listener would need constant rewiring).
  document.addEventListener('click', e => {
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    const btn = e.target.closest('.chart-copy-btn');
    if (!btn) return;
    const card = btn.closest('.card');
    if (card) copyCardPng(card);
  });
}
