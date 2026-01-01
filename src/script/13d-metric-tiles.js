// Checked metric tile builders and the dashboard headline context.

// Repository presentation preserves the shared figures without inferring commitment.
/** @param {string} group @param {MetricTile[]} kpis @returns {MetricTile[]} */
function githubRepositoryKpis(group, kpis) {
  if (!state.githubRepository) return kpis;
  const combined = 'kind' in state.githubRepository && state.githubRepository.kind === 'repositories';
  /** @param {string} id @param {string} label @returns {MetricTile} */
  const unavailable = (id, label) => ({ id, label, value: 'Unavailable', unit: '', cls: '',
    tip: GITHUB_REPOSITORY_NO_STAGES, caption: 'No board columns', context: 'No board columns' });
  const unavailableIds = new Set(['wip', 'sle', 'flow-eff', 'wait', 'cycle', 'cycle-dist', 'abandoned', 'discarded', 'reopened']);
  const result = kpis.map(k => {
    if (unavailableIds.has(k.id)) return unavailable(k.id, k.label);
    if (k.id === 'delivered') return { ...k, caption: 'Closed as completed', context: 'Issues closed as completed in the selected window, with cancellation and parent-item exclusions.',
      tip: 'Issues closed as completed in the selected window, excluding cancellation labels and parent items under the existing filters. Lead Time runs from filing to close.' };
    if (k.id === 'netflow') return { ...k, tip: (combined
      ? 'Compares issues filed in the selected repositories with deliveries. Arrivals and backlog mean filed issues, not membership of a board. '
      : 'Compares issues filed in this repository with deliveries. Arrivals and backlog mean filed issues, not membership of a board. ') + k.tip,
      context: k.context + ' · Arrivals mean filed issues' };
    if (k.id === 'blocked') {
      const count = flaggedWipRows(state.filtered).length;
      return { ...k, value: count, caption: 'OPEN issues with a blocked label', context: 'OPEN issues with a blocked label. Calendar age since filed is available; stage history is not.',
        tip: 'OPEN issues with a blocked label. Calendar age since filed is available; stage history is not.', action: count ? 'open-blocked-list' : null };
    }
    return k;
  });
  const missing = group === 'predictability' ? [['wait', 'Wait Time'], ['cycle-dist', 'Cycle Time distribution'], ['cycle', 'Cycle Time']]
    : group === 'waste' ? [['reopened', 'Reopened']] : [];
  for (const [id, label] of missing) if (!result.some(k => k.id === id)) result.push(unavailable(id, label));
  return result;
}

// One sentence per reason for the delivered items a tile leaves out because an active time in
// status is not a real duration, each led by a space; '' when none are.
/** @param {Readonly<Record<string, number>>} counts @param {number} cohort @param {string} figure @returns {string} */
function activeDefectCaveat(counts, cohort, figure) {
  return TIME_IN_STATUS_DEFECTS
    .filter(defect => counts[defect] > 0)
    .map(defect => ` ${timeInStatusDefectNote(`${counts[defect]} of ${cohort} excluded`, defect, 'an active status', figure)}`)
    .join('');
}

