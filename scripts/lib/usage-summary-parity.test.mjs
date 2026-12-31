import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadPage, pageSource, usageReferenceEngineSource } from './page-source.mjs';

// ── the parity corpus ─────────────────────────────────────────────────────────
// src-tauri/fixtures/usage_summary_parity.json holds hand-written cases: a usage file's lines in store order, the
// JavaScript arguments of one Usage view selection (`js`), the Rust summary query that encodes them (`query`) and
// the JavaScript engine's answer to them (`answer`). The Rust summary is held to `query` -> `answer`. A time zone
// is a case's own: the Rust query carries its offsets as a table, so every case sets TZ before it reads a date.
// Filters in `js` follow the page: a missing one is All, null is Unattributed and a string is a name. `today` is
// local noon on its date. `baseline` and `comparison` are optional { from, to } dates of the periods the page asks
// for besides the picked range, `costDay` a local date, `session` a session id and `sessionLimit` the number of
// ranked sessions the answer holds (the page's 20 when missing, null for every session).

// Pieces in the build's concatenation order, as scripts/lib/usage-join.test.mjs loads them, then the reference engine
// (tests/_usage-reference-engine.js), which holds the JavaScript engine the page no longer runs. The engine's "All"
// filter is its own Symbol; PAGE_FILTER_ALL is the page's, which the page's usageSummaryQuery reads.
const source = pageSource(['00-saved-github', '01d-usage-prices', '01e-usage-model', '02c-transition-flow', '05b-throughput-pool', '06d-parent-items']);
const { USAGE_PRICES, USAGE_FILTER_ALL, PAGE_FILTER_ALL, parseUsageJsonl, aggregateUsage, usageLocalDay, usageLocalDate, usageRowFacts, usageAnalyzePullRequests, joinUsageToWorkItems,
  usageRankSessions, usageAllUnpriced, usageSessionDetail, usageBranchesInSelection, usageAllowanceDays, dailyByToolOf, sessionTurnsOf, usageSummaryQuery } = loadPage(
  `${source}\n${usageReferenceEngineSource()}`,
  ['...usageReferenceEngine()', 'PAGE_FILTER_ALL: USAGE_FILTER_ALL', 'usageLocalDay', 'usageLocalDate', 'usageAllUnpriced', 'usageSummaryQuery'],
).page;

const CORPUS = JSON.parse(readFileSync(resolve('src-tauri', 'fixtures', 'usage_summary_parity.json'), 'utf8'));
const HOUR = 3_600_000;
const SESSIONS_SHOWN = 20; // the page's USAGE_SESSIONS_SHOWN

const useZone = (c) => { process.env.TZ = c.zone; };
const dateParts = (date) => date.split('-').map(Number);
const localDay = (date) => { const [year, month, day] = dateParts(date); return usageLocalDay(year, month - 1, day); };
const localNoon = (date) => { const [year, month, day] = dateParts(date); return new Date(year, month - 1, day, 12); };
const filterOf = (value) => (value === undefined ? USAGE_FILTER_ALL : value);
const loadedItems = (items) => items.map((item) => ({ ...item, completionDate: item.completionDate && new Date(item.completionDate) }));

// The offset the zone holds at an instant, from the local getters, and the one a query's table gives.
const zoneOffset = (at) => {
  const d = new Date(at);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()) - at;
};
const tableOffset = (zone, at) => zone.findLast(({ fromMs }) => fromMs <= at).offsetMs;

// Every instant the Rust summary turns into local time: Turns and pull request merge and close times.
const instantsOf = ({ lines, js }) => [
  ...lines.slice(1).map((line) => Date.parse(JSON.parse(line).timestamp)),
  ...(js.pullRequests?.read?.pullRequests ?? []).flatMap(({ mergedAt, closedAt }) => [mergedAt, closedAt]).filter((at) => at !== null).map((at) => Date.parse(at)),
];

function engineArguments({ lines, js }) {
  const parsed = parseUsageJsonl(lines.join('\n'));
  assert.strictEqual(parsed.corrupt, false);
  const range = { preset: js.range.preset, from: js.range.from ? localDay(js.range.from) : null, to: js.range.to ? localDay(js.range.to) : null };
  return { rows: parsed.rows, readings: parsed.allowanceReadings ?? [], range, today: localNoon(js.today), runtime: filterOf(js.runtime), repo: filterOf(js.repository), branch: filterOf(js.branch) };
}

// A { from, to } pair of dates as the engine's between range.
const betweenRange = ({ from, to }) => ({ preset: 'between', from: localDay(from), to: localDay(to) });

