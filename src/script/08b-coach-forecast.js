// YYYY-MM-DD to a local Date at start (or end) of that day; null when malformed.
/**
 * @param {string} text
 * @param {boolean} endOfDay
 */
function aiToolDate(text, endOfDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
  // A rolled-over month or day (2026-13-01, 2026-02-30) is malformed, not a different date.
  return Number.isNaN(d.getTime()) || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3] ? null : d;
}

/** @param {unknown} a @param {unknown} b */
const aiEq = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// A LOCAL calendar date, the way the dashboard shows one and the way aiToolDate reads one
// back, so a date the model quotes from readItem can be handed straight to a filter.
/**
 * @param {Date|null|undefined} d
 */
function aiLocalDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  /** @param {number} n */
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// The rows a tool works over, plus the scope it echoes so the model can quote what
// it asked for. A named window replaces the dashboard's own date range (the per-chart
// window rule) and can therefore widen that one dimension; every other filter only
// narrows. `defaultWindow` lets the forecast tool inherit the card's sampling brush
// when the model names no dates. Throws a plain Error with the reason for a malformed
// date; the loop turns that into an is_error tool result.
/**
 * @param {{from?: string, to?: string, assignee?: string, type?: string, project?: string, label?: string}} filter
 * @param {ForecastDateWindow|null} [defaultWindow]
 */
function aiToolRows(filter, defaultWindow = null) {
  let rows;
  /** @type {ForecastDateWindow|null} */
  let window = null;
  let dates = 'the dashboard\'s current date range';
  let within = 'the dashboard\'s current filters, narrowed further by this scope';
  if (!filter.from && !filter.to && defaultWindow && (defaultWindow.from || defaultWindow.to)) {
    const checkedWindow = { from: defaultWindow.from || null, to: defaultWindow.to || null };
    window = checkedWindow;
    rows = state.filteredNoDate.filter(r => withinChartWindow(r, checkedWindow));
    dates = `the forecast card's own sampling window, ${aiLocalDate(window.from) || 'the start'} to ${aiLocalDate(window.to) || 'the end'}`;
    within = 'the dashboard\'s current filters other than its date range, within the forecast card\'s sampling window, narrowed further by this scope';
  } else if (filter.from || filter.to) {
    const from = filter.from ? aiToolDate(filter.from, false) : null;
    const to = filter.to ? aiToolDate(filter.to, true) : null;
    if ((filter.from && !from) || (filter.to && !to)) throw new Error('dates must be YYYY-MM-DD');
    if (from && to && from > to) throw new Error('from is after to');
    const checkedWindow = { from, to };
    window = checkedWindow;
    rows = state.filteredNoDate.filter(r => withinChartWindow(r, checkedWindow));
    dates = `${filter.from || 'the start'} to ${filter.to || 'the end'}`;
    within = 'the dashboard\'s current filters other than its date range, within the dates named, narrowed further by this scope';
  } else {
    rows = state.filtered.slice();
  }
  if (filter.assignee) rows = rows.filter(r => aiEq(r.assignee, filter.assignee));
  if (filter.type) rows = rows.filter(r => aiEq(r.type, filter.type));
  if (filter.project) rows = rows.filter(r => aiEq(r.project, filter.project));
  if (filter.label) rows = rows.filter(r => (r.labels || []).some(l => aiEq(l, filter.label)));
  const scope = {
    within,
    assignee: filter.assignee || 'any',
    type: filter.type || 'any',
    label: filter.label || 'any',
    project: filter.project || 'any',
    dates,
    items: rows.length,
  };
  return { rows, scope, window };
}

// The sample facts every figure carries: the forecast card's own two-gate rule over
// this cohort's delivered items and daily history, in words the model can repeat.
/**
 * @param {readonly NormalizedIssue[]} completed
 * @param {readonly number[]} counts
 */
