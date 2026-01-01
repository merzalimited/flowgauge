// ── USAGE MODEL — ask for and receive the Usage view's summary ───────────────────────────────
// Pure functions around the usage_extent and usage_summary commands (src-tauri/src/usage/commands.rs), which read
// the store and work out every figure: the ranges and the work item cohort a query carries, the query itself, and
// the answer decoded into the shapes the renderers read. Nothing here touches the DOM or state.

/**
 * @typedef {'desktop-app'|'launcher'|'terminal'|'unattributed'} UsageStartType
 * @typedef {{kind: 'turn', runtime: string, turnId: string, sessionId: string, timestamp: string,
 *   model: string, workingDirectory: string, inputTokens: number, outputTokens: number,
 *   cacheReadTokens: number|null, cacheWrite5mTokens: number|null, cacheWrite1hTokens: number|null,
 *   cacheWriteTokens: number|null, thinkingTokens: number|null, thread: 'main'|'subagent',
 *   agentType: string|null, branch: string|null, repository: string|null,
 *   repositoryRule: 'remote'|'heuristic'|'unattributed', startType: UsageStartType, codexWorkItem?: string}} UsageRowFields
 * @typedef {UsageRowFields & ({outputRecorded: null, outputSource: null} |
 *   {outputRecorded: true, outputSource: 'transcript'} |
 *   {runtime: 'claude-code', outputRecorded: true, outputSource: 'telemetry'} |
 *   {runtime: 'claude-code', outputRecorded: false, outputSource: 'transcript'})} UsageRow
 * @typedef {{kind: 'weeklyAllowance', runtime: 'codex', timestamp: string,
 *   usedPercent: number, resetsAtSeconds: number|null}} UsageAllowanceReading
 * @typedef {'unknown-model'|'before-first-epoch'|'before-first-mapping'|'cache-write-ttl-unknown'|'unknown-runtime'|'long-context-unknown'} UsageUnpricedReason
 * @typedef {{input: number, cacheRead: number, cacheWrite: number, output: number}} UsageCostClasses
 * @typedef {{input: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number,
 *   cacheWrite: number, output: number, thinking: number}} UsageTokenClasses
 * @typedef {{turns: number, cost: number, costByClass: UsageCostClasses, tokens: UsageTokenClasses,
 *   thinkingReported: number, unreportedCache: number, chargesUnlogged: number, longContext: number, cacheWriteUnreported: number,
 *   codexCacheWriteUnreported: number, antigravityCacheWriteUnreported: number, outputUnrecorded: number, outputRecovered: number, outputUnchecked: number,
 *   unpriced: {count: number, reasons: Record<UsageUnpricedReason, number>},
 *   sessions: Set<string>, workingDirectories: Set<string>}} UsageTally
 * @typedef {Omit<UsageTally, 'sessions'|'workingDirectories'> & {sessions: number, workingDirectories: number}} UsageSummaryTally
 * @typedef {string|typeof USAGE_FILTER_ALL|null} UsageFilter
 * @typedef {Exclude<UsageFilter, null>} UsageRuntimeFilter
 * @typedef {{preset: '7d'|'9d'|'30d'|'all'|'from'|'between', from: Date|null, to?: Date|null}} UsageRange
 * @typedef {{start: Date, end: Date}|{start: null, end: null}} UsageBounds
 * @typedef {'github'|'jira'} UsageWorkItemSource
 * @typedef {{key: string, completionDate: Date|null, delivered: boolean, parentKey?: string|null,
 *   summary?: string, parentItem?: boolean, childSplit?: boolean}} UsageWorkItem
 * @typedef {{id: string, installationId: number, nameWithOwner: string, isPrivate: boolean,
 *   isArchived: boolean, hasIssues: boolean}} UsageRepositoryChoice
 * @typedef {{id: string, number: number, title: string, state: 'OPEN'|'CLOSED'|'MERGED', isDraft: boolean,
 *   createdAt: string, closedAt: string|null, mergedAt: string|null, headRefName: string,
 *   headRepository: {id: string, nameWithOwner: string}|null}} UsagePullRequest
 * @typedef {{repository: UsageRepositoryChoice, defaultBranch: string|null, readAt: string,
 *   pullRequests: UsagePullRequest[]}} UsagePullRequestRead
 * @typedef {'matched'|'default-branch'|'unlinked-branch'|'other-unlinked'} UsageRepositoryFlowOutcome
 */

/** @type {readonly UsageUnpricedReason[]} */
const USAGE_UNPRICED_REASONS = ['unknown-model', 'before-first-epoch', 'before-first-mapping', 'cache-write-ttl-unknown', 'unknown-runtime', 'long-context-unknown'];
// The pick that keeps every Turn for a category filter. Not a string, since repository and branch are file
// text and may be any string, and not null, which is the Unattributed filter.
const USAGE_FILTER_ALL = Symbol('usage filter: all');
// About five years: a longer range shows no day-by-day breakdowns rather than build one tally a day.
const USAGE_MAX_DAYS = 1830;
const USAGE_ISSUE_NUMBER = /^[1-9]\d{0,8}$/;

/** @param {unknown} value @returns {value is UsageStartType} */
function usageIsStartType(value) {
  return value === 'desktop-app' || value === 'launcher' || value === 'terminal' || value === 'unattributed';
}

// Local midnight of a calendar date; monthIndex and day may overflow as in new Date(). setFullYear,
// since new Date(year, monthIndex, day) reads a year below 100 as 19xx.
/** @param {number} year @param {number} monthIndex @param {number} day */
function usageLocalDay(year, monthIndex, day) {
  const date = new Date(0);
  date.setFullYear(year, monthIndex, day);
  date.setHours(0, 0, 0, 0);
  return date;
}

// Rust reads no Day before 1970, so no range, period or date field reaches earlier than local 1970-01-01.
const USAGE_FIRST_DATE = '1970-01-01';

/** @returns {Date} */
function usageFirstDay() {
  return usageLocalDay(1970, 0, 1);
}