/** @param {MetricTileContext} ctx @returns {MetricTile[]} */
function buildSpeedKpis(ctx) {
  const { avgTput, periodLabel, throughputPeriodWord: periodWord, throughputContext, throughputCaption, flowEffPct, flowEffComputable, flowEffN, flowEffSkewExcludedCount, flowEffActiveDefectCounts, flowEffTrendCopy, cycleAllZero } = ctx;
  // FE-unavailable context is SNAPSHOT-truth by default ("[CHART] Time in Status is
  // missing"). On a status-transition import Cycle Time comes from the timeline, so
  // attribute the gap to thin timeline coverage rather than a missing field.
  const feIsTransitions = state.inputFormat === 'transitions';
  const feUnavailableContext = feIsTransitions
    ? 'cycle time not computable'
    : 'needs [CHART] Time in Status';
  // The one inconsistentRecordNote sentence the Cycle Time card shows, naming Flow Efficiency
  // here, so the two cannot disclose an inconsistent record differently. Shown with a figure or without:
  // flowEfficiencyAggregate counts none while the Cycle Time gate is closed.
  const feCohort = flowEffN + flowEffSkewExcludedCount + flowEffActiveDefectCounts.unreadable + flowEffActiveDefectCounts.negative + flowEffActiveDefectCounts.contradictory;
  const feSkewCaveat = flowEffSkewExcludedCount > 0
    ? ` ${inconsistentRecordNote(flowEffSkewExcludedCount, feCohort, 'Flow Efficiency')}`
    : '';
  const feDefectCaveat = activeDefectCaveat(flowEffActiveDefectCounts, feCohort, 'Active Time');
  return githubRepositoryKpis('speed', [
    { id: 'throughput', label: 'Throughput', value: avgTput == null ? '—' : avgTput.toFixed(1), unit: avgTput == null ? '' : periodLabel, cls: '', tip: `How many items finish per period on average: the team\u2019s delivery rate, and the engine of the forecast. Counted in items, not story points. Counted per day over the days in view, shown per ${periodWord}.`, coachGuide: 'throughput', coachLink: 'How to read Throughput → Coach', caption: throughputCaption, context: throughputContext },
    { id: 'flow-eff', label: 'Flow Efficiency', value: flowEffPct, unit: flowEffComputable ? '%' : '', cls: '', tip: 'Of the time from work start to delivered, the share spent actively worked on rather than waiting. Low is normal, but falling means queues are growing.', coachGuide: 'flow-efficiency', coachLink: 'How to read Flow Efficiency → Coach', caption: flowEffComputable ? html`Active time, ${plural(flowEffN, 'item')}${flowEffTrendCopy.caption ? html` · ${flowEffTrendCopy.caption}` : ''}` : cycleAllZero ? 'Zero Cycle Time · Check stages' : feIsTransitions ? 'Cycle unavailable' : 'Needs status times', context: flowEffComputable ? `${flowEffTrendCopy.context}${flowEffTrendCopy.context ? ' · ' : ''}aggregated across ${flowEffN} items${feSkewCaveat || feDefectCaveat ? '.' : ''}${feSkewCaveat}${feDefectCaveat}` : (feSkewCaveat + feDefectCaveat).trim() || (cycleAllZero ? 'Zero Cycle Time: check workflow stages and status history. Every item with a computable Cycle Time has no time between leaving To Do and reaching Done, so Flow Efficiency has no ratio. In Edit workflow stages, categorise working statuses as In Progress, or load status transitions. If stages and history are correct, widen the date range or change filters to include items with time in progress.' : feUnavailableContext) },
  ]);
}

