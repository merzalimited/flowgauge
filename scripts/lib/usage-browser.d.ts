// Effects outside the checked Usage exchange. Actual model and figure functions are source-checked.
interface UsageState {
  open: boolean;
  readSeq: number;
  extent: UsageExtent|null;
  summary: (UsageSummary & {toolSummaries: Map<string|null, UsageSummary>})|null;
  summarySeq: number;
  summaryKey: string;
  unreadable: unknown;
  firstRead: 'idle'|'wanted'|'asked';
  regenerating: boolean;
  refreshing: boolean;
  refreshDue: boolean;
  run: {fileLine: string; folderLines: string[]; message: string; isError: boolean};
  refreshFailure: { failure: unknown }|null;
  range: UsageRange;
  runtime: UsageRuntimeFilter;
  repo: UsageFilter;
  selectedPr: string|null;
  sankeyOtherOpen: boolean;
  tokenFlowPainted: {summary: UsageSummary; read: UsagePullRequestRead|null}|null;
  branch: UsageFilter;
  branchSearch: string;
  branchChoices: string[];
  branchShown: string[];
  branchSearchPage: {search: string; items: string[]; total: number}|null;
  pages: Map<UsagePageKey, {seq: number; loading: boolean; error: {offset: number; failure: unknown}|null}>;
  pageSeq: number;
  session: string|null;
  costDay: {day: Date; origin: 'chart'|'table'; session: string|null}|null;
  sessionsShown: string[];
  compare: {mode: 'off'|'previous'|'between'; from: Date|null; to: Date|null};
  prTable: {search: string; aboveP85: boolean; sortKey: UsagePrSortKey; sortDirection: 'ascending'|'descending'; rows: UsagePrRow[]; total: number};
  costPeriod: UsageCostGranularity;
  dailyMetric: 'cost'|'tokens'|'turns';
  subview: 'overview'|'delivery'|'activity';
  pullRequests: {
    generation: number; status: string; offline: boolean; repository: UsageFilter;
    choices: UsageRepositoryChoice[]; installationId: number|null; read: UsagePullRequestRead|null;
    error: string;
    activeRead: {loadGen: number; gen: number; auth: number; usageGen: number; readSeq: number;
      repository: UsageFilter; projectId: string|undefined; retained: boolean;
      cancel: Promise<unknown>|null; outstanding: boolean}|null;
  };
}
// The decoded usage_summary answer the figures paint from, under the key of the query it answers, with the inventory that
// query named and the store revision it was answered at.
type UsageSummary = ReturnType<typeof usageReceiveSummary> & {key: string; query: UsageSummaryQuery; inventory: UsageSummaryInventory; revision: number};
interface UsageChartItem {
  dataIndex: number;
  datasetIndex: number;
  dataset: {label: string};
  parsed: {x: number; y: number};
}
// What usage_extent answers of the whole store (src-tauri/src/usage/summary.rs): its Turn count and first and last instants,
// its allowance readings per runtime and their instants, the names its filters list, and the revision that rises when a save
// changes a figure.
interface UsageExtent {
  displayName: string|null; turns: number; allowanceByRuntime: [string, number][];
  firstMs: number|null; lastMs: number|null; allowanceFirstMs: number|null; allowanceLastMs: number|null;
  runtimes: string[]; repositories: string[]; unattributedRepository: boolean;
  revision: number;
}
// The selection usage_summary adds up (src-tauri/src/usage/summary.rs). Dates are local YYYY-MM-DD; `zone` holds the local
// offset from each instant on, and pull requests and work items are the page's own lists, which the answer names by index.
type UsageQueryRange = {kind: 'all'}|{kind: 'between'; from: string; to: string};
type UsageQueryFilter = {kind: 'all'}|{kind: 'unattributed'}|{kind: 'value'; value: string};
interface UsageQueryPullRequest {
  id: string; number: number; headRefName: string; head: 'same'|'fork'|'unavailable';
  state: UsagePullRequest['state']; mergedAtMs: number|null; closedAtMs: number|null;
}
interface UsageQueryWorkItems {
  source: UsageWorkItemSource; startType: UsageStartType|null;
  items: {key: string; delivered: boolean; inCohort: boolean}[];
  refs: [string, number][]; parents: {children: number[]|null}[]; projectRepositories: string[];
}
interface UsageSummaryQuery {
  zone: {fromMs: number; offsetMs: number}[]; range: UsageQueryRange; today: string; runtime: string|null;
  repository: UsageQueryFilter; branch: UsageQueryFilter; comparisonCost: boolean;
  baseline: UsageQueryRange|null; comparison: UsageQueryRange|null; costDay: string|null; session: string|null;
  sessionLimit: number|null;
  pullRequests: {read: {defaultBranch: string|null; pullRequests: UsageQueryPullRequest[]}|null}|null;
  workItems: UsageQueryWorkItems|null;
}
// usage_summary's answer, each long list cut to its first page with its total. Groups are [key, tally] pairs, exact amounts decimal strings of billionths of a dollar, and pull
// requests and work items indexes or ids into the query's lists; usageReceiveSummary decodes it.
type UsageAnswerPairs<K> = [K, UsageSummaryTally][];
interface UsageAnswerSessions {
  ranked: {id: string; tally: UsageSummaryTally; runtimes: string[]; repositories: (string|null)[]; firstMs: number; workItems: string[]}[];
  count: number; unpriced: number;
}
interface UsageAnswerFigures {
  start: string|null; end: string|null; dayCount: number; days: [string, UsageSummaryTally][]|null; total: UsageSummaryTally;
  byWeek: UsageAnswerPairs<string>; byMonth: UsageAnswerPairs<string>; byModel: UsageAnswerPairs<string>;
  byRepository: UsageAnswerPairs<string|null>; byThread: UsageAnswerPairs<'main'|'subagent'>; byAgentType: UsageAnswerPairs<string|null>;
  byStartType: UsageAnswerPairs<UsageStartType>; sessions: UsageAnswerSessions; byWeekdayHour: number[][];
  byToolWorkItemCost: [string, {pricedTurns: number; totalCost: number; namedCost: number}][];
  comparisonCost: {total: string|null; byRepository: [string|null, string][]}|null;
  tokensProcessed: number; cacheHitRatio: number|null; averageCostPerDay: number|null;
}
// The wire lists a flow's groups only for matched Turns, each keyed by its pull request; an other-unlinked flow sends its
// Turns and processed tokens by reason instead.
type UsageAnswerFlowKey = {pullRequestId: string};
interface UsageAnswerFlowReason { reason: string; turns: number; tokens: number }
// A long list's page: its items from the offset asked for, and the whole list's length.
interface UsagePage<T> { items: T[]; total: number }
interface UsageAnswerUnlinked { branch: string|null; reason: string; tally: UsageSummaryTally }
// The long lists the view pages, each by the key it holds its page state under; usage_page answers all but `periods` and
// `allowanceReadings`, which the summary holds whole.
type UsagePageKey = 'branches'|'paths'|'daySessions'|'sessionTurns'|'periods'|'allowanceReadings';
type UsagePageList = {kind: 'branches'; search: string}|{kind: 'paths'; repositories: (string|null)[]}
  |{kind: 'unlinked'; flow: {runtime: string; outcome: UsageRepositoryFlowOutcome}|null}|{kind: 'daySessions'}|{kind: 'sessionTurns'};
