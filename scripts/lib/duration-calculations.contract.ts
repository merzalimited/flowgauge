// Compile-only calls connect real normalized producers to checked duration consumers.
const durationContext: IssueImportContext = {
  inputFormat: 'snapshot', slashDateOrder: 'mdy',
  github: githubIssueLabelConfig(null, null, new Map(), new Map()),
};
const durationRows = mapImportedIssueRows([{
  Key: 'D-1', Created: '2025-01-01', Resolved: '2025-01-11', Updated: '2025-01-11',
  'Custom field ([CHART] Time in Status)': 'todo_*:*_1_*:*_259200000',
}], durationContext);
const durationCategories: WorkflowCategories = deriveStatusCategoriesFromStages({ stages: [
  { category: 'todo', statuses: ['todo'] }, { category: 'active', statuses: ['work'] },
] });
const durationConfig: DurationWorkflowConfig = { statusCategoriesById: durationCategories };
const durationNow = new Date('2025-01-09');
const durationResolveCycle: DurationResolver = (row, { workflowConfig = durationConfig } = {}) =>
  getCycleTimeWithConfig(row, workflowConfig);
const durationResolveActive: DurationResolver = (row, { workflowConfig = durationConfig } = {}) =>
  getActiveTimeWithConfig(row, workflowConfig);
const durationResolveAge: CommitmentAgeResolver = (row, now = durationNow) =>
  getCommitmentAgeWithConfig(row, now, durationConfig);
for (const row of durationRows) {
  const durationInput: DurationIssue = row;
  const cycle: number|null = getCycleTimeWithConfig(durationInput, durationConfig);
  const active: number|null = getActiveTimeWithConfig(durationInput, durationConfig);
  const age: CommitmentAge = getCommitmentAgeWithConfig(durationInput, durationNow, durationConfig);
  const days: number|null = age.days;
  const recorded: boolean = age.recorded;
  const live: boolean = age.includesLive;
  const workAge: number|null = workItemAgeDaysWithResolver(row, durationNow, durationResolveAge);
  const total: number = sumTimeInStatusByCategoryWithConfig(row, 'todo', durationConfig);
  const defect: TimeInStatusDefect|null = timeInStatusDefectWithConfig(row, 'active', durationConfig);
  const hasTodo: boolean = hasTodoCategorisedStatusWithConfig(durationConfig);
  row.flow = computeFlowFromTransitions(row.transitions, {
    created: row.created, end: getCompletionDate(row), now: durationNow,
    currentStatus: row.status, catOf: status => categorizeStatusForFallback(null, status),
  });
  const flow: TransitionFlow = row.flow;
  const nullable: number|null = fromFlowElseTis(row, f => f.cycleDays, r => getCycleTimeWithConfig(r, durationConfig));
  // @ts-expect-error A nullable duration needs a guard before numeric use.
  getCycleTimeWithConfig(row, durationConfig).toFixed(1);
  // @ts-expect-error Stored duration values remain numeric.
  getActiveTimeWithConfig({ ...row, timeInStatus: { work: '5' } }, durationConfig);
  // @ts-expect-error The live clock takes a Date.
  getCommitmentAgeWithConfig(row, '2025-01-09', durationConfig);
}
const durationCycle = cycleTimeItems(durationRows, durationConfig, {
  hasAnyTis: true, hasTodoCategorised: true, inputFormat: 'snapshot',
}, durationResolveCycle);
const durationGate: boolean = durationCycle.noTodoCategorised;
for (const item of durationCycle.items) {
  const row: NormalizedIssue = item.row;
  const value: number|null = item.value;
}
for (const item of durationCycle.computable) {
  const value: number = item.value;
}
const durationActive: Map<NormalizedIssue, number|null> = activeTimeByRow(durationRows, durationResolveActive, { workflowConfig: durationConfig });
for (const item of agingWipItemsWithResolver(durationRows, durationNow, durationResolveAge)) {
  const row: NormalizedIssue = item.row;
  const age: number = item.age;
  const estimated: boolean = item.estimated;
  const live: boolean = item.includesLive;
  const key: string = item.key;
  const status: string = item.status;
}
// @ts-expect-error Returned durations cannot be strings.
const durationBadDays: CommitmentAge = { days: '7', recorded: true, includesLive: true };
// @ts-expect-error Live metadata is required.
const durationMissingMetadata: CommitmentAge = { days: 7, recorded: true };
// @ts-expect-error Recorded metadata remains boolean.
const durationBadMetadata: CommitmentAge = { days: 7, recorded: 'yes', includesLive: false };
// Saved categories remain unknown; duration readers compare them without validation.
const rawDurationCategories: Readonly<Record<string, unknown>> = { queued: 'todo', work: 5 };
const rawDurationConfig = { statusCategoriesById: rawDurationCategories };
const rawCycleDuration: number|null = getCycleTimeWithConfig(durationRows[0], rawDurationConfig);
const rawActiveDuration: number|null = getActiveTimeWithConfig(durationRows[0], rawDurationConfig);
const rawCommitmentAge: CommitmentAge = getCommitmentAgeWithConfig(durationRows[0], durationNow, rawDurationConfig);
const rawDurationDefect: TimeInStatusDefect|null = timeInStatusDefectWithConfig(durationRows[0], 'active', rawDurationConfig);
const rawCategoryDuration: number = sumTimeInStatusByCategoryWithConfig(durationRows[0], 'active', rawDurationConfig);
const rawHasTodo: boolean = hasTodoCategorisedStatusWithConfig(rawDurationConfig);
// @ts-expect-error A duration resolver cannot return a string.
activeTimeByRow(durationRows, () => '7');
// @ts-expect-error An age resolver must supply recorded metadata.
workItemAgeDaysWithResolver(durationRows[0], durationNow, () => ({ days: 7, includesLive: true }));
