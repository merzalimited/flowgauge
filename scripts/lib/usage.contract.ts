// Compile-only contracts follow the Rust UsageRow and output_flags_admissible variants, and the received summary the
// renderers paint from.
const usageContractRow: UsageRow = {
  kind: 'turn', runtime: 'codex', turnId: 'turn-1', sessionId: 'session-1',
  timestamp: '2026-10-17T12:00:00Z', model: 'gpt-5', workingDirectory: '/project',
  inputTokens: 0, outputTokens: 0, cacheReadTokens: null, cacheWrite5mTokens: null, cacheWrite1hTokens: null,
  cacheWriteTokens: null, thinkingTokens: null, thread: 'main', agentType: null, branch: null, repository: null,
  repositoryRule: 'unattributed', startType: 'unattributed', outputRecorded: null, outputSource: null,
};
const usageContractTranscript: UsageRow = { ...usageContractRow, outputRecorded: true, outputSource: 'transcript' };
const usageContractRecovered: UsageRow = { ...usageContractRow, runtime: 'claude-code', outputRecorded: true, outputSource: 'telemetry' };
const usageContractPlaceholder: UsageRow = { ...usageContractRow, runtime: 'claude-code', outputRecorded: false, outputSource: 'transcript' };
// @ts-expect-error A normalized token count is numeric, including a known zero.
const usageContractTextCount: UsageRow = { ...usageContractRow, inputTokens: '0' };
// @ts-expect-error Normalized missing counts are null, never omitted.
const usageContractOmittedCount: UsageRow = { ...usageContractRow, cacheReadTokens: undefined };
// @ts-expect-error Output source must be a writer source or null.
const usageContractEstimated: UsageRow = { ...usageContractRow, outputSource: 'estimated' };
// @ts-expect-error Thread names follow the stored enum.
const usageContractWorker: UsageRow = { ...usageContractRow, thread: 'worker' };
// @ts-expect-error A known output flag cannot carry an unchecked source.
const usageContractUncheckedSource: UsageRow = { ...usageContractRow, outputRecorded: true, outputSource: null };
// @ts-expect-error Codex cannot have recovered telemetry output.
const usageContractCodexTelemetry: UsageRow = { ...usageContractRow, runtime: 'codex', outputRecorded: true, outputSource: 'telemetry' };
// @ts-expect-error Only Claude Code may carry an unrecorded placeholder.
const usageContractCodexPlaceholder: UsageRow = { ...usageContractRow, runtime: 'codex', outputRecorded: false, outputSource: 'transcript' };

