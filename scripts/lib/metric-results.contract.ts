// Compile-only probes call the actual metric exchange, with no runtime stand-ins.
function checkMetricExchange(rows: readonly NormalizedIssue[], settings: HeadlineSettings, rawTweakValue: unknown) {
  const workflowConfig = dashboardWorkflowConfig();
  const completed: readonly NormalizedIssue[] = getCompleted(rows, { workflowConfig });
  const lead = getLeadTimeSeries(rows, { workflowConfig });
  const facts = dashboardCycleFacts();
  const cycle = getCycleTimeSeries({ rows, excludeUnworked: false, precomputed: facts, workflowConfig });
  const sample: number = lead.series[0].value;
  const count: number = cycle.computableCount;
  const fraction: number = cycle.availability;
  const available: boolean = cycle.available;
  const reason: CycleUnavailableReason = cycleUnavailableReason(cycle);
  const dashboardDuration: number|null = getCycleTimeWithConfig(rows[0], workflowConfig);
  const activeByRow = activeTimeByRow(completed, getActiveTime, { workflowConfig });
  const cycleByRow = new Map(cycle.series.map(s => [s.row, s.value]));
  const aggregateInput = { completed, activeByRow, cycleByRow, cycleAvailable: cycle.available, workflowConfig };
  const aggregate = flowEfficiencyAggregate(aggregateInput);
  if (aggregate.computable) {
    const pct: number = aggregate.pct;
  } else {
    const pct: null = aggregate.pct;
  }
  // @ts-expect-error Availability metadata is a boolean at the actual aggregate.
  flowEfficiencyAggregate({ ...aggregateInput, cycleAvailable: 'true' });
  // @ts-expect-error Duration maps carry numeric days or null, never text.
  flowEfficiencyAggregate({ ...aggregateInput, activeByRow: new Map([[rows[0], '1']]) });
  // @ts-expect-error Precomputed aggregate inputs are all-or-nothing.
  flowEfficiencyAggregate({ completed, activeByRow, cycleByRow });
  // @ts-expect-error A computable aggregate always has a numeric percentage.
  const badComputable: ReturnType<typeof flowEfficiencyAggregate> = { ...aggregate, computable: true, pct: null };
  // @ts-expect-error An unavailable aggregate always has a null percentage.
  const badUnavailable: ReturnType<typeof flowEfficiencyAggregate> = { ...aggregate, computable: false, pct: 0 };
  // @ts-expect-error Aggregate counts remain numeric.
  const badAggregateCount: ReturnType<typeof flowEfficiencyAggregate> = { ...aggregate, n: '3' };
  // @ts-expect-error Shared completed cohorts cannot be mutated.
  completed.push(rows[0]);
  // @ts-expect-error Shared Lead series cannot be mutated.
  lead.series.push({ row: rows[0], value: 1 });
  // @ts-expect-error Shared Cycle series cannot be reordered in place.
  cycle.series.sort((a, b) => a.value - b.value);
  // @ts-expect-error Samples passed to the real result consumer remain numeric.
  cycleUnavailableReason({ ...cycle, series: [{ row: rows[0], value: '8' }] });
  // @ts-expect-error Counts passed to the real result consumer remain numeric.
  cycleUnavailableReason({ ...cycle, totalCompleted: '3' });
  // @ts-expect-error Availability passed to the real result consumer remains boolean.
  cycleUnavailableReason({ ...cycle, available: 'yes' });
  // @ts-expect-error Coverage remains a numeric fraction.
  cycleUnavailableReason({ ...cycle, availability: '0.3' });
  const { unworkedExcluded: omitted, ...incompleteCycle } = cycle;
  // @ts-expect-error Exclusion metadata cannot disappear between producer and consumer.
  cycleUnavailableReason(incompleteCycle);
  // @ts-expect-error Cycle facts are all-or-nothing.
  getCycleTimeSeries({ rows, precomputed: { hasAnyTis: true, inputFormat: 'snapshot' } });
  // @ts-expect-error Cycle fact flags remain boolean.
  getCycleTimeSeries({ rows, precomputed: { ...facts, hasAnyTis: 'true' } });
  const durationInput = { rows, allRows: rows, inputFormat: settings.inputFormat, workflowConfig };
  headlineItemCounts(rows, { workflowConfig });
  headlineLeadFigures(rows, { workflowConfig });
  headlineCycleFigures(durationInput);
  const duration = headlineDurationFigures(durationInput);
  // @ts-expect-error Unavailable headline figures cannot be used as numeric durations.
  fmtDuration(duration.leadP85, duration.leadUnit);
  // @ts-expect-error An unavailable Cycle median is null.
  const requiredMedian: number = duration.cycleMedian;
  const ctx = computeHeadlineFigures({ ...durationInput, settings, now: new Date(), coverageCutoffMs: 0, coverageFloorMs: null });
  // Persisted tweak values cross this checked boundary without a validation claim.
  computeHeadlineFigures({ ...durationInput, now: new Date(), coverageCutoffMs: 0, coverageFloorMs: null, settings: {
    ...settings,
    dcWindow: rawTweakValue,
    dcGreenRatio: rawTweakValue,
    dcAmberRatio: rawTweakValue,
    abandonedConcentrationThreshold: rawTweakValue,
  } });
  buildSpeedKpis(ctx);
  buildPredictabilityKpis(ctx);
  const dashboardContext = computeKpiContext();
  buildSpeedKpis(dashboardContext);
  buildPredictabilityKpis(dashboardContext);
  // @ts-expect-error Formatted Flow Efficiency is text, even when unavailable.
  buildSpeedKpis({ ...ctx, flowEffPct: null });
  // @ts-expect-error Formatted Flow Efficiency never carries an unformatted numeric value.
  buildSpeedKpis({ ...ctx, flowEffComputable: false, flowEffPct: 15 });
  // @ts-expect-error Flow Efficiency sample counts stay numeric at the tile consumer.
  buildSpeedKpis({ ...ctx, flowEffN: '3' });
  // @ts-expect-error Duration units are the two supported display units.
  buildPredictabilityKpis({ ...ctx, leadUnit: 'weeks' });
  const ladder: PercentileLadder = { p50: 1, p70: 2, p85: 3, p95: 4, p98: 5 };
  // @ts-expect-error A populated Lead median requires a populated P85 at the tile consumer.
  buildPredictabilityKpis({ ...ctx, leadMedian: 1, leadP85: null, leadDist: ladder });
  // @ts-expect-error A null Lead median cannot carry a numeric P85 at the tile consumer.
  buildPredictabilityKpis({ ...ctx, leadMedian: null, leadP85: 3, leadDist: null });
  // @ts-expect-error A populated Cycle median requires a populated P85 at the tile consumer.
  buildPredictabilityKpis({ ...ctx, cycleMedian: 1, cycleP85: null, cycleDist: ladder });
  // @ts-expect-error A null Cycle median cannot carry a numeric P85 at the tile consumer.
  buildPredictabilityKpis({ ...ctx, cycleMedian: null, cycleP85: 3, cycleDist: null });
  const opaquePeriod: unknown = state.throughputPeriod;
  lastBucketIsPartial(ctx.buckets, opaquePeriod, 0);
}