// ── the query the page sends for a case's JavaScript arguments ───────────────
// The page's own usageSummaryQuery encodes the fields a view selection decides. A case chooses its baseline, comparison,
// session limit and comparison cost, and the pull requests of a case with no read, as engine inputs no single view
// selection produces, so those come from the case. The query crosses as JSON, which also drops the page realm's prototypes.
function summaryQuery(c) {
  useZone(c);
  const { range, today, runtime, repo, branch } = engineArguments(c);
  const { js } = c;
  const pageFilter = (filter) => (filter === USAGE_FILTER_ALL ? PAGE_FILTER_ALL : filter);
  const selection = { range, runtime: pageFilter(runtime), repo: pageFilter(repo), branch: pageFilter(branch), compare: { mode: 'off', from: null, to: null },
    costDay: js.costDay ? localDay(js.costDay) : null, session: js.session ?? null, workItemStartType: js.workItems?.startType ?? PAGE_FILTER_ALL };
  const extent = { displayName: null, turns: 1, allowanceByRuntime: [], firstMs: null, lastMs: null, allowanceFirstMs: null, allowanceLastMs: null,
    runtimes: [], repositories: [], unattributedRepository: false };
  const loaded = { workItems: js.workItems ? { source: js.workItems.source, items: loadedItems(js.workItems.items) } : null, pullRequests: js.pullRequests?.read ?? null };
  const { zone, ...query } = JSON.parse(JSON.stringify(usageSummaryQuery(selection, extent, today, loaded).query));
  const { baseline, comparison, sessionLimit, comparisonCost, pullRequests } = c.query;
  return { ...query, baseline, comparison, sessionLimit, comparisonCost, ...(js.pullRequests ? {} : { pullRequests }) };
}

// ── the answer: the JavaScript engine's output as plain data ──────────────────
const tallyOf = (tally) => ({ ...tally, sessions: tally.sessions.size, workingDirectories: tally.workingDirectories.size });
const pairsOf = (map, key = (k) => k) => [...map].map(([k, tally]) => [key(k), tallyOf(tally)]);
const dateOf = (date) => (date === null ? null : usageLocalDate(date));
const dateOfMs = (ms) => usageLocalDate(new Date(ms));
const exactOf = (amount) => (amount === null ? null : String(amount));

// Every session of a selection, costliest first as usageRankSessions ranks them and cut to `limit` (null keeps every one);
// the count and the unpriced count are of every session. A session's tools and repositories are sorted, Unattributed first.
const nullFirst = (a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1);
function sessionsOf(a, limit) {
  const ranked = usageRankSessions(a.sessionSelection);
  return {
    ranked: (limit === null ? ranked : ranked.slice(0, limit)).map(({ sessionId, tally, runtimes, repositories, first, workItems }) => ({
      id: sessionId, tally: tallyOf(tally), runtimes: [...runtimes].sort(), repositories: [...repositories].sort(nullFirst), firstMs: first, workItems,
    })),
    count: ranked.length,
    unpriced: ranked.filter(({ tally }) => usageAllUnpriced(tally)).length,
  };
}

function figuresOf(a, limit) {
  return {
    start: dateOf(a.start), end: dateOf(a.end), dayCount: a.dayCount,
    days: a.days && a.days.map(({ day, tally }) => [usageLocalDate(day), tallyOf(tally)]),
    total: tallyOf(a.total),
    byWeek: pairsOf(a.byWeek, dateOfMs), byMonth: pairsOf(a.byMonth, dateOfMs), byModel: pairsOf(a.byModel),
    byRepository: pairsOf(a.byRepository), byThread: pairsOf(a.byThread), byAgentType: pairsOf(a.byAgentType), byStartType: pairsOf(a.byStartType),
    sessions: sessionsOf(a, limit),
    byWeekdayHour: a.byWeekdayHour,
    byToolWorkItemCost: [...a.byToolWorkItemCost],
    comparisonCost: a.comparisonCost ? { total: exactOf(a.comparisonCost.total), byRepository: [...a.comparisonCost.byRepository].map(([repository, amount]) => [repository, exactOf(amount)]) } : null,
    tokensProcessed: a.tokensProcessed, cacheHitRatio: a.cacheHitRatio, averageCostPerDay: a.averageCostPerDay,
  };
}