declare const usageContractSummary: UsageSummary;
const aggregate = usageContractSummary.figures;
const disclosure: ''|SafeHtml = usageOutputDisclosure(aggregate.total);
const unpricedDisclosure: ''|SafeHtml = usageUnpricedDisclosure(aggregate.total);
const figure: SafeHtml = usageCostFigure(aggregate.total.cost, aggregate.total);
usageTokensNote(aggregate.total);
usageRenderTokenNotes(aggregate, '');
usageRenderTables(aggregate, '', '');
usageRenderRepository(usageContractSummary, '');
usageRenderCharts(aggregate, null, null);
usageRenderComparison(aggregate, usagePrepareComparison(usageContractSummary));
const reduced: UsageCostSummary = {
  turns: 1,
  unpriced: { count: 0 },
  unreportedCache: 0,
  outputUnrecorded: 0,
  chargesUnlogged: 0,
};
usageCostFigure(0, reduced);
usageTokensNote(reduced);
// @ts-expect-error Provenance counters remain numeric through the actual disclosure body.
usageOutputDisclosure({ ...aggregate.total, outputRecovered: '1' });
// @ts-expect-error Output-missing counters cannot be absent on a summary.
usageCostFigure(0, { turns: 1, unpriced: { count: 0 }, unreportedCache: 0, chargesUnlogged: 0 });
// @ts-expect-error The daily average needs its nonempty-selection invariant before rendering.
usageCostFigure(aggregate.averageCostPerDay, aggregate.total);
// @ts-expect-error A nullable daily breakdown cannot be passed directly to day chart rendering.
usageRenderTrendCharts(aggregate, aggregate.days);
const average: number|null = aggregate.averageCostPerDay;
const ratio: number|null = aggregate.cacheHitRatio;
// @ts-expect-error An empty range has no daily average.
const knownAverage: number = aggregate.averageCostPerDay;
// @ts-expect-error No prompt tokens means the cache ratio is unavailable.
const knownRatio: number = aggregate.cacheHitRatio;
const joined = usageContractSummary.workItems;
if (joined) {
  const lineCaption = 'Usage in this selection, inside the range';
  const emptyMessage = 'No usage recorded in this range. Widen the range or pick All time.';
  const workItemLines: SafeHtml = usageWorkItemLines(joined.lines, joined.projectRepositories, 'github', lineCaption, emptyMessage);
  const jiraLines: SafeHtml = usageWorkItemLines(joined.lines, joined.projectRepositories, 'jira', lineCaption, emptyMessage);
  // @ts-expect-error Work-item sources accept only the supported attribution policies.
  usageWorkItemLines(joined.lines, joined.projectRepositories, 'azure', lineCaption, emptyMessage);
  // @ts-expect-error Actual join line consumers require numeric tally counters.
  usageWorkItemLines({ ...joined.lines, workItems: { ...joined.lines.workItems, turns: '1' } }, joined.projectRepositories, 'github', lineCaption, emptyMessage);
}
const loadedSource: UsageWorkItemSource|null = usageWorkItemSource();
const loadedItems: UsageWorkItem[] = usageLoadedWorkItems();
const usageContractClaudeEpoch: UsageClaudePriceEpoch = { effectiveFrom: '2026-10-17', input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 };
const usageContractCodexEpoch: UsagePriceEpoch = { effectiveFrom: '2026-10-17', input: 1.25, output: 10, cacheRead: 0.125 };
// @ts-expect-error Claude epochs require both TTL write rates.
const usageContractMissingWrites: UsageClaudePriceEpoch = usageContractCodexEpoch;
// @ts-expect-error Price rates must be numeric.
const usageContractBadEpoch: UsagePriceEpoch = { ...usageContractCodexEpoch, input: '1.25' };
const usageContractTally = usageTally();
const usageContractSessions: Set<string> = usageContractTally.sessions;
const usageContractUnknownModelCount: number = usageContractTally.unpriced.reasons['unknown-model'];
// @ts-expect-error The unpriced reason keys are the existing policy literals.
usageContractTally.unpriced.reasons['missing-price'] = 1;

const usageContractFilters: UsageFilter[] = [USAGE_FILTER_ALL, 'github.com/owner/repo', null];
const usageContractRuntimeFilters: UsageRuntimeFilter[] = [USAGE_FILTER_ALL, 'codex'];
const usageContractPresets: UsageRange['preset'][] = ['7d', '9d', '30d', 'all', 'from', 'between'];
const usageContractModes: UsageState['compare']['mode'][] = ['off', 'previous', 'between'];
const usageContractCompare: UsageState['compare'] = { mode: 'previous', from: null, to: null };
usageQueryFilter(USAGE_FILTER_ALL);
usageQueryFilter(null);
// @ts-expect-error Only the production all-filter symbol is a valid repository sentinel.
usageQueryFilter(Symbol('all'));
// @ts-expect-error Runtime filtering accepts only the production all-filter symbol or a runtime name.
const usageContractBadRuntime: UsageRuntimeFilter = Symbol('all');
// @ts-expect-error Range presets are the production control literals, not arbitrary strings.
usageRangeBounds('al', null, new Date());
// @ts-expect-error Compare modes are the production control literals, not arbitrary strings.
const usageContractBadCompare: UsageState['compare'] = { ...usageContractCompare, mode: 'before' };