// Demand vs Capability is checked at its real bucket producers and result.
function checkDemandCapability(rows: readonly NormalizedIssue[], rawTweakValue: unknown) {
  const arrivals: ThroughputBuckets = arrivalBuckets(rows, rawTweakValue);
  arrivalBuckets();
  // @ts-expect-error A period holds a numeric count, never text.
  const textCount: ThroughputBuckets = bucketByPeriod(rows, row => row.created, 'week', date => ({ date, count: '1' }));
  // @ts-expect-error A row is bucketed on a date, never on text.
  bucketByPeriod(rows, row => row.key, 'week', date => ({ date, count: 0 }));
  // The Coach reads the dashboard's rows and settings by passing no argument.
  const dashboard = computeDemandCapability();
  // @ts-expect-error Too little history gives no result at all.
  const requiredResult: DemandCapabilityResult = dashboard;
  const dc = computeDemandCapability({ rows, period: rawTweakValue, dcWindow: rawTweakValue, greenRatio: rawTweakValue, amberRatio: rawTweakValue, cutoffMs: 0 });
  if (!dc) return;
  const ratio: number|null = dc.ratio;
  const band: 'unknown'|'green'|'amber'|'red' = dc.band;
  const spark: {date: Date; a: number; t: number}[] = dc.spark;
  // @ts-expect-error A window with no arrivals has no ratio, so the ratio is guarded before it is used.
  const requiredRatio: number = dc.ratio;
  // @ts-expect-error The band is one of the four the result can hold.
  const badBand: DemandCapabilityResult = { ...dc, band: 'orange' };
  // @ts-expect-error The coverage cutoff is epoch milliseconds, never text.
  computeDemandCapability({ rows, cutoffMs: '0' });
  // @ts-expect-error Rates passed to the consumer stay numeric.
  const badRate: DemandCapabilityResult = { ...dc, arrivalRate: '1' };
}