/** @param {MetricTileContext} ctx @returns {MetricTile[]} */
function buildPredictabilityKpis(ctx) {
  const { sleDays, sleUnderDay, sleConf, sleN, ltLabel, ltTip, leadN, leadTrendCopy, leadUnit, cycleN, cycleTrendCopy, cycleUnit, waitMedian, waitN, waitPctOfLead, waitTrendCopy, waitUnit, waitDefectCounts } = ctx;
  // leadDist (the five-marker percentile ladder) is computed once in renderKPIs
  // and threaded in, so the Lead tile, the distribution strip and this shared
  // x-scale all read one sort.
  // Shared x-scale for the stacked Lead/Cycle distribution strips: scale BOTH to
  // the largest VISIBLE marker across the pair (markers toggle in lockstep, so the
  // same percentiles show on both). Equal x then means equal days, so the cycle
  // strip sits visibly LEFT of lead and the leftward shift reads as wait time — the
  // comparison the stacking invites is now actually true. The marker chips render
  // ONCE for the pair: on the lower (cycle) strip when both are present, else on
  // the lone lead strip.
  /** @param {Readonly<Record<string, number>>|null} d */
  const distMarkerVals = d => d ? ['p50', 'p70', 'p85', 'p95', 'p98'].filter(id => state.distVisible[id]).map(id => d[id]).filter(v => v != null) : [];
  const distScaleMax = Math.max(0.001, ...distMarkerVals(ctx.leadDist), ...distMarkerVals(ctx.cycleDist));
  const waitCaveat = activeDefectCaveat(waitDefectCounts, waitN + waitDefectCounts.unreadable + waitDefectCounts.negative + waitDefectCounts.contradictory, 'Wait Time');
  const waitTileBase = {
    id: 'wait',
    label: 'Wait Time',
    cls: 'pred-wait',
    tip: 'Time finished items spent parked in wait columns while in progress (waiting for review, ready for test). Flow Efficiency shows this waste as a percentage; this is the same waste as time.',
    coachGuide: 'wait-time',
    coachLink: 'How to read Wait Time → Coach',
  };
  return githubRepositoryKpis('predictability', [
    {
      id: 'sle',
      label: 'Service Level Expectation (SLE)',
      // Headline qualifier follows state.sleConfidence so the picker below
      // visually drives the number above. "X% within Y days" is the
      // canonical SLE expression; X is the part the user changes.
      value: sleDays != null ? html`<span class="sle-qualifier">${sleConf}% within</span>${sleDays}` : 'SLE unavailable',
      unit: sleDays == null ? '' : sleDays === 1 ? 'day' : 'days',
      // sle-cNN drives the confidence-keyed qualifier colour (green = a safe
      // conservative quote, amber = a tight one more items will exceed).
      cls: `headline sle-c${sleConf} pred-sle`,
      // Inline confidence picker lives in the tile footer. Click handling is
      // delegated from the kpiRow root so we don't rewire on every render.
      toolbar: html`<span class="kpi-seg" data-kpi-seg="sle-confidence" role="group" aria-label="SLE confidence level">
        ${[70, 85, 95, 98].map(v => html`<button data-val="${v}" type="button" class="${v === sleConf ? 'active' : ''}" aria-pressed="${v === sleConf}">${v}</button>`)}
      </span>`,
      tip: sleDays != null
        ? `Your evidence-based delivery quote: ${sleConf}% of items finish within this many days of starting work. Use it to answer “when will it be done?” from your own history instead of an estimate.${sleUnderDay ? ` Your ${sleConf}th percentile is under a day; the SLE rounds it up to a whole day so the quote stays a promise you can keep.` : ''}`
        : 'SLE needs a computable Cycle Time for the global filters and date range. The Cycle Time card below says why, and what to do; if that card has its own date override, choose Reset to global there first.',
      coachGuide: 'sle',
      coachLink: 'How to use the SLE → Coach',
      caption: sleDays != null ? `Cycle Time, ${plural(sleN, 'item')}` : 'Needs Cycle Time',
      context: sleDays != null
        ? `computed across ${plural(sleN, 'item')} · Cycle Time · ${sleUnderDay ? 'under a day, rounded up' : 'rounded up'}`
        : 'needs Cycle Time'
    },
    {
      // Distribution tile.
      // Shows P50/P70/P85/P95/P98 as dots on a coloured spine with per-marker
      // visibility toggles. The HORIZONTAL SPACING between markers is the
      // headline information — it reveals tail shape (tight cluster =
      // predictable; big gap between 85th and 95th = heavy tail) that five
      // separate numbers can't.
      id: 'lead-dist',
      label: `${ltLabel} distribution`,
      cls: 'pred-lead-dist',
      tip: ltTip + ' The spacing of the markers is the story: a tight cluster = predictable delivery; a wide gap up to the 95th/98th = a heavy tail of slow outliers.',
      coachGuide: 'lead-time',
      coachLink: 'How to read Lead Time → Coach',
      distribution: ctx.leadDist,
      unit: leadUnit,
      scaleMax: distScaleMax,
      showChips: !ctx.cycleDist, // chips render on the lower (cycle) strip when it's present
    },
    // Lead Time tile — headlines the 85th percentile (the planning/commitment
    // bound); the median is in Coach details. UNGATED: lead is always
    // computable and appears on boards without TiS. SLE owns the same
    // percentile lens over Cycle Time (at the chosen confidence); this tile
    // stays the 85th read over the full Lead cohort.
    ctx.leadMedian != null ? {
      id: 'lead',
      label: 'Lead Time',
      value: fmtDuration(ctx.leadP85, leadUnit),
      unit: leadUnit,
      cls: 'pred-lead-tile',
      tip: ltTip + ' The 85th percentile is the safer planning bound; the median in the full details is the typical wait.',
      coachGuide: 'lead-time',
      coachLink: 'How to read Lead Time → Coach',
      caption: html`85th percentile${leadTrendCopy.caption ? html` · ${leadTrendCopy.caption}` : ''}`,
      context: `${leadTrendCopy.context}${leadTrendCopy.context ? ' · ' : ''}n=${leadN}`,
      diagnostic: `typical ${fmtDuration(ctx.leadMedian, leadUnit)}${leadUnit[0]} (median)`,
    } : null,
    // Wait Time tile — in-process wait (Cycle − Active per item, median).
    // Flow Efficiency's waste expressed as time instead of a percentage.
    // Conditional on computable Cycle Time. When Cycle Time is computable but every
    // delivered item in view was left out because an active time in status is not a
    // real duration, the tile stays with no figure and says why. Otherwise absent,
    // filtered out below via the non-null filter.
    waitMedian != null ? {
      ...waitTileBase,
      value: fmtDuration(waitMedian, waitUnit),
      unit: waitUnit,
      caption: html`Median of ${plural(waitN, 'item')}${waitTrendCopy.caption ? html` · ${waitTrendCopy.caption}` : ''}`,
      context: `${waitTrendCopy.context}${waitTrendCopy.context ? ' · ' : ''}` + (waitPctOfLead != null
        ? `${waitPctOfLead}% of Lead · n=${waitN}`
        : `n=${waitN}`) + waitCaveat,
    } : waitCaveat ? {
      ...waitTileBase,
      value: '—',
      unit: '',
      caption: 'Needs status times',
      context: waitCaveat.trim(),
    } : null,
    // Cycle Time distribution strip — the mirror of the Lead distribution spine,
    // over the cycle cohort. Gated on cycleDist (only built when Cycle is
    // available), so like the Cycle Time tile it's absent entirely — never a
    // silent mirror of Lead — when Cycle can't be computed; the Cycle Time card
    // carries the explicit "unavailable, here's why" panel instead.
    ctx.cycleDist ? {
      id: 'cycle-dist',
      label: 'Cycle Time distribution',
      cls: 'pred-cycle-dist',
      tip: 'How long work takes once started, as a spread: the 50th/70th/85th/95th/98th percentiles of Cycle Time. The spacing of the markers is the story: a tight cluster = predictable; a wide gap up to the 95th/98th = a heavy tail of slow outliers.',
      coachGuide: 'cycle-time',
      coachLink: 'How to read Cycle Time → Coach',
      // Defensive only: this tile is gated on cycleDist, so it degrades by
      // ABSENCE, not by the renderer's empty-state. distEmptyMsg would surface
      // solely in the degenerate p95===0 cohort (every cycle value 0).
      distEmptyMsg: 'No cycle-time data in this window',
      distribution: ctx.cycleDist,
      // Labels follow the Cycle tile's unit; positions stay in days on the shared axis.
      unit: cycleUnit,
      scaleMax: distScaleMax,
    } : null,
    // Cycle Time tile — headlines the 85th percentile; the median is in Coach
    // details. Same availability gate as the Cycle card / Wait
    // tile (absent when Cycle is unavailable — it must never silently mirror
    // Lead Time); filtered out via the non-null filter.
    ctx.cycleMedian != null ? {
      id: 'cycle',
      label: 'Cycle Time',
      value: fmtDuration(ctx.cycleP85, cycleUnit),
      unit: cycleUnit,
      cls: 'pred-cycle-tile',
      // Tip phrasing: Wait is computed PER ITEM (Cycle − Active, then the
      // median) — medians aren't additive, so don't imply that subtracting
      // these two tile values reproduces the Wait tile.
      tip: 'How long work takes once you actually start it: from work start to delivered, waits in the middle included. The 85th percentile is the safer planning bound; the median in the full details is typical.',
      coachGuide: 'cycle-time',
      coachLink: 'How to read Cycle Time → Coach',
      caption: html`85th percentile${cycleTrendCopy.caption ? html` · ${cycleTrendCopy.caption}` : ''}`,
      context: `${cycleTrendCopy.context}${cycleTrendCopy.context ? ' · ' : ''}n=${cycleN}`,
      diagnostic: `typical ${fmtDuration(ctx.cycleMedian, cycleUnit)}${cycleUnit[0]} (median)`,
    } : null,
  ].filter(k => k != null));
}

// The headline figures for the current selection of the dashboard: the one place the tiles and
// the KPI image hand the selection, the settings, the workflow configuration, the clock and the
// coverage cutoff to computeHeadlineFigures (13b-headline-figures.js), which reads none of them itself.
// The clock is read once here, and the coverage cutoff is derived from that same reading.
function computeKpiContext() {
  const now = new Date();
  return computeHeadlineFigures({
    rows: state.filtered,
    allRows: state.rows,
    rowsBeforeDateFilter: state.filteredNoDate,
    settings: {
      throughputPeriod: state.throughputPeriod,
      trendWindowDays: state.trendWindowDays,
      sleConfidence: state.sleConfidence,
      inputFormat: state.inputFormat,
      isGithubProject: !!state.githubProject,
      dcWindow: state.dcWindow,
      dcGreenRatio: state.dcGreenRatio,
      dcAmberRatio: state.dcAmberRatio,
      abandonedConcentrationThreshold: state.abandonedConcentrationThreshold,
    },
    workflowConfig: dashboardWorkflowConfig(),
    now,
    coverageCutoffMs: throughputCoverageCutoffMs(now.getTime()),
    coverageFloorMs: state.dateRange.from ? state.dateRange.from.getTime() : null,
  });
}
