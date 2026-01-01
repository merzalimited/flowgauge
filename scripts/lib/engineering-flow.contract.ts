// Compile-only probes call the actual engineering-flow record producers and the shared trend, with no runtime stand-ins.
function checkEngineeringRecordExchange(source: GithubRepositorySource, readAtMs: number, windowDays: number) {
  type ReviewCoverage = ReturnType<typeof reviewResponseRecords>['coverage'][number];
  type ChangeCoverage = ReturnType<typeof changeLeadTimeRecords>['coverage'][number];
  type DeploymentCoverage = ReturnType<typeof deploymentFrequencyRecords>['coverage'][number];
  const range = state.dateRange;
  const members = githubRepositoryMembers(source);
  const review = reviewResponseRecords(members, range, readAtMs);
  const change = changeLeadTimeRecords(members, range);
  const deployment = deploymentFrequencyRecords(members, range);
  const latestReadMs: number|null = change.readAtMs;
  for (const entry of review.coverage) {
    if (entry.status === 'read') {
      const capped: boolean = entry.capped;
      const oldest: string|null = entry.oldestCreatedAt;
    } else {
      const reason: 'not-read'|'access'|'read-failed'|'request-cap'|'budget' = entry.reason;
      const reset: string|null = entry.reset;
    }
  }
  for (const entry of change.coverage) {
    if (entry.status === 'read') {
      const capped: number = entry.statusesCapped;
    } else if (entry.status === 'no-production') {
      const capped: boolean = entry.capped;
    } else if (entry.reason === 'not-read') {
      const reset: null = entry.reset;
    } else {
      const missing: string[] = entry.deploymentsMissing;
    }
  }
  for (const entry of deployment.coverage) {
    if (entry.status === 'read') {
      const week = entry.weeks[0];
      const start: Date = week.start;
      const count: number = week.count;
      const partial: boolean = week.partial;
      // @ts-expect-error A read week always says whether its span is partial.
      const badWeek: typeof week = { start, count, countedFromMs: 0, countedToMs: 0 };
    } else if (entry.status === 'unavailable' && entry.reason !== 'not-read' && entry.reason !== 'success-dates-missing') {
      const missing: string[] = entry.deploymentsMissing;
    }
  }
  // @ts-expect-error Unavailable review coverage has no capped flag until it is narrowed to a read.
  review.coverage[0].capped;
  // @ts-expect-error Change coverage has no statuses-capped count until it is narrowed to a read.
  change.coverage[0].statusesCapped;
  // @ts-expect-error Deployment coverage has no weeks until it is narrowed to a read.
  deployment.coverage[0].weeks;
  // @ts-expect-error A review read failure is one of the stored reasons, never another word.
  const badReason: ReviewCoverage = { repository: 'a/b', status: 'unavailable', reason: 'permission', reset: null };
  // @ts-expect-error Unavailable review coverage always names its reset.
  const noReset: ReviewCoverage = { repository: 'a/b', status: 'unavailable', reason: 'access' };
  // @ts-expect-error Unavailable change coverage from a failed read always names the deployments it missed.
  const noMissing: ChangeCoverage = { repository: 'a/b', status: 'unavailable', reason: 'permission', reset: null };
  // @ts-expect-error Unavailable deployment coverage from a failed read always names the deployments it missed.
  const noDeploymentMissing: DeploymentCoverage = { repository: 'a/b', status: 'unavailable', reason: 'budget', reset: null };
  // @ts-expect-error A repository member always names its repository.
  reviewResponseRecords([{ engineeringFlow: members[0].engineeringFlow }], range, readAtMs);
  const result = engineeringTrend(review.samples, readAtMs, windowDays);
  engineeringTrend(change.samples, readAtMs, windowDays);
  if (result.trend !== null) {
    const current: number = result.trend.currStat;
    const prior: number = result.trend.priorStat;
  } else {
    const reason: 'periods'|'samples'|'zero-baseline' = result.reason;
    const completeDays: number = result.completeDays;
    const currN: number = result.currN;
    const priorN: number = result.priorN;
  }
  // @ts-expect-error A trend is null when the evidence cannot support one, so it is read only after a check.
  result.trend.currStat;
  // @ts-expect-error The reason a trend is missing exists only when the trend is null.
  result.reason;
  // @ts-expect-error Sample durations are numeric days, never text.
  engineeringTrend([{ days: '3', at: 0, key: 'a/b#1' }], readAtMs, windowDays);
  const changes = members[0].engineeringFlow?.changes;
  if (changes?.status === 'read') {
    const merge = changes.merges[0];
    if (merge.trace === 'traced') {
      const deployedAt: string = merge.deployedAt;
    }
    // @ts-expect-error A traced merge always carries the instant it was deployed.
    const badMerge: GithubChangeMerge = { ...merge, trace: 'traced', deployedAt: null };
  }
  const reviews = members[0].engineeringFlow?.reviews;
  if (reviews?.status === 'read') {
    const pull = reviews.pullRequests[0];
    if (pull.state === 'OPEN') {
      const closedAt: null = pull.closedAt;
    }
    // @ts-expect-error An open pull request has no closing instant.
    const badPull: GithubEngineeringPull = { ...pull, state: 'OPEN', closedAt: '2026-01-01T00:00:00.000Z' };
  }
}