// Buckets are checked at the actual adapters, pooled trend computer and existing tile consumers.
function checkTrendBuilders(rows: readonly NormalizedIssue[], period: unknown) {
  const grid = throughputBuckets(undefined, { extendToCoverage: true });
  const series = getLeadTimeSeries(rows).series;
  const defaults = buildKpiTrendBuckets(series);
  const median = buildKpiTrendBuckets(series, { grid, period, statKind: 'median' });
  const p85 = buildKpiTrendBuckets(series, { grid, period, statKind: 'p85' });
  const enriched = rows.map(row => ({ row, active: getActiveTime(row), cycle: getCycleTime(row) }));
  const ratio = buildKpiTrendBuckets(enriched, { grid, period, statKind: 'ratio' });
  buildKpiTrendBuckets([{ row: rows[0] }, { row: rows[0], active: null, cycle: null }], { statKind: 'ratio' });
  const level = buildWipLevelBuckets(grid, { rows, period, inputFormat: 'transitions' });
  buildWipLevelBuckets();
  wipInFlightSpans(rows[0]);
  const share: ShareTrendBucket[] = grid.map(({ date, count }) => ({ date, num: 0, den: count, n: count }));
  const trends = [computeKpiTrend(defaults.buckets), computeKpiTrend(median.buckets, { statKind: 'median' }),
    computeKpiTrend(p85.buckets, { statKind: 'p85' }), computeKpiTrend(ratio.buckets, { statKind: 'ratio' }),
    computeKpiTrend(share, { statKind: 'share' }), computeKpiTrend(level.buckets, { statKind: 'level', goodWhenDown: null })];
  // @ts-expect-error Unsupported statistic names are excluded from the checked API.
  computeKpiTrend(defaults.buckets, { statKind: 'unknown-statistic' });
  for (const trend of trends) {
    formatKpiTrend(trend);
    if (!trend) continue;
    const direction: 'flat'|'up'|'down' = trend.direction;
    const sentiment: 'flat'|'neutral'|'improving'|'regressing' = trend.sentiment;
    const delta: number = trend.delta;
    const deltaPct: number|null = trend.deltaPct;
    const current: number = trend.currStat;
    const prior: number = trend.priorStat;
    const currentN: number = trend.currN;
    const priorN: number = trend.priorN;
    const spark: {date: Date; stat: number|null; n: number}[] = trend.sparkBuckets;
    const mode: 'pct'|'pp'|'abs' = trend.deltaMode;
    const window: number = trend.window;
    const kind: TrendStatKind = trend.statKind;
    const preference: boolean|null = trend.goodWhenDown;
    // @ts-expect-error A relative delta may be unavailable when the prior statistic is zero.
    const alwaysPercent: number = trend.deltaPct;
    // @ts-expect-error A spark bucket below its evidence floor has no statistic.
    const alwaysSpark: number = trend.sparkBuckets[0].stat;
    const { sentiment: omitted, ...missingSentiment } = trend;
    // @ts-expect-error The actual returned sentiment cannot disappear before formatting.
    formatKpiTrend(missingSentiment);
  }
  // @ts-expect-error Value adapters accept numeric samples, never text durations.
  buildKpiTrendBuckets([{ row: rows[0], value: '2' }]);
  // @ts-expect-error Enriched duration samples are numbers, null or absent, never text.
  buildKpiTrendBuckets([{ row: rows[0], active: '2', cycle: 3 }], { statKind: 'ratio' });
  // @ts-expect-error A median cannot consume duration-ratio buckets.
  computeKpiTrend(ratio.buckets, { statKind: 'median' });
  // @ts-expect-error A duration ratio cannot consume value buckets.
  computeKpiTrend(median.buckets, { statKind: 'ratio' });
  // @ts-expect-error A count share cannot consume duration buckets.
  computeKpiTrend(ratio.buckets, { statKind: 'share' });
  // @ts-expect-error A stock level cannot consume count-share buckets.
  computeKpiTrend(share, { statKind: 'level' });
  // @ts-expect-error Count-share evidence remains numeric.
  computeKpiTrend([{ date: new Date(), num: 1, den: 2, n: '2' }], { statKind: 'share' });
  // @ts-expect-error Occupancy durations remain numeric.
  computeKpiTrend([{ date: new Date(), wipMs: '2', periodMs: 3, n: 1 }], { statKind: 'level' });
}

