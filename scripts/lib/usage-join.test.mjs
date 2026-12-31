import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource, usageReferenceEngineSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

process.env.TZ = 'America/Los_Angeles';

// Pieces in the build's concatenation order, then the reference engine (tests/_usage-reference-engine.js), which
// holds the pricing, aggregation and join the page no longer runs.
const source = pageSource(['00-saved-github', '01d-usage-prices', '01e-usage-model', '02c-transition-flow', '05b-throughput-pool', '06d-parent-items']);
const engine = usageReferenceEngineSource();
const { USAGE_PRICES, USAGE_FILTER_ALL, parseUsageJsonl, aggregateUsage, usageLocalDay, usageLocalDate, usageDayCount, usageRangeBounds,
  usagePreviousRange, usageDeliveredCohort, usageTokensProcessed, usageWorkItemRef, joinUsageToWorkItems, usageRowFacts, usageSessionDetail } = loadPage(
  `${source}\n${engine}`,
  ['...usageReferenceEngine()', 'usageLocalDay', 'usageLocalDate', 'usageDayCount', 'usageRangeBounds', 'usagePreviousRange', 'usageDeliveredCohort', 'usageTokensProcessed'],
).page;

const fixture = (name) => readFileSync(resolve('fixtures', 'usage-view', name), 'utf8');

