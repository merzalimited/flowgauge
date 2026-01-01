// The type segments' shared stack key; the image export (28-export.js) reads it to find the split chart's key entries.
const THROUGHPUT_TYPE_STACK = 'types';
// One moving-average point per bar: the completions in the `days` whole days ending at the bar's last fully covered
// day (its last calendar day, or the day before the cutoff's own unfinished day), per period. No point where those days
// start before the first covered day.
/**
 * @param {readonly {date: Date}[]} buckets
 * @param {readonly number[]} completionsMs
 * @param {number} firstMs
 * @param {number} cutoffMs
 * @param {number} days
 */
function throughputMovingAveragePoints(buckets, completionsMs, firstMs, cutoffMs, days) {
  const period = state.throughputPeriod;
  const periodDays = period === 'day' ? 1 : 7;
  // firstMs is already the later of the selected FROM and the earliest sample's day, so it is passed as the FROM:
  // an instant inside a day starts at the next whole day, as for every other rate.
  const firstDayMs = firstCoveredDayMs(Infinity, firstMs);
  const rateEndMs = startOfDay(cutoffMs).getTime();
  const sortedMs = [...completionsMs].sort((a, b) => a - b);
  /** @type {{x: Date, y: number}[]} */
  const points = [];
  for (const b of buckets) {
    const endMs = Math.min(periodEndMs(b.date, period), rateEndMs);
    const startMs = daysBeforeMs(endMs, days);
    if (startMs < firstDayMs) continue;
    const inWindow = lowerBoundMs(sortedMs, endMs) - lowerBoundMs(sortedMs, startMs);
    points.push({ x: b.date, y: inWindow * periodDays / days });
  }
  return points;
}

/**
 * The index of the first value at or after `ms` in an ascending array, or its length when none is.
 * @param {readonly number[]} sortedMs
 * @param {number} ms
 */