// YYYY-MM-DD with a four-digit year, the form a date input and the price rows' effectiveFrom use.
/** @param {Date} date */
function usageLocalDate(date) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** @returns {string} */
function usageTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Local calendar days, today inclusive: 7d, 9d and 30d walk back N-1 days; 'between' is from..to, both
// local-midnight Dates. 'all' answers null bounds, which the summary resolves to the first and last
// usage day.
/** @param {UsageRange['preset']} preset @param {Date|null} from @param {Date} today @param {Date|null} [to] @returns {UsageBounds} */
function usageRangeBounds(preset, from, today, to = null) {
  const end = startOfDay(today);
  /** @param {number} days */
  const back = (days) => new Date(end.getFullYear(), end.getMonth(), end.getDate() - days);
  if (preset === '7d') return { start: back(6), end };
  if (preset === '9d') return { start: back(8), end };
  if (preset === '30d') return { start: back(29), end };
  if (preset === 'from') {
    // The active From control is seeded before render and refuses cleared dates.
    return { start: startOfDay(/** @type {Date} */ (from)), end };
  }
  if (preset === 'between') {
    // Custom comparison controls are seeded together and refuse cleared dates.
    return { start: startOfDay(/** @type {Date} */ (from)), end: startOfDay(/** @type {Date} */ (to)) };
  }
  return { start: null, end: null };
}

// The dayCount local calendar days ending the day before `start`, as a 'between' range: the period
// before a range of that length. Stepped on dates, so a DST change between them cannot shift a bound.
/** @param {Date} start @param {number} dayCount @returns {UsagePreviousRange} */
function usagePreviousRange(start, dayCount) {
  /** @param {number} offset */
  const day = (offset) => usageLocalDay(start.getFullYear(), start.getMonth(), start.getDate() + offset);
  return { preset: 'between', from: day(-dayCount), to: day(-1) };
}

/**
 * @typedef {{kind: 'unpriced-now'}|{kind: 'unpriced-before'}|{kind: 'none-before'}|
 *   {kind: 'change', direction: 'up'|'down'|'same', phrase: string}} UsageFigureChange
 * @typedef {{preset: 'between', from: Date, to: Date}} UsagePreviousRange
 * @typedef {{kind: 'all'}|{kind: 'unrecorded'|'partial', previous: UsagePreviousRange, firstDay: Date}|
 *   {kind: 'recorded', previous: UsagePreviousRange}} UsageChangeBasis
 */

// A top figure's change on the previous period's figure. A null figure is one every Turn of which is unpriced.
// A previous figure of zero or unpriced has no ratio: dividing by it would invent a percent, so it is its own kind.
/** @param {number|null} current @param {number|null} previous @returns {UsageFigureChange} */
function usageFigureChange(current, previous) {
  if (current === null) return { kind: 'unpriced-now' };
  if (previous === null) return { kind: 'unpriced-before' };
  if (previous === 0) return { kind: 'none-before' };
  const ratio = (current - previous) / previous;
  const direction = ratio > 0 ? 'up' : ratio < 0 ? 'down' : 'same';
  const percent = Math.round(Math.abs(ratio) * 100);
  const word = direction === 'up' ? 'Up' : 'Down';
  const phrase = direction === 'same' ? 'Same' : `${word} ${percent === 0 ? 'less than 1' : percent.toLocaleString()}%`;
  return { kind: 'change', direction, phrase };
}

// What the previous period holds on record: `first` is the earliest Turn in ms, and the store's first day is no earlier than
// the first day Rust reads. All time has no previous period.
/** @param {UsageRange['preset']} preset @param {Date} start @param {number} dayCount @param {number} first @returns {UsageChangeBasis} */
function usageChangeBasis(preset, start, dayCount, first) {
  if (preset === 'all') return { kind: 'all' };
  const previous = usagePreviousRange(start, dayCount);
  const firstDay = new Date(Math.max(startOfDay(new Date(first)).getTime(), usageFirstDay().getTime()));
  if (previous.to.getTime() < firstDay.getTime()) return { kind: 'unrecorded', previous, firstDay };
  if (previous.from.getTime() < firstDay.getTime()) return { kind: 'partial', previous, firstDay };
  return { kind: 'recorded', previous };
}

/** @returns {UsageTally} */
function usageTally() {
  return {
    turns: 0,
    cost: 0,
    costByClass: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    tokens: { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0, output: 0, thinking: 0 },
    thinkingReported: 0,
    unreportedCache: 0,
    chargesUnlogged: 0,
    longContext: 0,
    cacheWriteUnreported: 0,
    codexCacheWriteUnreported: 0,
    antigravityCacheWriteUnreported: 0,
    outputUnrecorded: 0,
    outputRecovered: 0,
    outputUnchecked: 0,
    unpriced: { count: 0, reasons: { 'unknown-model': 0, 'before-first-epoch': 0, 'before-first-mapping': 0, 'cache-write-ttl-unknown': 0, 'unknown-runtime': 0, 'long-context-unknown': 0 } },
    sessions: new Set(),
    workingDirectories: new Set(),
  };
}

// The local calendar days from start to end inclusive, counted on their dates so a DST or offset
// change between them cannot shift the count. setUTCFullYear, since Date.UTC reads a year below 100
// as 19xx.
/** @param {Date} start @param {Date} end */
function usageDayCount(start, end) {
  /** @param {Date} date */
  const utcDay = (date) => new Date(0).setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate()) / 864e5;
  return utcDay(end) - utcDay(start) + 1;
}

/**
 * @typedef {'day'|'week'|'month'} UsageCostGranularity
 * @typedef {{start: Date, from: Date, to: Date, partial: boolean, tally: UsageSummaryTally}} UsagePeriod
 */

// Every day, Monday-start week or calendar month the range touches, oldest first, each with its tally (empty
// when it has no Turns), its first and last day inside the range, and whether it is only partly inside it. It walks
// `days`, so a clock change cannot shift it; `usage` holds the week and month tallies.
/** @param {Pick<UsageAggregate, 'byWeek'|'byMonth'>} usage @param {NonNullable<UsageAggregate['days']>} days @param {UsageCostGranularity} granularity @returns {UsagePeriod[]} */
function usageCostPeriods(usage, days, granularity) {
  if (granularity === 'day') return days.map(({ day, tally }) => ({ start: day, from: day, to: day, partial: false, tally }));
  const byPeriod = granularity === 'week' ? usage.byWeek : usage.byMonth;
  /** @param {Date} day */
  const periodStart = (day) => (granularity === 'week' ? startOfWeek(day) : usageLocalDay(day.getFullYear(), day.getMonth(), 1));
  /** @param {Date} start */
  const periodLength = (start) => (granularity === 'week' ? 7 : usageLocalDay(start.getFullYear(), start.getMonth() + 1, 0).getDate());
  /** @type {Map<number, {start: Date, from: Date, to: Date, covered: number}>} */
  const spans = new Map();
  for (const { day } of days) {
    const start = periodStart(day);
    const span = spans.get(start.getTime());
    if (span) {
      span.to = day;
      span.covered += 1;
    } else {
      spans.set(start.getTime(), { start, from: day, to: day, covered: 1 });
    }
  }
  return [...spans].map(([key, { start, from, to, covered }]) => ({ start, from, to, partial: covered < periodLength(start), tally: byPeriod.get(key) ?? { ...usageTally(), sessions: 0, workingDirectories: 0 } }));
}

