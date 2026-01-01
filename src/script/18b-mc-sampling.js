// ── MC sampling-basis brush (AA's signature control) ────────────────────────
// A throughput-OVER-TIME run-strip in the MC card that the user drags across to
// choose which slice of history the forecast samples from (state.mcSamplingWindow)
// — independent of the global filter and of every KPI. The strip shows the FULL
// available history (so any slice can be selected); the committed window is the
// highlighted sub-range. The strip's own granularity is fixed per render (weekly
// once the span is long, else daily) and decoupled from state.throughputPeriod —
// picking the window must not also reshape the strip. The DAILY sampling basis is
// unchanged; the window only chooses which days are in scope (see buildMCPoolCounts).

const MC_BRUSH_MIN_PX = 6;   // shorter drags are treated as a stray click (no-op)

// Strip granularity from the available span: weekly once a daily axis would be
// dense (> ~10 weeks of coverage), daily for short spans.
/**
 * @param {readonly NormalizedIssue[]} rows
 */
function mcStripPeriod(rows) {
  let min = Infinity;
  rows.forEach(r => { const d = getCompletionDate(r); if (d) { const t = d.getTime(); if (t < min) min = t; } });
  if (!isFinite(min)) return 'day';
  const spanDays = (throughputCoverageCutoffMs() - min) / MS_PER_DAY;
  return spanDays > 70 ? 'week' : 'day';
}

// PURE: map two x-pixels on the strip to a whole-day {from,to} window over the
// strip's buckets (from = start of the first selected period's day; to = the last
// instant of the last selected period — the inclusive end-of-day convention, §5.2).
// Reads only chartRenderPayload + the chart's x scale, so tests can drive it with
// a stub chart instead of a fragile real canvas drag. Returns null if unbuilt.
/**
 * @param {MountedChart|null|undefined} chart
 * @param {number} xa
 * @param {number} xb
 */
function mcBrushPixelsToWindow(chart, xa, xb) {
  const payload = chartRenderPayload.mcThroughputStrip;
  if (!chart || !payload || !payload.buckets || !payload.buckets.length) return null;
  const buckets = payload.buckets, period = payload.period, n = buckets.length;
  /** @param {number} px */
  const idxAt = (px) => {
    const v = chart.scales.x.getValueForPixel(px);
    return Math.max(0, Math.min(n - 1, Math.round(v)));
  };
  const i0 = Math.min(idxAt(xa), idxAt(xb));
  const i1 = Math.max(idxAt(xa), idxAt(xb));
  return {
    from: startOfDay(buckets[i0].date),
    to: new Date(periodEndMs(buckets[i1].date, period) - 1),
    i0, i1,
  };
}

// Commit a window (drag or preset). preset = the preset's day-count when a preset
// button set it (drives its aria-pressed state), else null. The engine reads only
// from/to. Guards a zero/negative span. refreshMCSampling re-renders the three
// surfaces the window touches (strip highlight, basis histogram, both forecasts).
/**
 * @param {Date|null|undefined} from
 * @param {Date|null|undefined} to
 * @param {number|null} [preset]
 */
function commitMCBrush(from, to, preset = null) {
  if (!from || !to) return;
  // Never start a window before the dataset's first completion — on a weekly
  // strip a drag touching the first bucket commits that week's Monday, which can
  // precede the earliest completion by up to 6 days; a preset wider than the
  // available history has the same risk. Either would seed pre-data zero days
  // and crush the forecast. Clamp to the earliest completion in the base cohort.
  let earliest = Infinity;
  getMCBaseRows().forEach(r => { const d = getCompletionDate(r); if (d && d.getTime() < earliest) earliest = d.getTime(); });
  if (isFinite(earliest)) { const e = startOfDay(new Date(earliest)); if (from < e) from = e; }
  if (from.getTime() >= to.getTime()) return;
  // The ONE seam every sampling-window commit routes through (the drag AND the
  // preset buttons), so this single hook counts both engagement paths — including
  // the drag, the card's primary control.
  trackEvent('forecast_engaged');
  state.mcSamplingWindow = { from, to, preset };
  refreshMCSampling();
}