function aiSampleFacts(completed, counts) {
  const bounds = getMCSampleSizeBounds();
  const gate = mcSampleSizeStateFor(counts, completed, bounds);
  const verdict = { none: 'off', disable: 'off', warn: 'warned', ok: 'ok' }[gate.state];
  let why;
  if (gate.state === 'none') why = 'no delivered items in this scope, so there is no history to read';
  else if (gate.gate === 'periods') why = `${plural(counts.length, 'day')} of delivery history; the dashboard treats fewer than ${bounds.warn} as thin and fewer than ${bounds.disable} as too little for a forecast`;
  else if (gate.gate === 'rows') why = `${plural(completed.length, 'delivered item')}; the dashboard treats fewer than ${bounds.rowsWarn} as thin and fewer than ${bounds.rowsDisable} as too little for a forecast`;
  else why = `${plural(completed.length, 'delivered item')} over ${plural(counts.length, 'day')} of history, enough for the dashboard's own forecast`;
  return { items: completed.length, historyDays: counts.length, dashboardForecastGate: verdict, why };
}

/**
 * @param {{kind: string, horizonDays: number, items: number, filter: Parameters<typeof aiToolRows>[0]}} input
 */
function aiForecast({ kind, horizonDays, items, filter }) {
  // The card's sampling-window brush is the reader's own statement of which history counts,
  // so a forecast that names no dates inherits it; a named window replaces it. The window
  // bounds the pool's coverage the way the brush does, so trailing idle days stop at the
  // scope's edge rather than the dataset's. With neither, it takes the card's global date
  // window start (mcDateWindowSampleStart), so chat and card sample the same days.
  const { rows, scope, window } = aiToolRows(filter, state.mcSamplingWindow);
  const completed = getCompleted(rows);
  const counts = buildMCPoolCounts(completed, 'day', window || mcDateWindowSampleStart());
  const sample = aiSampleFacts(completed, counts);
  /** @type {{scope: typeof scope, kind: string, horizonDays: number, items: number, sample: typeof sample, dashboardForecastGroup?: string}} */
  const base = { scope, kind, horizonDays, items, sample };
  // The card can be narrowed to one breakdown group the tool's filter does not express;
  // say so, so the model does not present this scope's figure as the card's.
  const group = getMCForecastGroupMeta();
  if (group) base.dashboardForecastGroup = `the forecast card is currently narrowed to the group "${group.label || group.key}", which this scope does not apply; its figure can differ from the card's`;
  if (sample.dashboardForecastGate === 'off') {
    return { ...base, unavailable: true, why: `The dashboard shows no forecast at this history: ${sample.why}.` };
  }
  const scale = mcWhatifScale();
  const sim = getMCSimCountsFor(counts);
  if (kind === 'howMany') {
    if (!(horizonDays >= 1)) return { ...base, unavailable: true, why: 'horizonDays must be at least 1 for a howMany forecast.' };
    // The card's own ceiling: beyond it the simulation costs days x 10,000 draws on the main
    // thread, and the tool runs before the reader can reach Cancel.
    if (horizonDays > MC_HORIZON_DAYS) return { ...base, unavailable: true, why: `The dashboard forecasts at most ${MC_HORIZON_DAYS} days ahead; ask for a nearer horizon.` };
    const r = monteCarloHowMany(horizonDays, MC_SIM_COUNT, sim);
    if (!r) return { ...base, unavailable: true, why: 'No delivery history to sample from.' };
    return {
      ...base, whatIfScale: scale,
      confidence: {
        unit: `items or more, delivered within ${plural(horizonDays, 'calendar day')}`,
        p50: r.p50, p70: r.p70, p85: r.p85, p95: r.p95,
      },
    };
  }
  if (!(items >= 1)) return { ...base, unavailable: true, why: 'items must be at least 1 for a when forecast.' };
  const r = monteCarloWhen(items, MC_SIM_COUNT, sim);
  if (!r) return { ...base, unavailable: true, why: 'More than half of the simulations never delivered that many items within the forecast horizon, so the dashboard shows no forecast for it.' };
  /** @param {number|null} v */
  const beyond = v => v == null ? 'beyond the forecast horizon' : v;
  const split = mcSplitRate();
  return {
    ...base, whatIfScale: scale,
    ...(split.lo === 1 && split.hi === 1 ? {} : { splitRate: `each simulated backlog is inflated by a factor drawn from ${split.lo} to ${split.hi}, the card's split-rate setting` }),
    confidence: {
      unit: `calendar days or fewer, to deliver ${plural(items, 'more item')}`,
      p50: beyond(r.p50), p70: beyond(r.p70), p85: beyond(r.p85), p95: beyond(r.p95),
    },
  };
}