/**
 * @typedef {{identity: string, time: number, model: string, outputUnchecked: boolean,
 *   counts: {input: number, cacheRead: number|null, cacheWrite: number|null, output: number|null}}} UsageSessionTurn
 */

/**
 * @typedef {Pick<UsageTally, 'turns'|'unreportedCache'|'chargesUnlogged'|'outputUnrecorded'> & {unpriced: {count: number}}} UsageCostSummary
 */

/** @typedef {'output'|'cache'|'unlogged'|'unpriced'} UsageLowerBoundReason */

// What leaves an amount short of the full figure. A priced-Turn mean divides its unpriced Turns out,
// so they alone never make it a lower bound.
/** @param {UsageCostSummary} tally @param {boolean} [pricedMean] @returns {UsageLowerBoundReason[]} */
function usageLowerBoundReasons(tally, pricedMean = false) {
  /** @type {UsageLowerBoundReason[]} */
  const reasons = [];
  if (tally.outputUnrecorded) reasons.push('output');
  if (tally.unreportedCache) reasons.push('cache');
  if (tally.chargesUnlogged) reasons.push('unlogged');
  if (!pricedMean && tally.unpriced.count) reasons.push('unpriced');
  return reasons;
}

// Whether a group has Turns and none of them has a price.
/** @param {Pick<UsageCostSummary, 'turns'|'unpriced'>} tally */
function usageAllUnpriced(tally) {
  return tally.turns !== 0 && tally.unpriced.count === tally.turns;
}

// The cache hit ratio's prompt for a tally's tokens object: input plus every cache read and write.
/** @param {Pick<UsageTokenClasses, 'input'|'cacheRead'|'cacheWrite5m'|'cacheWrite1h'>} tokens */
function usagePromptTokens(tokens) {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h;
}

// Tokens processed for a tally's tokens object: the House definition is the prompt plus the cache
// write and output tokens.
/** @param {UsageTokenClasses} tokens */
function usageTokensProcessed(tokens) {
  return usagePromptTokens(tokens) + tokens.cacheWrite + tokens.output;
}

// Only the canonical remote form corresponds to a GitHub repository. Local paths and aliases
// cannot establish identity, even when their last segment happens to match a repository name.
/** @param {unknown} repository */
function usageGithubRepository(repository) {
  if (typeof repository !== 'string' || !repository.startsWith('github.com/')) return null;
  const name = repository.slice('github.com/'.length);
  return githubRepositoryNameValid(name) ? name : null;
}

// Validate the complete native DTO before any metadata can supply attribution or a link.
/** @param {unknown} read @param {UsageRepositoryChoice} selected @returns {read is UsagePullRequestRead} */
function usagePullRequestReadValid(read, selected) {
  /** @type {Record<string, unknown>} */
  const value = Object(read);
  if (!githubHasExactKeys(read, ['repository', 'defaultBranch', 'readAt', 'pullRequests'])
    || !githubHasExactKeys(value.repository, ['id', 'installationId', 'nameWithOwner', 'isPrivate', 'isArchived', 'hasIssues'])
    || !githubRepositoryChoiceValid(value.repository) || !githubIsInstant(value.readAt)
    || value.repository.id !== selected.id || value.repository.nameWithOwner !== selected.nameWithOwner
    || value.repository.installationId !== selected.installationId
    || (value.defaultBranch !== null && (typeof value.defaultBranch !== 'string' || !value.defaultBranch.length))
    || !Array.isArray(value.pullRequests)) return false;
  const ids = new Set();
  const numbers = new Set();
  for (const rawPr of value.pullRequests) {
    /** @type {Record<string, unknown>} */
    const pr = Object(rawPr);
    if (!githubHasExactKeys(rawPr, ['id', 'number', 'title', 'state', 'isDraft', 'createdAt', 'closedAt', 'mergedAt', 'headRefName', 'headRepository'])
      || !githubRepositoryNodeIdValid(pr.id) || ids.has(pr.id)
      || typeof pr.number !== 'number' || !Number.isSafeInteger(pr.number) || pr.number <= 0 || numbers.has(pr.number)
      || typeof pr.title !== 'string' || typeof pr.isDraft !== 'boolean'
      || !githubIsInstant(pr.createdAt) || typeof pr.headRefName !== 'string' || !pr.headRefName.length
      || (pr.closedAt !== null && !githubIsInstant(pr.closedAt))
      || (pr.mergedAt !== null && !githubIsInstant(pr.mergedAt))) return false;
    const created = Date.parse(pr.createdAt);
    const coherent = pr.state === 'OPEN' ? pr.closedAt === null && pr.mergedAt === null
      : pr.state === 'CLOSED' ? pr.closedAt !== null && Date.parse(pr.closedAt) >= created && pr.mergedAt === null
        : pr.state === 'MERGED' && pr.closedAt !== null && pr.mergedAt !== null
          && Date.parse(pr.mergedAt) >= created && Date.parse(pr.closedAt) >= Date.parse(pr.mergedAt);
    /** @type {Record<string, unknown>} */
    const headRepository = Object(pr.headRepository);
    if (!coherent || (pr.headRepository !== null && (!githubHasExactKeys(pr.headRepository, ['id', 'nameWithOwner'])
      || !githubRepositoryNodeIdValid(headRepository.id) || !githubRepositoryNameValid(headRepository.nameWithOwner)))) return false;
    ids.add(pr.id);
    numbers.add(pr.number);
  }
  return true;
}

// The list the native side saved is shown only for the repository the page asked about, and only
// when it passes the same checks as a fresh read.
/** @param {unknown} read @param {string} name @returns {read is UsagePullRequestRead} */
function usageSavedPullRequestReadValid(read, name) {
  /** @type {Record<string, unknown>} */
  const value = Object(read);
  const repository = value.repository;
  return githubRepositoryChoiceValid(repository) && repository.nameWithOwner.toLowerCase() === name.toLowerCase()
    && usagePullRequestReadValid(read, repository);
}

// The native answer is the saved list with the login it was saved under, which the offline note names.
/** @param {unknown} answer @param {string} name @returns {answer is {login: string, read: UsagePullRequestRead}} */
function usageSavedPullRequestsValid(answer, name) {
  /** @type {Record<string, unknown>} */
  const value = Object(answer);
  return githubHasExactKeys(answer, ['login', 'read']) && typeof value.login === 'string' && value.login.length > 0
    && usageSavedPullRequestReadValid(value.read, name);
}

