// Compile-only calls exercise the actual payload store and chart mount boundary.
const chartPayloadHistogram = {
  p50: 1, p70: 2, p85: 3, p95: 4, binSize: 1, visibleMax: 5, numVisibleBins: 5,
  overflowLabel: '5+', unitSuffix: 'd',
};
// @ts-expect-error Histogram percentile values remain numeric at the real payload store.
chartRenderPayload.leadHist = { ...chartPayloadHistogram, p95: '4' };
// @ts-expect-error The actual mount requires an array of datasets.
upsertChart('leadHist', document.createElement('canvas'), { type: 'bar', data: { datasets: 'invalid' } });

chartRenderPayload.leadHist = chartPayloadHistogram;
chartRenderPayload.cycleHist = chartPayloadHistogram;
const chartPayloadForecast: MCDistributionRenderPayload = {
  percentileMarkers: [{val: 4, pct: 85, color: '#fff', label: '85%'}, {val: 6, color: '#fff', label: 'your date'}],
  title: 'Forecast', min: 0, binSize: 1, numBins: 7, safeSide: 'right',
};
chartRenderPayload.mcHowManyChart = {...chartPayloadForecast, safeSide: 'left'};
chartRenderPayload.mcWhenChart = chartPayloadForecast;
const chartPayloadGroups: ScatterGroup[] = [{
  key: 'Task', label: 'Task', color: '#fff', fill: '#fff', points: [{x: 1, y: 2}],
}];
const chartPayloadOverlays = buildScatterOverlays(chartPayloadGroups);
const chartPayloadCombined: CombinedScatterRenderPayload = {
  overlays: chartPayloadOverlays, clippedCaption: '', unit: 'hours',
};
chartRenderPayload.leadScatter = chartPayloadCombined;
chartRenderPayload.cycleScatter = chartPayloadCombined;
const chartPayloadPanelKey: ScatterPanelPayloadKey = `leadScatter::${String('arbitrary::group')}`;
chartRenderPayload[chartPayloadPanelKey] = {overlays: capScatterOverlays(chartPayloadOverlays, 1), clippedCount: 2, capTier: 'rank'};
chartRenderPayload['cycleScatter::group'] = {overlays: chartPayloadOverlays, clippedCount: 0, capTier: 'rank', unit: 'days'};
chartRenderPayload.aging = agingPayload;
chartRenderPayload.mcThroughputStrip = {buckets: [{date: new Date(), count: 2}], period: 'day', drag: null};
chartRenderPayload.mcThroughputStrip = {buckets: [], period: 'week', drag: {x0: 2, x1: 4}};
const chartPayloadOptional: HistogramRenderPayload|undefined = chartRenderPayload.leadHist;
const chartPayloadAbsent: ChartRenderPayload = {};
// @ts-expect-error A missing entry cannot be consumed as available.
const chartPayloadRequired: HistogramRenderPayload = chartPayloadAbsent.cycleHist;
// @ts-expect-error The map has no unchecked string index.
chartRenderPayload.arbitrary = chartPayloadHistogram;
// @ts-expect-error Forecast markers cannot occupy a histogram entry.
chartRenderPayload.leadHist = chartPayloadForecast;
// @ts-expect-error Histogram fields cannot occupy a forecast entry.
chartRenderPayload.mcWhenChart = chartPayloadHistogram;
// @ts-expect-error Forecast markers are numeric.
chartRenderPayload.mcHowManyChart = {...chartPayloadForecast, percentileMarkers: [{val: '4', color: '#fff', label: '85%'}]};
// @ts-expect-error Forecast safety direction is bounded.
chartRenderPayload.mcWhenChart = {...chartPayloadForecast, safeSide: 'top'};
// @ts-expect-error Scatter units retain the duration display units.
chartRenderPayload.leadScatter = {...chartPayloadCombined, unit: 'weeks'};
// @ts-expect-error Overlay values are numeric.
chartRenderPayload.cycleScatter = {...chartPayloadCombined, overlays: [{aggregate: true, bands: [{p: 85, val: '4', color: '#fff', dash: [4, 4]}]}]};
// @ts-expect-error A combined payload has no rank cap.
chartRenderPayload.cycleScatter = {...chartPayloadCombined, capTier: 'rank'};
// @ts-expect-error A panel requires its own clipped count and rank cap.
chartRenderPayload[chartPayloadPanelKey] = chartPayloadCombined;
// @ts-expect-error Panel clipped counts are numeric.
chartRenderPayload[chartPayloadPanelKey] = {overlays: chartPayloadOverlays, clippedCount: '2', capTier: 'rank'};
// @ts-expect-error Panel keys start with a base scatter name.
const chartPayloadInvalidPanel: ScatterPanelPayloadKey = 'leadHist::group';
// @ts-expect-error The strip uses day or week buckets.
chartRenderPayload.mcThroughputStrip = {buckets: [], period: 'month', drag: null};
// @ts-expect-error Bucket starts remain Dates.
chartRenderPayload.mcThroughputStrip = {buckets: [{date: '2026-01-01', count: 2}], period: 'day', drag: null};
// @ts-expect-error Bucket counts remain numeric.
chartRenderPayload.mcThroughputStrip = {buckets: [{date: new Date(), count: '2'}], period: 'day', drag: null};
// @ts-expect-error Drag coordinates remain numeric.
chartRenderPayload.mcThroughputStrip = {buckets: [], period: 'day', drag: {x0: '2', x1: 4}};
// @ts-expect-error Aging retains its nullable-band payload.
chartRenderPayload.aging = chartPayloadCombined;