// Preset window anchored to the dataset's coverage end (the strip's right edge),
// NOT "now" — a stale export's window still lands on real history.
/**
 * @param {number} days
 */
function applyMCSamplingPreset(days) {
  const covEnd = throughputCoverageCutoffMs();          // exclusive next-midnight
  const to = new Date(covEnd - 1);                       // last covered instant
  // Walk back days-1 CALENDAR days from the last covered local day (DST-safe), not a fixed
  // (days-1)*86400000 ms — across a DST boundary the fixed-ms form lands an hour/day off,
  // disagreeing with the local-day axis getMCForecastRows/throughput bucketing use.
  let from = startOfDay(new Date(covEnd - 1));
  from.setDate(from.getDate() - (days - 1));
  from.setHours(0, 0, 0, 0);
  // commitMCBrush clamps from up to the earliest completion for both this path
  // and the drag path — the single seam, see its comment.
  commitMCBrush(from, to, days);
}

function resetMCSamplingWindow() {
  if (!state.mcSamplingWindow) return;
  clearMCSamplingWindow();
  refreshMCSampling();
}

// One window change touches three surfaces: the strip's own highlight, the
// basis histogram's counts + disclosure, and both forecasts. (Keep in step with
// the renderThroughputHist + refreshMonteCarlo pairing the group/what-if controls use.)
function refreshMCSampling() {
  renderMCSamplingStrip();
  renderThroughputHist();
  refreshMonteCarlo();
}

// Live in-progress drag rectangle (the committed selection is shown by the bar
// fills below; this is just the rubber-band while dragging). Morph-safe: reads
// chartRenderPayload, never a build-time closure (see upsertChart contract).
/**
 * @param {MountedChart} chart
 */
function drawMCBrushOverlay(chart) {
  const payload = chartRenderPayload.mcThroughputStrip;
  const drag = payload && payload.drag;
  if (!drag) return;
  const area = chart.chartArea;
  const c = chart.ctx;
  const x0 = Math.max(area.left, Math.min(drag.x0, drag.x1));
  const x1 = Math.min(area.right, Math.max(drag.x0, drag.x1));
  c.save();
  c.fillStyle = chartAccentRgba(0.18);
  c.strokeStyle = chartAccentHex();
  c.lineWidth = 1;
  c.fillRect(x0, area.top, x1 - x0, area.bottom - area.top);
  c.strokeRect(x0 + 0.5, area.top + 0.5, x1 - x0 - 1, area.bottom - area.top - 1);
  c.restore();
}

// Attach the drag handlers once per canvas element (the MC card markup is rebuilt
// on a full renderDashboard, giving a fresh canvas; key the guard on the element).
/**
 * @param {HTMLCanvasElement & {_mcBrushWired?: boolean}} ctx
 */