const USAGE_PR_COST_MIN_PRICED = 5;

/** @param {readonly number[]} sortedCosts */
function usageMergedPullRequestCostSummary(sortedCosts) {
  if (sortedCosts.length < USAGE_PR_COST_MIN_PRICED) return null;
  const total = sortedCosts.reduce((sum, cost) => sum + cost, 0);
  return { total, median: /** @type {number} */ (quantileOfSorted(sortedCosts, 50)),
    p85: /** @type {number} */ (quantileOfSorted(sortedCosts, 85)),
    mean: total / sortedCosts.length,
    topThreeShare: total === 0 ? null : sortedCosts.slice(-3).reduce((sum, cost) => sum + cost, 0) / total };
}

// A Project work item key `<owner>/<name>#<n>` as the reference a Turn names, or null when it carries no
// issue number a Turn could name.
/** @param {string} key */
function usageWorkItemKeyRef(key) {
  const at = key.lastIndexOf('#');
  const number = key.slice(at + 1);
  return at > 0 && USAGE_ISSUE_NUMBER.test(number) ? `github.com/${key.slice(0, at).toLowerCase()}#${number}` : null;
}

// The repositories the Project's own keys name, in a Turn reference's lowercased github.com/<owner>/<name>.
/** @param {readonly UsageWorkItem[]} workItems */
function usageProjectRepositories(workItems) {
  /** @type {Set<string>} */
  const repositories = new Set();
  for (const item of workItems) {
    const ref = usageWorkItemKeyRef(item.key);
    if (ref !== null) repositories.add(ref.slice(0, ref.lastIndexOf('#')));
  }
  return repositories;
}

// Every delivered item completed on a local calendar day from start to end inclusive; null bounds ('all')
// take every delivered item.
/** @param {readonly UsageWorkItem[]} workItems @param {Date|null} start @param {Date|null} end */
function usageDeliveredCohort(workItems, start, end) {
  return new Set(workItems.filter((item) => {
    if (!item.delivered) return false;
    // usageLoadedWorkItems takes delivered membership from getCompleted's dated cohort.
    const completionDate = /** @type {Date} */ (item.completionDate);
    // usageRangeBounds produces Date/Date or null/null bounds together.
    return start === null || (startOfDay(completionDate) >= start && startOfDay(completionDate) <= /** @type {Date} */ (end));
  }));
}

/** @typedef {UsageWorkItem & {row: NormalizedIssue}} UsageLoadedWorkItem */
/** @typedef {{key: string, summary: string, x: number, y: number, tally: UsageCostSummary & Pick<UsageTally, 'tokens'>, tools: Set<string>, lowerBound: boolean, lowerBoundReasons: UsageLowerBoundReason[]}} UsageCycleCostPoint */
/** @typedef {{points: UsageCycleCostPoint[], cohortSize: number, omissions: {noUsage: number, unpriced: number, noCycleTime: number}, unpricedReasonCounts: Record<UsageUnpricedReason, number>[]}} UsageWorkItemCycleCost */

// Prepare the eligible delivered items and their omission reasons for the Cycle Time cost plot.
/** @param {readonly UsageLoadedWorkItem[]} workItems @param {ReadonlySet<UsageWorkItem>} cohort @param {{perItem: Map<string, UsageSummaryTally>, matchedItemTools: Map<UsageWorkItem, Set<string>>}} tallies @param {DurationWorkflowConfig} workflowConfig @param {CycleDatasetFacts} cycleFacts @param {DurationResolver} resolveCycle @returns {UsageWorkItemCycleCost} */
function usageAnalyzeWorkItemCycleCost(workItems, cohort, tallies, workflowConfig, cycleFacts, resolveCycle) {
  const { matchedItemTools, perItem } = tallies;
  let noUsage = 0;
  /** @type {Record<UsageUnpricedReason, number>[]} */
  const unpricedReasonCounts = [];
  const priced = workItems.flatMap((item) => {
    if (!cohort.has(item)) return [];
    const tools = matchedItemTools.get(item);
    const tally = tools && perItem.get(item.key);
    if (!tools || !tally) { noUsage++; return []; }
    if (usageAllUnpriced(tally)) { unpricedReasonCounts.push(tally.unpriced.reasons); return []; }
    return [{ item, tally, tools }];
  });
  const { computable } = cycleTimeItems(priced.map(({ item }) => item.row), workflowConfig, cycleFacts, resolveCycle);
  const durations = new Map(computable.map(({ row, value }) => [row, value]));
  /** @type {UsageCycleCostPoint[]} */
  const points = [];
  let noCycleTime = 0;
  for (const { item, tally, tools } of priced) {
    const x = durations.get(item.row);
    if (x === undefined || !Number.isFinite(x) || x < 0) { noCycleTime++; continue; }
    const lowerBoundReasons = usageLowerBoundReasons(tally);
    points.push({ key: item.key, summary: item.summary ?? '', x, y: tally.cost, tally, tools,
      lowerBound: lowerBoundReasons.length > 0, lowerBoundReasons });
  }
  points.sort((a, b) => a.key.localeCompare(b.key));
  return { points, cohortSize: cohort.size, omissions: { noUsage, unpriced: unpricedReasonCounts.length, noCycleTime },
    unpricedReasonCounts };
}

// ── the Rust summary: what the page asks for and how it reads the answer ──────

// The costliest sessions the range-wide list shows; a Cost trend day lists its sessions a page at a time. A row button carries
// its index in `sessionsShown`, never the session id, and the open session finds its row through that index.
const USAGE_SESSIONS_SHOWN = 20;
// The items of a long list usage_summary answers first and usage_page answers at a time (src-tauri/src/usage/summary.rs).
const USAGE_PAGE_LENGTH = 100;
const USAGE_HOUR_MS = 3_600_000;
// The zone table reaches two days past every instant the answer reads, so no local day it names falls outside it.
const USAGE_ZONE_MARGIN_MS = 2 * 24 * USAGE_HOUR_MS;

/**
 * @typedef {{range: UsageRange, runtime: UsageRuntimeFilter, repo: UsageFilter, branch: UsageFilter,
 *   compare: {mode: 'off'|'previous'|'between', from: Date|null, to: Date|null}, costDay: Date|null, session: string|null,
 *   workItemStartType: UsageStartType|typeof USAGE_FILTER_ALL}} UsageSelection
 * @typedef {{kind: 'off'}|{kind: 'all'|'order'|'same'|'overlap'|'epoch'}|{kind: 'previous'|'between', range: UsagePreviousRange}} UsageComparisonPeriod
 * @typedef {{key: string, summary: string, parentMissing: boolean, loadedChildren: number|null}} UsageParentGroup
 * @typedef {{read: UsagePullRequestRead|null, items: UsageWorkItem[], cohort: Set<UsageWorkItem>, parents: UsageParentGroup[],
 *   projectRepositories: number}} UsageSummaryInventory
 */