// One session's Turns in a selection and their breakdowns, as usageSessionDetail gives them; null when the selection holds none.
function sessionDetailOf(selection, sessionId) {
  const detail = usageSessionDetail(selection, sessionId);
  return detail && {
    tally: tallyOf(detail.tally), byModel: pairsOf(detail.byModel),
    days: detail.days.map(({ day, tally, first, last }) => ({ day: dateOfMs(day), tally: tallyOf(tally), first, last })),
    byWorkItem: pairsOf(detail.byWorkItem), turns: detail.turns,
  };
}

// The allowance days of the runtime filter's readings over the picked range.
function allowanceOf(readings, range, today, runtime) {
  const scoped = runtime === USAGE_FILTER_ALL ? readings : readings.filter((reading) => reading.runtime === runtime);
  const { start, end, dayCount, days } = usageAllowanceDays(scoped, range, today);
  return { start: dateOf(start), end: dateOf(end), dayCount, days: days && days.map(({ day, peak, resets }) => ({ day: usageLocalDate(day), peak, resets })) };
}

// A flow key is a pull request id, or a JSON [branch, reason] pair.
const flowKey = (key) => {
  if (!key.startsWith('[')) return { pullRequestId: key };
  const [branch, reason] = JSON.parse(key);
  return { branch, reason };
};
const withTools = ({ pr, tally, tools }) => ({ id: pr.id, tally: tallyOf(tally), tools: [...tools] });

function pullRequestsOf({ scoped, cohort }) {
  return {
    scoped: {
      pullRequests: [...scoped.pullRequests.values()].map(withTools),
      unlinked: [...scoped.unlinked.values()].map(({ branch, reason, tally }) => ({ branch, reason, tally: tallyOf(tally) })),
      unlinkedByReason: pairsOf(scoped.unlinkedByReason),
      unmatched: scoped.unmatched.map(({ pr, reason }) => ({ id: pr.id, reason })),
      matched: scoped.matched,
      flows: [...scoped.flows].map(([runtime, outcomes]) => [runtime, [...outcomes].map(([outcome, byKey]) => [outcome, pairsOf(byKey, flowKey)])]),
      reasons: scoped.reasons,
    },
    cohort: {
      merged: cohort.merged, withUsage: cohort.withUsage, unpriced: cohort.unpriced,
      costs: cohort.costs.map(withTools),
      priced: cohort.priced.map(({ pr, cost, lowerBound, tools, primaryTool }) => ({ id: pr.id, cost, lowerBound, tools: [...tools], primaryTool })),
      partial: cohort.partial,
    },
  };
}

function workItemsOf(joined, workItems) {
  const tallies = ({ perItem, matchedItemTools }) => ({
    perItem: pairsOf(perItem),
    matchedItemTools: [...matchedItemTools].map(([item, tools]) => [workItems.indexOf(item), [...tools]]),
  });
  const { lines } = joined;
  return {
    lines: {
      workItems: tallyOf(lines.workItems), notDelivered: tallyOf(lines.notDelivered), otherRepositories: tallyOf(lines.otherRepositories),
      byOtherRepository: pairsOf(lines.byOtherRepository), noWorkItem: tallyOf(lines.noWorkItem),
    },
    ...tallies(joined),
    selected: joined.selected ? tallies(joined.selected) : null,
    joined: joined.joined,
    parents: joined.parents.map(({ matchedChildren, tally }) => ({ matchedChildren, tally: tally === null ? null : tallyOf(tally) })),
  };
}