function wireMCBrush(ctx) {
  if (ctx._mcBrushWired) return;
  ctx._mcBrushWired = true;
  let dragging = false, startX = 0;
  /** @param {MouseEvent} e */
  const relX = (e) => e.clientX - ctx.getBoundingClientRect().left;
  ctx.addEventListener('mousedown', (e) => {
    if (!state.charts.mcThroughputStrip) return;
    dragging = true; startX = relX(e);
    const payload = chartRenderPayload.mcThroughputStrip;
    if (payload) { payload.drag = { x0: startX, x1: startX }; state.charts.mcThroughputStrip.update('none'); }
    e.preventDefault();
  });
  ctx.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const chart = state.charts.mcThroughputStrip;
    const payload = chartRenderPayload.mcThroughputStrip;
    if (!chart || !payload) return;
    payload.drag = { x0: startX, x1: relX(e) };
    chart.update('none');
  });
  /** @param {MouseEvent} e */
  const finish = (e) => {
    if (!dragging) return;
    dragging = false;
    const chart = state.charts.mcThroughputStrip;
    const payload = chartRenderPayload.mcThroughputStrip;
    if (payload) payload.drag = null;
    if (!chart) return;
    const endX = relX(e);
    if (Math.abs(endX - startX) < MC_BRUSH_MIN_PX) { chart.update('none'); return; }  // stray click
    const win = mcBrushPixelsToWindow(chart, startX, endX);  // idxAt clamps an off-canvas px to [0, n-1]
    if (win) commitMCBrush(win.from, win.to, null);
    else chart.update('none');
  };
  // The release finishes the drag WHEREVER the button comes up, so the
  // common "drag past the right edge to select through to the latest" gesture
  // (mouse released OFF the canvas) still commits: the listener is on `window`,
  // not `ctx`, so an off-canvas mouseup is still heard. Crossing the edge
  // mid-drag is NOT a release — there is deliberately no mouseleave-commit, so a
  // cursor that merely leaves the canvas keeps the drag live. A canvas-scoped mouseup would leave BOTH an early-commit-on-edge-cross AND
  // a dropped-commit-on-off-canvas-release behind. finish() no-ops unless a drag is
  // active, so the always-on window listener is inert outside a strip drag.
  window.addEventListener('mouseup', finish);
}

