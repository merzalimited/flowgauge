// ============================================================================
// ENGINEERING FLOW CHARTS: the Review Response Time, Change Lead Time and Deployment Frequency charts
// ============================================================================
// Draws each card's scatter, histogram or weekly bars from the view 19d read, as that card's deferred bindArg.
// A view that read nothing hands the shared renderers no values, so renderTimeScatter's and renderTimeHist's
// empty guards destroy the charts, hide the takeaway and write the view's message.

const REVIEW_RESPONSE_NOUNS = { one: 'pull request', many: 'pull requests' };

/** @param {DurationUnit} unit */
function reviewResponseScatterAriaLabel(unit) {
  return `Review response time scatter plot: each timed pull request's time from ready for review to its first review in ${unit}, by first review date.`;
}

/** @param {ReviewResponseView} view */
function renderReviewResponseScatter(view) {
  if (deferChartBuild('reviewResponseScatter', view)) return;
  const samples = view.records ? view.records.samples : [];
  const groups = samples.length ? [{ key: '__all', label: 'All pull requests', color: chartAccentHex(), fill: chartAccentRgba(0.55), shape: 'circle',
    points: samples.map(sample => ({ x: new Date(sample.at), y: sample.days, key: sample.key })) }] : [];
  renderTimeScatter('reviewResponseScatter', groups, {
    emptyMsg: reviewResponseEmptyMessage(view),
    yTitle: `Review response time (${view.unit})`,
    xTitle: 'First review date',
    unit: view.unit,
    tooltipSuffix: '',
    nouns: REVIEW_RESPONSE_NOUNS,
    idPrefix: 'reviewResponse',
    ariaLabel: reviewResponseScatterAriaLabel(view.unit),
    // Hours mode shows the first day, like the histogram's 24h+ overflow; longer responses pin at the top.
    ceiling: view.unit === 'hours' ? HOURS_BELOW_DAYS : undefined,
  });
}

/** @param {ReviewResponseView} view */
function renderReviewResponseHist(view) {
  if (deferChartBuild('reviewResponseHist', view)) return;
  const days = view.records ? view.records.samples.map(sample => sample.days) : [];
  const { values, binRange } = durationHistogramBins(days, view.unit);
  renderTimeHist('reviewResponseHist', /** @type {HTMLCanvasElement} */ (document.getElementById('reviewResponseHist')), values, {
    emptyMsg: reviewResponseEmptyMessage(view),
    xTitle: `Review response time bucket (${view.unit})`,
    countTitle: 'Number of pull requests',
    countLabel: 'Pull requests',
    takeawayId: 'reviewResponseTakeaway',
    unit: view.unit,
    binRange,
    takeawayDescription: '85% of timed pull requests received a first review within this time of becoming ready',
    ariaLabel: `Review response time distribution histogram. Stacked labels show the ${view.unit.slice(0, -1)} value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range.`,
  });
}

const CHANGE_LEAD_NOUNS = { one: 'commit', many: 'commits' };

/** @param {DurationUnit} unit */
function changeLeadScatterAriaLabel(unit) {
  return `Change lead time scatter plot: each timed commit's time from its committer date to the production deployment that shipped it in ${unit}, by deployment date.`;
}

/** @param {ChangeLeadView} view */
function renderChangeLeadScatter(view) {
  if (deferChartBuild('changeLeadScatter', view)) return;
  const samples = view.records ? view.records.samples : [];
  const groups = samples.length ? [{ key: '__all', label: 'All commits', color: chartAccentHex(), fill: chartAccentRgba(0.55), shape: 'circle',
    points: samples.map(sample => ({ x: new Date(sample.at), y: sample.days, key: sample.key })) }] : [];
  renderTimeScatter('changeLeadScatter', groups, {
    emptyMsg: changeLeadEmptyMessage(view),
    yTitle: `Change lead time (${view.unit})`,
    xTitle: 'Deployment date',
    unit: view.unit,
    tooltipSuffix: '',
    nouns: CHANGE_LEAD_NOUNS,
    idPrefix: 'changeLead',
    ariaLabel: changeLeadScatterAriaLabel(view.unit),
    // Hours mode shows the first day, like the histogram's 24h+ overflow; longer lead times pin at the top.
    ceiling: view.unit === 'hours' ? HOURS_BELOW_DAYS : undefined,
  });
}