// The offset the local zone holds at an instant, read from the local getters. setUTCFullYear, as usageDayCount.
/** @param {number} at */
function usageZoneOffset(at) {
  const local = new Date(at);
  const utc = new Date(0);
  utc.setUTCFullYear(local.getFullYear(), local.getMonth(), local.getDate());
  utc.setUTCHours(local.getHours(), local.getMinutes(), local.getSeconds(), local.getMilliseconds());
  return utc.getTime() - at;
}

// The local offset from fromMs to toMs as the query's zone: the offset at fromMs from 0 on, then one entry for each change,
// probed hourly and found to the millisecond.
/** @param {number} fromMs @param {number} toMs @returns {UsageSummaryQuery['zone']} */
function usageZoneTable(fromMs, toMs) {
  const table = [{ fromMs: 0, offsetMs: usageZoneOffset(fromMs) }];
  for (let at = fromMs; at < toMs;) {
    const next = Math.min(at + USAGE_HOUR_MS, toMs);
    const offset = usageZoneOffset(at);
    if (usageZoneOffset(next) !== offset) {
      let [before, after] = [at, next];
      while (after - before > 1) {
        const middle = Math.floor((before + after) / 2);
        if (usageZoneOffset(middle) === offset) before = middle;
        else after = middle;
      }
      table.push({ fromMs: after, offsetMs: usageZoneOffset(after) });
    }
    at = next;
  }
  return table;
}

// The period Compare reads beside the range: none, a reason it cannot be one, or its dates. All time has no period before it,
// and a custom period must end on or after its start, differ from the range and end before it starts. A period that starts
// before 1970 is one Rust cannot read.
/** @param {UsageRange['preset']} preset @param {UsageBounds} bounds @param {UsageSelection['compare']} compare @returns {UsageComparisonPeriod} */
function usageComparisonPeriod(preset, { start, end }, { mode, from, to }) {
  if (mode === 'off') return { kind: 'off' };
  if (preset === 'all' || start === null) return { kind: 'all' };
  if (mode === 'previous') {
    const range = usagePreviousRange(start, usageDayCount(start, end));
    return range.from < usageFirstDay() ? { kind: 'epoch' } : { kind: 'previous', range };
  }
  // Custom controls seed both dates and refuse cleared ones.
  const [first, last] = [/** @type {Date} */ (from), /** @type {Date} */ (to)];
  if (last < first) return { kind: 'order' };
  if (first < usageFirstDay()) return { kind: 'epoch' };
  if (first.getTime() === start.getTime() && last.getTime() === end.getTime()) return { kind: 'same' };
  if (first <= end && start <= last) return { kind: 'overlap' };
  return { kind: 'between', range: { preset: 'between', from: first, to: last } };
}

/** @param {UsageFilter} filter @returns {UsageQueryFilter} */
function usageQueryFilter(filter) {
  return filter === USAGE_FILTER_ALL ? { kind: 'all' } : filter === null ? { kind: 'unattributed' } : { kind: 'value', value: filter };
}

/** @param {{from: Date, to: Date}} period @returns {UsageQueryRange} */
function usageQueryBetween({ from, to }) {
  return { kind: 'between', from: usageLocalDate(from), to: usageLocalDate(to) };
}

// The pull request read the query carries for a GitHub repository, each head classed by whether it is the repository's own.
/** @param {UsagePullRequestRead|null} read @param {UsageFilter} repository @returns {UsageSummaryQuery['pullRequests']} */
function usagePullRequestsQuery(read, repository) {
  if (repository === USAGE_FILTER_ALL) return null;
  const name = usageGithubRepository(repository);
  if (read === null || name === null || read.repository.nameWithOwner.toLowerCase() !== name.toLowerCase()) return { read: null };
  const own = read.repository;
  /** @param {string|null} at */
  const instant = (at) => (at === null ? null : Date.parse(at));
  return { read: { defaultBranch: read.defaultBranch || null, pullRequests: read.pullRequests.map((pr) => ({
    id: pr.id, number: pr.number, headRefName: pr.headRefName, state: pr.state, mergedAtMs: instant(pr.mergedAt), closedAtMs: instant(pr.closedAt),
    head: pr.headRepository === null ? 'unavailable' : pr.headRepository.id === own.id && pr.headRepository.nameWithOwner.toLowerCase() === own.nameWithOwner.toLowerCase() ? 'same' : 'fork',
  })) } };
}

// The work items the query carries: the cohort the range delivers, each reference's item (the last to claim it), and the
// parent groups, a group with a repeated or shared identity sent without children so it adds nothing up.
/** @param {UsageWorkItemSource} source @param {readonly UsageWorkItem[]} items @param {UsageBounds} bounds @param {UsageSelection['workItemStartType']} startType */
function usageWorkItemsQuery(source, items, { start, end }, startType) {
  const cohort = usageDeliveredCohort(items, start, end);
  /** @type {Map<string, UsageWorkItem>} */
  const byRef = new Map();
  /** @type {Set<UsageWorkItem>} */
  const claimants = new Set();
  for (const item of items) {
    const ref = source === 'jira' ? item.key : usageWorkItemKeyRef(item.key);
    if (ref === null) continue;
    const previous = byRef.get(ref);
    if (previous) {
      claimants.add(previous);
      claimants.add(item);
    }
    byRef.set(ref, item);
  }
  const groups = parentChildGroups(items, (item) => Boolean(item.parentItem), (item) => Boolean(item.childSplit));
  const ambiguous = groups.map(({ children, ambiguous: duplicate }) => duplicate || children.some((child) => claimants.has(child)));
  const projectRepositories = source === 'jira' ? [] : [...usageProjectRepositories(items)];
  /** @type {UsageQueryWorkItems} */
  const query = {
    source, startType: startType === USAGE_FILTER_ALL ? null : startType,
    items: items.map((item) => ({ key: item.key, delivered: item.delivered, inCohort: cohort.has(item) })),
    refs: [...byRef].map(([ref, item]) => [ref, items.indexOf(item)]),
    parents: groups.map(({ children }, i) => ({ children: ambiguous[i] ? null : children.map((child) => items.indexOf(child)) })),
    projectRepositories,
  };
  /** @type {UsageParentGroup[]} */
  const parents = groups.map(({ key, parents: loaded, children }, i) => ({ key, summary: loaded.length === 1 ? loaded[0].summary ?? '' : '',
    parentMissing: loaded.length === 0, loadedChildren: ambiguous[i] ? null : children.length }));
  return { query, cohort, parents, projectRepositories: projectRepositories.length };
}

