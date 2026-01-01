// Compile-only calls use the production globals, with no runtime stand-ins.

function checkDurationDisplayExchange(days: readonly number[], unit: DurationUnit) {
  const samples = [{ value: 1 }];
  const displayUnit: DurationUnit = durationDisplayUnit(samples);
  const figure: string = fmtDuration(1, displayUnit);
  const step: number = niceStep(3);
  const ceiling: number = HOURS_BELOW_DAYS;
  const { values, binRange } = durationHistogramBins(days, unit);
  const histogram = computeAdaptiveHistogram(values, undefined, binRange);
  const bins: number[] = histogram.bins;
  const labels: string[] = histogram.labels;
  computeAdaptiveHistogram(days);
  computeAdaptiveHistogram(days, 10, { binSize: 1, visibleMax: 24 });
  // @ts-expect-error A display unit is hours or days.
  fmtDuration(1, 'weeks');
  // @ts-expect-error A display unit is hours or days.
  durationHistogramBins(days, 'weeks');
  // @ts-expect-error The chosen unit is never any other unit.
  const weeks: 'weeks' = durationDisplayUnit(samples);
  // @ts-expect-error Series samples carry numeric durations.
  durationDisplayUnit([{ value: '8' }]);
  // @ts-expect-error A formatted duration starts from numeric days.
  fmtDuration('1', unit);
  // @ts-expect-error Histogram values are numeric.
  computeAdaptiveHistogram(['1']);
  // @ts-expect-error Duration values are numeric.
  durationHistogramBins(['1'], unit);
  // @ts-expect-error Bin sizes are numeric.
  computeAdaptiveHistogram(days, undefined, { binSize: '1', visibleMax: 24 });
  // @ts-expect-error A bin range carries both fields.
  computeAdaptiveHistogram(days, undefined, { binSize: 1 });
  // @ts-expect-error Days mode has no fixed bin range.
  const requiredRange: HistogramBinRange = binRange;
  // @ts-expect-error Bins are counts, not text.
  const textBins: string[] = histogram.bins;
}