function renderMCSamplingStrip() {
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('mcThroughputStrip'));
  const statusEl = document.getElementById('mcSamplingStatus');
  const resetBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('mcSamplingReset'));
  const presetBtns = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.mc-sampling-preset'));
  if (!ctx) return;

  // The strip shows the FULL available history (getMCBaseRows — pre-window), so any
  // slice can be brushed; the committed window is drawn as the highlight below.
  const rows = getMCBaseRows();
  const period = mcStripPeriod(rows);
  const buckets = throughputBucketsForRows(rows, period, { extendToCoverage: true });
  const win = state.mcSamplingWindow;

  // No history → nothing to brush. Tear down + neutralise the controls. Route through
  // renderEmpty (collapse + message) rather than leaving the canvas blank — the strip
  // would go silently empty with no explanation.
  if (!buckets.length) {
    renderEmpty('mcThroughputStrip', ctx, { lead: 'No delivery history to sample.', rest: 'The notice above the forecast says why and what to change.' });
    if (statusEl) statusEl.textContent = '';
    if (resetBtn) resetBtn.disabled = true;
    presetBtns.forEach(b => { b.setAttribute('aria-pressed', 'false'); b.disabled = true; });
    return;
  }
  // A preset wider than the available history can't narrow anything — disable it
  // (and it would otherwise read as a no-op "window" covering everything).
  const spanDays = (throughputCoverageCutoffMs() - buckets[0].date.getTime()) / MS_PER_DAY;
  presetBtns.forEach(b => { b.disabled = Number(b.dataset.mcWindow) >= spanDays; });

  // Which buckets fall inside the committed window (a period bucket counts if it
  // overlaps [from,to] at all). selStart/selEnd stay -1 either when no window is
  // committed, OR when a committed window no longer overlaps any visible bucket
  // (e.g. a filter narrowed the strip out from under it) — `active` disambiguates
  // the two so a stale out-of-range window reads as "nothing selected", not
  // "everything selected" (otherwise every bar would paint as selected).
  const active = !!(win && (win.from || win.to));
  let selStart = -1, selEnd = -1;
  if (active) {
    const fromMs = win.from ? win.from.getTime() : -Infinity;
    const toMs = win.to ? win.to.getTime() : Infinity;
    buckets.forEach((b, i) => {
      const bStart = b.date.getTime();
      const bEnd = periodEndMs(b.date, period);
      if (bEnd > fromMs && bStart <= toMs) { if (selStart === -1) selStart = i; selEnd = i; }
    });
  }
  /** @param {number} i */
  const inWindow = (i) => !active || (selStart !== -1 && i >= selStart && i <= selEnd);
  // A partial week at either end is drawn fainter than a whole one, in and out of the window alike.
  // Coverage follows the chosen forecast group: its earliest completion before date filtering.
  // The group is matched by its breakdown keys, since each cohort is capped to six groups separately.
  const completedNoDate = getCompleted(state.filteredNoDate);
  const chosenGroup = getMCForecastGroupMeta();
  const groupNoDate = !chosenGroup
    ? completedNoDate
    : breakdownEntries(completedNoDate).filter(([k]) => chosenGroup.keys.includes(k)).flatMap(([, r]) => r);
  const earliestSampleMs = Math.min(earliestDateMs(rows, getCompletionDate), earliestDateMs(groupNoDate, getCompletionDate));
  const { firstMs, cutoffMs } = chartCoverageBounds('mcThroughputStrip', earliestSampleMs);
  const coverage = periodCoverage(buckets, period, firstMs, cutoffMs).map(c => ({ ...c, partial: period === 'week' && c.partial }));
  const fills = buckets.map((_, i) => chartAccentRgba(inWindow(i) ? (coverage[i].partial ? 0.45 : 0.85) : (coverage[i].partial ? 0.15 : 0.22)));

  // Status line + control states (kept in sync however the window changed).
  if (resetBtn) resetBtn.disabled = !active;
  presetBtns.forEach(b => b.setAttribute('aria-pressed', String(active && win.preset === Number(b.dataset.mcWindow))));
  if (statusEl) {
    const weekNote = period === 'week' ? ` ${PARTIAL_WEEKS_NOTE}` : '';
    if (active) {
      // Express the duration in the STRIP's own granularity: a daily strip
      // always reads in days (a 3-day drag must never read "1 week"); a weekly
      // strip reads in weeks only when the span is a whole number of weeks, else
      // it falls back to days too (a freehand drag rarely lands on a week boundary).
      const winDays = Math.round((win.to.getTime() + 1 - win.from.getTime()) / MS_PER_DAY);
      const useWeeks = period === 'week' && winDays % 7 === 0;
      const durationLabel = useWeeks ? plural(winDays / 7, 'week') : plural(winDays, 'day');
      setHtml(statusEl, html`Sampling from <span class="mc-sampling-range">${formatScopeDate(win.from)} – ${formatScopeDate(win.to)}</span> (${durationLabel}). The forecast learns only from this window.${weekNote}`);
    } else {
      statusEl.textContent = `Forecast learns from all ${plural(buckets.length, period === 'week' ? 'week' : 'day')} of history. Drag the bars to focus it on a recent slice.${weekNote}`;
    }
  }

  chartRenderPayload.mcThroughputStrip = { buckets, period, drag: (chartRenderPayload.mcThroughputStrip || {}).drag || null };

  if (deferChartBuild('mcThroughputStrip')) return;
  wireMCBrush(ctx);
  upsertChart('mcThroughputStrip', ctx, {
    type: 'bar',
    data: {
      labels: buckets.map((_, i) => i),
      datasets: [{
        data: buckets.map(b => b.count),
        backgroundColor: fills,
        borderWidth: 0,
        categoryPercentage: 1.0,
        barPercentage: 1.0,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            /** @param {{dataIndex:number}[]} items */
            title: (items) => (period === 'week' ? 'Week of ' : '') + formatScopeDate(buckets[items[0].dataIndex].date),
            /** @param {{parsed:{y:number}}} item */
            label: (item) => `${plural(item.parsed.y, 'item')} completed`,
            /** @param {{dataIndex:number}[]} items */
            afterBody: (items) => coverage[items[0].dataIndex].partial ? [partialWeekLine(coverage[items[0].dataIndex])] : [],
          }
        }
      },
      scales: {
        x: { display: false, grid: { display: false }, offset: false },
        y: { display: false, beginAtZero: true, grid: { display: false } }
      }
    },
    plugins: [{ id: 'mcBrushOverlay', afterDraw: /** @param {MountedChart} chart */ (chart) => drawMCBrushOverlay(chart) }]
  });
}

