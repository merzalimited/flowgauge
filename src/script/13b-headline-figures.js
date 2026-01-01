// Headline figures: every number and line of text the KPI tiles show.
// The checked metric tile builders live in 13d-metric-tiles.js; 13c-headline-tiles.js renders them.

// The delivered cohort and the in-progress count behind the Delivered and Work in Progress
// tiles, counted from the work items handed in. `delivered` is the size of `completed`, the
// number the Delivered tile prints. The Coach filterBoard tool reads the same function, so a
// tile and the Coach cannot disagree on a count.
/** @param {readonly NormalizedIssue[]} rows @param {MetricWorkflowOptions} [options] @returns {{completed: readonly NormalizedIssue[], delivered: number, inProgress: number}} */
function headlineItemCounts(rows, { workflowConfig } = {}) {
  const completed = getCompleted(rows, { workflowConfig });
  return { completed, delivered: completed.length, inProgress: rows.filter(r => isWIP(r, { workflowConfig })).length };
}

// The Lead Time figures the tiles headline, computed from the selection handed in. The Coach
// percentileOf tool reads the same ladder for a Lead Time question, so a tile and the Coach
// cannot disagree on a percentile.
/** @param {readonly NormalizedIssue[]} rows @param {MetricWorkflowOptions} [options] @returns {LeadHeadlineResult} */
function headlineLeadFigures(rows, { workflowConfig } = {}) {
  const { series: leadSeries } = getLeadTimeSeries(rows, { workflowConfig });
  const leadUnit = durationDisplayUnit(leadSeries);
  const leadTimes = leadSeries.map(s => s.value);
  // Lead Time tile + distribution stats. ONE sort feeds the Lead Time tile
  // (median + P85), the Lead distribution strip (the five-marker ladder), and
  // SLE's neighbour read. UNGATED unlike Cycle: lead is always computable (no
  // [CHART] dependency), so the Lead tile shows on no-TiS boards too.
  /** @type {LeadHeadlineValues} */
  let leadFigures = { leadMedian: null, leadP85: null, leadDist: null };
  const leadN = leadTimes.length;
  if (leadN > 0) {
    const [ldP50, ldP70, ldP85, ldP95, ldP98] = percentiles(leadTimes, [50, 70, 85, 95, 98]);
    leadFigures = { leadMedian: ldP50, leadP85: ldP85,
      leadDist: { p50: ldP50, p70: ldP70, p85: ldP85, p95: ldP95, p98: ldP98 } };
  }
  return { leadSeries, leadUnit, leadN, ...leadFigures };
}

// The Cycle Time figures the tiles headline, computed from the work items handed in: `rows` is
// the selection, `allRows` the whole export (used only to ask whether any item carries Time in
// Status), `inputFormat` the import format. The Coach percentileOf tool reads the same ladder
// for a Cycle Time question. Below the availability gate Cycle Time has no median, 85th
// percentile or ladder, never a Lead Time one.
/** @param {HeadlineDurationInput} input @returns {CycleHeadlineResult} */
function headlineCycleFigures({ rows, allRows, inputFormat, workflowConfig }) {
  const cycleStats = getCycleTimeSeries({
    rows,
    precomputed: {
      hasAnyTis: allRows.some(r => r.timeInStatus && Object.keys(r.timeInStatus).length > 0),
      hasTodoCategorised: hasTodoCategorisedStatus({ workflowConfig }),
      inputFormat,
    },
    workflowConfig,
  });
  const cycleAvailable = cycleStats.available;
  const cycleUnit = durationDisplayUnit(cycleStats.series);
  // cycleValues: the SAME value list the Cycle tile block below builds
  // (both gated on cycleAvailable) — computed once here and reused there so SLE
  // and the Cycle tile can never see two different cohorts.
  const cycleValues = cycleAvailable ? cycleStats.series.map(s => s.value) : [];
  // Cycle Time tile stats — median + P85 over the same unfiltered cycle cohort
  // the Wait tile uses, so Lead, Cycle and Wait all read off one cohort.
  // Same availability gate as the Cycle card / FE / Wait: when Cycle is
  // unavailable the tile is absent entirely (never a number that silently
  // mirrors Lead Time — that's the lie the gate exists to prevent).
  /** @type {CycleHeadlineValues} */
  let cycleFigures = { cycleMedian: null, cycleP85: null, cycleDist: null };
  let cycleN = 0;
  let cycleAllZero = false;
  if (cycleAvailable) {
    if (cycleValues.length > 0) {
      cycleN = cycleValues.length;
      // One sort feeds BOTH the Cycle Time tile (median + P85) and the Cycle
      // Time distribution strip (the same five-marker percentile ladder the
      // Lead strip uses, over the cycle cohort). The strip is built ONLY when
      // Cycle is available, so it degrades (absent) instead of mirroring Lead.
      const [cdP50, cdP70, cdP85, cdP95, cdP98] = percentiles(cycleValues, [50, 70, 85, 95, 98]);
      cycleFigures = { cycleMedian: cdP50, cycleP85: cdP85,
        cycleDist: { p50: cdP50, p70: cdP70, p85: cdP85, p95: cdP95, p98: cdP98 } };
      // Every item exactly zero, read from the values themselves: a zero 95th or 98th
      // still allows a non-zero maximum, so no percentile can stand in for this.
      cycleAllZero = cycleValues.every(v => v === 0);
    }
  }
  return {
    cycleStats, cycleAvailable, cycleReason: cycleUnavailableReason(cycleStats), cycleUnit,
    cycleValues, cycleN, ...cycleFigures, cycleAllZero,
  };
}

