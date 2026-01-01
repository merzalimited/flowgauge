// Compile-only calls from the live Jira and GitHub mapping into the shipped import, flow and workflow boundaries.
const liveIssue: JiraLiveIssue = {
  key: 'A-1',
  fields: {
    summary: 'Fix it', issuetype: 'Bug', status: ' In Progress ', created: '2025-01-01T00:00:00.000Z',
    flagged: true, labels: ['api', 'ui'], links: [],
  },
  changelog: {
    histories: [{
      created: '2025-01-02T00:00:00.000Z', author: { displayName: 'Ann' },
      items: [{ fieldId: 'customfield_10021', field: 'Flagged', fromString: '', toString: 'Impediment' },
        { field: 'status', fromString: 'To Do', toString: 'In Progress' }],
    }],
  },
};
const liveHistories = liveIssue.changelog?.histories;
const liveContext: IssueImportContext = {
  inputFormat: 'transitions', slashDateOrder: 'mdy',
  github: githubIssueLabelConfig(
    { legacyLabelDefaults: false, explicitLabelPrecedence: true },
    null, new Map([['task', 'Task']]), LEGACY_GITHUB_LABEL_TYPES,
  ),
};
const liveCsvRows: JiraLiveRow[] = jiraIssueToCsvRow(liveIssue);
const liveRows: NormalizedIssue[] = mapImportedIssueRows(liveCsvRows, liveContext);
const liveColumns: string[] = JIRA_LIVE_COLUMNS;
const liveLinks: JiraDependencies|null = jiraLinksToDependencies(liveIssue.fields?.links);
const liveFlagFieldId: string|null = jiraResolveFlagFieldId([]);
for (const row of liveRows) {
  row.flow = computeFlowFromTransitions(jiraChangelogToTransitions(liveHistories), {
    created: row.created, end: getCompletionDate(row), now: new Date('2025-01-10'),
  });
  const blockedTimes: BlockedTime[] = [jiraFlagsToBlockedIntervals(
    liveHistories, getCompletionDate(row), Date.now(), row.created, JIRA_FLAG_FIELD_ID, row.flagged,
  )];
  const githubBlocked: BlockedTime|null = githubBlockedTime(row);
  if (githubBlocked) blockedTimes.push(githubBlocked);
  const jiraBlocked: JiraBlockedTime = { ...blockedTimes[0], available: true, links: liveLinks };
  row.flow.blocked = jiraBlocked;
  const blocked: unknown = getBlockedTime(row);
}
const liveShape: LiveBoardShape = jiraBoardConfigToShape({
  configuration: { columnConfig: { columns: [{ name: 'Doing', statuses: [{ id: '1' }] }] } },
  statuses: [{ statuses: [{ id: 1, name: 'In Progress', statusCategory: { key: 'indeterminate' } }] }],
});
const liveKeys: readonly string[] = ['In Progress'];
const liveWorkflow: LiveWorkflow = deriveBoardWorkflowDefinition(
  liveShape.columns, liveShape.statusMeta, liveKeys, inferStatusOrderFromTransitions(liveRows),
);
const liveWorkflowValid: boolean = validateWorkflowDefinition(liveWorkflow, liveKeys);
const liveCategories: Record<PropertyKey, unknown> = deriveStatusCategoriesFromStages(liveWorkflow);

// @ts-expect-error Jira issue text is a string or nullish, never a number.
jiraIssueToCsvRow({ fields: { summary: 42 } });
// @ts-expect-error A blocked interval start is a millisecond number.
const liveBadStart: BlockedInterval = { start: '0', end: 1, open: false };
// @ts-expect-error A blocked interval open mark is a boolean.
const liveBadOpen: BlockedInterval = { start: 0, end: 1, open: 'closed' };
// @ts-expect-error Changelog visit ranks are numbers.
deriveBoardWorkflowDefinition(liveShape.columns, liveShape.statusMeta, liveKeys, { 'In Progress': '1' });

const liveLegacyWorkflow: LiveWorkflow = deriveBoardWorkflowDefinition([{ name: { label: 'Legacy' }, statusNames: ['A'] }], { A: { category: 'legacy' } }, ['A'], {});
// @ts-expect-error Live workflow names preserve unvalidated values.
const liveLegacyName: string = liveLegacyWorkflow.stages[0].name;
// @ts-expect-error Live workflow categories preserve unvalidated values.
const liveLegacyCategory: string = liveLegacyWorkflow.stages[0].category;