// The usage_summary query for a selection of the view, with the inventory its answer is read against: the pull request read
// and work items it was encoded from, copied, so a list the page replaces while the answer is out cannot shift an index.
// The headline baseline is the period before the range; Compare's Previous period answers it itself.
/**
 * @param {UsageSelection} selection @param {UsageExtent} extent @param {Date} now
 * @param {{workItems: {source: UsageWorkItemSource, items: readonly UsageWorkItem[]}|null, pullRequests: UsagePullRequestRead|null}} loaded
 * @returns {{query: UsageSummaryQuery, inventory: UsageSummaryInventory}}
 */
function usageSummaryQuery(selection, extent, now, loaded) {
  const { range, runtime, repo, branch, compare, costDay, session, workItemStartType } = selection;
  const bounds = usageRangeBounds(range.preset, range.from, now, range.to);
  const period = extent.turns ? usageComparisonPeriod(range.preset, bounds, compare) : { kind: 'off' };
  const comparison = 'range' in period ? period.range : null;
  const before = bounds.start === null ? null : usagePreviousRange(bounds.start, usageDayCount(bounds.start, bounds.end));
  const baseline = before === null || period.kind === 'previous' || before.from < usageFirstDay() ? null : before;
  const pullRequests = usagePullRequestsQuery(loaded.pullRequests, repo);
  const items = loaded.workItems ? [...loaded.workItems.items] : [];
  const workItems = loaded.workItems && usageWorkItemsQuery(loaded.workItems.source, items, bounds, workItemStartType);
  const instants = [extent.firstMs, extent.lastMs, extent.allowanceFirstMs, extent.allowanceLastMs, now.getTime(),
    ...[bounds.start, bounds.end, ...[comparison, baseline].flatMap((span) => (span === null ? [] : [span.from, span.to]))]
      .map((day) => day?.getTime() ?? null),
    costDay?.getTime() ?? null,
    ...(pullRequests?.read?.pullRequests ?? []).flatMap(({ mergedAtMs, closedAtMs }) => [mergedAtMs, closedAtMs])]
    .filter((at) => at !== null);
  return {
    query: {
      zone: usageZoneTable(Math.max(0, Math.min(...instants) - USAGE_ZONE_MARGIN_MS), Math.max(...instants) + USAGE_ZONE_MARGIN_MS),
      range: bounds.start === null ? { kind: 'all' } : usageQueryBetween({ from: bounds.start, to: bounds.end }),
      today: usageLocalDate(now),
      runtime: runtime === USAGE_FILTER_ALL ? null : runtime,
      repository: usageQueryFilter(repo),
      branch: usageQueryFilter(branch),
      comparisonCost: extent.turns > 0 && compare.mode !== 'off' && range.preset !== 'all',
      baseline: baseline && usageQueryBetween(baseline),
      comparison: comparison && usageQueryBetween(comparison),
      costDay: costDay && usageLocalDate(costDay),
      session,
      sessionLimit: USAGE_SESSIONS_SHOWN,
      pullRequests,
      workItems: workItems && workItems.query,
    },
    inventory: {
      read: pullRequests?.read ? loaded.pullRequests : null,
      items,
      cohort: workItems?.cohort ?? new Set(),
      parents: workItems?.parents ?? [],
      projectRepositories: workItems?.projectRepositories ?? 0,
    },
  };
}

// A local YYYY-MM-DD as its local midnight.
/** @param {string} date */
function usageDayOf(date) {
  const [year, month, day] = date.split('-').map(Number);
  return usageLocalDay(year, month - 1, day);
}

/** @template K @param {[K, UsageSummaryTally][]} pairs @returns {Map<K, UsageSummaryTally>} */
const usageGroupsOf = (pairs) => new Map(pairs);

// An exact amount in billionths of a dollar, straight from its decimal string so no digit passes through a double.
/** @param {string|null} amount */
const usageExactOf = (amount) => (amount === null ? null : BigInt(amount));

/** @param {UsageAnswerSessions} sessions */
function usageReceiveSessions({ ranked, count, unpriced }) {
  return {
    ranked: ranked.map(({ id, tally, runtimes, repositories, firstMs, workItems }) => ({ sessionId: id, tally, runtimes: new Set(runtimes), repositories: new Set(repositories), first: firstMs, workItems })),
    count, unpriced,
  };
}

// An answer's first and last local dates as the page's bounds: both days, or neither.
/** @param {{start: string|null, end: string|null}} dates @returns {UsageBounds} */
function usageBoundsOf({ start, end }) {
  return start === null || end === null ? { start: null, end: null } : { start: usageDayOf(start), end: usageDayOf(end) };
}

/** @param {UsageAnswerFigures} figures */
function usageReceiveFigures(figures) {
  /** @param {UsageAnswerPairs<string>} pairs */
  const byDay = (pairs) => new Map(pairs.map(([date, tally]) => [usageDayOf(date).getTime(), tally]));
  const { comparisonCost } = figures;
  return {
    ...usageBoundsOf(figures),
    dayCount: figures.dayCount,
    days: figures.days && figures.days.map(([date, tally]) => ({ day: usageDayOf(date), tally })),
    total: figures.total,
    byWeek: byDay(figures.byWeek),
    byMonth: byDay(figures.byMonth),
    byModel: usageGroupsOf(figures.byModel),
    byRepository: usageGroupsOf(figures.byRepository),
    byThread: usageGroupsOf(figures.byThread),
    byAgentType: usageGroupsOf(figures.byAgentType),
    byStartType: usageGroupsOf(figures.byStartType),
    sessions: usageReceiveSessions(figures.sessions),
    byWeekdayHour: figures.byWeekdayHour,
    byToolWorkItemCost: new Map(figures.byToolWorkItemCost),
    comparisonCost: comparisonCost && { total: usageExactOf(comparisonCost.total),
      byRepository: new Map(comparisonCost.byRepository.map(([repository, amount]) => [repository, /** @type {bigint} */ (usageExactOf(amount))])) },
    tokensProcessed: figures.tokensProcessed,
    cacheHitRatio: figures.cacheHitRatio,
    averageCostPerDay: figures.averageCostPerDay,
  };
}