function summaryAnswer(c) {
  useZone(c);
  const args = engineArguments(c);
  const { rows, readings, range, today, runtime, repo, branch } = args;
  const { js } = c;
  const facts = usageRowFacts(rows, USAGE_PRICES);
  const figures = aggregateUsage(rows, range, repo, branch, USAGE_PRICES, today, runtime, facts, js.comparisonCost);
  const limit = js.sessionLimit === undefined ? SESSIONS_SHOWN : js.sessionLimit;
  const aggregateOver = (period, comparisonCost) => aggregateUsage(rows, period, repo, branch, USAGE_PRICES, today, runtime, facts, comparisonCost);
  const baseline = js.baseline && aggregateOver(betweenRange(js.baseline));
  const comparison = js.comparison && aggregateOver(betweenRange(js.comparison), true);
  // The Cost trend day's own aggregate, whose sessions and Turns the session pick reads; it holds every session, never cut.
  const day = js.costDay && aggregateOver({ preset: 'between', from: localDay(js.costDay), to: localDay(js.costDay) });
  const includeFlows = Number.isSafeInteger(figures.tokensProcessed) && figures.tokensProcessed > 0;
  const workItems = js.workItems ? loadedItems(js.workItems.items) : null;
  return JSON.parse(JSON.stringify({
    figures: figuresOf(figures, limit),
    dailyByTool: dailyByToolOf({ ...args, facts, figures }),
    sessionTurns: sessionTurnsOf(figures),
    baseline: baseline ? { total: tallyOf(baseline.total), tokensProcessed: baseline.tokensProcessed } : null,
    comparison: comparison ? figuresOf(comparison, limit) : null,
    branches: usageBranchesInSelection(rows, figures, repo, runtime, facts),
    paths: [...figures.byRepository].map(([repository, tally]) => [repository, [...tally.workingDirectories].sort()]),
    allowance: allowanceOf(readings, range, today, runtime),
    costDay: day ? { total: tallyOf(day.total), sessions: sessionsOf(day, null) } : null,
    session: js.session ? sessionDetailOf((day ?? figures).sessionSelection, js.session) : null,
    pullRequests: js.pullRequests ? pullRequestsOf(usageAnalyzePullRequests(facts, figures, {
      repository: repo, branch, runtime, read: js.pullRequests.read, allTimeToday: range.preset === 'all' ? today : null, includeFlows,
    })) : null,
    workItems: workItems ? workItemsOf(joinUsageToWorkItems(rows, workItems, range, runtime, repo, branch, USAGE_PRICES, today,
      js.workItems.source, facts, js.workItems.startType ?? USAGE_FILTER_ALL), workItems) : null,
  }));
}

// ── tests ─────────────────────────────────────────────────────────────────────
// existing behaviour: the corpus pins the JavaScript engine as it stands.
test('parity cases are in store order, their zone tables match JavaScript offsets, and their queries encode their JavaScript arguments', () => {
  for (const c of CORPUS) {
    const { zone, ...encoded } = c.query;
    const records = c.lines.slice(1).map((line) => JSON.parse(line));
    const keys = records.filter(({ kind }) => kind === 'turn').map(({ timestamp, runtime, turnId }) => [timestamp, runtime, turnId]);
    const stored = [...keys].sort((a, b) => a.reduce((order, part, i) => order || Buffer.compare(Buffer.from(part), Buffer.from(b[i])), 0));
    assert.deepStrictEqual(keys, stored, `${c.name} Turns are in (timestamp, runtime, turnId) byte order`);
    // The readings follow every Turn, by timestamp, used percent and reset, a reading with no reset before one with.
    const readingKeys = records.filter(({ kind }) => kind === 'weeklyAllowance').map(({ timestamp, usedPercent, resetsAtSeconds }) => [timestamp, usedPercent, resetsAtSeconds ?? -1]);
    const readingsStored = [...readingKeys].sort((a, b) => a.reduce((order, part, i) => order || (part < b[i] ? -1 : part > b[i] ? 1 : 0), 0));
    assert.deepStrictEqual(readingKeys, readingsStored, `${c.name} allowance readings are in (timestamp, usedPercent, resetsAtSeconds) order`);
    const firstReading = records.findIndex(({ kind }) => kind === 'weeklyAllowance');
    assert.ok(firstReading === -1 || records.slice(firstReading).every(({ kind }) => kind === 'weeklyAllowance'), `${c.name} allowance readings follow every Turn`);

    useZone(c);
    assert.ok(zone[0].fromMs === 0 && zone.every(({ fromMs }, i) => i === 0 || fromMs > zone[i - 1].fromMs), `${c.name} zone table starts at 0 and increases`);
    const matches = (at) => assert.strictEqual(tableOffset(zone, at), zoneOffset(at), `${c.name} offset at ${new Date(at).toISOString()}`);
    const instants = instantsOf(c);
    instants.forEach(matches);
    for (let at = Math.floor(Math.min(...instants) / HOUR) * HOUR; at <= Math.max(...instants); at += HOUR) matches(at);
    zone.slice(1).forEach(({ fromMs }, i) => assert.strictEqual(zoneOffset(fromMs - 1), zone[i].offsetMs, `${c.name} offset before ${new Date(fromMs).toISOString()}`));

    assert.deepStrictEqual(encoded, summaryQuery(c), `${c.name} query`);
  }
});