// Compile-only probes call the actual views, card text and chart adapters, with no runtime stand-ins.
function checkEngineeringViewExchange() {
  const review = reviewResponseView();
  const change = changeLeadView();
  const deployment = deploymentFrequencyView();
  type ReviewView = typeof review;
  type ChangeView = typeof change;
  type DeploymentChartView = Extract<typeof deployment, {gap: null}>;
  type Gap = NonNullable<(typeof deployment)['gap']>;
  const canvas = document.createElement('canvas');
  const histOptions: HistogramRenderOptions = {emptyMsg: {rest: 'x'}, xTitle: 'x'};
  const scatterOptions: ScatterRenderOptions = {emptyMsg: {rest: 'x'}, yTitle: 'x', tooltipSuffix: '', idPrefix: 'x', ariaLabel: 'x'};
  const trendWords = {of: 'reviews', timed: 'timed pull requests'};
  if (review.records !== null) {
    const { values, binRange } = durationHistogramBins(review.records.samples.map(sample => sample.days), review.unit);
    renderTimeHist('reviewResponseHist', canvas, values, {...histOptions, unit: review.unit, binRange});
    renderTimeScatter('reviewResponseScatter', [{key: 'x', label: 'x', color: 'x', fill: 'x', points: review.records.samples.map(sample => ({x: new Date(sample.at), y: sample.days, key: sample.key}))}], scatterOptions);
    const trendSentence: string = engineeringTrendSentence(review, trendWords);
    const footnote: string = reviewResponseFootnote(review);
    const entries: [string, string][] = reviewResponseEntries(review);
  }
  if (change.records !== null) {
    const { values, binRange } = durationHistogramBins(change.records.samples.map(sample => sample.days), change.unit);
    renderTimeHist('changeLeadHist', canvas, values, {...histOptions, unit: change.unit, binRange});
    renderTimeScatter('changeLeadScatter', [{key: 'x', label: 'x', color: 'x', fill: 'x', points: change.records.samples.map(sample => ({x: new Date(sample.at), y: sample.days, key: sample.key}))}], scatterOptions);
    const trendSentence: string = engineeringTrendSentence(change, trendWords);
    const footnote: string = changeLeadFootnote(change);
    const entries: [string, string][] = changeLeadEntries(change);
  }
  if (!deployment.gap) {
    const weeks = deployment.shown.weeks;
    const footnote: string = deploymentFrequencyFootnote(deployment);
    deferChartBuild('deploymentFrequency', deployment);
  }
  deferChartBuild('reviewResponseScatter', review);
  deferChartBuild('reviewResponseHist', review);
  deferChartBuild('changeLeadScatter', change);
  deferChartBuild('changeLeadHist', change);
  deferChartBuild('aging');
  const reviewRenderers: ((view: ReviewView) => void)[] = [renderReviewResponseScatter, renderReviewResponseHist];
  const changeRenderers: ((view: ChangeView) => void)[] = [renderChangeLeadScatter, renderChangeLeadHist];
  const deploymentRenderer: (view: DeploymentChartView) => void = renderDeploymentFrequencyChart;
  const reviewText: {trend: string|null; footnote: string; entries: [string, string][]}|null = reviewResponseCardText(review);
  const changeText: {trend: string|null; footnote: string; entries: [string, string][]}|null = changeLeadCardText(change);
  const deploymentText: {footnote: string|null; entries: [string, string][]} = deploymentFrequencyCardText(deployment);
  const datedPoint: ScatterPoint = {x: new Date(0), y: 1};
  // @ts-expect-error A scatter point's x is a number or a Date, never text.
  const textPoint: ScatterPoint = {x: '2026-01-01', y: 1};
  // @ts-expect-error Unavailable review evidence has no records until it is narrowed to a read.
  renderTimeHist('reviewResponseHist', canvas, review.records.samples.map(sample => sample.days), histOptions);
  // @ts-expect-error Unavailable change evidence has no records until it is narrowed to a read.
  renderTimeScatter('changeLeadScatter', [{key: 'x', label: 'x', color: 'x', fill: 'x', points: change.records.samples.map(sample => ({x: new Date(sample.at), y: sample.days}))}], scatterOptions);
  // @ts-expect-error A deployment view has no weeks until it is narrowed to the one with no gap.
  deployment.shown.weeks;
  // @ts-expect-error The review footnote reads records, so it takes only a view narrowed to a read.
  reviewResponseFootnote(review);
  // @ts-expect-error The change footnote reads records, so it takes only a view narrowed to a read.
  changeLeadFootnote(change);
  // @ts-expect-error The deployment footnote reads weeks, so it takes only a view narrowed to the one with no gap.
  deploymentFrequencyFootnote(deployment);
  // @ts-expect-error The trend sentence reads records, so it takes only a view narrowed to a read.
  engineeringTrendSentence(review, trendWords);
  // @ts-expect-error The trend sentence reads records, so it takes only a view narrowed to a read.
  engineeringTrendSentence(change, trendWords);
  if (review.records === null) {
    const { gaps, ...withoutGaps } = review;
    // @ts-expect-error A review view always lists the gaps that explain what was not read.
    renderReviewResponseScatter(withoutGaps);
  }
  if (change.records === null) {
    const { absent, ...withoutAbsent } = change;
    // @ts-expect-error A change view always says whether production deployments are absent.
    renderChangeLeadHist(withoutAbsent);
  }
  if (!deployment.gap) {
    const { gap, ...withoutGap } = deployment;
    // @ts-expect-error A deployment view always carries its gap, null when the chart can draw.
    renderDeploymentFrequencyChart(withoutGap);
  }
  // @ts-expect-error A gap always says what to do next.
  const noNext: Gap = {lead: 'x'};
  // @ts-expect-error A histogram always says what to show when it has no values.
  renderTimeHist('reviewResponseHist', canvas, [], {xTitle: 'x'});
  // @ts-expect-error A review or change chart is deferred with the view it will draw.
  deferChartBuild('reviewResponseScatter');
  // @ts-expect-error The change histogram is deferred with a change view, not a review view.
  deferChartBuild('changeLeadHist', review);
}