// The pull request figures, each pull request named by its id in the read the query carried.
/** @param {NonNullable<UsageSummaryAnswer['pullRequests']>} answer @param {UsagePullRequestRead|null} read */
function usageReceivePullRequests({ scoped, cohort }, read) {
  const byId = new Map((read?.pullRequests ?? []).map((pr) => [pr.id, pr]));
  /** @param {string} id */
  const prOf = (id) => /** @type {UsagePullRequest} */ (byId.get(id));
  /** @param {{id: string, tally: UsageSummaryTally, tools: string[]}} entry */
  const withTools = ({ id, tally, tools }) => ({ pr: prOf(id), tally, tools: new Set(tools) });
  /** @param {{tally: UsageSummaryTally, groups: [UsageAnswerFlowKey, UsageSummaryTally][], reasons?: UsageAnswerFlowReason[]}} flow */
  const flowOf = ({ tally, groups, reasons }) => ({ tally, groups: new Map(groups.map(([{ pullRequestId }, groupTally]) => [pullRequestId, groupTally])), ...(reasons ? { reasons } : {}) });
  const priced = cohort.priced.map(({ id, cost, lowerBound, tools, primaryTool }) => ({ pr: prOf(id), cost, lowerBound, tools: new Set(tools), primaryTool }));
  return {
    scoped: {
      pullRequests: new Map(scoped.pullRequests.map((entry) => [entry.id, withTools(entry)])),
      unlinked: scoped.unlinked,
      unlinkedBranches: new Map(scoped.unlinkedBranches),
      unlinkedByReason: usageGroupsOf(scoped.unlinkedByReason),
      unmatched: scoped.unmatched.map(({ id, reason }) => ({ pr: prOf(id), reason })),
      matched: scoped.matched,
      flows: new Map(scoped.flows.map(([runtime, outcomes]) => [runtime,
        new Map(outcomes.map(([outcome, flow]) => [outcome, flowOf(flow)]))])),
    },
    cohort: {
      merged: cohort.merged, withUsage: cohort.withUsage, unpriced: cohort.unpriced, costs: cohort.costs.map(withTools), priced, partial: cohort.partial,
      summary: usageMergedPullRequestCostSummary(priced.map(({ cost }) => cost)),
    },
  };
}

/**
 * @typedef {{pr: UsagePullRequest, cost: number, lowerBound: boolean, tools: Set<string>, primaryTool: string}} UsagePricedEntry
 * @typedef {{tally: UsageSummaryTally, groups: Map<string, UsageSummaryTally>, reasons?: UsageAnswerFlowReason[]}} UsageReceivedFlow
 * @typedef {Map<string, Map<UsageRepositoryFlowOutcome, UsageReceivedFlow>>} UsageReceivedFlows
 * @typedef {{merged: number, inflight: number, main: number, unlinked: number, other: number, otherReasons: {reason: string, tokens: number}[]}} UsageSankeyDestination
 */

// Each tool's recorded tokens by destination: merged and in flight pull requests, the default branch, unlinked branches,
// and other, which holds the other-unlinked flow's reasons and the matched groups of closed pull requests.
/** @param {UsageReceivedFlows} flows @param {UsagePullRequestRead} read @returns {Record<string, UsageSankeyDestination>} */
function usageSankeyDestinations(flows, read) {
  const states = new Map(read.pullRequests.map(({ id, state }) => [id, state]));
  /** @param {UsageSummaryTally|undefined} tally */
  const tokensOf = (tally) => (tally ? usageTokensProcessed(tally.tokens) : 0);
  return Object.fromEntries([...flows].map(([tool, outcomes]) => {
    const otherUnlinked = outcomes.get('other-unlinked');
    let merged = 0, inflight = 0, closed = 0;
    for (const [id, group] of outcomes.get('matched')?.groups ?? []) {
      const state = states.get(id);
      if (state === 'MERGED') merged += tokensOf(group);
      else if (state === 'OPEN') inflight += tokensOf(group);
      else closed += tokensOf(group);
    }
    const otherReasons = (otherUnlinked?.reasons ?? []).map(({ reason, tokens }) => ({ reason, tokens }));
    if (closed > 0) otherReasons.push({ reason: 'Closed without merging', tokens: closed });
    return [tool, { merged, inflight, main: tokensOf(outcomes.get('default-branch')?.tally), unlinked: tokensOf(outcomes.get('unlinked-branch')?.tally),
      other: tokensOf(otherUnlinked?.tally) + closed, otherReasons }];
  }));
}

// The merged destination's share of every recorded token in the scoped flows, or null with no recorded tokens.
/** @param {UsageReceivedFlows} flows @param {UsagePullRequestRead} read */
function usageMergedTokenShare(flows, read) {
  const recorded = [...flows.values()].reduce((sum, outcomes) => sum + [...outcomes.values()].reduce((tools, { tally }) => tools + usageTokensProcessed(tally.tokens), 0), 0);
  const merged = Object.values(usageSankeyDestinations(flows, read)).reduce((sum, destination) => sum + destination.merged, 0);
  return recorded === 0 ? null : merged / recorded;
}

// The costliest day by priced cost, the earliest on a tie, with the pull requests merged that day; a day holding unpriced
// Turns ranks by its priced cost and is a lower bound. Null when no day has a priced Turn, a $0 day included when it has one.
/** @param {readonly {day: Date, tally: UsageSummaryTally}[]} days @param {readonly {day: Date, count: number}[]} counts */
function usagePeakDay(days, counts) {
  /** @type {{day: Date, tally: UsageSummaryTally}|null} */
  let peak = null;
  for (const entry of days) {
    if (entry.tally.turns > entry.tally.unpriced.count && (peak === null || entry.tally.cost > peak.tally.cost)) peak = entry;
  }
  if (peak === null) return null;
  const { day, tally } = peak;
  return { day, cost: tally.cost, lowerBound: usageLowerBoundReasons(tally).length > 0, merged: counts.find((entry) => entry.day.getTime() === day.getTime())?.count ?? 0 };
}

// The pull requests the read says merged on each local day of `days`, in `days` order.
/** @param {UsagePullRequestRead} read @param {readonly {day: Date}[]} days */
function usageDailyMergedCounts(read, days) {
  /** @type {Map<number, number>} */
  const merges = new Map();
  for (const { mergedAt } of read.pullRequests) {
    if (mergedAt === null) continue;
    const day = startOfDay(new Date(mergedAt)).getTime();
    merges.set(day, (merges.get(day) ?? 0) + 1);
  }
  return days.map(({ day }) => ({ day, count: merges.get(day.getTime()) ?? 0 }));
}

