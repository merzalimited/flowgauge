// Compile-only calls exercise the checked browser forecast exchange.
const mcContractCounts: readonly number[] = [0, 2, 4];
const mcContractScope: Readonly<{ lo: number; hi: number }> = { lo: 2, hi: 4 };
const mcContractSplit: Readonly<{ lo: number; hi: number }> = { lo: 1, hi: 2 };

// @ts-expect-error Browser adapters require numeric daily counts.
monteCarloHowMany(3, 8, ['2']);
// @ts-expect-error Browser adapters require numeric scope or a numeric range.
monteCarloWhen('20', 8, [2]);


const mcBrowserMany: MCHowManyResult|null = monteCarloHowMany(3, 8, mcContractCounts);
const mcBrowserWhen: MCWhenResult|null = monteCarloWhen(mcContractScope, 8, mcContractCounts);
monteCarloWhen(null);
monteCarloWhen(undefined);
const mcProducedCounts: MCPoolCounts = getMCForecastCounts();
const mcProducedScaledCounts: readonly number[] = getMCSimCountsFor(mcProducedCounts);
buildMCPoolCounts(state.filtered, 'day', {from: new Date(), to: null});
commitMCBrush(new Date(), new Date(), 14);
commitMCBrush(null, undefined);
state.mcSamplingWindow = {from: new Date(), to: new Date(), preset: null};
state.dateRange = {from: null, to: new Date()};
state.mcSplitRate = mcContractSplit;
const mcMemoMany: MCHowManyResult|null = mcMemoizedSim('howMany', 'many', () => ({p50: 0, p70: 0, p85: 0, p95: 0, samples: [0]}));
const mcMemoSprint: MCHowManyResult|null = mcMemoizedSim('sprint', 'sprint', () => null);
const mcMemoWhen: MCWhenResult|null = mcMemoizedSim('when', 'when', () => ({p50: 1, p70: 2, p85: 3, p95: null, samples: [1, 2, 3], runawayFraction: .1}));
renderMCHowMany(false, () => 'pool', '');
renderMCSprintCommitment(false, () => 'pool');
renderMCWhen(false, mcContractScope, '2-4', () => 'pool', '');
if (mcBrowserMany) {
  const mcBrowserManyBound: number = mcBrowserMany.p95;
}
if (mcBrowserWhen) {
  const mcBrowserWhenBound: number|null = mcBrowserWhen.p95;
  // @ts-expect-error A production When bound can be beyond the horizon.
  const mcBrowserRequiredWhenBound: number = mcBrowserWhen.p95;
}
// @ts-expect-error A whole browser HowMany result can be unavailable.
const mcBrowserRequiredMany: MCHowManyResult = monteCarloHowMany(3);
// @ts-expect-error A whole browser When result can be unavailable.
const mcBrowserRequiredWhen: MCWhenResult = monteCarloWhen(20);
// @ts-expect-error Real scaled-count input remains numeric.
getMCSimCountsFor(['2']);
// @ts-expect-error An actual pool producer has numeric entries.
const mcStringPool: readonly string[] = getMCForecastCounts();
// @ts-expect-error Window construction needs Date bounds.
commitMCBrush('2026-01-01', new Date());
// @ts-expect-error Committed sampling-window bounds cannot be null.
state.mcSamplingWindow = {from: null, to: new Date()};
// @ts-expect-error Committed sampling-window bounds are Dates.
state.mcSamplingWindow = {from: new Date(), to: '2026-01-01'};
// @ts-expect-error Global interactive window bounds are Dates or null.
state.dateRange.from = '2026-01-01';
// @ts-expect-error Actual split presets have numeric bounds.
state.mcSplitRate = {lo: 1, hi: '2'};
// @ts-expect-error The split-preset producer has numeric bounds.
const mcStringSplit: {lo: string, hi: number} = MC_SPLIT_PRESETS['1-2'];
// @ts-expect-error A When result with a null percentile cannot feed a HowMany memo side.
mcMemoizedSim('howMany', 'wrong-many', () => ({p50: 1, p70: 2, p85: 3, p95: null, samples: [1, 2, 3], runawayFraction: .1}));
// @ts-expect-error A HowMany result without runawayFraction cannot feed the When memo side.
mcMemoizedSim('when', 'wrong-when', () => ({p50: 0, p70: 0, p85: 0, p95: 0, samples: [0]}));

