// Compile-only calls connect normalized rows to the actual aging producers and consumers.
const agingImportContext: IssueImportContext = {
  inputFormat: 'snapshot', slashDateOrder: 'mdy',
  github: githubIssueLabelConfig(null, null, new Map(), new Map()),
};
const agingRows = mapImportedIssueRows([{
  Key: 'AGE-1', Created: '2025-01-01', Updated: '2025-01-09', Status: 'In Progress',
  'Custom field ([CHART] Time in Status)': 'todo_*:*_1_*:*_259200000',
}], agingImportContext);
const agingNow = new Date('2025-01-09');
for (const row of agingRows) {
  const age = getCommitmentAge(row, agingNow);
  const ageDays: number|null = age.days;
  const ageRecorded: boolean = age.recorded;
  const ageLive: boolean = age.includesLive;
  const workAge: number|null = workItemAgeDays(row, agingNow);
  // @ts-expect-error The actual adapter retains nullable duration results.
  const requiredAge: number = getCommitmentAge(row, agingNow).days;
  // @ts-expect-error Age metadata must include the recorded flag.
  const missingRecorded: ReturnType<typeof getCommitmentAge> = { days: 7, includesLive: true };
  // @ts-expect-error Age metadata must include the live flag.
  const missingLive: ReturnType<typeof getCommitmentAge> = { days: 7, recorded: true };
  // @ts-expect-error Recorded metadata is a boolean.
  const wrongRecorded: ReturnType<typeof getCommitmentAge> = { ...age, recorded: 'yes' };
  // @ts-expect-error Live metadata is a boolean.
  const wrongLive: ReturnType<typeof getCommitmentAge> = { ...age, includesLive: 1 };
}
const agedItems = agingWipItems(agingRows, agingNow);
const agingColumns = buildAgingColumns(agedItems);
for (const item of agedItems) {
  const age: number = item.age;
  const estimated: boolean = item.estimated;
  const includesLive: boolean = item.includesLive;
  const row: NormalizedIssue = item.row;
}
// @ts-expect-error The chart geometry consumes numeric ages from the real aged-item producer.
buildAgingColumns([{ ...agedItems[0], age: '7' }]);
// @ts-expect-error Recorded/live metadata remains boolean at the chart geometry input.
buildAgingColumns([{ ...agedItems[0], includesLive: 'yes' }]);
const agingActualBands = agingReferenceBands();
const agingScopedBands = agingReferenceBands(agingRows);
const agingActualUnit: DurationUnit = agingActualBands.unit;
if (agingActualBands.p50 != null) {
  const agingP50: number = agingActualBands.p50;
  const agingP85: number = agingActualBands.p85;
  const agingP95: number = agingActualBands.p95;
  const reason: null = agingActualBands.unavailableReason;
} else {
  const agingP85: null = agingActualBands.p85;
  const unit: 'days' = agingActualBands.unit;
  const reason: Exclude<CycleUnavailableReason, null> = agingActualBands.unavailableReason;
}
// @ts-expect-error Weeks are not a supported aging reference unit.
const agingWrongUnit: ReturnType<typeof agingReferenceBands> = { ...agingActualBands, unit: 'weeks' };
// @ts-expect-error Band values remain numeric or null, never text.
const agingWrongBand: ReturnType<typeof agingReferenceBands> = { ...agingActualBands, p85: '7' };
// @ts-expect-error A populated distribution cannot carry an unavailable reason.
const agingMixedAvailable: ReturnType<typeof agingReferenceBands> = { p50: 1, p85: 2, p95: 3, unit: 'hours', unavailableReason: 'below-coverage' };
// @ts-expect-error Unavailable bands keep all percentiles null.
const agingMixedUnavailable: ReturnType<typeof agingReferenceBands> = { p50: null, p85: 2, p95: null, unit: 'days', unavailableReason: 'below-coverage' };
// @ts-expect-error Unavailable bands keep days as their display unit.
const agingUnavailableHours: ReturnType<typeof agingReferenceBands> = { p50: null, p85: null, p95: null, unit: 'hours', unavailableReason: 'below-coverage' };
const agingSignal = computeAgingBeyondSle(agingRows);
computeAgingBeyondSle();
computeAgingBeyondSle(null);
if (agingSignal) {
  const fires: true = agingSignal.fires;
  const unit: DurationUnit = agingSignal.unit;
  const count: number = agingSignal.wipCount;
  const oldest: number = agingSignal.oldest;
  const ages: number[] = agingSignal.atRiskAges;
  const estimatedCount: number = agingSignal.estimatedCount;
  const oldestEstimated: boolean = agingSignal.oldestEstimated;
  agingBeyondSleDetail(agingSignal);
  agingBeyondSleViz(agingSignal);
  const { unit: omittedUnit, atRiskAges: omittedAges, ...legacySignal } = agingSignal;
  agingBeyondSleDetail(legacySignal);
  agingBeyondSleViz(legacySignal);
  // @ts-expect-error Card duration units stay bounded at the actual prose consumer.
  agingBeyondSleDetail({ ...agingSignal, unit: 'weeks' });
  // @ts-expect-error Card counts remain numeric.
  agingBeyondSleDetail({ ...agingSignal, watch: '2' });
  // @ts-expect-error The oldest card age remains numeric.
  agingBeyondSleDetail({ ...agingSignal, oldest: '7' });
  // @ts-expect-error Card thresholds remain numeric.
  agingBeyondSleDetail({ ...agingSignal, p85: null });
  // @ts-expect-error The actual bar consumer accepts numeric ages only.
  agingBeyondSleViz({ ...agingSignal, atRiskAges: ['7'] });
  // @ts-expect-error WIP population counts remain numeric.
  agingBeyondSleDetail({ ...agingSignal, wipCount: '3' });
  // @ts-expect-error A firing production signal always records true.
  const falseSignal: ReturnType<typeof computeAgingBeyondSle> = { ...agingSignal, fires: false };
}
renderAgingChart();
const agingPayload: AgingRenderPayload = {
  p50: agingActualBands.p50, p85: agingActualBands.p85, p95: agingActualBands.p95,
  unit: agingActualBands.unit, layout: agingColumns, hasEstimated: agedItems.some(item => item.estimated),
};
chartRenderPayload.aging = agingPayload;
// @ts-expect-error Morph payload bands retain nullable numeric values.
chartRenderPayload.aging = { ...agingPayload, p95: '7' };
// @ts-expect-error Morph payload units retain the producer's duration units.
chartRenderPayload.aging = { ...agingPayload, unit: 'weeks' };