function checkQualityBuilders(rows: readonly NormalizedIssue[], rawSource: unknown, importContext: IssueImportContext) {
  const window = state.dateRange;
  const dependencies: QualityFigureDependencies = {
    completedRowsOf: getCompleted, isCompleted, isCancelled, completionDateOf: getCompletionDate,
    statusCategoryOf: effectiveStatusCategory, inputFormat: state.inputFormat, stageIndexOf: state.stageIndexOf,
    categoryOf: status => state.statusCategoriesById[status] || null, bugPredicate: isBug,
    ciPermissions: undefined, ciBudgetReset: undefined,
  };
  const context = qualityDeliveryContext(rows, window, dependencies);
  const returned = computeReturnedRate(context.completed, dependencies);
  const bugs = computeBugRate(rows, context.completed.length, window, isBug);
  const figures = computeQualityFigures(rows, window, dependencies);
  const completed: readonly NormalizedIssue[] = figures.context.completed;
  const missing: number = figures.context.missingCompletionCount;
  const returnNumerator: number|null = returned.numerator;
  const returnPercent: number|null = returned.percent;
  const bugCount: number|null = bugs.numerator;
  const bugPercent: number|null = bugs.percent;
  const reviews: QualityMergedRecord[] = figures.reviews.entries;
  const revertCount: number|undefined = figures.reverts.count;
  const ciPercent: number|null|undefined = 'percent' in figures.ci ? figures.ci.percent : undefined;
  const maybeReturned: ReturnType<typeof computeReturnedRate>|null = figures.result;
  const maybeBugs: ReturnType<typeof computeBugRate>|null = figures.bugRate;
  // @ts-expect-error Missing delivery dates keep the orchestration's returned result null.
  const requiredReturned: ReturnType<typeof computeReturnedRate> = figures.result;
  // @ts-expect-error An unavailable rate never supplies a guaranteed numeric percentage.
  const requiredPercent: number = returned.percent;
  // @ts-expect-error The real bug-rate consumer rejects a textual delivered count.
  computeBugRate(rows, '3', window, isBug);
  // @ts-expect-error Quality orchestration requires the complete dependency exchange.
  computeQualityFigures(rows, window, { ...dependencies, completionDateOf: undefined });
  const project = githubProjectToSnapshot(rawSource);
  if (project.githubProject) {
    const normalized = mapImportedIssueRows(project.rawRows, importContext);
    computeQualityFigures(normalized, window, { ...dependencies, ciPermissions: project.githubProject.ciPermissions,
      ciBudgetReset: project.githubProject.ciBudgetReset });
  }
  const repository = githubRepositoryToSnapshot(rawSource);
  if (repository.githubRepository) {
    const normalized = mapImportedIssueRows(repository.rawRows, importContext);
    computeQualityFigures(normalized, window, { ...dependencies, ciPermissions: repository.githubRepository.ciPermissions,
      ciBudgetReset: repository.githubRepository.ciBudgetReset });
  }
  computeQualityFigures(rows, window, { ...dependencies, ciPermissions: { unreadable: 'installation-read-failed' } });
  computeQualityFigures(rows, window, { ...dependencies, ciPermissions: { checksMissing: [], actionsMissing: [] } });
  computeQualityFigures(rows, window, { ...dependencies, ciPermissions: { checksMissing: [], actionsMissing: [], statusesMissing: null } });
  const review: GithubReviewRecord = { id: 'PR_1', number: 1, repository: 'owner/repo', mergedAt: null,
    review: { kind: 'recorded', rounds: 2 } };
  const legacyReview: GithubReviewRecord = { ...review, review: { kind: 'missing' } };
  if (githubCiValid(rawSource)) {
    const verdict: GithubCiVerdict = rawSource;
  }
  if (githubRevertsValid(rawSource)) {
    const revertedBy: GithubRevertRecord[] = rawSource;
  }
  // @ts-expect-error Recorded review evidence requires numeric rounds.
  const malformedReview: GithubReviewRecord = { ...review, review: { kind: 'recorded', rounds: '2' } };
  // @ts-expect-error Recorded review evidence cannot lose its rounds field.
  const missingRounds: GithubReviewRecord = { ...review, review: { kind: 'recorded' } };
  // @ts-expect-error CI verdicts have only the validated kinds.
  const malformedCi: GithubReviewRecord = { ...review, ci: { kind: 'future' } };
  // @ts-expect-error A counted CI verdict requires numeric failed heads.
  const malformedHeads: GithubReviewRecord = { ...review, ci: { kind: 'counted', failedHeads: '2', green: true } };
  // @ts-expect-error Revert records require an actual merge instant.
  const unmergedRevert: GithubReviewRecord = { ...review, reverts: [{ id: 'PR_2', number: 2, repository: 'owner/repo', mergedAt: null }] };
}