// @ts-expect-error The window object is required even though its bounds can be null.
withinChartWindow(state.rows[0], null);
// @ts-expect-error The answer ladder supports only the four confidence percentiles.
const mcUnsupportedLadderPercentile: typeof MC_LADDER_ORDER[number] = 99;
// @ts-expect-error The marker order supports only the four confidence percentiles.
const mcUnsupportedMarkerPercentile: typeof MC_MARKER_ORDER[number] = 99;

// Actual bucket producers retain Date starts, numeric counts and optional truncation metadata.
const throughputContractRows: readonly NormalizedIssue[] = state.rows;
const throughputContractZero: ThroughputBuckets = [{date: new Date(2025, 0, 6), count: 0}];
throughputContractZero.dropped = 0;
const throughputContractOptions: ThroughputBucketOptions = {extendToCoverage: true, cutoffMs: 0, floorMs: 0};
const throughputProducedBuckets: ThroughputBuckets = throughputBucketsForRows(throughputContractRows, 'day', throughputContractOptions);
const throughputWrappedBuckets: ThroughputBuckets = throughputBuckets(throughputContractRows, {period: 'week', workflowConfig: dashboardWorkflowConfig(), ...throughputContractOptions});
const throughputProducedDate: Date = throughputProducedBuckets[0].date;
const throughputWrappedDate: Date = throughputWrappedBuckets[0].date;
const throughputProducedCount: number = throughputProducedBuckets[0].count;
const throughputWrappedCount: number = throughputWrappedBuckets[0].count;
const throughputProducedDropped: number|undefined = throughputProducedBuckets.dropped;
const throughputWrappedDropped: number|undefined = throughputWrappedBuckets.dropped;
throughputBuckets();
throughputBuckets([], {});
throughputBuckets(undefined, {period: 'day'});
throughputBucketsForRows([], 'week');
throughputBucketsForRows([], 'day', {});
// Only exact 'day' selects daily buckets; raw restored periods deliberately remain accepted.
throughputBucketsForRows([], {restored: 'period'});
throughputBucketsForRows([], undefined);
throughputBuckets([], {period: 0});
throughputBuckets([], {period: {restored: 'period'}});
monteCarloHowMany(3, 8, throughputWrappedBuckets.map(bucket => bucket.count));
monteCarloWhen(20, 8, throughputProducedBuckets.map(bucket => bucket.count));
// @ts-expect-error Bucket starts are Dates.
const throughputStringDate: ThroughputBuckets = [{date: '2025-01-06', count: 0}];
// @ts-expect-error Bucket counts remain numeric, including zero.
const throughputStringCount: ThroughputBuckets = [{date: new Date(), count: '0'}];
// @ts-expect-error Truncation metadata remains numeric.
throughputContractZero.dropped = '0';
// @ts-expect-error The actual producer requires normalized rows.
throughputBucketsForRows(['row'], 'day');
// @ts-expect-error The actual wrapper requires normalized rows.
throughputBuckets(['row']);
// @ts-expect-error Producer cutoffs use epoch milliseconds.
throughputBucketsForRows([], 'day', {cutoffMs: new Date()});
// @ts-expect-error Wrapper floors use epoch milliseconds.
throughputBuckets([], {floorMs: new Date()});
// @ts-expect-error Coverage extension is a boolean.
throughputBucketsForRows([], 'day', {extendToCoverage: 'true'});
// @ts-expect-error Wrapper coverage extension is also a boolean.
throughputBuckets([], {extendToCoverage: 'true'});
// @ts-expect-error Actual produced counts cannot feed a string series.
const throughputStringCounts: string[] = throughputBucketsForRows([], 'day').map(bucket => bucket.count);
// @ts-expect-error Actual wrapped counts cannot feed a string series.
const throughputWrappedStringCounts: string[] = throughputBuckets().map(bucket => bucket.count);