// existing behaviour: independent anchors, each worked by hand or taken from a spec's own header comment.
test('parity answers keep the hand-worked anchors', () => {
  const answerOf = (name) => {
    const c = CORPUS.find((candidate) => candidate.name === name);
    assert.ok(c, name);
    return c.answer;
  };
  const processed = ({ tokens }) => tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheWrite + tokens.output;
  const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) <= 1e-12 * Math.abs(expected), `${message}: ${actual} is not ${expected}`);
  const sum = (tallies) => tallies.reduce((total, tally) => ({ turns: total.turns + tally.turns, cost: total.cost + tally.cost }), { turns: 0, cost: 0 });
  const input = (perItem) => Object.fromEntries(perItem.map(([key, tally]) => [key, tally.tokens.input]));
  const turnsOf = ({ lines }) => [lines.workItems.turns, lines.noWorkItem.turns, lines.otherRepositories.turns];

  // docs/FIXTURES.md, Usage-view fixtures: 14 Turns and $0.065, of which 4 and $0.015 are pull requests' and 10 and $0.050 unlinked.
  const { figures, pullRequests } = answerOf('pull-requests-read');
  assert.strictEqual(figures.total.turns, 14);
  close(figures.total.cost, 0.065, 'repository total');
  const linked = sum(pullRequests.scoped.pullRequests.map(({ tally }) => tally));
  assert.strictEqual(linked.turns, 4);
  close(linked.cost, 0.015, 'pull request cost');
  const unlinked = sum(pullRequests.scoped.unlinked.map(({ tally }) => tally));
  assert.strictEqual(unlinked.turns, 10);
  close(unlinked.cost, 0.05, 'unlinked cost');

  // scripts/lib/usage-join.test.mjs, 30d all: lines (a) 5 Turns and 2,530 tokens, (b) 3 and 330, (c) 8 and 1,870; #1312 holds 1,870 tokens and $0.01275.
  const { workItems: thirty } = answerOf('work-items-30d');
  assert.deepStrictEqual([thirty.lines.workItems, thirty.lines.otherRepositories, thirty.lines.noWorkItem].map((tally) => [tally.turns, processed(tally)]),
    [[5, 2530], [3, 330], [8, 1870]]);
  const issue = thirty.perItem.find(([key]) => key === 'flowgauge-labs/flow-metrics-dashboard#1312')[1];
  assert.strictEqual(processed(issue), 1870);
  close(issue.cost, 0.01275, '#1312 cost');

  // scripts/lib/usage-join.test.mjs, recorded Codex work item evidence: the same seven Turns, read as GitHub and as Jira items.
  const github = answerOf('recorded-decisions-github').workItems;
  assert.deepStrictEqual(input(github.perItem), { 'acme/repo#42': 77, 'other/repo#42': 22 });
  assert.deepStrictEqual(turnsOf(github), [3, 2, 2]);
  const jira = answerOf('recorded-decisions-jira').workItems;
  assert.deepStrictEqual(input(jira.perItem), { 'TINY-1': 110 });
  assert.deepStrictEqual(turnsOf(jira), [2, 0, 5]);

  // scripts/lib/usage-model.test.mjs, comparison cost at the safe token limit: a total no double can hold.
  assert.strictEqual(answerOf('comparison-safe-limit').figures.comparisonCost.total, '11258999068488740375');

  // Samoa skipped 2011-12-30 (tzdata): the 29th and 31st are two buckets in a range of three calendar days.
  const apia = answerOf('apia-skipped-day').figures;
  assert.strictEqual(apia.dayCount, 3);
  assert.deepStrictEqual(apia.days.map(([date, tally]) => [date, tally.turns]), [['2011-12-29', 1], ['2011-12-31', 1]]);

  // 14:30Z and 15:30Z are 23:30 and 00:30 in Tokyo, two local days.
  assert.deepStrictEqual(answerOf('midnight-tokyo').figures.days.map(([date, tally]) => [date, tally.turns]), [['2026-09-01', 1], ['2026-09-02', 1]]);

  // tests/usage-compare.spec.ts header: Aug 1 to 31 holds b1..b3, 3 Turns and $0.06 (0.03 + 0.015 + 0.015) of 4,400 + 2,200 + 2,200 = 8,800 tokens, and
  // the Custom period Aug 2 to 5 holds b2 and b3, 2 Turns, $0.03 and 4,400 tokens; the two differ, so a swap shows.
  const custom = answerOf('compare-custom');
  assert.strictEqual(custom.baseline.total.turns, 3);
  close(custom.baseline.total.cost, 0.06, 'baseline cost');
  assert.strictEqual(custom.baseline.tokensProcessed, 8800);
  assert.strictEqual(custom.comparison.total.turns, 2);
  close(custom.comparison.total.cost, 0.03, 'comparison cost');
  assert.strictEqual(custom.comparison.tokensProcessed, 4400);

  // fixtures/usage-view/basic.jsonl holds two Turns of session 00000001-0000-4000-8000-000000000001: req_opus5_priced at 10:00Z, then
  // req_sonnet5_proto_branch at 12:00Z, which are 23:00 on Sep 10 and 01:00 on Sep 11 in Apia (UTC+13), two local days.
  const detail = answerOf('session-detail').session;
  assert.deepStrictEqual(detail.turns.map(({ identity, time }) => [identity, new Date(time).toISOString()]),
    [['["claude-code","req_opus5_priced"]', '2026-09-10T10:00:00.000Z'], ['["claude-code","req_sonnet5_proto_branch"]', '2026-09-10T12:00:00.000Z']]);
  assert.deepStrictEqual(detail.days.map(({ day, tally }) => [day, tally.turns]), [['2026-09-10', 1], ['2026-09-11', 1]]);

  // new behaviour: the usage-tab-delivery lines, D0 2026-09-08 and the range 2026-09-09 to 2026-09-11.
  const delivery = answerOf('usage-tab-delivery');
  // #11 (job/11) spends $0.50 + $1.00 on claude-opus-5 (pr11-claude-d0, pr11-claude-d1) and $3.00 on gpt-5.6-sol (pr11-codex-d0), so codex
  // leads though claude-code is first seen and alone in range; #12 (job/12) ties at $2.00 each (pr12-claude, pr12-codex), and claude-code
  // sorts before codex; #13's one Turn (pr13-codex-unpriced, gpt-reserve) is unpriced, so #13 is not priced. #14 (job/14) ties exactly on D0:
  // pr14-claude's 12,000 claude-opus-5 output tokens at $25 per million are $0.30, and pr14-codex-a's 5,000 and pr14-codex-b's 10,000
  // gpt-5.6-sol output tokens at $20 per million (from 2026-08-21) are $0.10 + $0.20 = $0.30, so claude-code sorts before codex.
  assert.deepStrictEqual(Object.fromEntries(delivery.pullRequests.cohort.priced.map(({ id, primaryTool }) => [id, primaryTool])),
    { PR_11: 'codex', PR_12: 'claude-code', PR_14: 'claude-code' });
  // The no-pr line is the one Turn on branch spike, which no read pull request heads.
  const flows = new Map(delivery.pullRequests.scoped.flows.map(([runtime, outcomes]) => [runtime, new Map(outcomes)]));
  assert.deepStrictEqual((flows.get('claude-code').get('unlinked-branch') ?? []).map(([{ branch }, { turns }]) => [branch, turns]), [['spike', 1]]);
  assert.ok([...flows.values()].every((outcomes) => (outcomes.get('other-unlinked') ?? []).every(([{ reason }]) => reason !== 'No matching PR')),
    'no No matching PR group remains under other-unlinked');
  // The after-merge line, codex on job/12 at 2026-09-11T09:00Z after #12 merged at 2026-09-10T12:00Z: input 0 + cache read 0 + the three
  // cache writes null + output 5,000 = 5,000 processed tokens.
  const reasons = new Map(delivery.pullRequests.scoped.reasons);
  assert.deepStrictEqual(reasons.get('codex'), [{ reason: 'Recorded after PR closed', turns: 1, tokens: 5000 }]);
  // Session 00000064-0000-4000-8000-000000000005 names job/12 first (pr12-claude, 09:00Z), then job/11 (pr11-claude-d1, 11:00Z), both in
  // github.com/acme/app; its spike and main Turns name no work item.
  assert.deepStrictEqual(delivery.figures.sessions.ranked.map(({ workItems }) => workItems), [['github.com/acme/app#12', 'github.com/acme/app#11']]);

  // output-and-antigravity on 2026-12-01: the antigravity agy-a, agy-b, agy-e and agy-f lines, the claude-code control line, then the unknown
  // tools of the private-use and supplementary lines. In UTF-16 code units U+10000 (D800 DC00) sorts before U+E000, though its UTF-8 bytes
  // (F0 90 80 80) sort after U+E000's (EE 80 80).
  const outputAndAntigravity = answerOf('output-and-antigravity').dailyByTool;
  assert.deepStrictEqual(outputAndAntigravity.filter(({ day }) => day === '2026-12-01').map(({ runtime }) => runtime),
    ['antigravity', 'claude-code', '\u{10000}', '\uE000']);
  // A day-tool's cost is complete only when none of its Turns makes the day's own cost a lower bound (docs/METRICS.md, Equivalent cost and
  // Priced merge cohort). On 2026-12-31 Antigravity's one Turn, agy-c, is a priced gemini-3.8-flash-high Turn, and every priced Antigravity
  // Turn is a lower bound. On 2026-09-10 Claude Code's req_unrecorded Turn has outputRecorded false, so that day's output is missing.
  const costComplete = (day, runtime) => outputAndAntigravity.find((entry) => entry.day === day && entry.runtime === runtime)?.costComplete;
  assert.strictEqual(costComplete('2026-12-31', 'antigravity'), false, 'a priced Antigravity Turn leaves its day-tool cost incomplete');
  assert.strictEqual(costComplete('2026-09-10', 'claude-code'), false, 'a Claude Code Turn with no recorded output leaves its day-tool cost incomplete');

  // daily-cost-mixed-tools, 2026-10-05, three fully priced Turns in timestamp order: Claude Code 100 output tokens of claude-opus-5 at $25 per
  // million (from 2026-07-24), Codex 3,375 of gpt-5.6-sol at $20 per million (from 2026-08-21), then Claude Code 40,200 at $25. In integer
  // nanodollars (a token costs its rate in nanodollars): 100 x 25,000 + 40,200 x 25,000 = 2,500,000 + 1,005,000,000 = 1,007,500,000 for Claude
  // Code, and 3,375 x 20,000 = 67,500,000 for Codex, 1,075,000,000 for the day, which is $1.075. Added as doubles in Turn order the day
  // is 1.075 and its two tools 1.0074999999999998 + 0.0675 = 1.0749999999999997: no sum of doubles is the day, so each cost is the correctly
  // rounded dollar value of its nanodollars and the tools reconcile with the day in whole nanodollars.
  const mixed = answerOf('daily-cost-mixed-tools');
  assert.deepStrictEqual(mixed.figures.days.map(([date]) => date), ['2026-10-05']);
  const mixedDay = mixed.figures.days[0][1].cost;
  const mixedTools = mixed.dailyByTool.filter(({ day }) => day === '2026-10-05');
  assert.deepStrictEqual(mixedTools.map(({ runtime }) => runtime), ['claude-code', 'codex']);
  const nanodollars = (dollars) => Math.round(dollars * 1e9);
  assert.strictEqual(mixedDay, 1.075, 'the day costs the exact 1,075,000,000 nanodollars');
  assert.deepStrictEqual(mixedTools.map(({ cost }) => cost), [1.0075, 0.0675]);
  const toolNanodollars = mixedTools.reduce((total, { cost }) => total + nanodollars(cost), 0);
  assert.strictEqual(toolNanodollars, nanodollars(mixedDay), "a day's cost is the sum of its tools' costs in nanodollars");
  assert.strictEqual(toolNanodollars, 1_075_000_000);
});