interface UsageAnswerWorkItemTallies { perItem: UsageAnswerPairs<string>; matchedItemTools: [number, string[]][] }
interface UsageSummaryAnswer {
  figures: UsageAnswerFigures;
  // The selected period's days by tool, null where `figures.days` is; `[turns, sessions]` pairs by ascending Turn count.
  dailyByTool: {day: string; runtime: string; turns: number; tokens: number; cost: number; costComplete: boolean}[]|null;
  sessionTurns: [number, number][];
  baseline: {total: UsageSummaryTally; tokensProcessed: number}|null;
  comparison: UsageAnswerFigures|null;
  branches: UsagePage<string> & {pickedHasUsage: boolean|null};
  allowance: {start: string|null; end: string|null; dayCount: number; days: {day: string; peak: number|null; resets: number[]}[]|null};
  costDay: {total: UsageSummaryTally; sessions: UsageAnswerSessions}|null;
  session: {tally: UsageSummaryTally; byModel: UsageAnswerPairs<string>; days: {day: string; tally: UsageSummaryTally; first: number; last: number}[];
    byWorkItem: UsageAnswerPairs<string|null>; turns: UsagePage<UsageSessionTurn>; peak: number}|null;
  pullRequests: {
    scoped: {pullRequests: {id: string; tally: UsageSummaryTally; tools: string[]}[]; unlinked: UsagePage<UsageAnswerUnlinked>;
      unlinkedBranches: [string, number][]; unlinkedByReason: UsageAnswerPairs<string>; unmatched: {id: string; reason: string}[]; matched: number;
      flows: [string, [UsageRepositoryFlowOutcome, {tally: UsageSummaryTally; groups: [UsageAnswerFlowKey, UsageSummaryTally][]; reasons?: UsageAnswerFlowReason[]}][]][]};
    cohort: {merged: number; withUsage: number; unpriced: number; costs: {id: string; tally: UsageSummaryTally; tools: string[]}[];
      priced: {id: string; cost: number; lowerBound: boolean; tools: string[]; primaryTool: string}[]; partial: boolean};
  }|null;
  workItems: (UsageAnswerWorkItemTallies & {
    lines: {workItems: UsageSummaryTally; notDelivered: UsageSummaryTally; otherRepositories: UsageSummaryTally;
      byOtherRepository: UsageAnswerPairs<string|null>; noWorkItem: UsageSummaryTally};
    selected: UsageAnswerWorkItemTallies|null; joined: number; parents: {matchedChildren: number|null; tally: UsageSummaryTally|null}[];
  })|null;
}
// The usage_* commands' answers (src-tauri/src/usage). A stub or a build without the command answers null or undefined.
interface DesktopAnswers {
  usage_delete: unknown;   // usageDeleteOutcomeText and usageDeleteWording check the shape before the page shows it
  usage_export: string;
  usage_export_turns: string;
  usage_extent: UsageExtent|null|undefined;
  usage_open_report: null;
  usage_recording: {recording: 'on'|'paused'|'not-started'};
  usage_regenerate: UsageRunStatus;
  usage_set_recording: {recording: 'on'|'paused'|'not-started'};
  usage_summary: UsageSummaryAnswer & {toolSummaries: [string|null, UsageSummaryAnswer][]};
  usage_page: UsagePage<unknown>;   // the list's items, read as the list the view asked for
  usage_telemetry_status: UsageTelemetryStatus;
}
type TauriInvoke = {
  <C extends keyof DesktopAnswers>(command: C, args?: object): Promise<DesktopAnswers[C]>;
};
// usage_regenerate's answer (src-tauri/src/usage/commands.rs).
interface UsageRunStatus {
  folder: string; claudeFound: boolean; codexFolder: string; codexFound: boolean;
  antigravityFolder: string; antigravityFound: boolean; antigravityWorkspaces: 'read' | 'missing' | 'unreadable';
  lastRun: number; rows: number; unattributed: number; skipped: number; unkeyed: number;
  allowanceSkipped?: number; migrationMarker?: 'unwritten';
}
// usage_telemetry_status's answer (src-tauri/src/telemetry.rs).
interface UsageTelemetryStatus {
  listening: boolean; port: number; received: number; rejected: number; dropped: number;
  lastReceived: number|null; recovered: number; unmatched: number; reason: string|null;
}