const chartPayloadCanvas = document.createElement('canvas');
const chartPayloadMounted = upsertChart('leadHist', chartPayloadCanvas, {data: {labels: ['0'], datasets: [{type: 'bar', data: [1, 2]}]}});
upsertChart('cycleHist', chartPayloadCanvas, {type: 'bar', data: {datasets: [{data: []}]}, options: {animation: false}, plugins: []});
drawHistPercentileLines(chartPayloadMounted, 'cycleHist');
renderTimeHist('leadHist', chartPayloadCanvas, [1, 2], {emptyMsg: {rest: 'Empty'}, xTitle: 'Days'});
const chartPayloadBins = durationHistogramBins([1, 2], 'hours');
renderTimeHist('leadHist', chartPayloadCanvas, chartPayloadBins.values, {emptyMsg: {rest: 'Empty'}, xTitle: 'Hours', unit: 'hours', binRange: chartPayloadBins.binRange});
// @ts-expect-error A bin range carries both fields at the real renderer.
renderTimeHist('leadHist', chartPayloadCanvas, [1], {emptyMsg: {rest: 'Empty'}, xTitle: 'Hours', binRange: {binSize: 1}});
// @ts-expect-error Bin sizes stay numeric at the real renderer.
renderTimeHist('leadHist', chartPayloadCanvas, [1], {emptyMsg: {rest: 'Empty'}, xTitle: 'Hours', binRange: {binSize: '1', visibleMax: 24}});
// @ts-expect-error The renderer accepts the two display units only.
renderTimeHist('leadHist', chartPayloadCanvas, [1], {emptyMsg: {rest: 'Empty'}, xTitle: 'Weeks', unit: 'weeks'});
const chartPayloadScatterOptions: ScatterRenderOptions = {emptyMsg: {rest: 'Empty'}, yTitle: 'Days', tooltipSuffix: '', clickContext: 'leadtime', idPrefix: 'lead', ariaLabel: 'Lead'};
renderTimeScatter('leadScatter', chartPayloadGroups, chartPayloadScatterOptions);
renderScatterSmallMultiples('cycleScatter', document.createElement('div'), chartPayloadGroups, chartPayloadScatterOptions);
renderScatterEmpty('leadScatter', {rest: 'Empty'});
destroyScatterPanels('cycleScatter');
scatterGutterResizePlugin('resize', chartPayloadPanelKey);
renderMCDistribution('mcWhenChart', [1, 2], mcDistributionMarkers({p50: 1, p70: 2, p85: 3, p95: null}), 'Days', 'Runs', 'Forecast', 'right');
// @ts-expect-error Histogram renderers accept histogram keys only.
renderTimeHist('mcWhenChart', chartPayloadCanvas, [1], {emptyMsg: {rest: 'Empty'}, xTitle: 'Days'});
// @ts-expect-error Histogram drawers accept histogram payload keys only.
drawHistPercentileLines(chartPayloadMounted, 'leadScatter');
// @ts-expect-error Scatter renderers accept base scatter keys only.
renderTimeScatter(chartPayloadPanelKey, chartPayloadGroups, chartPayloadScatterOptions);
// @ts-expect-error Scatter points carry numeric durations.
renderTimeScatter('cycleScatter', [{...chartPayloadGroups[0], points: [{x: 1, y: '2'}]}], chartPayloadScatterOptions);
// @ts-expect-error Resize consumers accept only scatter keys.
scatterGutterResizePlugin('resize', 'leadHist');
// @ts-expect-error Distributions accept forecast keys only.
renderMCDistribution('leadHist', [1], [], 'Days', 'Runs', 'Forecast', 'right');
// @ts-expect-error Distribution samples remain numeric at the real renderer.
renderMCDistribution('mcHowManyChart', ['1'], [], 'Items', 'Runs', 'Forecast', 'left');
// @ts-expect-error Dataset data is an array even with opaque vendor properties.
upsertChart('cycleHist', chartPayloadCanvas, {data: {datasets: [{data: 'invalid'}]}});
// @ts-expect-error Per-dataset chart types are strings.
upsertChart('cycleHist', chartPayloadCanvas, {data: {datasets: [{type: 1, data: []}]}});