// The mean Turns of the cohort's pull requests with usage, or null with none.
/** @param {readonly {turns: number}[]} entries */
function usageTurnsPerPr(entries) {
  return entries.length === 0 ? null : entries.reduce((sum, { turns }) => sum + turns, 0) / entries.length;
}

// The median and P85 Turns of a session, from `[turns, sessions]` pairs, or null with no sessions.
/** @param {readonly (readonly [number, number])[]} sessionTurns @returns {{p50: number, p85: number} | null} */
function usageSessionPercentiles(sessionTurns) {
  const turns = sessionTurns.flatMap(([count, sessions]) => Array(sessions).fill(count));
  return turns.length === 0 ? null : { p50: percentile(turns, 50), p85: percentile(turns, 85) };
}

// The median cycle hours from creation to merge of the priced merged pull requests, or null with none.
/** @param {readonly UsagePricedEntry[]} priced */
function usageMedianCycleHours(priced) {
  if (priced.length === 0) return null;
  return percentile(priced.map(({ pr }) => (Date.parse(/** @type {string} */ (pr.mergedAt)) - Date.parse(pr.createdAt)) / 3_600_000), 50);
}

/**
 * @typedef {{pr: UsagePullRequest, tally: UsageSummaryTally, tools: Set<string>, primaryTool: string|null, priced: boolean,
 *   cost: number|null, lowerBound: boolean, cycleHours: number, costPerHour: number|null, turnsPerHour: number|null}} UsagePrFact
 */

// Each merged pull request with usage, with its hours from creation to merge and its cost and Turns per hour. A pull
// request whose Turns are all unpriced has no cost, cost rate or primary tool; one merged as it was created has no rate.
/** @param {{costs: readonly {pr: UsagePullRequest, tally: UsageSummaryTally, tools: Set<string>}[], priced: readonly UsagePricedEntry[]}} cohort @returns {UsagePrFact[]} */
function usagePrFacts({ costs, priced }) {
  const pricedOf = new Map(priced.map((entry) => [entry.pr, entry]));
  return costs.map(({ pr, tally, tools }) => {
    const record = pricedOf.get(pr);
    const cycleHours = (Date.parse(/** @type {string} */ (pr.mergedAt)) - Date.parse(pr.createdAt)) / 3_600_000;
    const cost = record ? record.cost : null;
    return { pr, tally, tools, primaryTool: record ? record.primaryTool : null, priced: Boolean(record), cost,
      lowerBound: record ? record.lowerBound : false, cycleHours,
      costPerHour: cycleHours === 0 || cost === null ? null : cost / cycleHours,
      turnsPerHour: cycleHours === 0 ? null : tally.turns / cycleHours };
  });
}

// The Inspector's quick picks among the priced pull requests: the highest cost, the shortest cycle time and the latest
// merge, each a pull request number, the lower number on a tie, or null with none priced.
/** @param {readonly UsagePrFact[]} facts @returns {{highestCost: number|null, fastest: number|null, latest: number|null}} */
function usagePrQuickPicks(facts) {
  const priced = facts.filter(({ priced }) => priced);
  /** @param {(fact: UsagePrFact) => number} value higher wins */
  const pick = (value) => priced.reduce((/** @type {UsagePrFact|null} */ best, fact) => {
    if (best === null) return fact;
    const difference = value(fact) - value(best);
    return difference > 0 || (difference === 0 && fact.pr.number < best.pr.number) ? fact : best;
  }, null)?.pr.number ?? null;
  return {
    highestCost: pick(({ cost }) => /** @type {number} */ (cost)),
    fastest: pick(({ cycleHours }) => -cycleHours),
    latest: pick(({ pr }) => Date.parse(/** @type {string} */ (pr.mergedAt))),
  };
}

// The work item figures, each item named by its index in the list the query carried.
/** @param {NonNullable<UsageSummaryAnswer['workItems']>} answer @param {UsageSummaryInventory} inventory */
function usageReceiveWorkItems(answer, { items, cohort, parents, projectRepositories }) {
  /** @param {UsageAnswerWorkItemTallies} tallies */
  const tallies = ({ perItem, matchedItemTools }) => ({
    perItem: usageGroupsOf(perItem),
    matchedItemTools: new Map(matchedItemTools.map(([index, tools]) => [items[index], new Set(tools)])),
  });
  const { lines } = answer;
  return {
    lines: { ...lines, byOtherRepository: usageGroupsOf(lines.byOtherRepository) },
    ...tallies(answer),
    selected: answer.selected && tallies(answer.selected),
    cohort, cohortSize: cohort.size, joined: answer.joined, projectRepositories,
    parents: parents.map((group, i) => ({ ...group, ...answer.parents[i] })),
  };
}

// A usage_summary answer as the renderers read it: groups as Maps, dates as local midnights, exact amounts as BigInt, and pull
// requests and work items as the objects of the inventory its query captured, never what the page holds when it arrives.
/** @param {UsageSummaryAnswer} answer @param {UsageSummaryInventory} inventory */
function usageReceiveSummary(answer, inventory) {
  const { allowance, session } = answer;
  return {
    figures: usageReceiveFigures(answer.figures),
    dailyByTool: answer.dailyByTool && answer.dailyByTool.map((entry) => ({ ...entry, day: usageDayOf(entry.day) })),
    sessionTurns: answer.sessionTurns,
    baseline: answer.baseline,
    comparison: answer.comparison && usageReceiveFigures(answer.comparison),
    branches: answer.branches,
    // Repository paths, as `[repository, path]` pairs, are asked for when their disclosure first opens.
    paths: /** @type {UsagePage<[string|null, string]>|null} */ (null),
    allowance: {
      ...usageBoundsOf(allowance),
      dayCount: allowance.dayCount,
      days: allowance.days && allowance.days.map(({ day, peak, resets }) => ({ day: usageDayOf(day), peak, resets })),
    },
    costDay: answer.costDay && { total: answer.costDay.total, sessions: usageReceiveSessions(answer.costDay.sessions) },
    session: session && {
      tally: session.tally, byModel: usageGroupsOf(session.byModel), byWorkItem: usageGroupsOf(session.byWorkItem), turns: session.turns, peak: session.peak,
      days: session.days.map(({ day, tally, first, last }) => ({ day: usageDayOf(day).getTime(), tally, first, last })),
    },
    pullRequests: answer.pullRequests && usageReceivePullRequests(answer.pullRequests, inventory.read),
    workItems: answer.workItems && usageReceiveWorkItems(answer.workItems, inventory),
  };
}