// existing behaviour: a changed answer fails loudly and prints the new one to paste into the corpus.
test("parity answers equal the JavaScript usage engine's in each case's time zone", () => {
  const changed = CORPUS.flatMap((c) => {
    const answer = summaryAnswer(c);
    return isDeepStrictEqual(answer, c.answer) ? [] : [{ name: c.name, answer }];
  });
  assert.ok(changed.length === 0, `the engine's answers differ from the corpus; replace each with:\n${JSON.stringify(changed)}`);
});

// existing behaviour: rows that throw when read show that dailyByToolOf returns null past the day limit without reading a Turn.
test('the reference engine reads no Turn for per-tool days past the day limit', () => {
  const c = CORPUS.find(({ name }) => name === 'daily-cost-mixed-tools');
  useZone(c);
  const { rows, today, runtime, repo, branch } = engineArguments(c);
  const facts = usageRowFacts(rows, USAGE_PRICES);
  const throwingRows = new Proxy([], { get() { throw new Error('a Turn was read'); } });
  const dailyFrom = (from) => {
    const range = betweenRange({ from, to: '2026-10-05' });
    const figures = aggregateUsage(rows, range, repo, branch, USAGE_PRICES, today, runtime, facts);
    return { figures, daily: () => dailyByToolOf({ rows: throwingRows, range, today, runtime, repo, branch, facts, figures }) };
  };
  // 2021-10-01 to 2026-10-05 is 1,831 days inclusive, past the 1,830-day limit: no day is built and no Turn is read.
  const past = dailyFrom('2021-10-01');
  assert.strictEqual(past.figures.dayCount, 1831);
  assert.strictEqual(past.figures.days, null);
  assert.strictEqual(past.daily(), null);
  // Positive control: 2021-10-02 is 1,830 days, within the limit, so the rows are read and the throwing read fails.
  const within = dailyFrom('2021-10-02');
  assert.strictEqual(within.figures.dayCount, 1830);
  assert.throws(within.daily, { message: 'a Turn was read' });
});