/** @param {ChangeLeadView} view */
function renderChangeLeadHist(view) {
  if (deferChartBuild('changeLeadHist', view)) return;
  const days = view.records ? view.records.samples.map(sample => sample.days) : [];
  const { values, binRange } = durationHistogramBins(days, view.unit);
  renderTimeHist('changeLeadHist', /** @type {HTMLCanvasElement} */ (document.getElementById('changeLeadHist')), values, {
    emptyMsg: changeLeadEmptyMessage(view),
    xTitle: `Change lead time bucket (${view.unit})`,
    countTitle: 'Number of commits',
    countLabel: 'Commits',
    takeawayId: 'changeLeadTakeaway',
    unit: view.unit,
    binRange,
    takeawayDescription: '85% of timed commits reached production within this time',
    ariaLabel: `Change lead time distribution histogram. Stacked labels show the ${view.unit.slice(0, -1)} value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range.`,
  });
}

/** @param {DeploymentFrequencyView} view */
function renderDeploymentFrequencyChart(view) {
  const ctx = /** @type {HTMLCanvasElement} */ (document.getElementById('deploymentFrequencyChart'));
  if (view.gap) {
    renderEmpty('deploymentFrequency', ctx, { lead: view.gap.lead, rest: view.gap.next });
    return;
  }
  if (deferChartBuild('deploymentFrequency', view)) return;
  const { weeks, capped } = view.shown;
  const resetScroll = prepareFlowBarViewport('deploymentFrequency', ctx, weeks.map(week => week.start), 'week');
  const dataset = flowBarDataset('Successful production deployments', weeks.map(week => ({ x: week.start, y: week.count })),
    weeks.map(week => chartAccentRgba(week.partial ? 0.30 : 0.75)), chartAccentHex());
  const chart = upsertChart('deploymentFrequency', ctx, {
    type: 'bar',
    data: { datasets: [dataset] },
    options: {
      responsive: true, maintainAspectRatio: false,
      devicePixelRatio: flowBarDevicePixelRatio,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: {
          /** @param {{dataIndex: number}[]} items */
          title: items => `Week of ${formatScopeDate(weeks[items[0].dataIndex].start)}`,
          /** @param {{parsed: {y: number}}} item */
          label: item => ` ${plural(item.parsed.y, 'successful production deployment')}`,
          /** @param {{dataIndex: number}[]} items */
          afterBody: items => {
            const week = weeks[items[0].dataIndex];
            return [
              week.partial && `Partial week: counted ${formatScopeDate(new Date(week.countedFromMs))} to ${formatScopeDate(new Date(week.countedToMs))}.`,
              capped && 'Observed count; may be incomplete.',
            ].filter(Boolean);
          },
        } },
      },
      scales: flowBarTimeAxis('week', 'Week (first success date)', 'Successful production deployments'),
    },
  });
  if (resetScroll) /** @type {HTMLElement} */ (chart.canvas.closest('.flow-bar-viewport')).scrollLeft = 0;
}

// The strip repeats the inspector's observations. An empty slot is a real zero.
/** @param {number[]} values @param {string} label @param {boolean[]} [partial] */
function engineeringBars(values, label, partial = []) {
  if (!values.length) return '';
  const max = Math.max(...values);
  return html`<span class="engineering-bars" role="img" aria-label="${label}">${values.map((value, index) =>
    html`<span class="${partial[index] ? 'partial' : ''}" style="height:${max ? value / max * 100 : 0}%"></span>`)}
  </span>`;
}

/** @param {number} percent */
function engineeringRing(percent) {
  return html`<span class="engineering-ring" aria-hidden="true" style="background-image:conic-gradient(var(--accent-4) ${percent}%, var(--border) 0)"></span>`;
}

/** @param {HTMLElement} body */
function resizeEngineeringCharts(body) {
  for (const canvas of body.querySelectorAll('canvas')) {
    Chart.getChart(canvas)?.resize();
  }
}
