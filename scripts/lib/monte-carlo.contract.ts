// Compile-only calls use the production calculation boundary, without stand-ins.
const mcContractCounts: readonly number[] = [0, 2, 4];
const mcContractScope: Readonly<{ lo: number; hi: number }> = { lo: 2, hi: 4 };
const mcContractSplit: Readonly<{ lo: number; hi: number }> = { lo: 1, hi: 2 };
const mcContractRandom: () => number = () => .5;
const mcContractMany: MCHowManyResult | null = calculateMonteCarloHowMany(3, mcContractCounts, 8, mcContractRandom);
const mcContractWhen: MCWhenResult | null = calculateMonteCarloWhen(mcContractScope, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
calculateMonteCarloWhen(null, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
calculateMonteCarloWhen(undefined, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
if (mcContractMany) {
  const mcContractManyBound: number = mcContractMany.p95;
  const mcContractManySamples: number[] = mcContractMany.samples;
}
if (mcContractWhen) {
  const mcContractWhenBound: number | null = mcContractWhen.p95;
  const mcContractWhenSamples: number[] = mcContractWhen.samples;
  const mcContractRunaway: number = mcContractWhen.runawayFraction;
  // @ts-expect-error A confidence bound can be beyond the horizon.
  const mcContractRequiredBound: number = mcContractWhen.p95;
}

// @ts-expect-error Days are numeric.
calculateMonteCarloHowMany('3', mcContractCounts, 8, mcContractRandom);
// @ts-expect-error The daily pool contains numbers.
calculateMonteCarloHowMany(3, ['2'], 8, mcContractRandom);
// @ts-expect-error The simulation count is numeric.
calculateMonteCarloHowMany(3, mcContractCounts, '8', mcContractRandom);
// @ts-expect-error Randomness is a callable dependency.
calculateMonteCarloHowMany(3, mcContractCounts, 8, .5);
// @ts-expect-error Random draws are numbers.
calculateMonteCarloHowMany(3, mcContractCounts, 8, () => '0.5');
// @ts-expect-error Randomness has no ambient default.
calculateMonteCarloHowMany(3, mcContractCounts, 8);
// @ts-expect-error Pool and simulation count have no defaults.
calculateMonteCarloHowMany(3);
// @ts-expect-error An empty pool can make the whole result unavailable.
const mcContractRequiredMany: MCHowManyResult = calculateMonteCarloHowMany(3, mcContractCounts, 8, mcContractRandom);

// @ts-expect-error Scope is numeric or a numeric range.
calculateMonteCarloWhen('20', mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
// @ts-expect-error Range bounds are numeric.
calculateMonteCarloWhen({ lo: '2', hi: 4 }, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
// @ts-expect-error Both range bounds are required.
calculateMonteCarloWhen({ lo: 2 }, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);
// @ts-expect-error The daily pool contains numbers.
calculateMonteCarloWhen(20, ['2'], 8, 1000, mcContractSplit, mcContractRandom);
// @ts-expect-error The simulation count is numeric.
calculateMonteCarloWhen(20, mcContractCounts, '8', 1000, mcContractSplit, mcContractRandom);
// @ts-expect-error The horizon is numeric days.
calculateMonteCarloWhen(20, mcContractCounts, 8, '1000', mcContractSplit, mcContractRandom);
// @ts-expect-error Split rate is a numeric range.
calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, 1, mcContractRandom);
// @ts-expect-error Both split bounds are numeric.
calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, { lo: 1, hi: '2' }, mcContractRandom);
// @ts-expect-error Randomness is a callable dependency.
calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, mcContractSplit, .5);
// @ts-expect-error Random draws are numbers.
calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, mcContractSplit, () => '0.5');
// @ts-expect-error Randomness has no ambient default.
calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, mcContractSplit);
// @ts-expect-error Horizon and split dependencies have no defaults.
calculateMonteCarloWhen(20, mcContractCounts, 8);
// @ts-expect-error The whole forecast can be unavailable.
const mcContractRequiredWhen: MCWhenResult = calculateMonteCarloWhen(20, mcContractCounts, 8, 1000, mcContractSplit, mcContractRandom);

// @ts-expect-error The pure compiler project excludes browser state.
state.mcThroughputScale;
// @ts-expect-error The pure compiler project excludes the page.
document.title;