// new behaviour: the query's zone table is the page's, read from the Date local getters at each hour of the span the Rust summary turns
// into local time, with each change found to the millisecond. The span runs from two days before the earliest instant the answer reads
// (the first Turn, the first allowance reading, the range and the pull requests) to two days after the latest (the last Turn, the last
// reading, the range, the pull requests and now). The page's functions are looked up where the test calls them, so an absent one fails alone.
test("usageZoneTable holds the zone's offset at both span ends and each change to the millisecond", () => {
  const { page } = loadPage(source, ['usageZoneTable', 'USAGE_FILTER_ALL', 'usageSummaryQuery']);
  const DAY = 24 * HOUR;
  const OFF_HOUR = 17 * 60 * 1000 + 1;
  const at = (iso) => Date.parse(iso);
  // Each zone's allowance reading is before its first Turn and its last Turn after now, so each of two offset changes sits within two days of
  // none of the Turns but inside the span: Los Angeles changes at 2026-03-08T10:00Z and 2026-11-01T09:00Z; Apia (UTC-11, then UTC-10, then
  // UTC+14 over its skipped 2011-12-30, then UTC+13) at 2011-09-24T14:00Z, 2011-12-30T10:00Z and 2012-03-31T14:00Z.
  const cases = [
    { zone: 'America/Los_Angeles', reading: at('2026-03-07T12:00:00Z'), first: at('2026-03-12T12:00:00Z'), now: at('2026-10-25T12:00:00Z'), last: at('2026-11-04T12:00:00Z'), changes: 2 },
    { zone: 'Pacific/Apia', reading: at('2011-09-22T12:00:00Z'), first: at('2011-09-27T12:00:00Z'), now: at('2011-12-27T12:00:00Z'), last: at('2012-04-03T12:00:00Z'), changes: 3 },
  ];
  for (const { zone, reading, first, now, last, changes } of cases) {
    process.env.TZ = zone;
    // The span starts and ends off the hour, so the hourly walk straddles each change and only the bisection finds it to the millisecond.
    const from = Math.min(reading, first) - 2 * DAY - OFF_HOUR;
    const to = Math.max(last, now) + 2 * DAY + OFF_HOUR;
    const table = page.usageZoneTable(from, to);
    const within = (table, instant, message) => assert.strictEqual(tableOffset(table, instant), zoneOffset(instant), `${zone} ${message} ${new Date(instant).toISOString()}`);
    assert.ok(table[0].fromMs === 0 && table.every(({ fromMs }, i) => i === 0 || fromMs > table[i - 1].fromMs), `${zone} table starts at 0 and increases`);
    within(table, from, 'span start');
    within(table, to, 'span end');
    let changed = 0;
    for (let instant = from; instant <= to; instant += HOUR) {
      within(table, instant, 'hour');
      if (instant > from && zoneOffset(instant) !== zoneOffset(instant - HOUR)) changed++;
    }
    assert.strictEqual(changed, changes, `${zone} changes offset ${changes} times in the span`);
    assert.strictEqual(table.length - 1, changes, `${zone} table holds one entry for each change`);
    table.slice(1).forEach(({ fromMs, offsetMs }, i) => {
      assert.strictEqual(zoneOffset(fromMs - 1), table[i].offsetMs, `${zone} offset 1 ms before ${new Date(fromMs).toISOString()}`);
      assert.strictEqual(zoneOffset(fromMs), offsetMs, `${zone} offset at ${new Date(fromMs).toISOString()}`);
    });

    // The query spans the allowance reading and the Turn after now: its table holds the zone's offset at every hour from the first
    // reading to the last Turn.
    const all = page.USAGE_FILTER_ALL;
    const selection = { range: { preset: '30d', from: null }, runtime: all, repo: all, branch: all, compare: { mode: 'off', from: null, to: null },
      costDay: null, session: null, workItemStartType: all };
    const extent = { displayName: null, turns: 2, allowanceByRuntime: [['codex', 1]], firstMs: first, lastMs: last, allowanceFirstMs: reading, allowanceLastMs: reading,
      runtimes: ['claude-code'], repositories: [], unattributedRepository: true };
    const { query } = page.usageSummaryQuery(selection, extent, new Date(now), { workItems: null, pullRequests: null });
    for (let instant = reading; instant <= last; instant += HOUR) within(query.zone, instant, 'query hour');
  }
});
