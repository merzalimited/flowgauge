// Compile-only calls use the production globals, with no runtime stand-ins.
const percentileSample: readonly number[] = [10, 20, 30];
const percentileRanks: readonly number[] = [50, 85, 95];
function checkGenericPercentileRank(percentileRank: number) {
  const sortedQuantile: number | undefined = quantileOfSorted(percentileSample, percentileRank);
  const singlePercentile: number | undefined = percentile(percentileSample, percentileRank);
  const multiplePercentiles: Array<number | undefined> = percentiles(percentileSample, percentileRanks);
  const censoredQuantile: number | undefined = censoredPercentile(percentileSample, 5, percentileRank);
  quantileOfSorted([], percentileRank);
  percentile([], percentileRank);
  percentiles([], []);
  censoredPercentile([], 0, percentileRank);
  quantileOfSorted([NaN, Infinity], NaN);
  percentile([NaN, Infinity], Infinity);
  percentiles([NaN, Infinity], [NaN, Infinity]);
  censoredPercentile(percentileSample, 5, NaN);

  // @ts-expect-error A rank is a numeric percentage.
  quantileOfSorted(percentileSample, '85');
  // @ts-expect-error Quantile samples contain numbers.
  quantileOfSorted(['10'], percentileRank);
  // @ts-expect-error A rank is a numeric percentage.
  percentile(percentileSample, '85');
  // @ts-expect-error Percentile samples contain numbers.
  percentile(['10'], percentileRank);
  // @ts-expect-error Requested ranks are numeric percentages.
  percentiles(percentileSample, ['85']);
  // @ts-expect-error Multiple-percentile samples contain numbers.
  percentiles(['10'], percentileRanks);
  // @ts-expect-error The full censored sample count is numeric.
  censoredPercentile(percentileSample, '5', percentileRank);
  // @ts-expect-error Censored survivors contain numbers.
  censoredPercentile(['10'], 5, percentileRank);
  // @ts-expect-error A censored rank is a numeric percentage.
  censoredPercentile(percentileSample, 5, '85');
  // @ts-expect-error Direct quantile access can return undefined.
  const requiredQuantile: number = quantileOfSorted([], percentileRank);
  // @ts-expect-error A scalar percentile can return undefined.
  const requiredPercentile: number = percentile(percentileSample, percentileRank);
  // @ts-expect-error Multiple percentile results can contain undefined.
  const requiredPercentiles: number[] = percentiles(percentileSample, percentileRanks);
  // @ts-expect-error A censored quantile can return undefined.
  const requiredCensoredQuantile: number = censoredPercentile(percentileSample, 5, percentileRank);
}
const fixedPercentile: number = percentile(percentileSample, 85);
const fixedPercentileLadder: [number, number, number, number, number] = percentiles(percentileSample, [50, 70, 85, 95, 98]);

const agingPercentileTuple: [number, number, number] = percentiles(percentileSample, [50, 85, 95]);
const emptyAgingPercentileTuple: [number, number, number] = percentiles([], [50, 85, 95]);
const agingPercentile50: number = agingPercentileTuple[0];
const agingPercentile85: number = agingPercentileTuple[1];
const agingPercentile95: number = agingPercentileTuple[2];
const emptyAgingPercentile50: number = emptyAgingPercentileTuple[0];
const emptyAgingPercentile85: number = emptyAgingPercentileTuple[1];
const emptyAgingPercentile95: number = emptyAgingPercentileTuple[2];
// @ts-expect-error The three-rank request produces exactly three values.
const agingFourthPercentile = agingPercentileTuple[3];
