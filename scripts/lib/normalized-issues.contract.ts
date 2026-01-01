// Compile-only calls to the shipped mapping boundaries and their existing consumers.
const normalizedRaw: readonly RawIssueRow[] = [{
  Key: 'A-1', Summary: null, 'Issue Type': 'Story', Created: '2025-01-01', github: { nodeId: 'node-1' },
  'Status Transition.date': 0, 'Custom field ([CHART] Time in Status)': null,
}];
const normalizedGithubConfig: GithubIssueLabelConfig = githubIssueLabelConfig(
  { legacyLabelDefaults: false, explicitLabelPrecedence: true },
  new Map([['bug', 'Bug']]), new Map([['task', 'Task']]), new Map([['feature', 'Feature']]),
);
const normalizedContext: IssueImportContext = {
  inputFormat: 'snapshot', slashDateOrder: 'mdy', github: normalizedGithubConfig,
};
const normalizedDependencies: IssueMappingDependencies = issueMappingDependencies(normalizedContext);
const normalizedMapFields = (src: RawIssueRow, idx: number): IssueLevelFields =>
  mapNormalizedIssueFields(src, idx, normalizedDependencies);
const normalizedFields: IssueLevelFields = normalizedMapFields(normalizedRaw[0], 0);
const normalizedSnapshotRows: NormalizedIssue[] = mapImportedIssueRows(normalizedRaw, normalizedContext);
const normalizedTransitionRows: NormalizedIssue[] = mapImportedIssueRows(normalizedRaw, { ...normalizedContext, inputFormat: 'transitions' });
const normalizedCategory: FlowCategoryOf = status => categorizeStatusForFallback(null, status);
for (const rows of [normalizedSnapshotRows, normalizedTransitionRows]) {
  inferStatusOrderFromTransitions(rows);
  for (const row of rows) {
    row.flow = computeFlowFromTransitions(row.transitions, {
      created: row.created, end: getCompletionDate(row), now: new Date('2025-01-10'),
      currentStatus: row.status, catOf: normalizedCategory,
    });
    row.flow.reopenCount = countReopensFromDone(row.transitions, normalizedCategory);
    row.flow.reopened = row.flow.reopenCount > 0;
    computeLeadTime(row);
    const completionDate: Date|null|undefined = getCompletionDateOrUpdated(row);
    const category: string|null = effectiveStatusCategoryWithConfig(row, {
      inputFormat: normalizedContext.inputFormat, statusCategoriesById: { Done: 'done' },
    });
    const completion: number|null = firstDoneEntryMs(row.transitions, row.created, normalizedCategory);
    const reopens: number = countReopensFromDone(row.transitions, normalizedCategory);
    const created: number|undefined = row.created?.getTime();
    const resolved: Date|null = row.resolved;
    const durations: Record<string, number> = row.timeInStatus;
    const source: RawIssueRow = row._raw;
  }
}
mapNormalizedIssueFields({ github: 'CSV cell', Created: {}, Labels: 42 }, 0, normalizedDependencies);
mapSnapshotRows([], normalizedMapFields);
mapTransitionRows([], { mapIssueLevelFields: normalizedMapFields, parseJiraDate: normalizedDependencies.parseJiraDate });

// @ts-expect-error Copied issue text remains string or nullish at entry.
mapNormalizedIssueFields({ Summary: {} }, 0, normalizedDependencies);
// @ts-expect-error The existing date dependency returns Date or null, never a string.
mapNormalizedIssueFields({}, 0, { ...normalizedDependencies, parseJiraDate: () => '2025-01-01' });
// @ts-expect-error Multi-value callbacks return string arrays.
mapNormalizedIssueFields({}, 0, { ...normalizedDependencies, collectMultiValue: () => [42] });
// @ts-expect-error Snapshot callbacks must return the complete checked issue fields.
mapSnapshotRows(normalizedRaw, () => ({ key: 'A-1' }));
// @ts-expect-error Transition callbacks must return the same complete checked fields.
mapTransitionRows(normalizedRaw, { mapIssueLevelFields: () => ({}), parseJiraDate: () => null });
// @ts-expect-error Normalized dates cannot become strings through the snapshot callback.
mapSnapshotRows(normalizedRaw, () => ({ ...normalizedFields, created: '2025-01-01' }));
// @ts-expect-error Transition parsing returns dates, not normalized string timestamps.
mapTransitionRows(normalizedRaw, { mapIssueLevelFields: normalizedMapFields, parseJiraDate: () => '2025-01-01' });
// @ts-expect-error Normalized transition timestamps are milliseconds, not strings.
const normalizedBadTimeline: NormalizedIssue = { ...normalizedTransitionRows[0], transitions: [{ at: '0', from: '', to: '', author: '' }] };
// @ts-expect-error Normalized creation remains nullable until a consumer guards it.
normalizedSnapshotRows[0].created.getTime();