// ── usage days in local time (ahead of UTC: scripts/lib/usage-model.test.mjs) ─
// fixtures/usage-view/midnight.jsonl: two Turns at 2026-09-01T14:30Z and 15:30Z.
// America/Los_Angeles is UTC-7 in September: 07:30 and 08:30 on 1 Sept.
describe('usage days in America/Los_Angeles', () => {
  test('both Turns land on the same local day', () => {
    const ymd = (d) => d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const parsed = parseUsageJsonl(fixture('midnight.jsonl'));
    if (parsed.corrupt) throw new Error(`fixture parsed as corrupt: ${parsed.reason}`);
    const a = aggregateUsage(parsed.rows, { preset: 'all', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, new Date(2026, 8, 23), USAGE_FILTER_ALL);
    const days = structuredClone(a.days.map(({ day, tally }) => [ymd(day), tally.turns]));
    assert.deepStrictEqual(days, [['2026-09-01', 2]]);
  });
});

// ── usage period comparison (wiring: tests/usage-compare.spec.ts) ─────────────
// COMPARING TWO USAGE PERIODS: the model under the Usage view's comparison, usageRangeBounds'
// 'between' range, usagePreviousRange and usageDeliveredCohort in src/script/01e-usage-model.js. Every
// expected figure is hand-derived below from the fixture and the calendar, never read back from the
// implementation.
//
// fixtures/usage-view/compare.jsonl, one repository, branch main, every Turn at 10:00 UTC = 03:00 the same
// day in America/Los_Angeles (UTC-7 in August and September). No cache tokens, so cost = input x in rate +
// output x out rate; Opus 5 is $5 / $25 per million from 07-24, gpt-5.5 $5 / $30, claude-future-9 has no row.
//   a1 09-01 opus           main      1,000/100  0.005 + 0.0025 = $0.0075
//   a2 09-02 opus           subagent  1,000/100  $0.0075
//   a3 09-03 gpt-5.5 Codex  main      1,000/100  0.005 + 0.003  = $0.008; cache read 0 so priced, 1,000
//                                                input is under the 272,000 long-context threshold; its
//                                                cache writes are null, a Codex Turn with no cache write
//   a4 09-04 future-9       main      1,000/100  unpriced, unknown model
//   a5 09-05 opus           main      2,000/200  0.01 + 0.005 = $0.015
//   b1 08-01 opus           main      4,000/400  0.02 + 0.01 = $0.03
//   b2 08-02 opus           subagent  2,000/200  $0.015
//   b3 08-03 opus           subagent  2,000/200  $0.015; every cache field null, so its cost is short of an
//                                                unreported cache read and it is a Claude Code Turn with no
//                                                cache write
// Today 2026-09-14. Period A = From 08-18: 08-18..09-14, 14 days of August + 14 of September = 28 days,
// holding a1..a5 = 5 Turns, 4 priced, 0.0075 + 0.0075 + 0.008 + 0.015 = $0.038. Its previous period is the
// 28 days ending 08-17: 08-17 back 27 days = 07-21 (07-21..07-31 is 11 days, 08-01..08-17 is 17), holding
// b1..b3 = 3 Turns, $0.06.

// The Project and its delivery instants, copied from the Project paragraph in the header comment of
// tests/usage-work-items.spec.ts. In Los Angeles
// each is the same calendar day: #1303 08-10, #1305 08-12, #1307 07-15, #1309 08-15, #1311 08-17 (05:00),
// #1312 08-19, #1315 08-22.
const R = 'flowgauge-labs/flow-metrics-dashboard';
const DELIVERED = {
  1303: '2026-08-10T15:00:00Z', 1305: '2026-08-12T09:00:00Z', 1307: '2026-07-15T09:00:00Z', 1309: '2026-08-15T09:00:00Z',
  1311: '2026-08-17T12:00:00Z', 1312: '2026-08-19T11:00:00Z', 1315: '2026-08-22T09:00:00Z',
};
const PROJECT_NUMBERS = [1220, 650, 1301, 1302, 1303, 1304, 1305, 1306, 1307, 1308, 1309, 1310, 1311, 1312, 1314, 1315, 1316];
const WORK_ITEMS = PROJECT_NUMBERS.map((n) => ({ key: `${R}#${n}`, completionDate: DELIVERED[n] ?? null, delivered: n in DELIVERED }));

describe('usage comparison model', () => {
  test('the previous period is the dayCount local days ending the day before the range starts', () => {
    const r = (() => {
      const today = new Date('2026-09-14T12:00:00-07:00');
      const { start, end } = usageRangeBounds('from', usageLocalDay(2026, 7, 18), today);
      const dayCount = usageDayCount(start, end);
      const previous = usagePreviousRange(start, dayCount);
      return { dayCount, preset: previous.preset, from: usageLocalDate(previous.from), to: usageLocalDate(previous.to) };
    })();
    assert.deepStrictEqual(r, { dayCount: 28, preset: 'between', from: '2026-07-21', to: '2026-08-17' });
  });

  test('a previous period across the end of daylight saving time keeps whole local days', () => {
    // 2026-11-01 02:00 PDT falls back to 01:00 PST, a 25-hour day. The 7 days before 11-05 are 10-29..11-04
    // (10-29, 30, 31, 11-01, 02, 03, 04). Stepping back 7 x 24 hours from 11-05 00:00 PST instead lands on
    // 10-28 23:00 PDT, a day early.
    const r = (() => {
      const previous = usagePreviousRange(usageLocalDay(2026, 10, 5), 7);
      return { from: usageLocalDate(previous.from), to: usageLocalDate(previous.to), midnight: [previous.from, previous.to].every((d) => d.getHours() === 0) };
    })();
    assert.deepStrictEqual(r, { from: '2026-10-29', to: '2026-11-04', midnight: true });
  });

  test('a between range bounds the delivered cohort to its local days inclusive', () => {
    // A 08-18..09-14: #1312 (08-19), #1315 (08-22); #1311 on 08-17 is the day before. B 07-21..08-17: #1303,
    // #1305, #1309 and #1311 on its last day; #1307 (07-15) is before it.
    const r = ((items) => {
      const workItems = items.map((item) => ({ ...item, completionDate: item.completionDate && new Date(item.completionDate) }));
      const today = new Date('2026-09-14T12:00:00-07:00');
      const numbers = (cohort) => [...cohort].map((item) => Number(item.key.slice(item.key.lastIndexOf('#') + 1))).sort();
      const a = usageRangeBounds('from', usageLocalDay(2026, 7, 18), today);
      const b = usageRangeBounds('between', usageLocalDay(2026, 6, 21), today, usageLocalDay(2026, 7, 17));
      return { a: numbers(usageDeliveredCohort(workItems, a.start, a.end)), b: numbers(usageDeliveredCohort(workItems, b.start, b.end)) };
    })(WORK_ITEMS);
    assert.deepStrictEqual(r, { a: [1312, 1315], b: [1303, 1305, 1309, 1311] });
  });

  test('a between range bounds the Turns aggregateUsage counts to its local days inclusive', () => {
    // A = From 08-18 (a1..a5), B = between 07-21..08-17 (b1..b3), and between 08-01..08-02 holds b1 and b2
    // only: b3 on 08-03 is after its end, as a1..a5 are after B's.
    const r = ((text) => {
      const rows = parseUsageJsonl(text).rows;
      const today = new Date('2026-09-14T12:00:00-07:00');
      const run = (range) => {
        const { total, dayCount } = aggregateUsage(rows, range, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, today);
        return { turns: total.turns, dayCount, cost: Math.round(total.cost * 1e6), unpriced: total.unpriced.count, unknownModel: total.unpriced.reasons['unknown-model'],
          unreportedCache: total.unreportedCache, cacheWriteUnreported: total.cacheWriteUnreported, codexCacheWriteUnreported: total.codexCacheWriteUnreported };
      };
      return {
        a: run({ preset: 'from', from: usageLocalDay(2026, 7, 18) }),
        b: run({ preset: 'between', from: usageLocalDay(2026, 6, 21), to: usageLocalDay(2026, 7, 17) }),
        early: run({ preset: 'between', from: usageLocalDay(2026, 7, 1), to: usageLocalDay(2026, 7, 2) }),
      };
    })(fixture('compare.jsonl'));
    // Costs in millionths of a dollar: $0.038 = 38,000, $0.06 = 60,000, $0.03 + $0.015 = 45,000.
    assert.deepStrictEqual(r, {
      a: { turns: 5, dayCount: 28, cost: 38000, unpriced: 1, unknownModel: 1, unreportedCache: 0, cacheWriteUnreported: 1, codexCacheWriteUnreported: 1 },
      b: { turns: 3, dayCount: 28, cost: 60000, unpriced: 0, unknownModel: 0, unreportedCache: 1, cacheWriteUnreported: 1, codexCacheWriteUnreported: 0 },
      early: { turns: 2, dayCount: 2, cost: 45000, unpriced: 0, unknownModel: 0, unreportedCache: 0, cacheWriteUnreported: 0, codexCacheWriteUnreported: 0 },
    });
  });
});

// ── usage joined to Project work items (wiring: tests/usage-work-items.spec.ts) ───
// THE JOIN BETWEEN USAGE TURNS AND PROJECT WORK ITEMS: usageWorkItemRef and joinUsageToWorkItems
// in src/script/01e-usage-model.js. Every expected figure is hand-derived below from the fixture, never
// read back from the implementation.
//
// fixtures/usage-view/work-items.jsonl, R = github.com/flowgauge-labs/flow-metrics-dashboard. No cache, so
// tokens processed = input + output. Timestamps are 10:00 to 15:00 UTC, 03:00 to 08:00 the same day in
// America/Los_Angeles (UTC-7 in August and September).
//   j1312a 09-01 CC    1,000/100 = 1,100  branch job/1312                       -> #1312
//   j1312b 09-02 CC      500/50  =   550  folder .claude/worktrees/job-1312     -> #1312
//   j1312c 08-01 CC      200/20  =   220  branch job/1312 (folder /jobs/1312)   -> #1312, outside 30d
//   j1315  09-03 CC      300/30  =   330  folder /home/test/jobs/1315, branch main -> #1315
//   j1311  09-04 Codex   400/40  =   440  branch job/1311                       -> #1311
//   p1301  09-05 CC      100/10  =   110  branch job/1301                       -> #1301, on the Project, not delivered
//   n1     09-06 CC    1,000/100 = 1,100  branch main, repository root          -> line (c), no number
//   n2     09-07 CC      100/10  =   110  branch job/9999                       -> line (c), not in the Project
//   o1     09-08 Codex   100/10  =   110  github.com/other/repo, branch job/1312 -> line (b) other/repo
//   o2     09-09 CC      100/10  =   110  github.com/other/repo                 -> line (b) other/repo
//   u1     09-10 CC      100/10  =   110  repository null, branch job/1312      -> line (b) Unattributed
//   h1..h6 09-11 CC  6 x 100/10  =   660  job/01312, JOB/1312, "job/1312 ", job/__proto__, folder
//                                         job-1312-old, folder "/home/test/jobs/1312/" -> line (c)
//
// Project (fixtures/github-projects-current.json `expected`): issues 1220, 650 and 1301..1316 except 1313,
// all in R. Delivered, with the delivery instant tallied by the case 'a Project card is delivered at its first
// move into Done, else at its close date' in tests/github-project-metrics.spec.ts (each is the
// same calendar day in Los Angeles): #1303 08-10 15:00Z, #1305 08-12 09:00Z, #1307 07-15 09:00Z (close),
// #1309 08-15 09:00Z, #1311 08-17 12:00Z (close), #1312 08-19 11:00Z, #1315 08-22 09:00Z (close).
// Today 2026-09-14: 30d is 08-16..09-14, cohort {1311, 1312, 1315}; 7d is 09-08..09-14, cohort empty.
//
// Per item, any date, filters applied:
//   all tools   #1312 = 1,100 + 550 + 220 = 1,870, #1315 = 330, #1311 = 440
//   cost        #1312 = 1,700 in x $5/M + 170 out x $25/M = 0.0085 + 0.00425 = $0.01275
//               #1315 =   300 x 5 + 30 x 25 = 0.0015 + 0.00075 = $0.00225
//               #1311 (gpt-5.5, 5 / 30)  400 x 5 + 40 x 30 = 0.002 + 0.0012 = $0.0032
//
// Selections (Turns / tokens processed):
//   30d all      16 / 4,730 (j1312c out). (a) j1312a, j1312b, j1315, j1311, p1301 = 5 / 2,530, not delivered
//                p1301 = 1 / 110; (b) o1, o2, u1 = 3 / 330 (other/repo 2 / 220, Unattributed 1 / 110);
//                (c) n1, n2, h1..h6 = 8 / 1,870. 2,530 + 330 + 1,870 = 4,730. Coverage 3 of 3.
//   30d Claude   no j1311, o1: 14 / 4,180. (a) 4 / 2,090, not delivered 1 / 110; (b) o2, u1 = 2 / 220;
//                (c) 8 / 1,870. 2,090 + 220 + 1,870 = 4,180. Per item #1312 1,870, #1315 330: 2 of 3.
//   30d Codex    j1311, o1: 2 / 550. (a) 1 / 440; (b) 1 / 110; (c) 0 / 0. Per item #1311 440: 1 of 3.
//   30d other    o1, o2: 2 / 220, all (b). No joined Turn passes the filter: 0 of 3.
//   All time     17 / 4,950. (a) 6 / 2,750 (j1312c joins); (b) 3 / 330; (c) 8 / 1,870. Cohort all 7
//                delivered: 3 of 7; a delivered item whose key has no issue number is an eighth, never joined.
//   7d           o1, o2, u1, h1..h6: 9 / 990. (a) 0 / 0; (b) 3 / 330; (c) 6 / 660. Cohort empty: 0 of 0.

const FIXTURE = fixture('work-items.jsonl');

// Joins the fixture and returns plain data: each line as Turns and tokens processed,
// per-item tokens and cost, and the selection's own total from aggregateUsage for the sum check.
function joinIn(preset, filters = {}, items = WORK_ITEMS) {
  const line = (t) => ({ turns: t.turns, tokens: usageTokensProcessed(t.tokens) });
  const rows = parseUsageJsonl(FIXTURE).rows;
  const workItems = items.map((item) => ({ ...item, completionDate: item.completionDate && new Date(item.completionDate) }));
  const range = { preset, from: null };
  const today = new Date('2026-09-14T12:00:00-07:00');
  const runtime = filters.runtime ?? USAGE_FILTER_ALL;
  const repo = filters.repo ?? USAGE_FILTER_ALL;
  const j = joinUsageToWorkItems(rows, workItems, range, runtime, repo, USAGE_FILTER_ALL, USAGE_PRICES, today);
  const selection = aggregateUsage(rows, range, repo, USAGE_FILTER_ALL, USAGE_PRICES, today, runtime);
  return structuredClone({
    workItems: line(j.lines.workItems), notDelivered: line(j.lines.notDelivered),
    otherRepositories: line(j.lines.otherRepositories), noWorkItem: line(j.lines.noWorkItem),
    byOtherRepository: [...j.lines.byOtherRepository.entries()].map(([k, t]) => [k, line(t)]),
    perItem: [...j.perItem.entries()].map(([k, t]) => [k, usageTokensProcessed(t.tokens), t.cost]),
    cohortSize: j.cohortSize, joined: j.joined, projectRepositories: j.projectRepositories,
    selection: { turns: selection.total.turns, tokens: selection.tokensProcessed },
  });
}

// The honesty invariant: the three lines split the selection to exactly its Turns and tokens processed.
function expectLinesSumToSelection(r) {
  assert.strictEqual(r.workItems.turns + r.otherRepositories.turns + r.noWorkItem.turns, r.selection.turns);
  assert.strictEqual(r.workItems.tokens + r.otherRepositories.tokens + r.noWorkItem.tokens, r.selection.tokens);
}

describe('usage joined to Project work items', () => {
  test('a Turn references a work item by exact job branch, then job folder, always with its repository', () => {
    const refs = structuredClone(Object.fromEntries(parseUsageJsonl(FIXTURE).rows.map((row) => [row.turnId, usageWorkItemRef(row)])));
    const r = `github.com/${R}`;
    assert.deepStrictEqual(refs, {
      j1312a: `${r}#1312`, j1312b: `${r}#1312`, j1312c: `${r}#1312`, j1315: `${r}#1315`, j1311: `${r}#1311`,
      p1301: `${r}#1301`, n1: null, n2: `${r}#9999`, o1: 'github.com/other/repo#1312', o2: null, u1: null,
      h1: null, h2: null, h3: null, h4: null, h5: null, h6: null,
    });
  });

  test('each Turn lands on the line the fixture table names, hostile names included', () => {
    const lines = (({ text, items }) => {
      const workItems = items.map((item) => ({ ...item, completionDate: item.completionDate && new Date(item.completionDate) }));
      return Object.fromEntries(parseUsageJsonl(text).rows.map((row) => {
        const j = joinUsageToWorkItems([row], workItems, { preset: 'all', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL,
          USAGE_FILTER_ALL, USAGE_PRICES, new Date('2026-09-14T12:00:00-07:00'));
        const on = [
          j.lines.workItems.turns && (j.lines.notDelivered.turns ? 'a, not delivered' : 'a'),
          j.lines.otherRepositories.turns && 'b', j.lines.noWorkItem.turns && 'c',
        ].filter(Boolean);
        return [row.turnId, on.join(' + ')];
      }));
    })({ text: FIXTURE, items: WORK_ITEMS });
    assert.deepStrictEqual(lines, {
      j1312a: 'a', j1312b: 'a', j1312c: 'a', j1315: 'a', j1311: 'a', p1301: 'a, not delivered',
      n1: 'c', n2: 'c', o1: 'b', o2: 'b', u1: 'b', h1: 'c', h2: 'c', h3: 'c', h4: 'c', h5: 'c', h6: 'c',
    });
  });

  test('30 days, all tools: three lines, per-item sums across branches and folders, 3 of 3 covered', () => {
    const r = joinIn('30d');
    assert.deepStrictEqual(r.selection, { turns: 16, tokens: 4730 });
    assert.deepStrictEqual(r.workItems, { turns: 5, tokens: 2530 });
    assert.deepStrictEqual(r.notDelivered, { turns: 1, tokens: 110 });
    assert.deepStrictEqual(r.otherRepositories, { turns: 3, tokens: 330 });
    assert.deepStrictEqual(r.byOtherRepository, [['github.com/other/repo', { turns: 2, tokens: 220 }], [null, { turns: 1, tokens: 110 }]]);
    assert.deepStrictEqual(r.noWorkItem, { turns: 8, tokens: 1870 });
    assert.deepStrictEqual(r.perItem.map(([k, tokens]) => [k, tokens]), [[`${R}#1312`, 1870], [`${R}#1315`, 330], [`${R}#1311`, 440]]);
    const cost = Object.fromEntries(r.perItem.map(([k, , c]) => [k, c]));
    closeTo(cost[`${R}#1312`], 0.01275, 10);
    closeTo(cost[`${R}#1315`], 0.00225, 10);
    closeTo(cost[`${R}#1311`], 0.0032, 10);
    assert.deepStrictEqual([r.joined, r.cohortSize], [3, 3]);
    expectLinesSumToSelection(r);
  });

  test('30 days, Claude Code only: Codex Turns leave every line and the per-item sums, 2 of 3 covered', () => {
    const r = joinIn('30d', { runtime: 'claude-code' });
    assert.deepStrictEqual(r.selection, { turns: 14, tokens: 4180 });
    assert.deepStrictEqual(r.workItems, { turns: 4, tokens: 2090 });
    assert.deepStrictEqual(r.notDelivered, { turns: 1, tokens: 110 });
    assert.deepStrictEqual(r.otherRepositories, { turns: 2, tokens: 220 });
    assert.deepStrictEqual(r.noWorkItem, { turns: 8, tokens: 1870 });
    assert.deepStrictEqual(r.perItem.map(([k, tokens]) => [k, tokens]), [[`${R}#1312`, 1870], [`${R}#1315`, 330]]);
    assert.deepStrictEqual([r.joined, r.cohortSize], [2, 3]);
    expectLinesSumToSelection(r);
  });

  test('30 days, Codex only: 1 of 3 covered, nothing on this repository without a work item', () => {
    const r = joinIn('30d', { runtime: 'codex' });
    assert.deepStrictEqual(r.selection, { turns: 2, tokens: 550 });
    assert.deepStrictEqual(r.workItems, { turns: 1, tokens: 440 });
    assert.deepStrictEqual(r.notDelivered, { turns: 0, tokens: 0 });
    assert.deepStrictEqual(r.otherRepositories, { turns: 1, tokens: 110 });
    assert.deepStrictEqual(r.noWorkItem, { turns: 0, tokens: 0 });
    assert.strictEqual(r.perItem.length, 1);
    assert.deepStrictEqual(r.perItem[0].slice(0, 2), [`${R}#1311`, 440]);
    closeTo(r.perItem[0][2], 0.0032, 10);
    assert.deepStrictEqual([r.joined, r.cohortSize], [1, 3]);
    expectLinesSumToSelection(r);
  });

  test('30 days, repository other/repo: every Turn is another repository and no item is covered', () => {
    const r = joinIn('30d', { repo: 'github.com/other/repo' });
    assert.deepStrictEqual(r.selection, { turns: 2, tokens: 220 });
    assert.deepStrictEqual(r.workItems, { turns: 0, tokens: 0 });
    assert.deepStrictEqual(r.otherRepositories, { turns: 2, tokens: 220 });
    assert.deepStrictEqual(r.byOtherRepository, [['github.com/other/repo', { turns: 2, tokens: 220 }]]);
    assert.deepStrictEqual(r.noWorkItem, { turns: 0, tokens: 0 });
    assert.deepStrictEqual(r.perItem, []);
    assert.deepStrictEqual([r.joined, r.cohortSize], [0, 3]);
    expectLinesSumToSelection(r);
  });

  test('all time: every delivered item is the cohort, an item with no issue number never joins', () => {
    const r = joinIn('all');
    assert.deepStrictEqual(r.selection, { turns: 17, tokens: 4950 });
    assert.deepStrictEqual(r.workItems, { turns: 6, tokens: 2750 });
    assert.deepStrictEqual(r.otherRepositories, { turns: 3, tokens: 330 });
    assert.deepStrictEqual(r.noWorkItem, { turns: 8, tokens: 1870 });
    assert.deepStrictEqual([r.joined, r.cohortSize], [3, 7]);
    expectLinesSumToSelection(r);
    const unjoinable = joinIn('all', {}, [...WORK_ITEMS, { key: `${R}#`, completionDate: '2026-09-01T10:00:00Z', delivered: true }]);
    assert.deepStrictEqual([unjoinable.joined, unjoinable.cohortSize], [3, 8]);
  });

  test('7 days: no delivery in range leaves an empty cohort while the lines still split the selection', () => {
    const r = joinIn('7d');
    assert.deepStrictEqual(r.selection, { turns: 9, tokens: 990 });
    assert.deepStrictEqual(r.workItems, { turns: 0, tokens: 0 });
    assert.deepStrictEqual(r.otherRepositories, { turns: 3, tokens: 330 });
    assert.deepStrictEqual(r.noWorkItem, { turns: 6, tokens: 660 });
    assert.deepStrictEqual(r.perItem, []);
    assert.deepStrictEqual([r.joined, r.cohortSize], [0, 0]);
    expectLinesSumToSelection(r);
  });

  test('a second Project repository counts toward projectRepositories without moving line (c)', () => {
    const items = [...WORK_ITEMS, { key: 'other-org/other-repo#1', completionDate: null, delivered: false }];
    const r = joinIn('30d', {}, items);
    assert.strictEqual(r.projectRepositories, 2);
    // n1, n2 and h1..h6 still name this Project's one matched repository, no issue number found: line (c) unchanged.
    assert.deepStrictEqual(r.noWorkItem, { turns: 8, tokens: 1870 });
    expectLinesSumToSelection(r);
  });
});


const JIRA_ITEMS = [
  { key: 'TINY-1', completionDate: new Date('2026-08-19T11:00:00Z'), delivered: true },
  { key: 'TINY-2', completionDate: new Date('2026-08-22T09:00:00Z'), delivered: true },
  { key: 'TINY-3', completionDate: new Date('2026-08-17T12:00:00Z'), delivered: true },
  { key: 'TINY-4', completionDate: null, delivered: false },
];
const JIRA_TODAY = new Date('2026-09-14T12:00:00-07:00');
function jiraJoin(rows, items = JIRA_ITEMS, preset = 'all', filters = {}) {
  return joinUsageToWorkItems(rows, items, { preset, from: null }, filters.runtime ?? USAGE_FILTER_ALL,
    Object.hasOwn(filters, 'repo') ? filters.repo : USAGE_FILTER_ALL, filters.branch ?? USAGE_FILTER_ALL,
    USAGE_PRICES, JIRA_TODAY, 'jira');
}

test('an Antigravity Turn references a work item only by its job branch, never by a folder', () => {
  const turn = (turnId, workingDirectory, branch) => ({ kind: 'turn', thread: 'main', agentType: null,
    outputRecorded: true, outputSource: 'transcript', repositoryRule: 'remote', branch, runtime: 'antigravity',
    turnId, sessionId: 'agy', timestamp: '2026-12-01T12:00:00.000Z', model: 'gemini-4-neon-high', inputTokens: 1000,
    outputTokens: 100, cacheReadTokens: 0, cacheWrite5mTokens: null, cacheWrite1hTokens: null, cacheWriteTokens: null,
    thinkingTokens: null, workingDirectory, repository: 'github.com/acme/app' });
  const text = [{ kind: 'header', schema: 1, displayName: null }, turn('jobs-folder', '/home/me/app/jobs/6', null),
    turn('job-folder', '/home/me/app/job-7', null), turn('worktree', '/home/me/app/.claude/worktrees/job-8', 'job/8')]
    .map(value => JSON.stringify(value)).join('\n') + '\n';
  const parsed = parseUsageJsonl(text);
  if (parsed.corrupt) throw new Error(`rows parsed as corrupt: ${parsed.reason}`);
  const refs = structuredClone(Object.fromEntries(parsed.rows.map((row) => [row.turnId, usageWorkItemRef(row)])));
  assert.deepStrictEqual(refs, { 'jobs-folder': null, 'job-folder': null, worktree: 'github.com/acme/app#8' });
});

test('Jira joins exact uppercase whole keys once without requiring a repository', () => {
  const parsed = parseUsageJsonl(fixture('jira-keys.jsonl'));
  assert.strictEqual(parsed.corrupt, false);
  const rows = parsed.rows;
  const matched = rows.filter(row => jiraJoin([row]).lines.workItems.turns).map(row => row.turnId);
  assert.deepStrictEqual(structuredClone(matched), ['j1', 'j2', 'j3', 'open', 'older']);
  const variants = [
    ['TINY-1', true], ['fix/TINY-1', true], ['fix-TINY-1-end', true], ['fix_TINY-1_end', true],
    ['tiny-1', false], ['XTINY-1', false], ['TINY-11', false], ['TINY-01', false], ['TINY-0', false],
    ['TINY-1a', false], ['aTINY-1', false], ['1TINY-1', false], ['éTINY-1', false],
    ['TINY-1é', false], ['TINY-1中', false], ['中TINY-1', false], ['١TINY-1', false], ['TINY-1١', false],
    ['T-1', false], ['__proto__', false], ['<img src=x onerror=alert(1)>', false],
  ];
  for (const [branch, joins] of variants) {
    const joined = jiraJoin([{ ...rows[0], branch, repository: null }]);
    assert.strictEqual(joined.lines.workItems.turns, joins ? 1 : 0, branch);
  }
  const corrupt = fixture('jira-keys.jsonl').split('\n');
  corrupt[1] = JSON.stringify({ ...JSON.parse(corrupt[1]), branch: 42 });
  assert.strictEqual(parseUsageJsonl(corrupt.join('\n')).corrupt, true);
});

test('Jira rejects every distinct-key ambiguity before loaded-item lookup', () => {
  const rows = parseUsageJsonl(fixture('jira-keys.jsonl')).rows;
  for (const id of ['m1', 'm2']) {
    const row = rows.find(row => row.turnId === id);
    const joined = jiraJoin([row]);
    assert.strictEqual(joined.lines.workItems.turns, 0, id);
    assert.strictEqual(joined.lines.otherRepositories.turns, 1, id);
    assert.strictEqual(joined.perItem.size, 0, id);
  }
  const repeated = jiraJoin(rows.filter(row => row.turnId === 'j2'));
  assert.strictEqual(repeated.lines.workItems.turns, 1);
  assert.strictEqual(repeated.perItem.get('TINY-2').turns, 1);
  const added = jiraJoin(rows.filter(row => row.turnId === 'm2'), [
    ...JIRA_ITEMS, { key: 'OTHER-5', delivered: true, completionDate: new Date('2026-08-19T11:00:00Z') },
  ]);
  assert.strictEqual(added.lines.workItems.turns, 0);
  assert.strictEqual(added.lines.otherRepositories.turns, 1);
  assert.strictEqual(added.perItem.size, 0);
});

test('Jira keeps filtered lifetime item totals separate from in-range usage', () => {
  const rows = parseUsageJsonl(fixture('jira-keys.jsonl')).rows;
  const check = (preset, filters, expected) => {
    const j = jiraJoin(rows, JIRA_ITEMS, preset, filters);
    const repo = Object.hasOwn(filters, 'repo') ? filters.repo : USAGE_FILTER_ALL;
    const selection = aggregateUsage(rows, { preset, from: null }, repo, filters.branch ?? USAGE_FILTER_ALL,
      USAGE_PRICES, JIRA_TODAY, filters.runtime ?? USAGE_FILTER_ALL);
    const line = tally => [tally.turns, usageTokensProcessed(tally.tokens)];
    const observed = structuredClone({ matched: line(j.lines.workItems), open: line(j.lines.notDelivered),
      unjoined: line(j.lines.otherRepositories), empty: line(j.lines.noWorkItem),
      items: [...j.perItem].map(([key, tally]) => [key, usageTokensProcessed(tally.tokens)]),
      coverage: [j.joined, j.cohortSize], repositories: j.projectRepositories,
      selection: [selection.total.turns, selection.tokensProcessed] });
    assert.deepStrictEqual(observed, { ...expected, empty: [0, 0], repositories: 0 });
    assert.strictEqual(j.lines.workItems.turns + j.lines.otherRepositories.turns, selection.total.turns);
    assert.strictEqual(usageTokensProcessed(j.lines.workItems.tokens) + usageTokensProcessed(j.lines.otherRepositories.tokens), selection.tokensProcessed);
    return j;
  };
  // Independent fixture ledger: j1+older=220, j2=220, j3=330; open=110.
  const items = [['TINY-1', 220], ['TINY-2', 220], ['TINY-3', 330]];
  const all = check('all', {}, { matched: [5, 880], open: [1, 110], unjoined: [5, 550], items, coverage: [3, 3], selection: [10, 1430] });
  closeTo(all.perItem.get('TINY-1').cost, 0.0015, 10);
  closeTo(all.perItem.get('TINY-2').cost, 0.0015, 10);
  closeTo(all.perItem.get('TINY-3').cost, 0.00225, 10);
  assert.deepStrictEqual(structuredClone([...all.lines.byOtherRepository].map(([key, tally]) => [key, tally.turns, usageTokensProcessed(tally.tokens)])), [
    ['github.com/example/app', 3, 330], ['<img id=xss-jira-repo src=x onerror=window.__jiraXss=1>', 1, 110], [null, 1, 110],
  ]);
  check('30d', {}, { matched: [4, 770], open: [1, 110], unjoined: [5, 550], items, coverage: [3, 3], selection: [9, 1320] });
  check('all', { repo: null }, { matched: [1, 330], open: [0, 0], unjoined: [1, 110], items: [['TINY-3', 330]], coverage: [1, 3], selection: [2, 440] });
  check('all', { branch: 'TINY-1-OTHER-5' }, { matched: [0, 0], open: [0, 0], unjoined: [1, 110], items: [], coverage: [0, 3], selection: [1, 110] });
  check('all', { runtime: 'codex' }, { matched: [0, 0], open: [0, 0], unjoined: [0, 0], items: [], coverage: [0, 3], selection: [0, 0] });
});

// Frozen parent ledger: the selected Turns on #1312, #1311 and open #1301 total 2,200; #1302 has none.
const PARENT_ITEMS = WORK_ITEMS.map(item => ({ ...item, summary: item.key, parentItem: [1220, 650].some(n => item.key === `${R}#${n}`), childSplit: false,
  parentKey: [1312, 1311, 1301, 1302].some(n => item.key === `${R}#${n}`) ? `${R}#1220` : item.key === `${R}#1315` ? `${R}#650` : null }));
function parentJoin(items = PARENT_ITEMS, text = FIXTURE, preset = '30d', runtime = USAGE_FILTER_ALL, repo = USAGE_FILTER_ALL, branch = USAGE_FILTER_ALL) {
  return joinUsageToWorkItems(parseUsageJsonl(text).rows, items, { preset, from: null }, runtime, repo, branch, USAGE_PRICES, new Date('2026-09-14T12:00:00-07:00')).parents;
}

test('parent usage sums selected Turns and distinct loaded children', () => {
  for (const [preset, runtime, repo, branch, tokens, cost, matched] of [
    ['30d', USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_FILTER_ALL, 2200, .0152, 3],
    ['all', USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_FILTER_ALL, 2420, .0167, 3],
    ['30d', 'claude-code', USAGE_FILTER_ALL, USAGE_FILTER_ALL, 1760, .012, 2],
    ['30d', 'codex', USAGE_FILTER_ALL, USAGE_FILTER_ALL, 440, .0032, 1],
    ['30d', USAGE_FILTER_ALL, USAGE_FILTER_ALL, 'job/1312', 1100, .0075, 1],
    ['7d', USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_FILTER_ALL, 0, 0, 0],
    ['30d', USAGE_FILTER_ALL, 'github.com/other/repo', USAGE_FILTER_ALL, 0, 0, 0],
  ]) {
    const parents = parentJoin(PARENT_ITEMS, FIXTURE, preset, runtime, repo, branch);
    const p = parents.find(item => item.key === `${R}#1220`);
    assert.equal(p.loadedChildren, 4);
    assert.equal(p.matchedChildren, matched);
    assert.equal(usageTokensProcessed(p.tally.tokens), tokens);
    closeTo(p.tally.cost, cost, 10);
  }
  const missing = parentJoin(PARENT_ITEMS.filter(item => item.key !== `${R}#1220`)).find(item => item.key === `${R}#1220`);
  assert.equal(missing.parentMissing, true);
  assert.equal(missing.matchedChildren, 3);
  assert.equal(usageTokensProcessed(missing.tally.tokens), 2200);
});

test('parent usage refuses ambiguous identities and excludes ineligible links', () => {
  const p = `${R}#1220`;
  const extra = [
    { key: `${R}#4000`, parentKey: p, parentItem: true },
    { key: `${R}#4001`, parentKey: p, childSplit: true },
    { key: `${R}#4002`, parentKey: `${R}#1303` },
  ].map(item => ({ summary: '', completionDate: null, delivered: false, parentItem: false, childSplit: false, ...item }));
  const eligible = parentJoin([...PARENT_ITEMS, ...extra]);
  assert.equal(eligible.find(item => item.key === p).loadedChildren, 4);
  assert.equal(eligible.some(item => item.key === `${R}#1303`), false);
  const self = parentJoin(PARENT_ITEMS.map(item => item.key === p ? { ...item, parentKey: p } : item));
  assert.equal(self.find(item => item.key === p).loadedChildren, 4);
  for (const duplicate of [PARENT_ITEMS.find(item => item.key === p), PARENT_ITEMS.find(item => item.key === `${R}#1312`),
    { ...PARENT_ITEMS.find(item => item.key === `${R}#1312`), key: `${R.toUpperCase()}#1312` }]) {
    const parents = parentJoin([...PARENT_ITEMS, duplicate]);
    const ambiguous = parents.find(item => item.key === p);
    assert.equal(ambiguous.loadedChildren, null);
    assert.equal(ambiguous.matchedChildren, null);
    assert.equal(ambiguous.tally, null);
    assert.equal(parents.find(item => item.key === `${R}#650`).matchedChildren, 1);
  }
});

test('parent usage retains pricing and token quality', () => {
  const quality = FIXTURE.split('\n').map(line => {
    if (line.includes('"turnId":"j1311"') || line.includes('"turnId":"j1315"')) line = line.replace(/"model":"[^"]+"/, '"model":"unknown-model"');
    if (line.includes('"turnId":"j1312a"')) line = line.replace('"outputRecorded":true', '"outputRecorded":false');
    if (line.includes('"turnId":"j1312b"')) line = line.replace('"cacheReadTokens":0', '"cacheReadTokens":null');
    return line;
  }).join('\n');
  const parents = parentJoin(PARENT_ITEMS, quality);
  const p = parents.find(item => item.key === `${R}#1220`);
  const q = parents.find(item => item.key === `${R}#650`);
  assert.equal(p.matchedChildren, 3);
  assert.equal(p.loadedChildren, 4);
  assert.equal(usageTokensProcessed(p.tally.tokens), 2100);
  closeTo(p.tally.cost, .0095, 10);
  assert.equal(p.tally.unpriced.count, 1);
  assert.equal(p.tally.outputUnrecorded, 1);
  assert.equal(p.tally.unreportedCache, 1);
  assert.equal(q.tally.unpriced.count, 1);
  assert.equal(usageTokensProcessed(q.tally.tokens), 330);
  const zero = FIXTURE.split('\n').map(line => line.includes('"turnId":"p1301"') ? line.replace('"inputTokens":100', '"inputTokens":0').replace('"outputTokens":10', '"outputTokens":0') : line).join('\n');
  const onlyOpen = PARENT_ITEMS.map(item => item.parentKey === `${R}#1220` && item.key !== `${R}#1301` ? { ...item, parentKey: null } : item);
  const matchedZero = parentJoin(onlyOpen, zero).find(item => item.key === `${R}#1220`);
  assert.equal(matchedZero.matchedChildren, 1);
  assert.equal(usageTokensProcessed(matchedZero.tally.tokens), 0);
  assert.equal(matchedZero.tally.cost, 0);
});

// Every date and price a Turn yields is read from its timestamp, so counting those reads counts the work.
test('a second join with the same held facts works out no Turn date or price again', () => {
  const rows = parseUsageJsonl(FIXTURE).rows;
  let reads = 0;
  for (const row of rows) {
    const timestamp = row.timestamp;
    Object.defineProperty(row, 'timestamp', { get: () => { reads += 1; return timestamp; }, configurable: true });
  }
  const workItems = WORK_ITEMS.map((item) => ({ ...item, completionDate: item.completionDate && new Date(item.completionDate) }));
  const facts = usageRowFacts(rows, USAGE_PRICES);
  const join = () => joinUsageToWorkItems(rows, workItems, { preset: '30d', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL,
    USAGE_FILTER_ALL, USAGE_PRICES, new Date('2026-09-14T12:00:00-07:00'), 'github', facts);
  const readsBefore = reads;
  const first = join();
  const readsAfterFirst = reads;
  const second = join();
  assert.ok(readsAfterFirst > readsBefore, 'the first join prices the Turns, so the counter sees it');
  assert.strictEqual(reads, readsAfterFirst);
  assert.deepStrictEqual(second, first);
});

test('uses recorded Codex work item evidence in the file text', () => {
  const acme = 'github.com/acme/repo';
  const other = 'github.com/other/repo';
  const extra = 'github.com/display/extra';
  const header = { kind: 'header', schema: 1, displayName: null };
  const row = (turnId, inputTokens, repository, branch, fields = {}) => ({
    kind: 'turn', runtime: 'codex', turnId, sessionId: 'session', timestamp: '2026-09-11T10:00:00.000Z',
    model: 'gpt-5.4-mini', inputTokens, outputTokens: 7, cacheReadTokens: 30, thinkingTokens: 2,
    cacheWrite5mTokens: null, cacheWrite1hTokens: null, cacheWriteTokens: null, thread: 'main', agentType: null,
    outputRecorded: true, outputSource: 'transcript', workingDirectory: '/work/opaque',
    repository, repositoryRule: 'remote', branch, ...fields,
  });
  const stored = [
    row('recorded-acme', 11, other, 'job/42', { codexWorkItem: 'github.com/acme/repo#42' }),
    row('recorded-other', 22, acme, 'job/42', { codexWorkItem: 'github.com/other/repo#42' }),
    row('recorded-jira', 33, extra, 'feature/OLD-7', { codexWorkItem: 'jira:TINY-1' }),
    row('abstains-job', 44, acme, 'job/42', { codexWorkItem: 'unattributed' }),
    row('abstains-folder', 55, extra, 'feature/OLD-7', { workingDirectory: '/work/jobs/42', codexWorkItem: 'unattributed' }),
    row('legacy-codex', 66, acme, 'job/42'),
    row('legacy-claude', 77, other, 'feature/TINY-1', { runtime: 'claude-code', model: 'claude-haiku-4-5' }),
  ];
  const asText = (rows) => [header, ...rows].map(value => JSON.stringify(value)).join('\n') + '\n';

  const item = (key) => ({ key, delivered: true, completionDate: new Date('2026-09-11T12:00:00Z') });
  const projectItems = [item('acme/repo#42'), item('other/repo#42')];
  const jiraItems = [item('TINY-1'), item('OLD-7')];
  const all = USAGE_FILTER_ALL;
  const range = { preset: 'all', from: null };
  const join = (rows, items, source, repository = all, branch = all) =>
    joinUsageToWorkItems(rows, items, range, all, repository, branch, USAGE_PRICES, JIRA_TODAY, source);
  const inputByKey = (tallies) => Object.fromEntries(Array.from(tallies, ([key, tally]) => [key, tally.tokens.input]));

  const parsed = parseUsageJsonl(asText(stored));
  assert.strictEqual(parsed.corrupt, false, 'text');
  assert.strictEqual(parsed.rows.length, 7, 'text');
  const project = join(parsed.rows, projectItems, 'github');
  assert.deepStrictEqual(inputByKey(project.perItem), { 'acme/repo#42': 77, 'other/repo#42': 22 }, 'text recorded scopes');
  assert.deepStrictEqual([project.lines.workItems.turns, project.lines.noWorkItem.turns, project.lines.otherRepositories.turns], [3, 2, 2], 'text');
  assert.deepStrictEqual(inputByKey(project.lines.byOtherRepository), { [extra]: 88 }, 'text');

  const jira = join(parsed.rows, jiraItems, 'jira');
  assert.deepStrictEqual(inputByKey(jira.perItem), { 'TINY-1': 110 }, 'text');
  assert.deepStrictEqual([jira.lines.workItems.turns, jira.lines.noWorkItem.turns, jira.lines.otherRepositories.turns], [2, 0, 5], 'text');
  assert.deepStrictEqual(inputByKey(jira.lines.byOtherRepository), { [acme]: 132, [other]: 11, [extra]: 55 }, 'text');

  const projectDisplay = join(parsed.rows, projectItems, 'github', other, 'job/42');
  assert.deepStrictEqual(inputByKey(projectDisplay.perItem), { 'acme/repo#42': 11 }, 'text Project display filter');
  const jiraDisplay = join(parsed.rows, jiraItems, 'jira', extra, 'feature/OLD-7');
  assert.deepStrictEqual(inputByKey(jiraDisplay.perItem), { 'TINY-1': 33 }, 'text Jira display filter');
  assert.deepStrictEqual(inputByKey(jiraDisplay.lines.byOtherRepository), { [extra]: 55 }, 'text');
  const filtered = aggregateUsage(parsed.rows, range, other, 'job/42', USAGE_PRICES, JIRA_TODAY);
  assert.strictEqual(filtered.total.tokens.input, 11, 'text Usage display filter');

  const usage = aggregateUsage(parsed.rows, range, all, all, USAGE_PRICES, JIRA_TODAY);
  const detail = usageSessionDetail(usage.sessionSelection, 'session');
  assert.deepStrictEqual(inputByKey(detail.byWorkItem), {
    'github.com/acme/repo#42': 77, 'github.com/other/repo#42': 22, 'TINY-1': 110, null: 99,
  }, 'text session detail');
  assert.strictEqual(detail.byWorkItem.get(null).turns, 2, 'text');

  const corrupt = { corrupt: true, reason: { kind: 'usage-file-corrupt' } };
  const refuse = (answer, label) => assert.deepStrictEqual(structuredClone(parseUsageJsonl(answer)), corrupt, label);
  const invalid = [
    42, ['unattributed'], { decision: 'unattributed' }, 'branch', 'github.com/Acme/repo#42',
    'github.com/acme/repo#042', 'github.com/acme/repo#1234567890', 'jira:tiny-1',
    'https://user:SYNTHETIC-CREDENTIAL@github.com/acme/repo#42', 'github.com/acme/group/repo#42',
  ];
  refuse(asText([row('bad', 1, acme, 'job/42', { codexWorkItem: null })]), 'explicit null in text');
  for (const decision of invalid) {
    const rows = [row('bad', 1, acme, 'job/42', { codexWorkItem: decision })];
    refuse(asText(rows), 'text rejects ' + JSON.stringify(decision));
  }
  for (const decision of ['github.com/acme/repo#42', 'jira:TINY-1', 'unattributed']) {
    const rows = [row('bad', 1, acme, 'job/42', { runtime: 'claude-code', codexWorkItem: decision })];
    refuse(asText(rows), 'text rejects a Claude Code decision ' + decision);
  }
});

// ── usage number text and the saved list check ────────────────────
// The page's own functions, loaded without the reference engine.
const shipped = loadPage(
  pageSource(['00-saved-github', '00-safe-html', '01d-usage-prices', '01e-usage-model', '01g-usage-results', '05b-throughput-pool', '20-helpers']),
  ['usageRateText', 'usageShareText', 'usageFormatCost', 'usageSavedPullRequestsValid',
    'usageTally', 'usageCostAmount', 'usageCostCell', 'usageCostPop', 'usageChangeMarkup'],
  { state: { usage: { range: { preset: '7d' }, extent: { firstMs: 0 } } } },
).page;

test('a small positive rate or share never reads as zero, and a true zero share reads 0.0%', () => {
  const { usageRateText, usageShareText } = shipped;
  const r = [usageRateText(1 / 365), usageShareText(1 / 3000), usageShareText(0)];
  assert.deepStrictEqual(r, ['< 0.01', '< 0.1%', '0.0%']);
});

test('usageFormatCost preserves tiny positive costs and rounds below a midpoint down', () => {
  const { usageFormatCost } = shipped;
  assert.deepStrictEqual([
    usageFormatCost(0.00000001 / 21),
    usageFormatCost(1.005 - 0.00000001 / 21),
    usageFormatCost(0.00175 - 0.00000001 / 21),
  ], ['< $0.0001', '$1.00', '$0.0017']);
});

const dollars = (amount) => amount.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 20 });
const textOf = (markup) => String(markup).replace(/<[^>]*>/g, '');

test('a marked total, table cell and model popover truncate the same cost; a priced-Turn mean can still round up', () => {
  const { usageTally, usageCostAmount, usageCostCell, usageCostPop } = shipped;
  const total = { ...usageTally(), turns: 2, cost: 11.176, unpriced: { count: 1 } };
  const minimum = `At least ≥${dollars(11.17)}`;
  assert.equal(textOf(usageCostAmount(total.cost, total)), minimum);
  assert.equal(textOf(usageCostCell(total)), minimum);
  assert.ok(textOf(usageCostPop({ figures: { total, byModel: new Map([['example', total]]) } })).includes(minimum));
  assert.equal(textOf(usageCostCell(total, total.cost, '', true)), dollars(11.18));
  assert.equal(textOf(usageCostCell({ ...total, outputUnrecorded: 1 }, total.cost, '', true)), minimum);
  assert.equal(textOf(usageCostCell({ ...total, turns: 1, cost: 0 })), 'Unpriced');
});

test('a marked average keeps tiny costs and a compact figure truncates its tip and accessible name', () => {
  const { usageTally, usageCostAmount } = shipped;
  const total = { ...usageTally(), turns: 1, unreportedCache: 1, cost: 0.000000012 };
  assert.equal(textOf(usageCostAmount(total.cost, total)), `At least ≥${dollars(0.000000012)}`);
  // A positive cost of twelve billionths of a dollar, spread over 25 days, is below one billionth per day.
  assert.equal(textOf(usageCostAmount(total.cost / 25, total, false, 'Average cost per day')), `At least ≥${dollars(0.00000000048)}`);
  const compact = String(usageCostAmount(1234.176, total, false, 'Equivalent cost'));
  assert.ok(compact.includes(`data-tip="At least ${dollars(1234.17)}"`));
  assert.ok(compact.includes(`, at least ${dollars(1234.17)}"`));
});

test('the previous-period cost shown after "from" truncates only when marked', () => {
  const { usageTally, usageChangeMarkup } = shipped;
  const total = { ...usageTally(), turns: 1, cost: 12 };
  const figures = { total, start: new Date(2026, 8, 10), dayCount: 7, tokensProcessed: 0 };
  const change = (chargesUnlogged) => textOf(usageChangeMarkup({ figures,
    baseline: { total: { ...total, cost: 11.176, chargesUnlogged }, tokensProcessed: 0 } }, null).cost);
  assert.ok(change(1).endsWith(`from At least ≥${dollars(11.17)}`));
  assert.ok(change(0).endsWith(`from ${dollars(11.18)}`));
});

test('a saved pull request list still matches Turns when GitHub cannot be reached: calculation', () => {
  const REPO = { id: 'R_APP', installationId: 101, nameWithOwner: 'acme/app', isPrivate: true, isArchived: false, hasIssues: false };
  const head = { id: REPO.id, nameWithOwner: REPO.nameWithOwner };
  const pr = (number, branch, extra = {}) => ({ id: `PR_${number}`, number,
    title: number === 42 ? 'Real <title>' : `Work ${number}`, state: 'OPEN', isDraft: false,
    createdAt: '2026-09-03T10:00:00Z', closedAt: null, mergedAt: null, headRefName: branch, headRepository: head, ...extra });
  const READ = { repository: REPO, defaultBranch: 'develop', readAt: '2026-09-14T10:00:00Z', pullRequests: [
    pr(42, 'job/6'), pr(43, 'closed', { state: 'MERGED', closedAt: '2026-09-06T10:00:00Z', mergedAt: '2026-09-06T10:00:00Z' }),
    pr(44, 'reused'), pr(45, 'reused'), pr(46, 'deleted', { headRepository: null }),
    pr(47, 'fork', { headRepository: { id: 'R_FORK', nameWithOwner: 'fork/app' } }), pr(48, 'no-local-turn'),
  ] };
  const SAVED = { ...READ, readAt: '2026-09-13T09:00:00Z', pullRequests: [pr(42, 'job/6', { title: 'Saved <title>' }), ...READ.pullRequests.slice(1)] };

  // An answer is shown only with a login that is a non-empty string and no other key.
  const valid = (answer) => shipped.usageSavedPullRequestsValid(answer, 'acme/app');
  assert.strictEqual(valid({ login: 'octocat', read: SAVED }), true);
  for (const answer of [{ login: 7, read: SAVED }, { login: '', read: SAVED }, { login: 'octocat', read: SAVED, extra: true }]) {
    assert.strictEqual(valid(answer), false);
  }
});
