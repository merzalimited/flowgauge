// Compile-only calls connect normalized rows to the actual cumulative-flow producers and consumers.
const cfdImportContext: IssueImportContext = {
  inputFormat: "transitions", slashDateOrder: "mdy",
  github: githubIssueLabelConfig(null, null, new Map(), new Map()),
};
const cfdRows = mapImportedIssueRows([{ Key: "CFD-1", Created: "2025-01-01", Updated: "2025-01-09", Status: "Done" }], cfdImportContext);
const cfdWindow = chartWindow("cfd") || state.dateRange;
const cfdTwoBand = cfdDailyBuckets(cfdRows, cfdWindow);
cfdDailyBuckets();
if (cfdTwoBand) {
  const day = cfdTwoBand[0];
  const date: Date = day.date;
  const counts: number[] = [day.created, day.done, day.withdrawn, day.wip];
  const dropped: number|undefined = cfdTwoBand.dropped;
  // @ts-expect-error Two-band counts remain numeric.
  const textWip: CfdDailyBucket = { ...day, wip: "3" };
  // @ts-expect-error The envelope keeps withdrawn departures apart from Done.
  const noWithdrawn: CfdDailyBucket = { date: day.date, created: day.created, done: day.done, wip: day.wip };
  // @ts-expect-error The detector reads pooled departures, never the raw two-band envelope.
  detectCfdDysfunction(cfdTwoBand);
}
const cfdMulti = cfdStageBands(cfdRows, cfdWindow);
if (cfdMulti && cfdMulti.unavailable) {
  const reason: CfdUnavailableReason = cfdMulti.unavailable;
} else if (cfdMulti) {
  const canvas = document.createElement("canvas");
  renderMultiBandCFD(canvas, cfdMulti);
  const mode: "column"|"stage"|"category" = cfdMulti.mode;
  const levels: number[] = cfdMulti.buckets[0].levels;
  const summary = cfdBandSummary(cfdMulti.bands, levels);
  const closes: number = summary.backlog + summary.inFlight + summary.done + summary.cancelled;
  const created: number = summary.created;
  // @ts-expect-error Band modes stay column, stage or category.
  const wrongMode: CfdStageBandsResult = { ...cfdMulti, mode: "status" };
  // @ts-expect-error Reconstructed levels remain numeric.
  const textLevel: CfdLevelBucket = { ...cfdMulti.buckets[0], levels: ["1"] };
  // @ts-expect-error An available result never carries an unavailable reason.
  renderMultiBandCFD(canvas, { ...cfdMulti, unavailable: "Cumulative flow unavailable: x" });
}
// @ts-expect-error An unavailable reason names cumulative flow and its remedy, never a blank.
const blankReason: CfdStageBandsResult = { unavailable: "" };
// @ts-expect-error An unavailable result carries no bands.
const mixedResult: CfdStageBandsResult = { unavailable: "Cumulative flow unavailable: x", bands: [] };
cfdBandReconstruct(cfdRows, cfdWindow, () => null, 2, 1, new Map([[cfdRows[0], { at: 0, band: 1 }]]));
// @ts-expect-error Closure accounting reaches the reconstruction as a band index, never a category.
cfdBandReconstruct(cfdRows, cfdWindow, () => null, 2, 1, new Map([[cfdRows[0], { at: 0, category: "done" }]]));
renderCFDChart();
detectCfdDysfunction(null);
const cfdDysfunction = detectCfdDysfunction([{ date: new Date("2025-01-01"), created: 1, resolved: 0, wip: 1 }]);
if (cfdDysfunction) {
  const windowDays: number = cfdDysfunction.windowDays;
  for (const signal of cfdDysfunction.signals) {
    const endWip: number = signal.endWip;
    const days: number = signal.days;
    if (signal.kind === "wip-creep") {
      const startWip: number = signal.startWip;
      const growth: number = signal.growth;
    } else {
      const delivered: number = signal.delivered;
    }
  }
  // @ts-expect-error A wip-creep signal reports the balance it rose from.
  const noStart: CfdDysfunctionSignal = { kind: "wip-creep", endWip: 1, growth: 1, days: 1 };
}

const cfdLegacyBand: CfdBand = { name: { label: 'Legacy' }, category: { phase: 'legacy' } };
assignBandColors([cfdLegacyBand]);
// @ts-expect-error A band name can retain an unvalidated workflow value.
const cfdLegacyName: string = cfdLegacyBand.name;
// @ts-expect-error A band category can retain an unvalidated workflow value.
const cfdLegacyCategory: string = cfdLegacyBand.category;