// Abandoned-signal results are checked at the actual producer and the headline consumer that formats them.
function checkAbandonedSignalExchange(rows: readonly NormalizedIssue[], rawTweakValue: unknown) {
  const signals = computeAbandonedSignals(rows);
  computeAbandonedSignals(rows, { concentrationThreshold: rawTweakValue, workflowConfig: dashboardWorkflowConfig() });
  const count: number = signals.count;
  const rate: number|null = signals.rate;
  const primary: 'composition'|'trend'|'none' = signals.primary;
  if (signals.trend) {
    const direction: 'flat'|'up'|'down' = signals.trend.direction;
    const deltaPp: number = signals.trend.deltaPp;
  }
  if (signals.composition) {
    const kind: 'type'|'label' = signals.composition.kind;
    const share: number = signals.composition.share;
  }
  // @ts-expect-error A rate with no committed work is null.
  const requiredRate: number = signals.rate;
  // @ts-expect-error A trend below its event gates is null.
  const requiredTrend: number = signals.trend.deltaPp;
  // @ts-expect-error A composition below its item gate is null.
  const requiredShare: number = signals.composition.share;
  // @ts-expect-error The primary signal has only three names.
  const badPrimary: ReturnType<typeof computeAbandonedSignals> = { ...signals, primary: 'unknown' };
  // @ts-expect-error The item count stays numeric.
  const badCount: ReturnType<typeof computeAbandonedSignals> = { ...signals, count: '3' };
  // @ts-expect-error Options are an object.
  computeAbandonedSignals(rows, 50);
}

// Blocked-history results are checked at the actual producer and the headline consumer that formats them.
function checkBlockedHistoryExchange(rows: readonly NormalizedIssue[]) {
  const history = headlineBlockedHistory(rows, false);
  const sentence: string = history.blockedHistSentence;
  if (history.blockedHistAvailable) {
    const context: string = history.blockedHistContext;
  } else {
    const damaged: true|undefined = history.blockedHistDamaged;
    // @ts-expect-error An unavailable history has no context to read.
    const readAsValue: string = history.blockedHistContext;
  }
  // @ts-expect-error Reading the context requires narrowing on availability.
  const unnarrowed: string = history.blockedHistContext;
  // @ts-expect-error Destructuring the context cannot skip the availability check.
  const { blockedHistContext } = history;
  // @ts-expect-error An unavailable result cannot carry a context.
  const contextOnUnavailable: ReturnType<typeof headlineBlockedHistory> = { blockedHistAvailable: false, blockedHistSentence: '', blockedHistContext: '1.0d' };
  // @ts-expect-error An available result always carries its context.
  const missingContext: ReturnType<typeof headlineBlockedHistory> = { blockedHistAvailable: true, blockedHistSentence: '' };
  // @ts-expect-error The project flag is a boolean.
  headlineBlockedHistory(rows, 'true');
}