// Both sets together, for the tiles, which headline Lead Time and Cycle Time side by side.
/** @param {HeadlineDurationInput} input @returns {LeadHeadlineResult & CycleHeadlineResult} */
function headlineDurationFigures({ rows, allRows, inputFormat, workflowConfig }) {
  return { ...headlineLeadFigures(rows, { workflowConfig }), ...headlineCycleFigures({ rows, allRows, inputFormat, workflowConfig }) };
}

// Every figure and line of text the KPI tiles show. This file reads no dashboard state, clock
// or DOM directly; what it needs arrives as an argument. `rows` is the selection the tiles
// describe, `allRows` the whole export (blocked history and tracked cancellations describe
// the dataset, not the selection), `rowsBeforeDateFilter` the selection before date filtering
// (defaults to `rows`), where the throughput rate looks for the earliest completion as well as
// in `rows`, `settings` the nine dashboard settings destructured below (all required: an
// omitted one falls to a callee default that reads the dashboard), `now` the clock reading
// that ages flagged work,
// `coverageCutoffMs` the instant the evidence in the dataset reaches, and `coverageFloorMs` the
// global FROM instant, or null. `workflowConfig` is the workflow configuration that classifies one
// work item (the completion rule, the abandoned rule, and the status category map with its
// keyed-by-name flag and inferred baseline); with the import format from `settings` it is
// handed to every shared row rule called here, so the figures follow the arguments. It is
// required like a setting: omitted, each rule falls to its default, which reads the dashboard.
// Returns the ctx object the cluster builders (buildVolume/Speed/Predictability/WasteKpis) consume.
/** @param {HeadlineInput} input */
function computeHeadlineFigures({ rows, allRows, rowsBeforeDateFilter = rows, settings, workflowConfig: handedWorkflowConfig, now, coverageCutoffMs, coverageFloorMs }) {
  const {
    throughputPeriod, sleConfidence, inputFormat, isGithubProject, trendWindowDays,
    dcWindow, dcGreenRatio, dcAmberRatio, abandonedConcentrationThreshold,
  } = settings;
  const workflowConfig = handedWorkflowConfig && { ...handedWorkflowConfig, inputFormat };
  const { completed, inProgress: wip } = headlineItemCounts(rows, { workflowConfig });
  const duration = headlineDurationFigures({ rows, allRows, inputFormat, workflowConfig });
  const {
    leadSeries: series, leadUnit, leadN,
    cycleStats: cycleStatsForKpi, cycleAvailable, cycleUnit, cycleValues,
    cycleN, cycleAllZero,
  } = duration;
  // The tile average, recent vs earlier and the weeks-to-clear figure are counted per day
  // and shown per period. Coverage opens on the first whole day at or after FROM, or on the
  // day of the earliest completion in the selection before date filtering or in view when
  // that is later, so quiet days after FROM count as zeros; it ends at the start of the day
  // holding the coverage cutoff, so the trailing partial day is left out, as the forecast
  // leaves it.
  const periodDays = throughputPeriod === 'day' ? 1 : 7;
  const windowDays = /** @type {number} */ (trendWindowDays);
  const completionTimes = completed.map(r => getCompletionDate(r)?.getTime() ?? NaN);
  /** @param {number} fromMs @param {number} toMs */
  const completedBetween = (fromMs, toMs) => completionTimes.filter(t => t >= fromMs && t < toMs).length;
  const firstCoveredMs = firstCoveredDayMs(
    earliestDateMs([...getCompleted(rowsBeforeDateFilter, { workflowConfig }), ...completed], getCompletionDate), coverageFloorMs);
  // The trend arrows below compare the last trendWindowDays days with the same number before
  // on this daily grid, whatever the Throughput period. It opens at the first covered day, so
  // quiet days after FROM are zero days, and is extended with trailing zero days up to the
  // dataset's evidence reach. The Throughput CHART and the Demand-vs-Capability tile
  // deliberately do NOT extend: the chart shows history as exported, and the demand ratio
  // compares like-for-like arrival spans.
  const buckets = throughputBuckets(rows, { extendToCoverage: true, cutoffMs: coverageCutoffMs, floorMs: firstCoveredMs, period: 'day', workflowConfig });
  const rateEndMs = startOfDay(coverageCutoffMs).getTime();
  const coveredDays = coveredDayCount(firstCoveredMs, rateEndMs);
  /** @type {number|null} */
  let avgTput = null;
  /** @type {'no-completions'|'short-coverage'|null} */
  let avgTputReason = null;
  if (completed.length === 0) avgTputReason = 'no-completions';
  else if (coveredDays < periodDays) avgTputReason = 'short-coverage';
  else avgTput = completedBetween(firstCoveredMs, rateEndMs) / coveredDays * periodDays;

  // Recent vs earlier: the rate over the last windowDays covered days against the rate over
  // the windowDays before, each per period, once twice the window is covered.
  let recentTput = null, earlierTput = null, recentDeltaPct = null;
  if (coveredDays >= 2 * windowDays) {
    const recentStartMs = daysBeforeMs(rateEndMs, windowDays);
    recentTput = completedBetween(recentStartMs, rateEndMs) / windowDays * periodDays;
    earlierTput = completedBetween(daysBeforeMs(rateEndMs, 2 * windowDays), recentStartMs) / windowDays * periodDays;
    if (earlierTput > 0) recentDeltaPct = ((recentTput - earlierTput) / earlierTput) * 100;
  }

  const abandoned = rows.filter(r => isAbandoned(r, { workflowConfig })).length;
  const discarded = rows.filter(r => isDiscarded(r, { workflowConfig })).length;

  // Committed-total denominator = items that crossed commitment (delivered + abandoned).
  // Used for the abandoned tile's denominator pill.
  const committedTotal = completed.length + abandoned;
  const abandonedRate = committedTotal > 0
    ? (abandoned / committedTotal * 100).toFixed(1)
    : '—';

  // Diagnostic signals, not a 5–15% "healthy band" pseudo-anchor.
  // See computeAbandonedSignals() for the trend / composition logic;
  // the tile surfaces ONE primary signal, auto-picked from the data shape.
  const abSignals = computeAbandonedSignals(rows, { concentrationThreshold: abandonedConcentrationThreshold, workflowConfig });

  // Flow Efficiency = sum(Active Time) / sum(Cycle Time) across completed items,
  // expressed as a percentage. Aggregated rather than per-item-averaged because
  // averaging ratios is unstable on small samples (a single item with cycle=1d,
  // active=0.5d would weight as heavily as a multi-month item with the same ratio).
  //
  // The Active/Cycle definition needs no "wait" category: it works as long as
  // Cycle Time is computable — the denominator captures *all* post-commitment
  // time (active + wait + blocked + done), not just the active+wait subset.
  //
  // We deliberately do NOT model blocked as its own category — in Kanban Method,
  // blocked is a row-level flag (Impediment), not a workflow step.
  // Cycle availability is the single source of truth the Cycle Time card and the
  // Wait tile use. Flow Efficiency must honour it too: when Cycle is "unavailable"
  // (no To-Do status categorised, or coverage below the 30% threshold), getCycleTime
  // returns inflated/meaningless spans (≈ Lead Time), so an FE number here would
  // directly contradict the Cycle card and the missing-data banner's
  // "Flow Efficiency (unavailable)". Computed once; reused by the Wait tile below.

  // Derive each completed item's Active + Cycle Time once here; the three
  // consumers below (the Flow-Efficiency aggregate, the Wait = Cycle − Active intersection,
  // and the FE trend) all read these maps instead of re-calling getActiveTime/getCycleTime
  // per item. Cycle comes free from cycleStatsForKpi.series — it ran with excludeUnworked=
  // false, so series.value IS getCycleTime(row) for every computable item (null-cycle items
  // are absent → map miss → undefined → the same `== null` skip the loops already apply).
  // Keyed by the ROW OBJECT (identity), NOT row._idx: cohort/series rows are the same object
  // references, identity is always unique, and it doesn't depend on normalizeRows having set
  // _idx (synthetic test rows omit it — keying by _idx would collapse them onto one entry).
  // Byte-identical to the prior per-loop computation; the Flow-Efficiency / FE-trend outputs
  // are gated on cycleAvailable, which is false exactly when the series can't stand in for
  // getCycleTime (noTodoCategorised / availability < threshold), so an empty/partial map can
  // never change an observable value.
  const activeByRow = activeTimeByRow(completed, getActiveTime, { workflowConfig });
  /** @type {Map<NormalizedIssue, number>} */
  const cycleByRow = new Map();
  cycleStatsForKpi.series.forEach(s => cycleByRow.set(s.row, s.value));

  // Flow Efficiency = sum(Active)/sum(Cycle) over completed, gated on cycleAvailable so FE
  // shows "—" exactly when the Cycle card does (never a number beside an "unavailable" card).
  // flowEfficiencyAggregate is the SHARED source the lowFlowEfficiency coach detector also
  // reads, so the tile and that card can never disagree; passing the shared maps re-does no
  // per-item work. pct is a number here → the tile formats it; the detector compares it raw.
  const flowEffAgg = flowEfficiencyAggregate({ completed, activeByRow, cycleByRow, cycleAvailable, workflowConfig });
  const flowEffPct = flowEffAgg.computable ? flowEffAgg.pct.toFixed(1) : '—';
  const flowEffN = flowEffAgg.n;
  const flowEffComputable = flowEffAgg.computable;
  const flowEffSkewExcludedCount = flowEffAgg.skewExcludedCount;
  const flowEffActiveDefectCounts = flowEffAgg.activeDefectCounts;

  // SLE (Service Level Expectation) follows CYCLE TIME, not Lead: Vacanti/
  // ProKanban define the SLE as a percentile of Cycle Time — work-start to
  // delivered — not the requester's full wait. Reuses the SAME cycleStatsForKpi /
  // cycleAvailable the Cycle Time card and tile gate on (single-source), so SLE can
  // never show a number while that card reads "unavailable". STRICT: below the
  // gate this is an honest unavailable state, never a silent Lead fallback.
  // SLE confidence is configurable. Default 85 mirrors KSI/KSD
  // canon; selectable {70, 85, 95, 98} via inline picker. The headline recomputes
  // when the confidence changes — same cycle-time series, different percentile.
  const sleConf = sleConfidence || 85;
  let sleDays = null, sleUnderDay = false, sleN = 0;
  if (cycleAvailable) {
    // sleN > 0 is guaranteed here: cycleAvailable implies computableCount > 0,
    // and cycleValues IS cycleStatsForKpi.series (every element already
    // non-null/>=0 by construction), so sleN === computableCount > 0.
    sleN = cycleValues.length;
    // The SLE stays in whole days even when Cycle Time reads hours: canon states it
    // as a duration in days, and rounding up keeps it a promise the team can keep.
    const sleRaw = percentile(cycleValues, sleConf);
    sleDays = Math.ceil(sleRaw);
    sleUnderDay = sleDays === 1 && sleRaw < 1;
  }

  const periodLabel = throughputPeriod === 'day' ? '/day avg' : '/week avg';
  const periodWord = throughputPeriod === 'day' ? 'day' : 'week';
  const ltLabel = 'Lead Time';
  const ltTip = 'How long the requester waited: the full time on the calendar from created to delivered, backlog and all waits included.';

  // Wait Time = Cycle − Active per item: in-process wait, i.e. time in
  // wait-category columns (plus any mid-flow trips back to To Do), not Lead − Cycle
  // (pre-work backlog wait): the industry's process-level tools (Nave,
  // Businessmap, Kanban University) use "wait time" for this wait-column time,
  // and it pairs with Flow Efficiency as the same waste as time instead of a percent.
  // The tools reserve "queue" for the board column where work sits.
  // Uses the FULL cycle cohort (no exclude-unworked filter applied) — the toggle
  // on the Cycle Time card is scoped to that card's own scatter/histogram, not
  // to derived KPIs. Unworked items have cycle ≈ active ≈ 0 → wait 0; they're
  // valid zero-wait data points, same as their FE = 0 contribution.
  // Median is the right summary here — wait-time distributions skew hard right
  // (a few long-parked items pull the mean).
  // cycleStatsForKpi / cycleAvailable are computed once above (with the FE gate).
  let waitMedian = null;
  let waitPctOfLead = null;
  let waitN = 0;
  /** @type {DurationUnit} */
  let waitUnit = 'days';
  const waitDefectCounts = { unreadable: 0, negative: 0, contradictory: 0 };
  /** @type {MetricSample[]} */
  let waitSeriesForTrend = []; // [{row, value:wait}] for the Wait-trend bucketing
  if (cycleAvailable) {
    // Build the intersection cohort: items that have Lead, Cycle AND Active. The
    // % of Lead tag below uses leadMedian computed across THIS subset (not the
    // larger all-completed cohort), so the ratio compares like-with-like and
    // can't exceed 100%. cycleByRow / activeByRow are the shared per-refresh maps;
    // series rows are a subset of `completed`, so activeByRow always has them.
    /** @type {{row: NormalizedIssue, lead: number, wait: number}[]} */
    const intersection = [];
    series.forEach(s => {
      const cycle = cycleByRow.get(s.row);
      const active = activeByRow.get(s.row);
      if (cycle == null || s.value == null) return;
      if (active == null) {
        const defect = timeInStatusDefect(s.row, 'active', { workflowConfig });
        // A non-null Cycle Time from this cohort excludes contradictoryTotal in every category.
        if (defect) waitDefectCounts[/** @type {keyof typeof waitDefectCounts} */ (defect)]++;
        return;
      }
      // Clamp wait at zero: negative wait would mean Active Time > Cycle, which
      // only happens as a math artifact when time-in-status totals exceed the
      // wall-clock window (clock skew, partial-export quirks). Reporting 0 is
      // safer than a confusing "negative wait time".
      intersection.push({ row: s.row, lead: s.value, wait: Math.max(0, cycle - active) });
    });
    waitSeriesForTrend = intersection.map(x => ({ row: x.row, value: x.wait }));
    if (intersection.length > 0) {
      const waitValues = intersection.map(x => x.wait);
      const leadValues = intersection.map(x => x.lead);
      waitMedian = percentile(waitValues, 50);
      // A board that records no waiting at all keeps days: an all-zero series says nothing
      // about the team working at hour scale.
      if (waitValues.some(v => v > 0)) waitUnit = durationDisplayUnit(waitSeriesForTrend);
      waitN = waitValues.length;
      const subsetLeadMedian = percentile(leadValues, 50);
      waitPctOfLead = (subsetLeadMedian > 0)
        ? Math.round((waitMedian / subsetLeadMedian) * 100)
        : null;
    }
  }

  const flaggedWip = flaggedWipRows(rows, { workflowConfig });
  const blockedCount = flaggedWip.length;
  // Undateable (created == null) or future-dated (clock-skew/mis-dated export)
  // flagged rows must never fabricate an age: a `: 0` fallback would make Math.max
  // report "created 0 days ago" for a row we have no real age for. Filter those out
  // BEFORE the max so an all-undateable/future cohort yields null (no age claim),
  // not a false zero.
  const flaggedAges = flaggedWip
    .map(r => r.created ? (+now - +r.created) / MS_PER_DAY : null)
    .filter(/** @returns {a is number} */ a => a != null && a >= 0);
  const oldestFlaggedDays = flaggedAges.length ? Math.max(...flaggedAges) : null;
  const blockedHistory = headlineBlockedHistory(allRows, isGithubProject);
  const { blockedHistAvailable, blockedHistSentence } = blockedHistory;
  const blockedCurrentSentence = isGithubProject
    ? `${blockedCount} selected OPEN ${blockedCount === 1 ? 'issue carries' : 'issues carry'} the blocked label.`
    : blockedCount === 0
    ? (blockedHistAvailable || blockedHistory.blockedHistDamaged
      ? 'In-flight items currently flagged as blocked (Jira’s “Impediment” flag). None right now.'
      : 'In-flight items currently flagged as blocked (Jira’s “Impediment” flag). None right now; if that seems wrong, check that your CSV export includes the “Flagged” field.')
    : `${blockedCount} in-flight item${blockedCount === 1 ? ' is' : 's are'} flagged as blocked right now. Blocked items age fastest, so clear these first.${oldestFlaggedDays != null ? ` The oldest was created ${oldestFlaggedDays.toFixed(0)} days ago.` : ''}`;
  const blockedTip = blockedCurrentSentence + blockedHistSentence + (isGithubProject ? ' ' + GITHUB_BLOCKED_HISTORY_LIMIT : '');

  // Build the plain comparison and compact caption for the throughput tile.
  let throughputContext = '';
  /** @type {string|SafeHtml} */
  let throughputCaption = 'In selected window';
  if (avgTputReason === 'no-completions') {
    throughputCaption = 'No finished items';
    throughputContext = 'No item in view has finished, so there is no delivery rate yet. Widen the date range, or check which statuses count as done.';
  } else if (avgTputReason === 'short-coverage') {
    throughputCaption = `Under a ${periodWord} in view`;
    throughputContext = `The loaded data or the date range covers ${plural(coveredDays, 'day')}; the average needs at least ${plural(periodDays, 'day')}. Widen the date range or load more history.`;
  } else if (recentDeltaPct != null && recentTput != null && earlierTput != null) {
    // sign (drives the arrow) must key off the SAME <1% "flat" threshold as
    // formattedDelta's text below — a raw-sign split at 0.5% would arrow
    // [0.5%, 1%) deltas while the text still reads "flat".
    const sign = Math.abs(recentDeltaPct) < 1 ? 'flat' : (recentDeltaPct > 0 ? 'up' : 'down');
    const arrow = sign === 'up' ? '↑' : (sign === 'down' ? '↓' : '→');
    const deltaPctLabel = Math.abs(recentDeltaPct).toFixed(0);
    const formattedDelta = sign === 'flat'
      ? 'flat'
      : `${arrow} ${deltaPctLabel}%`;
    throughputCaption = html`<span class="delta">${formattedDelta}</span> · Last ${windowDays} days`;
    throughputContext = `${formattedDelta} last ${windowDays} days: ${recentTput.toFixed(1)} vs ${earlierTput.toFixed(1)} per ${periodWord} in the ${windowDays} days before`;
  } else if (recentTput === 0 && earlierTput === 0) {
    // Stalled board: both windows are zeros, so the delta is 0/0 and can't be
    // computed, but silence here would hide the single most alarming throughput
    // state behind a blank line. Say it out loud instead.
    throughputCaption = html`<span class="delta">No completions</span> in ${2 * windowDays} days`;
    throughputContext = `no completions in the last ${2 * windowDays} days`;
  }

  // Blocked context — denominator + oldest age, plus the historical blocked-time
  // figure when the live path makes it available (independent of current WIP).
  let blockedContext = '';
  const blockedDenominator = isGithubProject ? rows.filter(r => {
    const github = r.github;
    if (github == null) throw new TypeError('GitHub Project row has no source metadata');
    return 'state' in github && github.state === 'OPEN';
  }).length : wip;
  const blockedCohort = isGithubProject ? 'OPEN issues' : 'WIP';
  const blockedCaptionCohort = isGithubProject ? 'open issues' : 'in progress';
  let blockedCaption = blockedDenominator > 0 ? `0 of ${blockedDenominator} ${blockedCaptionCohort}` : 'Flagged as blocked';
  if (blockedCount > 0 && blockedDenominator > 0) {
    const pct = ((blockedCount / blockedDenominator) * 100).toFixed(0);
    blockedCaption = `${pct}% ${isGithubProject ? 'of open issues' : blockedCaptionCohort}`;
    blockedContext = `of ${blockedDenominator} ${blockedCohort} · ${pct}%${oldestFlaggedDays != null ? ` · oldest ${oldestFlaggedDays.toFixed(0)}d` : ''}`;
  } else if (blockedDenominator > 0) {
    blockedContext = `of ${blockedDenominator} ${blockedCohort}`;
  }
  if (blockedHistory.blockedHistAvailable && blockedHistory.blockedHistContext) {
    blockedContext += `${blockedContext ? ' ' : ''}${blockedHistory.blockedHistContext}`;
  }

  const abandonedCaption = committedTotal > 0 ? `${abandonedRate}% of committed` : 'Started, then cancelled';
  let abandonedContext = '';
  if (committedTotal > 0) {
    let trendComparison = '';
    if (abSignals.trend) {
      const arrow = abSignals.trend.direction === 'flat' ? '\u2192'
                  : (abSignals.trend.direction === 'up' ? '\u2191' : '\u2193');
      const deltaTxt = abSignals.trend.direction === 'flat' ? 'flat'
                     : `${arrow} ${Math.abs(abSignals.trend.deltaPp).toFixed(1)}pp`;
      trendComparison = `${deltaTxt} vs earlier events`;
    }
    abandonedContext = `${abandonedRate}% of ${committedTotal} committed${trendComparison ? ` \u00b7 ${trendComparison}` : ''}`;
  }

  // Primary diagnostic body — one line that names the dominant signal in the
  // abandoned set. The full Coach details keep concrete diagnostic numbers
  // separate from the headline count and rate.
  /** @type {string|SafeHtml} */
  let abandonedDiag = '';
  // Whole-dataset "not tracked" gate, HOISTED above the windowed signal branches.
  // When the team never records a cancellation ANYWHERE (date- and window-
  // independent), the trend/composition reads below compute on completions
  // alone and would narrate a tautological "0.0% to 0.0% held flat": the trend
  // branch fires on >=8 dated completions even with zero abandoned items (see
  // computeAbandonedSignals), which would shadow this note and make it
  // unreachable on every realistic dataset. The tracking-gap message is strictly
  // more informative in that one case, so it leads. Mirrors the bug-tracking-gap note.
  const trackedCancellations = allRows.filter(r => isCancelled(r)).length;
  if (trackedCancellations === 0) {
    abandonedDiag = html`<span class="diag-kind">not tracked</span> No cancelled or abandoned items anywhere in this data. If scrapped work is closed as Done — or cancellations aren’t recorded — work dropped after it started, a <strong>flow leak,</strong> stays invisible. Mark abandoned work with a Won’t&nbsp;Do / Cancelled resolution to surface it.`;
  } else if (abSignals.primary === 'composition' && abSignals.composition) {
    const c = abSignals.composition;
    const sourceLabel = c.kind === 'type' ? 'Issue Type' : 'Label';
    abandonedDiag = html`<span class="diag-kind">composition</span>
      <strong>${c.share.toFixed(0)}%</strong> share a single ${sourceLabel}:
      <strong>${c.key}</strong> (${c.count}/${c.total} cancelled items).`;
  } else if (abSignals.primary === 'trend' && abSignals.trend) {
    const t = abSignals.trend;
    const verb = t.direction === 'up' ? 'rose'
               : t.direction === 'down' ? 'fell'
               : 'held roughly flat';
    abandonedDiag = html`<span class="diag-kind">trend</span>
      Abandonment rate ${verb} from <strong>${t.prevRate.toFixed(1)}%</strong>
      to <strong>${t.currRate.toFixed(1)}%</strong> across the window.`;
  } else if (abandoned > 0 && abandoned < 4) {
    abandonedDiag = html`<span class="diag-kind">low signal</span>
      Only ${plural(abandoned, 'cancelled item')} in this window \u2014
      not enough to call out a pattern.`;
  } else if (abandoned >= 4) {
    abandonedDiag = html`<span class="diag-kind">no pattern</span>
      No single Issue Type or Label dominates the ${abandoned} cancelled items,
      and there are too few dated items in this window to show a trend.`;
  } else if (abandoned === 0) {
    // trackedCancellations > 0 is guaranteed here (the === 0 case led above), so
    // this is the genuine "clean in this window, but cancellations ARE tracked"
    // record, distinct from the not-tracked gap hoisted to the top of the chain.
    abandonedDiag = html`<span class="diag-kind">clean</span> No items cancelled after commitment in this window.`;
  }

  // Demand-vs-Capability signal. Computed against the active filter
  // so the tile responds to the same scope as everything else on the page.
  // Helper returns null when there isn't enough data; the tile gracefully
  // degrades to an em-dash headline in that case.
  const dc = computeDemandCapability({ rows, rowsBeforeDateFilter, period: throughputPeriod, dcWindow, greenRatio: dcGreenRatio, amberRatio: dcAmberRatio, cutoffMs: coverageCutoffMs, fromMs: coverageFloorMs, workflowConfig });
  /** @type {string|SafeHtml} */
  let dcValue = '\u2014';
  let dcContext = '';
  let dcCaption = 'Needs more history';
  const dcPeriodWord = throughputPeriod === 'day' ? 'day' : 'week';
  // Shared arrival/delivering row — identical in the ratio and backlog-draining
  // branches, so factor it out to stop the two copies drifting on a future copy
  // edit (lazy fn: only evaluated inside a `dc &&` branch, never when dc is null).
  /** @param {{arrivalRate: number, throughputRate: number}} rates */
  const dcRatePair = rates => `Arriving ${rates.arrivalRate.toFixed(1)}/${dcPeriodWord} Delivering ${rates.throughputRate.toFixed(1)}/${dcPeriodWord}`;
  if (dc && dc.ratio != null) {
    const pct = Math.round(dc.ratio * 100);
    // The cue names the side of the 100% balance line: draining, accumulating or
    // exactly balanced. The 100% crossing is the semantically meaningful event for
    // this tile, so the cue keys off the ratio directly — dc.band's 0.95/0.80
    // thresholds do not drive the display.
    // the cue keys off the ROUNDED pct (the number actually on screen), not
    // the raw ratio — a pair whose unrounded ratio sits just off 1.0 but rounds to
    // 100 would carry a directional cue that contradicts the displayed "100".
    dcValue = html`<span class="dc-ratio">${pct}</span>`;
    dcCaption = pct > 100 ? 'Backlog shrinking' : pct < 100 ? 'Backlog growing' : 'Arrivals = deliveries';
    const netFlowCue = pct > 100 ? 'delivery outpacing arrivals' : pct < 100 ? 'arrivals outpacing delivery' : '';
    dcContext = `${dcRatePair(dc)} avg per ${dcPeriodWord} over the last ${plural(dc.window, 'day')}${netFlowCue ? ' ' + netFlowCue : ''}`;
  } else if (dc && dc.throughputRate > 0) {
    // zero arrivals but still delivering — backlog draining, the maximally
    // healthy state (Vacanti/Little's-Law stability), not "insufficient data".
    // Ratio stays undefined as a %, so the value stays em-dash rather than a
    // fabricated number.
    dcValue = '\u2014';
    dcCaption = 'Backlog draining';
    dcContext = `${dcRatePair(dc)} avg per ${dcPeriodWord} over the last ${plural(dc.window, 'day')} backlog draining`;
  } else if (dc) {
    // No arrivals AND no delivery in the window — genuinely idle.
    dcValue = '\u2014';
    dcCaption = 'No arrivals or delivery';
    dcContext = `no arrivals or delivery in the last ${plural(dc.window, 'day')}`;
  }

  // Operationally-anchored tooltip — three plain-English responses for the
  // band states the user can land in. Avoids KU vocabulary on purpose.
  const dcTip = 'Are you delivering as fast as new work arrives? 100 = balanced; under 100 = work piling up; over 100 = backlog draining.';

  // WIP context — Little's Law indicator: weeks of work currently in flight at
  // the current throughput pace. Rough but actionable: if avg throughput is 8/week
  // and there are 32 in WIP, that's ~4 weeks of work currently committed. Useful
  // for the "are we taking on too much?" question even when the team doesn't
  // formally use WIP limits.
  let wipContext = '';
  let wipCaption = 'Started, not delivered';
  if (avgTput != null && avgTput > 0 && wip > 0) {
    const weeksInWip = wip / avgTput;
    const wipEstimate = weeksInWip.toFixed(1);
    const wipPeriod = `${periodWord}${weeksInWip < 0.95 || weeksInWip > 1.05 ? 's' : ''}`;
    wipCaption = `≈ ${wipEstimate} ${wipPeriod} at this pace`;
    wipContext = `≈ ${wipEstimate} ${wipPeriod} of work at current pace`;
  }

  // ── KPI-tile trends — the last windowDays days against the windowDays before on
  // the single-value tiles, extending the shipped throughput delta pattern. The pure
  // computeKpiTrend engine (06-metrics.js) does the math; here we feed it the
  // completion-bucketed cohorts (Cycle/Wait median, Flow Efficiency ratio). All
  // Cycle / Wait / Flow Efficiency inherit the dataset cycleAvailable gate so no
  // trend shows while the Cycle card reads "unavailable". Each formats to '' when
  // suppressed below the min-n gate, so the tile silently keeps just its denom. (The
  // WIP trend is a STOCK on its OWN transition-only gate — computed after this block,
  // not here.)
  /** @type {KpiTrend|null} */
  let cycleTrend = null, waitTrend = null, flowEffTrend = null, wipTrend = null, leadTrend = null;
  // Lead Time trend — UNGATED (lead is always computable), so the Lead tile
  // carries a delta on every board, no-TiS included. statKind 'p85'
  // (not 'median'): the tile now headlines the 85th percentile, so the trend
  // arrow tracks that SAME statistic, not a different one.
  if (leadN > 0) {
    const ldB = buildKpiTrendBuckets(series, { statKind: 'p85', grid: buckets, period: 'day', cutoffMs: coverageCutoffMs });
    leadTrend = computeKpiTrend(ldB.buckets, { statKind: 'p85', perBucketFloor: 4, minPoolN: 8, flatTol: 2, deltaMode: 'pct', partial: ldB.partial, window: windowDays });
  }
  // Reopened rate — transition-only (row.flow only exists there), like the WIP trend.
  let reopenAvailable = false, reopenedItems = 0, reopenedRate = null;
  if (cycleAvailable) {
    // statKind 'p85': the Cycle tile headlines the 85th percentile, same reasoning as Lead above.
    const cycB = buildKpiTrendBuckets(cycleStatsForKpi.series, { statKind: 'p85', grid: buckets, period: 'day', cutoffMs: coverageCutoffMs });
    cycleTrend = computeKpiTrend(cycB.buckets, { statKind: 'p85', perBucketFloor: 4, minPoolN: 8, flatTol: 2, deltaMode: 'pct', partial: cycB.partial, window: windowDays });

    const wB = buildKpiTrendBuckets(waitSeriesForTrend, { statKind: 'median', grid: buckets, period: 'day', cutoffMs: coverageCutoffMs });
    waitTrend = computeKpiTrend(wB.buckets, { statKind: 'median', perBucketFloor: 5, minPoolN: 8, flatTol: 2, deltaMode: 'pct', partial: wB.partial, window: windowDays });

    // Flow Efficiency: ratio-of-sums per window. Each row carries the
    // active/cycle already computed once above; the adapter prefers those over
    // re-deriving them and applies the same skip rule as the global FE.
    const feB = buildKpiTrendBuckets(
      completed.map(r => ({ row: r, active: activeByRow.get(r), cycle: cycleByRow.get(r) })),
      { statKind: 'ratio', grid: buckets, period: 'day', cutoffMs: coverageCutoffMs });
    flowEffTrend = computeKpiTrend(feB.buckets, { statKind: 'ratio', perBucketFloor: 3, minPoolN: 8, flatTol: 1, deltaMode: 'pp', partial: feB.partial, window: windowDays });
  }

  // WIP trend — a STOCK reconstructed from the active|wait occupancy
  // TIMELINE, so it is TRANSITION-ONLY (a [CHART] snapshot can't honestly place fresh
  // WIP — see buildWipLevelBuckets). Its own gate, NOT cycleAvailable. deltaMode 'abs' →
  // the raw item-count change ("↓ 2.3 vs prior 14 days").
  if (inputFormat === 'transitions') {
    const wipB = buildWipLevelBuckets(buckets, { rows, period: 'day', inputFormat, cutoffMs: coverageCutoffMs, workflowConfig });
    wipTrend = computeKpiTrend(wipB.buckets, { statKind: 'level', flatTol: 0.5, deltaMode: 'abs', partial: wipB.partial, window: windowDays });

    // Reopened: per-ITEM binary share of delivered work that left a Done status at least
    // once. No snapshot estimate (directional-bias trap), so it lives on this transition gate.
    reopenAvailable = true;
    reopenedItems = completed.filter(r => r.flow && r.flow.reopened).length;
    // Suppress the % below a min delivered cohort (mirrors the FE / abandonment minPoolN of 8):
    // a rate over a handful of items is noise; the tile falls back to the raw count.
    reopenedRate = completed.length >= 8 ? (reopenedItems / completed.length) * 100 : null;
  }
  const leadTrendCopy = formatKpiTrend(leadTrend);
  const cycleTrendCopy = formatKpiTrend(cycleTrend);
  const waitTrendCopy = formatKpiTrend(waitTrend);
  const flowEffTrendCopy = formatKpiTrend(flowEffTrend);
  const wipTrendCopy = formatKpiTrend(wipTrend);

  // Bundle every derived value the cluster builders read into a single ctx
  // object. Builders are pure functions of ctx so the linear dataflow above
  // stays in one cohesive block (order matters, values feed each other) and
  // the cluster construction shrinks to four function calls.
  const ctx = {
    completed, abandoned, discarded, committedTotal,
    wip, wipContext, wipCaption, wipTrend, wipTrendCopy,
    dc, dcValue, dcContext, dcCaption, dcTip,
    avgTput, avgTputReason, periodLabel, throughputPeriodWord: periodWord, throughputContext, throughputCaption,
    flowEffPct, flowEffN, flowEffComputable, flowEffSkewExcludedCount, flowEffActiveDefectCounts, flowEffTrend, flowEffTrendCopy,
    sleDays, sleUnderDay, sleConf, sleN,
    ltLabel, ltTip,
    // Identical spread arms preserve each median/P85/ladder triple's populated/null type correlation.
    ...(duration.leadMedian == null
      ? { leadMedian: duration.leadMedian, leadP85: duration.leadP85, leadDist: duration.leadDist }
      : { leadMedian: duration.leadMedian, leadP85: duration.leadP85, leadDist: duration.leadDist }),
    leadN, leadTrend, leadTrendCopy, leadUnit,
    ...(duration.cycleMedian == null
      ? { cycleMedian: duration.cycleMedian, cycleP85: duration.cycleP85, cycleDist: duration.cycleDist }
      : { cycleMedian: duration.cycleMedian, cycleP85: duration.cycleP85, cycleDist: duration.cycleDist }),
    cycleN, cycleAllZero, cycleTrend, cycleTrendCopy, cycleUnit,
    waitMedian, waitN, waitPctOfLead, waitTrend, waitTrendCopy, waitUnit, waitDefectCounts,
    abandonedCaption, abandonedContext, abandonedDiag,
    blockedCount, blockedTip, blockedContext, blockedCaption,
    reopenAvailable, reopenedItems, reopenedRate,
    buckets,
  };
  return ctx;
}