function lowerBoundMs(sortedMs, ms) {
  let lo = 0;
  let hi = sortedMs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedMs[mid] < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Accessible name of #throughputChart, also the static markup in 11-rendering.js. The moving-average sentence is
// added only while that line is drawn.
// While the chart is split by type, `splitScope` says which lines are drawn and whether every type is shown.
/**
 * @param {string|null} [maLabel]
 * @param {{median: boolean, anyHidden: boolean}|null} [splitScope]
 */
function throughputChartAriaLabel(maLabel, splitScope) {
  if (splitScope) {
    const lines = [...(splitScope.median ? ['Its median line based on completed periods'] : []), ...(maLabel ? [`${splitScope.median ? 'its' : 'Its'} ${maLabel} line`] : [])];
    const scope = lines.length === 0 ? ''
      : ` ${lines.join(' and ')} ${lines.length === 2 ? 'cover' : 'covers'} ${splitScope.anyHidden ? 'the shown types only' : 'every type'}.`;
    return `Throughput chart: items delivered per period over time, each bar split by work type.${scope}`;
  }
  const movingAverage = maLabel ? ` It also shows a ${maLabel} line.` : '';
  return `Throughput chart: items delivered per period over time, with a median reference line based on completed periods.${movingAverage} The same figures are listed in the Throughput KPI tiles above.`;
}

/**
 * The Type breakdown's groups, the same ones the scatters draw, minus the types hidden with the chips, or null while
 * the chart is not split by type. Unlike the scatters there is no fallback to every group: all hidden is an empty `shown`.
 * @param {readonly NormalizedIssue[]} completed
 * @returns {{shown: ForecastBreakdownGroup[], anyHidden: boolean}|null}
 */
function throughputTypeSplit(completed) {
  if (state.breakdownBy !== 'type') return null;
  const hidden = /** @type {Set<string>} */ (state.breakdownHidden);
  const groups = getBreakdownGroups(completed);
  const shown = groups.filter(g => !hidden.has(g.key));
  return { shown, anyHidden: shown.length < groups.length };
}

function renderThroughputChart() {
  if (deferChartBuild('throughput')) return;
  const rows = beginChartRender('throughput');
  const buckets = throughputBuckets(rows);
  const ctx = /** @type {HTMLCanvasElement|null} */ (document.getElementById('throughputChart'));
  if (!ctx) return;
  // Say so out loud when the period span exceeded the cap and older buckets were
  // dropped (keep-recent) — otherwise a truncated series reads as the full dataset.
  // Reset to the base text on every render so a stale note can't linger.
  // A single populated period (e.g. a narrow export where every completion lands
  // in one bucket) otherwise draws one full-width unlabelled bar that reads as a
  // rendering glitch. Say so in the subtitle, cap the bar width, and force the
  // period's date tick (below) so it reads as "1 period of data", not a broken chart.
  const singlePeriod = buckets.length === 1;
  // Exclude a partial period at either end from the median line — one still in progress, or one that opens
  // after the period starts (the selection or the data begins inside it), reads as an artificially low completion
  // count — and mark its bar distinctly (below) so the exclusion is visible, not silent.
  const counts = buckets.map(b => b.count);
  const { firstMs, cutoffMs } = chartCoverageBounds('throughput', earliestDateMs(getCompleted(state.filteredNoDate), getCompletionDate));
  const maLabel = `${state.throughputMaDays}-day moving average`;
  const completedRows = getCompleted(rows);
  const split = throughputTypeSplit(completedRows);
  // The moving average counts the rows the bars show: the shown types' while split, every completion otherwise.
  const maRows = split ? split.shown.flatMap(g => g.rows) : completedRows;
  const maPoints = state.throughputMovingAverage
    ? throughputMovingAveragePoints(buckets, maRows.map(r => /** @type {Date} */ (getCompletionDate(r)).getTime()), firstMs, cutoffMs, state.throughputMaDays)
    : null;
  const typeGroups = split ? split.shown : null;
  // One chip bar for the types delivered in this window, sharing the scatters' hidden set.
  const chipBar = document.getElementById('throughputLegendBar');
  if (split) renderBreakdownChips('throughputLegendBar', completedRows);
  else if (chipBar) chipBar.replaceChildren();
  /** @type {NormalizedIssue[][][]|null} */
  let typeRows = null;
  if (typeGroups) {
    const bucketIndex = new Map(buckets.map((b, i) => [b.date.getTime(), i]));
    typeRows = typeGroups.map(g => {
      /** @type {NormalizedIssue[][]} */
      const perBucket = buckets.map(() => []);
      for (const r of g.rows) {
        const date = /** @type {Date} */ (getCompletionDate(r));
        const i = bucketIndex.get(bucketDate(date, state.throughputPeriod).getTime());
        if (i != null) perBucket[i].push(r);
      }
      return perBucket;
    });
  }
  const barCount = typeRows ? typeRows.length : 1;
  // What the bars add up to: the shown types' completions per period.
  const shownCounts = typeRows ? buckets.map((_, i) => typeRows.reduce((sum, g) => sum + g[i].length, 0)) : counts;
  const allHidden = !!typeGroups && typeGroups.length === 0;
  const coverage = periodCoverage(buckets, state.throughputPeriod, firstMs, cutoffMs);
  // Each end is judged on its own: a lone period cut only at its start is partial, not still in progress.
  const leadingPartial = coverage.length > 0 && coverage[0].countedFrom > buckets[0].date.getTime();
  const trailingPartial = coverage.length > 0
    && coverage[coverage.length - 1].countedTo < periodEndMs(buckets[buckets.length - 1].date, state.throughputPeriod) - 1;
  // The median line is drawn over the shown types' totals, which are the bucket counts while unsplit.
  const completeCounts = shownCounts.filter((_, i) => !coverage[i].partial);
  const medianVal = completeCounts.length ? percentile(completeCounts, 50) : null;
  // While split, a reference line is named only when it draws more than one point; unsplit, as before.
  const maDrawn = !!maPoints?.length && !allHidden && (!split || maPoints.length > 1);
  const splitScope = split ? { median: medianVal != null && !allHidden && buckets.length > 1, anyHidden: split.anyHidden } : null;
  ctx.setAttribute('aria-label', throughputChartAriaLabel(maDrawn ? maLabel : null, splitScope));
  const subtitleEl = document.getElementById('throughputSubtitle');
  if (subtitleEl) {
    const periodWord = state.throughputPeriod === 'day' ? 'day' : 'week';
    const periodPlural = `${periodWord}s`;
    const medianDisplay = medianVal == null ? null : (Number.isInteger(medianVal) ? String(medianVal) : medianVal.toFixed(1));
    const base = medianDisplay == null ? '' : `${medianDisplay} ${medianVal === 1 ? 'item' : 'items'} · typical ${periodWord} · median of completed ${periodPlural}`;
    const partialNote = leadingPartial && trailingPartial ? ` · first ${periodWord} partial and final ${periodWord} still in progress, both excluded`
      : trailingPartial ? ` · final ${periodWord} still in progress and excluded`
      : leadingPartial ? ` · first ${periodWord} partial and excluded`
      : '';
    // Truncation wins over the single-period caption: `dropped` means there WAS
    // more history (it was just capped), so it's not "not enough history".
    const drawnLines = splitScope
      ? [...(splitScope.median ? ['median'] : []), ...(maDrawn ? ['moving average'] : [])]
      : [];
    const scopeNote = drawnLines.length === 0 ? ''
      : ` · ${drawnLines.join(' and ')} ${drawnLines.length === 2 ? 'cover' : 'covers'} ${split?.anyHidden ? 'shown types only' : 'every type'}`;
    subtitleEl.textContent = (buckets.length === 0 || allHidden
      ? ''   // the card's message states the empty window, so no figure is repeated here
      : buckets.dropped
      ? `${base}${partialNote} · showing the most recent ${buckets.length} ${periodPlural} (${buckets.dropped} earlier omitted)`
      : singlePeriod && trailingPartial
      ? `${plural(shownCounts[0], 'item')} · current ${periodWord} in progress · no completed ${periodPlural} to establish a median`
      : singlePeriod && leadingPartial
      ? `${plural(shownCounts[0], 'item')} · delivered in one partial ${periodWord} · no completed ${periodPlural} to establish a median`
      : completeCounts.length === 0
      ? `${plural(shownCounts.reduce((sum, count) => sum + count, 0), 'item')} · delivered in two partial ${periodPlural} · no completed ${periodPlural} to establish a median`
      : singlePeriod
      ? `${plural(shownCounts[0], 'item')} · delivered in one completed ${periodWord} · not enough history to establish a median`
      : `${base}${partialNote}`) + scopeNote;
  }

  // x-axis tick strategy. A single point on a time axis can render with NO tick
  // (no range to place one), leaving an unlabelled axis — so for one period we pad
  // the bounds a period either side and force a data-anchored tick. Otherwise
  // the autoSkip default. Computed here, spread into the scale config below.
  let xWindow;
  if (singlePeriod) {
    const periodMs = state.throughputPeriod === 'day' ? MS_PER_DAY : 7 * MS_PER_DAY;
    const d0 = buckets[0].date.getTime();
    xWindow = { min: d0 - periodMs, max: d0 + periodMs, ticks: { source: 'data' } };
  } else {
    xWindow = { ticks: { autoSkip: true, maxTicksLimit: 8 } };
  }

  renderOrEmpty('throughput', ctx, buckets.length === 0 || allHidden,
    () => allHidden && buckets.length > 0
      ? { lead: 'Every work type delivered in this window is hidden.', rest: 'Show a type with its chip above the chart.' }
      : emptyCohortMessage(rows),
    () => ({
    data: {
      datasets: [
        ...(typeGroups && typeRows ? typeGroups.map((g, gi) => ({
          type: 'bar',
          label: g.label,
          data: buckets.map((b, i) => ({ x: b.date, y: typeRows[gi][i].length })),
          // A partial period keeps the faded fill, as the single series does.
          backgroundColor: coverage.map(c => c.partial ? g.fill : g.color),
          borderColor: g.color,
          borderWidth: 1,
          borderRadius: 0,
          maxBarThickness: 64,
          stack: THROUGHPUT_TYPE_STACK,
          order: 1,
        })) : [
        {
          type: 'bar',
          label: 'Completed',
          data: buckets.map(b => ({ x: b.date, y: b.count })),
          // A partial period at either end is faded to distinguish it from complete
          // periods (mirrors its exclusion from the median above).
          backgroundColor: coverage.map(c => chartAccentRgba(c.partial ? 0.30 : 0.75)),
          borderColor: chartAccentHex(),
          borderWidth: 1,
          borderRadius: 2,
          // Cap the bar width so a lone (or sparse) period doesn't stretch into a
          // full-width slab that reads as a glitch — keeps a real bar shape.
          maxBarThickness: 64,
        },
        ]),
        {
          type: 'line',
          label: state.throughputPeriod === 'day' ? 'Median (typical day)' : 'Median (typical week)',
          data: medianVal == null ? [] : buckets.map(b => ({ x: b.date, y: medianVal })),
          borderColor: chartTheme.accent2,
          backgroundColor: 'transparent',
          borderWidth: 2,
          pointRadius: 0,
          ...(typeGroups ? { order: 0 } : {}),
        },
        ...(maPoints ? [{
          type: 'line',
          label: maLabel,
          data: maPoints,
          borderColor: chartDefaults.color,   // chartTheme.textDim, which refreshChartTheme() copies here
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [6, 4],
          pointRadius: 0,
          ...(typeGroups ? { order: 0 } : {}),
        }] : []),
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      // Click a bar to list the items completed in that period (mirroring the bug-status drill-in). Bars only — the first
      // `barCount` datasets; the median line is an aggregate with no item list behind it.
      onClick: /**
       * @param {unknown} event
       * @param {{datasetIndex: number, index: number}[]} elements
       */ (event, elements) => {
        const hit = (elements || []).find(e => e.datasetIndex < barCount);
        if (hit) openPeriodListPanel('throughput', buckets[hit.index].date.getTime());
      },
      onHover: /**
       * @param {{native?: {target?: HTMLCanvasElement|null}|null}} event
       * @param {{datasetIndex: number, index: number}[]} elements
       */ (event, elements) => {
        const canvas = event.native && event.native.target;
        if (canvas) canvas.style.cursor = (elements || []).some(e => e.datasetIndex < barCount) ? 'pointer' : 'default';
      },
      plugins: {
        legend: { position: 'top', align: 'end', ...(typeGroups ? { labels: { filter: /** @param {{datasetIndex?: number}} item */ item => /** @type {number} */ (item.datasetIndex) >= barCount } } : {}) },
        tooltip: { callbacks: {
          label: /** @param {{datasetIndex: number, dataIndex: number, parsed: {y: number}, dataset: {label?: string}}} item */ (item) => item.datasetIndex < barCount
            ? (trailingPartial && item.dataIndex === buckets.length - 1
              ? ` ${shownCounts[item.dataIndex]} completed so far · ${state.throughputPeriod === 'day' ? 'day' : 'week'} in progress · click to list`
              : ` ${shownCounts[item.dataIndex]} completed · click to list`)
            : ` ${item.dataset.label}: ${item.parsed.y.toFixed(1)}${item.dataset.label === maLabel ? ` per ${state.throughputPeriod === 'day' ? 'day' : 'week'}` : ''}`,
          afterBody: /** @param {{datasetIndex: number, dataIndex: number}[]} items */ (items) => {
            if (items[0].datasetIndex >= barCount) return [];
            const i = items[0].dataIndex;
            // One line per shown type; each type folded into Other gets its own indented line beneath the Other total.
            const typeLines = typeGroups && typeRows ? typeGroups.flatMap((g, gi) => {
              const inPeriod = typeRows[gi][i];
              if (!g.isOther) return [`${g.label}: ${inPeriod.length}`];
              const members = breakdownEntries(inPeriod).sort((a, b) => b[1].length - a[1].length).map(([key, rs]) => `  ${key}: ${rs.length}`);
              return [`${g.label}: ${inPeriod.length}`, ...members];
            }) : [];
            return state.throughputPeriod === 'week' && coverage[i].partial ? [...typeLines, partialWeekLine(coverage[i])] : typeLines;
          },
        } },
      },
      scales: {
        x: {
          type: 'time',
          time: { unit: state.throughputPeriod === 'day' ? 'day' : 'week', isoWeekday: true },
          ...xWindow,   // single-period bounds+tick, or the autoSkip default (see above)
          grid: { color: chartDefaults.grid },
          title: { display: true, text: state.throughputPeriod === 'week' ? ['Period (completion date)', PARTIAL_WEEKS_NOTE] : 'Period (completion date)', color: chartDefaults.color, font: { size: 11 } }
        },
        y: { beginAtZero: true, grid: { color: chartDefaults.grid }, ticks: { precision: 0 }, title: { display: true, text: 'Items completed', color: chartDefaults.color, font: { size: 11 } } }
      }
    }
  }));

  // List periods: the bars are canvas-only, so this button is the keyboard and touch route to
  // the same period lists. Assigned (not added) so a re-render never stacks a second handler.
  const listBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('throughputListBtn'));
  if (listBtn) {
    listBtn.hidden = buckets.length === 0 || allHidden;
    listBtn.onclick = () => openChartPeriodsPanel('throughput', buckets.map((b, i) => ({ key: b.date.getTime(), count: shownCounts[i] })));
  }
}

function renderThroughputHist() {
  // Picker rebuild lives here so it always tracks the current breakdown +
  // filter state. Show/hide the picker shell based on whether breakdown is
  // active at all.
  const pickerWrap = document.getElementById('mcForecastPicker');
  const pickerSel  = /** @type {HTMLSelectElement|null} */ (document.getElementById('mcForecastGroupSelect'));
  const completed  = getCompleted();
  if (pickerWrap && pickerSel) {
    if (state.breakdownBy === 'none') {
      pickerWrap.style.display = 'none';
      pickerSel.classList.remove('group-active');
      // Force-reset the override when there's no breakdown lens — otherwise
      // a stale group key from a previous lens could be lying around.
      if (state.mcForecastGroup !== '__all') resetMCGroup();
    } else {
      pickerWrap.style.display = '';
      const groups = getBreakdownGroups(completed);
      // Defensive: if the previously-selected group no longer exists in the
      // current data (filter changes, breakdown switched), fall back to All.
      if (state.mcForecastGroup !== '__all' && !groups.some(g => g.key === state.mcForecastGroup)) {
        resetMCGroup();
      }
      const optHtml = [html`<option value="__all">All items</option>`]
        .concat(groups.map(g => html`<option value="${g.key}" data-color="${g.color}">${g.label} (${g.rows.length})</option>`));
      setHtml(pickerSel, html`${optHtml}`);
      pickerSel.value = state.mcForecastGroup;
      // Visually echo the selected group's colour on the select border so the
      // picker and the histogram below feel like one element.
      const meta = getMCForecastGroupMeta();
      if (meta) {
        pickerSel.style.borderColor = meta.color;
        pickerSel.classList.add('group-active');
      } else {
        pickerSel.style.borderColor = '';
        pickerSel.classList.remove('group-active');
      }
    }
  }

  // Counts source for both the histogram and the simulations. Always reflects
  // the per-card forecast group when one is selected — see getMCForecastCounts().
  const counts = getMCForecastCounts();
  if (counts.length === 0) {
    // No silent empty charts: the header + subtitle (written only on the success path
    // below) must NOT keep a prior dataset's period/group/"n=…" copy — that stale
    // caption would contradict the card's empty message. Reset the header to neutral
    // honest copy, clear the subtitle and collapse the chart to its message.
    const headerEl = document.getElementById('throughputHistHeader');
    if (headerEl) headerEl.textContent = 'Past daily delivery (what the forecast learns from)';
    const subtitle = document.getElementById('throughputHistSubtitle');
    if (subtitle) subtitle.textContent = '';
    renderEmpty('throughputHist', /** @type {HTMLCanvasElement|null} */ (document.getElementById('throughputHist')), { lead: 'No delivery history to forecast from.', rest: 'The notice above the forecast says why and what to change.' });
    return;
  }
  const max = Math.max(...counts);
  /** @type {number[]} */
  const histBuckets = new Array(max + 1).fill(0);
  counts.forEach(c => histBuckets[c]++);
  const ctx = /** @type {HTMLCanvasElement} */ (document.getElementById('throughputHist'));
  // The forecast samples a FIXED daily basis (decision §5.4) — these words do NOT
  // follow the Throughput chart's day/week display toggle.
  const periodWord = 'day';
  const periodNoun = 'days';

  // Per-group colouring when a specific group is selected. Falls back to the
  // blue when no group is in play. Using the group's full fill instead of
  // the faded version because this is the only histogram visible at the time —
  // no overlapping series to differentiate.
  const groupMeta = getMCForecastGroupMeta();
  const barFill  = groupMeta ? groupMeta.fill.replace(/0\.35\)/, '0.75)') : chartAccentRgba(0.75);
  const barEdge  = groupMeta ? groupMeta.color : chartAccentHex();

  // Header + subtitle update with both the period word AND the active group,
  // so the user can read "what am I forecasting from" from the card alone.
  const headerEl = document.getElementById('throughputHistHeader');
  if (headerEl) {
    const headerPeriod = 'daily';
    if (groupMeta) {
      setHtml(headerEl, html`Past ${headerPeriod} delivery <span style="color:${groupMeta.color}">\u2014 ${groupMeta.label}</span>`);
    } else if (state.breakdownBy !== 'none') {
      headerEl.textContent = `Past ${headerPeriod} delivery (aggregate \u2014 pick a group to forecast for just that group)`;
    } else {
      headerEl.textContent = `Past ${headerPeriod} delivery (what the forecast learns from)`;
    }
  }
  const subtitle = document.getElementById('throughputHistSubtitle');
  if (subtitle) {
    const groupSuffix = groupMeta ? `, in this group` : '';
    const scale = mcWhatifScale();
    // The histogram always shows UNSCALED history; when a what-if is engaged the
    // subtitle says so out loud (same wording as the result-block notes), and a
    // capped pool discloses how much history fell outside the sampling window
    // (the daily basis makes MAX_PERIOD_BUCKETS bite at ~2.7 years — no silent
    // truncation on long exports).
    const whatifSuffix = scale !== 1 ? ` What-if active: simulating at ×${scale} of historical pace.` : '';
    const droppedNote = counts.dropped
      ? ` The oldest ${counts.dropped.toLocaleString()} days of history exceed the ${MAX_PERIOD_BUCKETS.toLocaleString()}-day sampling window and are not sampled.`
      : '';
    // Disclose an active sampling-window brush: the forecast is learning from the
    // user-selected slice, not all available history (no silent caveats).
    const win = state.mcSamplingWindow;
    const windowSuffix = win && (win.from || win.to)
      ? ` Sampling only the ${formatScopeDate(win.from)}–${formatScopeDate(win.to)} window you selected.`
      : '';
    subtitle.textContent = `Each bar = how many ${periodNoun} delivered exactly that many items${groupSuffix}. The forecast picks ${periodNoun} at random from this history (n=${counts.length} ${periodNoun}).${droppedNote}${windowSuffix}${whatifSuffix}`;
  }

  // Gate the build here (not at the top) so the MC forecast picker + subtitle
  // above still render while the histogram canvas is below the fold — only the
  // Chart.js build defers until the canvas nears the viewport.
  if (deferChartBuild('throughputHist')) return;
  upsertChart('throughputHist', ctx, {
    type: 'bar',
    data: {
      labels: histBuckets.map((_, i) => i),
      datasets: [{
        label: periodNoun,
        data: histBuckets,
        backgroundColor: barFill,
        borderColor: barEdge,
        borderWidth: 1,
        borderRadius: 2,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: /** @param {{label: string}[]} items */ (items) => `${items[0].label} items per ${periodWord}`,
            label: /** @param {{parsed: {y: number}}} item */ (item) => {
              const n = item.parsed.y;
              return `Happened in ${n} ${n === 1 ? periodWord : periodNoun}`;
            }
          }
        }
      },
      scales: {
        x: { title: { display: true, text: `Items delivered per ${periodWord}`, color: chartDefaults.color, font: { size: 9 } }, grid: { display: false }, ticks: { font: { size: 9 }, autoSkipPadding: 8, maxRotation: 0 } },
        y: { beginAtZero: true, ticks: { precision: 0, font: { size: 9 } }, title: { display: true, text: `Number of ${periodNoun}`, color: chartDefaults.color, font: { size: 9 } }, grid: { color: chartDefaults.grid } }
      }
    }
  });
}
