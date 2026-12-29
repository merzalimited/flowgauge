import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadPage, pageSource, usageReferenceEngineSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

process.env.TZ = 'UTC';

// Pieces in the build's concatenation order, then the reference engine (tests/_usage-reference-engine.js), which
// holds the pricing and aggregation the page no longer runs.
const source = pageSource(['00-saved-github', '01d-usage-prices', '01e-usage-model', '02c-transition-flow', '02d-percentiles', '05b-throughput-pool']);
// One context, so the prototype check below reads the same realm the model ran in: `pageObject` makes a plain object there.
// TextEncoder is Node's own WHATWG Encoding API, the same one the browser supplies, handed in because a bare context has no globals.
const { context, page: { USAGE_PRICES, parseUsageJsonl, priceTurn, aggregateUsage, usageAnalyzePullRequests, usageRankSessions, usageSessionDetail, usageRangeBounds, usageCostPeriods, usageRowFacts, USAGE_FILTER_ALL, usageFigureChange, usageChangeBasis, usageTokensProcessed, usageLowerBoundReasons, USAGE_CODEX_ALIASES, USAGE_ANTIGRAVITY_MODELS, USAGE_UNPRICED_REASONS, USAGE_CLAUDE_LONG_CONTEXT, USAGE_OPENAI_LONG_CONTEXT, pageObject } } = loadPage(
  `${source}\n${usageReferenceEngineSource()}`,
  ['...usageReferenceEngine()', 'usageRangeBounds', 'usageCostPeriods', 'usageFigureChange', 'usageChangeBasis', 'usageTokensProcessed', 'usageLowerBoundReasons', 'USAGE_CODEX_ALIASES', 'USAGE_UNPRICED_REASONS', 'USAGE_OPENAI_LONG_CONTEXT', 'pageObject: () => ({})'],
  { TextEncoder },
);
// The delivery and overview metrics, read off the context's global object as the 01e functions land.
const { usageSankeyDestinations, usageMergedTokenShare, usagePeakDay, usageDailyMergedCounts, usageTurnsPerPr, usageSessionPercentiles, usageMedianCycleHours, usagePrFacts, usagePrQuickPicks } = context;

// A priced Turn's exact amount in billionths of a dollar: the sum of its class amounts.
const exactTotal = ({ input, cacheRead, cacheWrite, output }) => input + cacheRead + cacheWrite + output;
// Playwright's expect.arrayContaining: every expected element deep-equals some actual element.
const arrayContaining = (actual, expected) => {
  for (const element of expected) assert.ok(actual.some(candidate => isDeepStrictEqual(candidate, element)), `missing ${JSON.stringify(element)}`);
};

// ── usage pricing and aggregation ─────────────────────────────────────────────
// THE USAGE MODEL: the price table (src/script/01d-usage-prices.js) and the parser and
// aggregator over the usage file (src/script/01e-usage-model.js). Every expected dollar figure is
// hand-computed below from the rates in the price table (USD per million tokens), never read back
// from the implementation:
//   claude-opus-5     input 5, 5m write 6.25, 1h write 10, cache read 0.50, output 25 (from 2026-07-24)
//   claude-sonnet-5   input 2, 5m write 2.50, 1h write  4, cache read 0.20, output 10 (from 2026-06-30)
//   claude-haiku-4-5  input 1, 5m write 1.25, 1h write  2, cache read 0.10, output  5 (from 2025-10-15)
// fixtures/usage-view/basic.jsonl holds seven Claude Code Turns:
//   T1 2026-09-10 opus-5   1,000 in, 10,000 read, 2,000 5m, 0 1h, 500 out, 200 thinking
//      = (5,000 + 5,000 + 12,500 + 0 + 12,500) / 1e6 = $0.035 (thinking is part of output, never added)
//   T2 2026-09-10 sonnet-5 2,000 in, 5,000 read, 0 5m, 1,000 1h, 1,000 out; branch "__proto__", agentType "constructor"
//      = (4,000 + 1,000 + 0 + 4,000 + 10,000) / 1e6 = $0.019
//   T3 2026-09-12 sonnet-5 1,000 in, 0 read, 1,000 5m, 1h NULL, 2,000 out; no repository
//      = (2,000 + 0 + 2,500 + 20,000) / 1e6 = $0.0245, priced on its reported classes, 1 unreported
//   T4 2026-09-12 claude-haiku-4-5-20251001 10,000 in, 20,000 read, 0 5m, 0 1h, 1,000 out
//      = (10,000 + 2,000 + 0 + 0 + 5,000) / 1e6 = $0.017
//   T5 2026-09-13 claude-future-9: unpriced, unknown-model
//   T6 2026-07-20 opus-5, before its 2026-07-24 row: unpriced, before-first-epoch
//   T7 2026-09-14 opus-5 with cacheWriteTokens 300 and both TTL fields null: unpriced, cache-write-ttl-unknown
// Priced total = 0.035 + 0.019 + 0.0245 + 0.017 = $0.0955.
//
// Codex, from the sourced OpenAI table (input / cached input / output, from the date given):
//   gpt-5.2 1.75/0.175/14 (2025-12-11); gpt-5.2-codex the same (2026-01-14); gpt-5.3-codex the same (02-24)
//   gpt-5.4 2.50/0.25/15 (03-05); gpt-5.4-mini 0.75/0.075/4.50 (03-17); gpt-5.5 5/0.50/30 (04-24)
//   gpt-5.6-luna 1/0.10/6 (07-09), then 0.20/0.02/1.20 (07-30)
//   gpt-5.6-terra 2.50/0.25/15 (07-09), then 2/0.20/12 (07-30)
//   gpt-5.6-sol 5/0.50/30 (07-09), then 4/0.40/20 (08-21), then 5/0.50/30 (12-01)
//   gpt-6-astra 10/1/50 (09-03); gpt-6-sol 2/0.20/10 (09-22); gpt-6-luna 0.10/0.01/0.50 (09-22); gpt-6.1-sol 2/0.10/10 (09-29); gpt-6.1-terra 1/0.05/5 (10-26); gpt-6.2-astra 8/0.40/40 (11-17); gpt-6.2-sol 2/0.10/10 (11-17); gpt-6.3-astra 8/0.40/40 (12-11)
//   codex-auto-review is gpt-5.4 from 2026-04-16 and gpt-5.6-luna from 2026-07-30; gpt-reserve has no price.
// fixtures/usage-view/codex-epochs.jsonl: every epoch Turn is 100,000 input, 100,000 cached, 10,000 output and
// 5,000 thinking at UTC noon, so its cost = 0.1 x input rate + 0.1 x cached rate + 0.01 x output rate.
// Its five long-context Turns (2026-09-01, 10,000 output) take the pricing page's long-context rates for a
// prompt over 272,000 tokens, gpt-5.6-luna 0.40/0.04/1.80 (2x input and cached, 1.5x output):
//   long-context            gpt-5.6-luna 200,000 in + 100,000 cached = 0.08 + 0.004 + 0.018 = $0.102
//   long-context-threshold  gpt-5.6-luna 172,000 in + 100,000 cached, exactly 272,000, standard
//                           = 0.0344 + 0.002 + 0.012 = $0.0484
//   long-context-gpt-5.2    gpt-5.2 200,000 in + 100,000 cached, no long-context rule on its page
//                           = 0.35 + 0.0175 + 0.14 = $0.5075
//   long-context-unknown    gpt-5.6-luna 200,000 in, cache read not recorded: the prompt may or may not
//                           exceed 272,000, so the rate is unknown and the Turn is unpriced
//   long-context-null-cache gpt-5.6-luna 300,000 in, cache read not recorded: over 272,000 on input alone
//                           = 0.12 + 0.018 = $0.138
//
// fixtures/usage-view/output-unrecorded.jsonl, five Turns on 2026-09-10:
//   req_unrecorded opus-5 1,000 in, 10,000 read, 2,000 5m, 0 1h, 400 out, outputRecorded false: the 400 is a
//                  placeholder, so output is left out = (5,000 + 5,000 + 12,500 + 0) / 1e6 = $0.0225
//   req_recovered  opus-5 1,000 in, 600 out from telemetry = (5,000 + 15,000) / 1e6 = $0.02
//   req_recorded   sonnet-5 as basic.jsonl's T2 = $0.019
//   req_keyless    opus-5 100 in, 20 out, no outputRecorded or outputSource key (unchecked) = (500 + 500) / 1e6 = $0.001
//   codex_keyless  gpt-5.5 1,000 in, 0 cached, 100 out, no key (never unchecked) = (5,000 + 3,000) / 1e6 = $0.008
// Total $0.0705; output tokens 600 + 1,000 + 20 + 100 = 1,720; tokens processed 13,000 + 1,600 + 9,000 + 120 + 1,100 = 24,820.

const fixture = (name) => readFileSync(resolve('fixtures', 'usage-view', name), 'utf8');

// Aggregates `text` for a range given as local calendar days, and returns plain data:
// Maps become entry arrays and Dates become local YYYY-MM-DD strings. An omitted runtime, repository
// or branch is USAGE_FILTER_ALL.
function aggregateIn(text, range, today, repo, branch, extraSonnetEpoch = null, runtime) {
  const ymd = (d) => d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const flat = (t) => ({ ...t, sessions: t.sessions.size });
  const entries = (m) => [...m.entries()].map(([k, t]) => [k, flat(t)]);
  const claude = USAGE_PRICES['claude-code'];
  const prices = extraSonnetEpoch
    ? { ...USAGE_PRICES, 'claude-code': { ...claude, 'claude-sonnet-5': [...claude['claude-sonnet-5'], extraSonnetEpoch] } }
    : USAGE_PRICES;
  const parsed = parseUsageJsonl(text);
  if (parsed.corrupt) throw new Error(`fixture parsed as corrupt: ${parsed.reason}`);
  const from = range.from ? new Date(range.from[0], range.from[1] - 1, range.from[2]) : null;
  const a = aggregateUsage(parsed.rows, { preset: range.preset, from }, repo === undefined ? USAGE_FILTER_ALL : repo,
    branch === undefined ? USAGE_FILTER_ALL : branch, prices, new Date(today[0], today[1] - 1, today[2]), runtime === undefined ? USAGE_FILTER_ALL : runtime);
  return structuredClone({
    start: ymd(a.start), end: ymd(a.end), total: flat(a.total),
    dayCount: a.dayCount, days: a.days.map(({ day, tally }) => ({ day: ymd(day), ...flat(tally) })),
    byModel: entries(a.byModel), byRepository: entries(a.byRepository),
    repositoryBranches: [...a.byRepository.keys()].map(repository => [repository,
      [...usageAnalyzePullRequests(usageRowFacts(parsed.rows, prices), a, {
        repository, branch: branch === undefined ? USAGE_FILTER_ALL : branch,
        runtime: runtime === undefined ? USAGE_FILTER_ALL : runtime, read: null,
      }).scoped.unlinked.values()]
        .map(({ branch, tally }) => [branch, tally.turns])]),
    byThread: entries(a.byThread), byAgentType: entries(a.byAgentType), bySession: [...a.sessionSelection.byId].map(([id, entry]) => [id, flat(entry.tally)]),
    byWeekdayHour: a.byWeekdayHour,
    byWeek: [...a.byWeek.entries()].map(([k, t]) => [ymd(new Date(k)), t.turns]),
    byMonth: [...a.byMonth.entries()].map(([k, t]) => [ymd(new Date(k)), t.turns]),
    tokensProcessed: a.tokensProcessed, cacheHitRatio: a.cacheHitRatio, averageCostPerDay: a.averageCostPerDay,
    prototypeTouched: pageObject().turns !== undefined || pageObject().cost !== undefined,
  });
}

function priceRowsIn(text, extraSonnetEpoch = null) {
  const claude = USAGE_PRICES['claude-code'];
  const prices = extraSonnetEpoch
    ? { ...USAGE_PRICES, 'claude-code': { ...claude, 'claude-sonnet-5': [...claude['claude-sonnet-5'], extraSonnetEpoch] } }
    : USAGE_PRICES;
  const parsed = parseUsageJsonl(text);
  if (parsed.corrupt) throw new Error(`fixture parsed as corrupt: ${parsed.reason}`);
  return structuredClone(Object.fromEntries(parsed.rows.map((row) => [row.turnId, priceTurn(row, prices)])));
}

const SONNET5_SECOND_EPOCH = { effectiveFrom: '2026-09-11', input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3, output: 15 };

describe('usage price table and pricing', () => {
  test('every model row carries its runtime\'s rates and an ISO effective date, rows ascending', () => {
    const tables = structuredClone(USAGE_PRICES);
    const rates = { antigravity: ['input', 'cacheRead', 'output'], 'claude-code': ['input', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output'], codex: ['input', 'cacheRead', 'output'] };
    const keys = { antigravity: ['cacheRead', 'effectiveFrom', 'input', 'output'], 'claude-code': ['cacheRead', 'cacheWrite1h', 'cacheWrite5m', 'effectiveFrom', 'input', 'output'], codex: ['cacheRead', 'effectiveFrom', 'input', 'longContext', 'output'] };
    assert.deepStrictEqual(Object.keys(tables).sort(), ['antigravity', 'claude-code', 'codex']);
    for (const [runtime, table] of Object.entries(tables)) {
      assert.ok(Object.keys(table).length > 0, runtime);
      for (const [model, rows] of Object.entries(table)) {
        assert.ok(rows.length > 0, model);
        for (const row of rows) {
          const tierKeys = model === 'claude-haiku-5-5' ? ['longContextAbove', 'longContextInputFactor', 'longContextOutputFactor'] : [];
          const expectedKeys = runtime === 'claude-code' && 'longContext' in row ? [...keys[runtime], 'longContext', ...tierKeys].sort() : keys[runtime];
          assert.deepStrictEqual(Object.keys(row).sort(), expectedKeys, model);
          assert.match(row.effectiveFrom, /^\d{4}-\d{2}-\d{2}$/, model);
          for (const rate of rates[runtime]) {
            assert.strictEqual(typeof row[rate] === 'number' && row[rate] > 0, true, `${model} ${rate}`);
          }
          if (runtime === 'codex' || 'longContext' in row) assert.strictEqual(typeof row.longContext, 'boolean', model);
          if (model === 'claude-haiku-5-5') {
            assert.strictEqual(row.longContext, true, model);
            assert.strictEqual(row.longContextAbove, 100000, model);
            assert.strictEqual(row.longContextInputFactor, 5, model);
            assert.strictEqual(row.longContextOutputFactor, 5, model);
          }
        }
        const dates = rows.map((r) => r.effectiveFrom);
        assert.deepStrictEqual(dates, [...dates].sort(), model);
        assert.strictEqual(new Set(dates).size, dates.length, model);
      }
    }
  });

  test('a priced Turn costs exactly its rates; thinking is never added; a null cache field prices the other classes', () => {
    const priced = priceRowsIn(fixture('basic.jsonl'));
    // T1: input 5,000/1e6, cache read 5,000/1e6, 5m write 12,500/1e6, output 12,500/1e6.
    const t1 = priced.req_opus5_priced;
    closeTo(t1.cost, 0.035, 12);
    closeTo(t1.byClass.input, 0.005, 12);
    closeTo(t1.byClass.cacheRead, 0.005, 12);
    closeTo(t1.byClass.cacheWrite, 0.0125, 12);
    closeTo(t1.byClass.output, 0.0125, 12);
    // Exact billionths of a dollar: 1,000 x 5,000; 10,000 x 500; 2,000 x 6,250; 500 x 25,000.
    assert.deepStrictEqual(t1.exact, { input: 5_000_000n, cacheRead: 5_000_000n, cacheWrite: 12_500_000n, output: 12_500_000n });
    assert.strictEqual(t1.exact.input + t1.exact.cacheRead + t1.exact.cacheWrite + t1.exact.output, 35_000_000n);
    closeTo(priced.req_sonnet5_proto_branch.cost, 0.019, 12);
    // T3 has cacheWrite1hTokens null: its cost is the four reported classes, and it stays priced.
    closeTo(priced.req_sonnet5_null_1h.cost, 0.0245, 12);
  });

  test('a dated model id prices at its alias; nothing looser matches', () => {
    const priced = priceRowsIn(fixture('basic.jsonl'));
    closeTo(priced.req_haiku_dated_id.cost, 0.017, 12);
    const loose = (() => {
      const parsed = parseUsageJsonl(fixture('basic.jsonl'));
      if (parsed.corrupt) throw new Error(parsed.reason);
      const base = parsed.rows[0];
      return ['claude-future-9-20260101', 'claude-opus-5-5-preview', 'claude-opus', 'constructor', '__proto__', 'toString']
        .map((model) => structuredClone(priceTurn({ ...base, model }, USAGE_PRICES)));
    })();
    assert.deepStrictEqual(loose, Array(6).fill({ unpriced: 'unknown-model' }));
  });

  test('a claude-sonnet-5-5 Turn costs exactly the published Sonnet 5.5 rates from its release date, and is unpriced the day before', () => {
    const [onRelease, dayBefore, beforeCut, afterCut] = (() => {
      const parsed = parseUsageJsonl(fixture('basic.jsonl'));
      if (parsed.corrupt) throw new Error(parsed.reason);
      const base = {
        ...parsed.rows[0], model: 'claude-sonnet-5-5', inputTokens: 1_000_000, cacheReadTokens: 1_000_000,
        cacheWriteTokens: 3_000_000, cacheWrite5mTokens: 1_000_000, cacheWrite1hTokens: 2_000_000, outputTokens: 1_000_000, outputRecorded: true,
      };
      return ['2026-09-28T00:00:00Z', '2026-09-27T23:59:59Z', '2026-10-06T23:59:59Z', '2026-10-07T00:00:00Z'].map((timestamp) => structuredClone(priceTurn({ ...base, timestamp }, USAGE_PRICES)));
    })();
    // 1e6 input, cache read, 5m write and output, 2e6 1h write: $2 + $0.20 + (2.50 + 2 x 4) + $10 = $22.70.
    const t = onRelease;
    closeTo(t.cost, 22.7, 12);
    closeTo(t.byClass.input, 2, 12);
    closeTo(t.byClass.cacheRead, 0.2, 12);
    closeTo(t.byClass.cacheWrite, 10.5, 12);
    closeTo(t.byClass.output, 10, 12);
    assert.deepStrictEqual(dayBefore, { unpriced: 'before-first-epoch' });
    assert.deepStrictEqual(beforeCut, onRelease);
    assert.deepStrictEqual(afterCut, { ...t, cost: 22.6, byClass: { ...t.byClass, cacheRead: 0.1 }, exact: { ...t.exact, cacheRead: 100_000_000n } });
  });

  test('the consolidated price-watch models use verified rates from release and stay unpriced before release', () => {
    // Official pricing, model and launch pages supply independent USD per million token rates.
    // Claude prompts total 50K: 10K input/read/5m and 20K 1h, with 10K output; Codex keeps its 1M counts and free writes.
    const cases = [
      // 250K prompts (210K input), past the historical 200K premium threshold, still take standard rates.
      { runtime: 'claude-code', model: 'claude-mythos-5-2', release: '2026-11-09', counts: { inputTokens: 210_000 }, input: 1.68, cacheRead: 0.002, cacheWrite: 0.42, output: 0.4, total: 2.502 },
      { runtime: 'claude-code', model: 'claude-opus-5-6', release: '2026-12-21', counts: { inputTokens: 210_000 }, input: 0.84, cacheRead: 0.002, cacheWrite: 0.21, output: 0.2, total: 1.252 },
      { runtime: 'claude-code', model: 'claude-sonnet-5-6', release: '2026-12-21', counts: { inputTokens: 210_000 }, input: 0.42, cacheRead: 0.001, cacheWrite: 0.105, output: 0.1, total: 0.626 },
      { runtime: 'claude-code', model: 'claude-fable-5-2', release: '2026-11-09', input: 0.08, cacheRead: 0.002, cacheWrite: 0.42, output: 0.4, total: 0.902 },
      { runtime: 'claude-code', model: 'claude-mythos-5-1', release: '2026-09-01', input: 0.1, cacheRead: 0.0025, cacheWrite: 0.525, output: 0.5, total: 1.1275 },
      { runtime: 'claude-code', model: 'claude-mythos-5', release: '2026-06-09', input: 0.1, cacheRead: 0.01, cacheWrite: 0.525, output: 0.5, total: 1.135 },
      { runtime: 'claude-code', model: 'claude-opus-4-7', release: '2026-04-16', input: 0.05, cacheRead: 0.005, cacheWrite: 0.2625, output: 0.25, total: 0.5675 },
      { runtime: 'claude-code', model: 'claude-opus-4-6', release: '2026-02-05', input: 0.05, cacheRead: 0.005, cacheWrite: 0.2625, output: 0.25, total: 0.5675 },
      { runtime: 'claude-code', model: 'claude-opus-4-5', release: '2025-11-24', input: 0.05, cacheRead: 0.005, cacheWrite: 0.2625, output: 0.25, total: 0.5675 },
      { runtime: 'claude-code', model: 'claude-opus-4-1', release: '2025-08-05', input: 0.15, cacheRead: 0.015, cacheWrite: 0.7875, output: 0.75, total: 1.7025 },
      { runtime: 'claude-code', model: 'claude-opus-4', release: '2025-05-22', input: 0.15, cacheRead: 0.015, cacheWrite: 0.7875, output: 0.75, total: 1.7025 },
      { runtime: 'claude-code', model: 'claude-sonnet-4-5', release: '2025-09-29', input: 0.03, cacheRead: 0.003, cacheWrite: 0.1575, output: 0.15, total: 0.3405 },
      { runtime: 'claude-code', model: 'claude-sonnet-4', release: '2025-05-22', input: 0.03, cacheRead: 0.003, cacheWrite: 0.1575, output: 0.15, total: 0.3405 },
      { runtime: 'claude-code', model: 'claude-haiku-3-5', release: '2024-11-04', input: 0.008, cacheRead: 0.0008, cacheWrite: 0.042, output: 0.04, total: 0.0908 },
      { runtime: 'claude-code', model: 'claude-haiku-5-5', release: '2026-10-07', input: 0.001, cacheRead: 0.0001, cacheWrite: 0.00525, output: 0.005, total: 0.01135 },
      { runtime: 'codex', model: 'gpt-5', release: '2025-08-07', input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10, total: 11.375 },
      { runtime: 'codex', model: 'gpt-5.1', release: '2025-11-13', input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10, total: 11.375 },
      { runtime: 'codex', model: 'gpt-5-mini', release: '2025-08-07', input: 0.25, cacheRead: 0.025, cacheWrite: 0, output: 2, total: 2.275 },
      { runtime: 'codex', model: 'gpt-5-codex', release: '2025-09-23', input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10, total: 11.375 },
      { runtime: 'codex', model: 'gpt-5.1-codex', release: '2025-11-13', input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10, total: 11.375 },
      { runtime: 'codex', model: 'gpt-5.1-codex-mini', release: '2025-11-13', input: 0.25, cacheRead: 0.025, cacheWrite: 0, output: 2, total: 2.275 },
      { runtime: 'codex', model: 'gpt-5.1-codex-max', release: '2025-12-04', input: 1.25, cacheRead: 0.125, cacheWrite: 0, output: 10, total: 11.375 },
      { runtime: 'claude-code', model: 'claude-3-5-haiku-20241022', release: '2024-11-04', input: 0.008, cacheRead: 0.0008, cacheWrite: 0.042, output: 0.04, total: 0.0908 },
    ];
    const results = (() => {
      const parsed = parseUsageJsonl(fixture('basic.jsonl'));
      if (parsed.corrupt) throw new Error(parsed.reason);
      const base = {
        ...parsed.rows[0], inputTokens: 1_000_000, cacheReadTokens: 1_000_000,
        cacheWriteTokens: 3_000_000, cacheWrite5mTokens: 1_000_000, cacheWrite1hTokens: 2_000_000,
        outputTokens: 1_000_000, outputRecorded: true,
      };
      return cases.map(({ runtime, model, release, counts: caseCounts }) => {
        const counts = runtime === 'claude-code' ? {
          inputTokens: 10_000, cacheReadTokens: 10_000, cacheWriteTokens: null,
          cacheWrite5mTokens: 10_000, cacheWrite1hTokens: 20_000, outputTokens: 10_000, ...caseCounts,
        } : {};
        const previousDay = new Date(`${release}T00:00:00Z`);
        previousDay.setUTCSeconds(-1);
        return structuredClone([
          priceTurn({ ...base, ...counts, runtime, model, timestamp: `${release}T12:00:00Z` }, USAGE_PRICES),
          priceTurn({ ...base, ...counts, runtime, model, timestamp: previousDay.toISOString() }, USAGE_PRICES),
        ]);
      });
    })();
    for (const [i, expected] of cases.entries()) {
      const [onRelease, dayBefore] = results[i];
      assert.ok(!('unpriced' in onRelease), expected.model);
      const priced = onRelease;
      closeTo(priced.cost, expected.total, 12, expected.model);
      for (const tokenClass of ['input', 'cacheRead', 'cacheWrite', 'output']) {
        closeTo(priced.byClass[tokenClass], expected[tokenClass], 12, `${expected.model} ${tokenClass}`);
      }
      if (expected.runtime === 'codex') assert.strictEqual(priced.longContext, false, expected.model);
      assert.deepStrictEqual(dayBefore, { unpriced: 'before-first-epoch' }, expected.model);
    }
  });

  test('Haiku 5.5 prices prompt boundaries and discloses incomplete counts', () => {
    // Anthropic's 100K prompt boundary includes each cache class, excludes output, and bills
    // every rate fivefold above it. These dollar oracles are hand-worked from its published rates.
    const base = {
      ...JSON.parse(fixture('basic.jsonl').split('\n')[1]), model: 'claude-haiku-5-5', timestamp: '2026-10-07T12:00:00Z',
      inputTokens: 50_000, cacheReadTokens: 20_000, cacheWrite5mTokens: 10_000, cacheWrite1hTokens: 20_000,
      cacheWriteTokens: null, outputTokens: 1_000, outputRecorded: true, outputSource: 'transcript',
    };
    const cases = [
      { id: 'boundary', cost: 0.01095, byClass: { input: 0.005, cacheRead: 0.0002, cacheWrite: 0.00525, output: 0.0005 } },
      { id: 'premium', counts: { cacheWrite1hTokens: 20_001 }, cost: 0.054751,
        byClass: { input: 0.025, cacheRead: 0.001, cacheWrite: 0.026251, output: 0.0025 } },
      { id: 'output-only', counts: { inputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, outputTokens: 200_001 },
        cost: 0.1000005, byClass: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0.1000005 } },
      { id: 'ttl', counts: { cacheWriteTokens: 1, cacheWrite5mTokens: null, cacheWrite1hTokens: null }, reason: 'cache-write-ttl-unknown' },
      { id: 'ttl-with-duration', counts: { cacheWriteTokens: 1 }, reason: 'cache-write-ttl-unknown' },
      { id: 'unrecorded', counts: { outputRecorded: false }, cost: 0.01045, outputUnrecorded: true,
        byClass: { input: 0.005, cacheRead: 0.0002, cacheWrite: 0.00525, output: 0 } },
    ];
    for (const field of ['cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens']) {
      for (const missing of [null, undefined]) {
        cases.push({ id: `${field}-${missing === null ? 'null' : 'omitted'}`, counts: { [field]: missing }, reason: 'long-context-unknown' });
      }
      cases.push({ id: `${field}-premium`, counts: { inputTokens: 100_001, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, [field]: null },
        cost: 0.0525005, unreportedCache: true, byClass: { input: 0.0500005, cacheRead: 0, cacheWrite: 0, output: 0.0025 } });
    }
    const text = [fixture('basic.jsonl').split('\n')[0], ...cases.map(({ id, counts }) =>
      JSON.stringify({ ...base, ...counts, turnId: id }))].join('\n');
    const results = priceRowsIn(text);
    for (const expected of cases) {
      const result = results[expected.id];
      if (expected.reason) {
        assert.deepStrictEqual(result, { unpriced: expected.reason }, expected.id);
        continue;
      }
      assert.ok(!('unpriced' in result), expected.id);
      const priced = result;
      closeTo(priced.cost, expected.cost, 12, expected.id);
      assert.strictEqual(priced.unreportedCache, expected.unreportedCache ?? false, expected.id);
      assert.ok(!('longContext' in priced), expected.id);
      assert.strictEqual(priced.outputUnrecorded ?? false, expected.outputUnrecorded ?? false, expected.id);
      for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
        closeTo(priced.byClass[key], expected.byClass[key], 12, `${expected.id} ${key}`);
      }
    }
    const aggregate = aggregateIn(text, { preset: 'all' }, [2026, 10, 7]);
    assert.strictEqual(aggregate.total.turns, 15);
    closeTo(aggregate.total.cost, 0.333653, 12);
    for (const [key, cost] of Object.entries({ input: 0.1850015, cacheRead: 0.0014, cacheWrite: 0.036751, output: 0.1105005 })) {
      closeTo(aggregate.total.costByClass[key], cost, 12, key);
    }
    assert.deepStrictEqual(aggregate.total.unpriced, { count: 8, reasons: {
      'unknown-model': 0, 'before-first-epoch': 0, 'before-first-mapping': 0,
      'cache-write-ttl-unknown': 2, 'unknown-runtime': 0, 'long-context-unknown': 6,
    } });
    assert.strictEqual(aggregate.total.unreportedCache, 3);
    assert.strictEqual(aggregate.total.outputUnrecorded, 1);
    assert.strictEqual(aggregate.total.longContext, 0);
  });

  test('historical Claude tiers use dated rates and disclose incomplete prompts', () => {
    // Approved primary-source tiers: >200K prompt doubles input/cache rates and multiplies output
    // by 1.5. Literal dollar oracles below are hand-worked, independent of the implementation.
    const base = {
      ...JSON.parse(fixture('basic.jsonl').split('\n')[1]), inputTokens: 250_000, outputTokens: 1_000,
      cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheWriteTokens: null,
      outputRecorded: true, outputSource: 'transcript',
    };
    const cases = [
      ...['2026-02-05', '2026-02-20', '2026-03-12'].map((day) => ({ id: `opus-${day}`, model: 'claude-opus-4-6', day, cost: 2.5375 })),
      { id: 'opus-cutover', model: 'claude-opus-4-6', day: '2026-03-13', cost: 1.275 },
      { id: 'sonnet-release', model: 'claude-sonnet-4', day: '2025-08-12', cost: 1.5225 },
      { id: 'sonnet-last', model: 'claude-sonnet-4', day: '2026-04-29', cost: 1.5225 },
      { id: 'sonnet45-release', model: 'claude-sonnet-4-5', day: '2025-09-29', cost: 1.5225 },
      { id: 'sonnet45-last', model: 'claude-sonnet-4-5', day: '2026-04-29', cost: 1.5225 },
      { id: 'sonnet45-dated', model: 'claude-sonnet-4-5-20250929', day: '2025-09-29', cost: 1.5225 },
      { id: 'sonnet45-before', model: 'claude-sonnet-4-5', day: '2025-09-28', reason: 'before-first-epoch' },
      { id: 'sonnet-before-tier', model: 'claude-sonnet-4', day: '2025-08-11', counts: { inputTokens: 100_000 }, cost: 0.315 },
      ...['claude-sonnet-4', 'claude-sonnet-4-5'].map((model) => ({ id: `${model}-retired`, model, day: '2026-04-30', counts: { inputTokens: 100_000 }, cost: 0.315 })),
    ];
    const threshold = { inputTokens: 100_000, cacheReadTokens: 50_000, cacheWrite5mTokens: 30_000, cacheWrite1hTokens: 20_000 };
    for (const [model, day, standard, premium, standardClasses, premiumClasses] of [
      ['claude-opus-4-6', '2026-02-20', 0.9375, 1.86252,
        { input: 0.5, cacheRead: 0.025, cacheWrite: 0.3875, output: 0.025 },
        { input: 1, cacheRead: 0.05, cacheWrite: 0.77502, output: 0.0375 }],
      ['claude-sonnet-4', '2025-08-12', 0.5625, 1.117512,
        { input: 0.3, cacheRead: 0.015, cacheWrite: 0.2325, output: 0.015 },
        { input: 0.6, cacheRead: 0.03, cacheWrite: 0.465012, output: 0.0225 }],
      ['claude-sonnet-4-5', '2025-09-29', 0.5625, 1.117512,
        { input: 0.3, cacheRead: 0.015, cacheWrite: 0.2325, output: 0.015 },
        { input: 0.6, cacheRead: 0.03, cacheWrite: 0.465012, output: 0.0225 }],
    ]) {
      cases.push({ id: `${model}-threshold`, model, day, counts: threshold, cost: standard, byClass: standardClasses });
      cases.push({ id: `${model}-above`, model, day, counts: { ...threshold, cacheWrite1hTokens: 20_001 }, cost: premium, byClass: premiumClasses });
      cases.push({ id: `${model}-output-alone`, model, day, counts: { inputTokens: 100_000, outputTokens: 250_000 }, cost: model === 'claude-opus-4-6' ? 6.75 : 4.05 });
      for (const field of ['cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens']) {
        cases.push({ id: `${model}-${field}-unknown`, model, day, counts: { inputTokens: 100_000, [field]: null }, reason: 'long-context-unknown' });
        cases.push({ id: `${model}-${field}-premium`, model, day, counts: { [field]: null }, cost: model === 'claude-opus-4-6' ? 2.5375 : 1.5225, unreportedCache: true });
      }
      cases.push({ id: `${model}-ttl`, model, day, counts: { cacheWriteTokens: 1 }, reason: 'cache-write-ttl-unknown' });
      cases.push({ id: `${model}-ttl-precedence`, model, day, counts: { inputTokens: 100_000, cacheWriteTokens: 1, cacheWrite5mTokens: null, cacheWrite1hTokens: null }, reason: 'cache-write-ttl-unknown' });
      cases.push({ id: `${model}-unrecorded`, model, day, counts: { outputRecorded: false }, cost: model === 'claude-opus-4-6' ? 2.5 : 1.5, outputUnrecorded: true });
    }
    const text = [fixture('basic.jsonl').split('\n')[0], ...cases.map(({ id, model, day, counts }) =>
      JSON.stringify({ ...base, ...counts, turnId: id, model, timestamp: `${day}T12:00:00Z` }))].join('\n');
    const results = priceRowsIn(text);
    for (const expected of cases) {
      const result = results[expected.id];
      if (expected.reason) {
        assert.deepStrictEqual(result, { unpriced: expected.reason }, expected.id);
        continue;
      }
      assert.ok(!('unpriced' in result), expected.id);
      const priced = result;
      closeTo(priced.cost, expected.cost, 12, expected.id);
      assert.ok(!('longContext' in priced), expected.id);
      assert.strictEqual(priced.unreportedCache, expected.unreportedCache ?? false, expected.id);
      if (expected.outputUnrecorded) {
        assert.strictEqual(priced.outputUnrecorded, true, expected.id);
        assert.strictEqual(priced.byClass.output, 0, expected.id);
      }
      if (expected.byClass) for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
        closeTo(priced.byClass[key], expected.byClass[key], 12, `${expected.id} ${key}`);
      }
    }
    const epochs = structuredClone(Object.fromEntries(['claude-opus-4-6', 'claude-sonnet-4', 'claude-sonnet-4-5']
      .map((model) => [model, USAGE_PRICES['claude-code'][model].map(({ effectiveFrom, longContext }) => [effectiveFrom, longContext])])));
    assert.deepStrictEqual(epochs, {
      'claude-opus-4-6': [['2026-02-05', true], ['2026-03-13', false]],
      'claude-sonnet-4': [['2025-05-22', false], ['2025-08-12', true], ['2026-04-30', false]],
      'claude-sonnet-4-5': [['2025-09-29', true], ['2026-04-30', false]],
    });
    const aggregate = aggregateIn(text, { preset: 'all' }, [2026, 4, 30]);
    assert.strictEqual(aggregate.total.longContext, 0);
    assert.strictEqual(aggregate.total.unpriced.reasons['long-context-unknown'], 9);
    assert.strictEqual(aggregate.total.unreportedCache, 9);
  });

  test('unknown, pre-epoch and TTL-unknown Turns are unpriced by reason, never priced at zero', () => {
    const priced = priceRowsIn(fixture('basic.jsonl'));
    assert.deepStrictEqual(priced.req_unknown_model, { unpriced: 'unknown-model' });
    assert.deepStrictEqual(priced.req_before_first_epoch, { unpriced: 'before-first-epoch' });
    assert.deepStrictEqual(priced.req_ttl_unknown, { unpriced: 'cache-write-ttl-unknown' });

    // All time: first usage day 2026-07-20 to last 2026-09-14.
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.strictEqual(a.total.turns, 7);
    assert.deepStrictEqual(a.total.unpriced, { count: 3, reasons: { 'unknown-model': 1, 'before-first-epoch': 1, 'before-first-mapping': 0, 'cache-write-ttl-unknown': 1, 'unknown-runtime': 0, 'long-context-unknown': 0 } });
    closeTo(a.total.cost, 0.0955, 12);
    // The TTL-less write is still counted as tokens.
    assert.strictEqual(a.total.tokens.cacheWrite, 300);
    const unknown = a.byModel.find(([m]) => m === 'claude-future-9')[1];
    assert.strictEqual(unknown.turns, 1);
    assert.strictEqual(unknown.cost, 0);
    assert.strictEqual(unknown.unpriced.count, 1);
  });

  test('a null cache field is counted, never folded into 0 silently', () => {
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.strictEqual(a.total.unreportedCache, 1);
    const noRepo = a.byRepository.find(([r]) => r === null)[1];
    assert.strictEqual(noRepo.unreportedCache, 1);
    closeTo(noRepo.cost, 0.0245, 12);
  });

  test('an injected second epoch prices each Turn at the rates of its own date', () => {
    // Sonnet 5 gains rates from 2026-09-11 (input 3, 5m 3.75, 1h 6, read 0.30, output 15).
    // T2 (09-10) keeps the first row: $0.019. T3 (09-12) takes the second:
    // (1,000 x 3 + 0 x 0.30 + 1,000 x 3.75 + 2,000 x 15) / 1e6 = (3,000 + 3,750 + 30,000) / 1e6 = $0.03675.
    const priced = priceRowsIn(fixture('basic.jsonl'), SONNET5_SECOND_EPOCH);
    closeTo(priced.req_sonnet5_proto_branch.cost, 0.019, 12);
    closeTo(priced.req_sonnet5_null_1h.cost, 0.03675, 12);
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'all' }, [2026, 9, 23], undefined, undefined, SONNET5_SECOND_EPOCH);
    // 0.035 + 0.019 + 0.03675 + 0.017
    closeTo(a.total.cost, 0.10775, 12);
  });

  // codex-epochs.jsonl, one Turn the day before and one the day of every price row, each hand-costed
  // from the header's rates; a single-row model's day before is before its first epoch.
  test('a Codex Turn costs exactly the OpenAI rate in force on its local date, each side of every epoch', () => {
    const priced = priceRowsIn(fixture('codex-epochs.jsonl'));
    const expected = {
      'gpt-5.2@2025-12-10': 'before-first-epoch', 'gpt-5.2@2025-12-11': 0.3325,
      'gpt-5.2-codex@2026-01-13': 'before-first-epoch', 'gpt-5.2-codex@2026-01-14': 0.3325,
      'gpt-5.3-codex@2026-02-23': 'before-first-epoch', 'gpt-5.3-codex@2026-02-24': 0.3325,
      'gpt-5.4@2026-03-04': 'before-first-epoch', 'gpt-5.4@2026-03-05': 0.425,
      'gpt-5.4-mini@2026-03-16': 'before-first-epoch', 'gpt-5.4-mini@2026-03-17': 0.1275,
      'gpt-5.5@2026-04-23': 'before-first-epoch', 'gpt-5.5@2026-04-24': 0.85,
      'gpt-5.6-luna@2026-07-08': 'before-first-epoch', 'gpt-5.6-luna@2026-07-09': 0.17, 'gpt-5.6-luna@2026-07-29': 0.17, 'gpt-5.6-luna@2026-07-30': 0.034,
      'gpt-5.6-terra@2026-07-08': 'before-first-epoch', 'gpt-5.6-terra@2026-07-09': 0.425, 'gpt-5.6-terra@2026-07-29': 0.425, 'gpt-5.6-terra@2026-07-30': 0.34,
      'gpt-5.6-sol@2026-07-08': 'before-first-epoch', 'gpt-5.6-sol@2026-07-09': 0.85, 'gpt-5.6-sol@2026-08-20': 0.85, 'gpt-5.6-sol@2026-08-21': 0.64, 'gpt-5.6-sol@2026-11-30': 0.64, 'gpt-5.6-sol@2026-12-01': 0.85,
      'gpt-6-astra@2026-09-02': 'before-first-epoch', 'gpt-6-astra@2026-09-03': 1.6,
      'gpt-6-sol@2026-09-21': 'before-first-epoch', 'gpt-6-sol@2026-09-22': 0.32,
      'gpt-6-luna@2026-09-21': 'before-first-epoch', 'gpt-6-luna@2026-09-22': 0.016,
      'gpt-6.1-sol@2026-09-28': 'before-first-epoch', 'gpt-6.1-sol@2026-09-29': 0.31,
      'gpt-6.1-terra@2026-10-25': 'before-first-epoch', 'gpt-6.1-terra@2026-10-26': 0.155,
      'gpt-6.2-astra@2026-11-16': 'before-first-epoch', 'gpt-6.2-astra@2026-11-17': 1.24,
      'gpt-6.2-sol@2026-11-16': 'before-first-epoch', 'gpt-6.2-sol@2026-11-17': 0.31,
      'gpt-6.3-astra@2026-12-10': 'before-first-epoch', 'gpt-6.3-astra@2026-12-11': 1.24,
    };
    for (const [turnId, want] of Object.entries(expected)) {
      if (typeof want === 'string') assert.deepStrictEqual(priced[turnId], { unpriced: want }, turnId);
      else closeTo(priced[turnId].cost, want, 12, turnId);
    }
    // gpt-6.2-astra on 11-17: 100,000 x 8 / 1e6 = 0.8, 100,000 x 0.40 / 1e6 = 0.04, 10,000 x 40 / 1e6 = 0.4.
    const astra = priced['gpt-6.2-astra@2026-11-17'].byClass;
    closeTo(astra.input, 0.8, 12);
    closeTo(astra.cacheRead, 0.04, 12);
    closeTo(astra.output, 0.4, 12);
    // gpt-6.2-sol on 11-17: 100,000 x 2 / 1e6 = 0.2, 100,000 x 0.10 / 1e6 = 0.01, 10,000 x 10 / 1e6 = 0.1; input and cached input are both 100,000 tokens, so only the classes catch a transposed rate.
    const sol = priced['gpt-6.2-sol@2026-11-17'].byClass;
    closeTo(sol.input, 0.2, 12);
    closeTo(sol.cacheRead, 0.01, 12);
    closeTo(sol.output, 0.1, 12);
    // gpt-6.3-astra on 12-11: 100,000 x 8 / 1e6 = 0.8, 100,000 x 0.40 / 1e6 = 0.04, 10,000 x 40 / 1e6 = 0.4.
    const astra63 = priced['gpt-6.3-astra@2026-12-11'].byClass;
    closeTo(astra63.input, 0.8, 12);
    closeTo(astra63.cacheRead, 0.04, 12);
    closeTo(astra63.output, 0.4, 12);
    // gpt-5.6-sol on 12-01, the restored Standard rate: 100,000 x 5 / 1e6 = 0.5, 100,000 x 0.50 / 1e6 = 0.05, 10,000 x 30 / 1e6 = 0.3.
    const restored = priced['gpt-5.6-sol@2026-12-01'].byClass;
    closeTo(restored.input, 0.5, 12);
    closeTo(restored.cacheRead, 0.05, 12);
    closeTo(restored.output, 0.3, 12);
  });

  test('codex-auto-review prices as the model OpenAI named for its date, and is unpriced before the first mapping', () => {
    const priced = priceRowsIn(fixture('codex-epochs.jsonl'));
    assert.deepStrictEqual(priced['codex-auto-review@2026-04-15'], { unpriced: 'before-first-mapping' });
    // gpt-5.4 on 04-16 and 07-29: 0.25 + 0.025 + 0.15; gpt-5.6-luna from 07-30: 0.02 + 0.002 + 0.012.
    closeTo(priced['codex-auto-review@2026-04-16'].cost, 0.425, 12);
    closeTo(priced['codex-auto-review@2026-07-29'].cost, 0.425, 12);
    closeTo(priced['codex-auto-review@2026-07-30'].cost, 0.034, 12);
  });

  test('a Codex Turn never adds thinking to output, and its cache write costs nothing but still counts as tokens', () => {
    const priced = priceRowsIn(fixture('codex-epochs.jsonl'));
    // gpt-5.5 on 04-24, 5,000 thinking: output is 10,000 x 30 / 1e6 alone.
    const thinking = priced['gpt-5.5@2026-04-24'];
    closeTo(thinking.byClass.input, 0.5, 12);
    closeTo(thinking.byClass.cacheRead, 0.05, 12);
    closeTo(thinking.byClass.output, 0.3, 12);
    assert.strictEqual(thinking.byClass.cacheWrite, 0);
    // gpt-6-sol on 09-22 with a 300-token cache write: the same $0.32 as without one.
    const write = priced['cache-write@2026-09-22'];
    assert.strictEqual(write.byClass.cacheWrite, 0);
    closeTo(write.cost, 0.32, 12);
    const a = aggregateIn(fixture('codex-epochs.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.strictEqual(a.total.tokens.cacheWrite, 300);
    assert.strictEqual(a.total.costByClass.cacheWrite, 0);
    // Only long-context-null-cache is priced without its cache read, so it alone reads as missing a charged class.
    assert.strictEqual(a.total.unreportedCache, 1);
    // Every Turn but cache-write@2026-09-22.
    assert.strictEqual(a.total.cacheWriteUnreported, 51);
    // Seventeen day-befores of a first epoch, one auto-review Turn before the first mapping, one long-context-unknown.
    assert.deepStrictEqual(a.total.unpriced, { count: 19, reasons: { 'unknown-model': 0, 'before-first-epoch': 17, 'before-first-mapping': 1, 'cache-write-ttl-unknown': 0, 'unknown-runtime': 0, 'long-context-unknown': 1 } });
    // 3 x 0.3325 + 0.425 + 0.1275 + 0.85 + (0.17 + 0.17 + 0.034) + (0.425 + 0.425 + 0.34) + (0.85 + 0.85 + 0.64 + 0.64 + 0.85)
    //   + 1.6 + 0.32 + 0.016 + (0.425 + 0.425 + 0.034) + 0.32 + (0.102 + 0.0484 + 0.5075 + 0.138) + 0.31 + 0.155 + 1.24 + 0.31 + 1.24 = $14.9849
    closeTo(a.total.cost, 14.9849, 12);
  });

  test('a Codex prompt over 272,000 tokens on a long-context model is charged 2x input and cache read and 1.5x output', () => {
    const priced = priceRowsIn(fixture('codex-epochs.jsonl'));
    const over = priced['long-context@2026-09-01'];
    closeTo(over.byClass.input, 0.08, 12);
    closeTo(over.byClass.cacheRead, 0.004, 12);
    closeTo(over.byClass.output, 0.018, 12);
    closeTo(over.cost, 0.102, 12);
    assert.strictEqual(over.longContext, true);
    const threshold = priced['long-context-threshold@2026-09-01'];
    closeTo(threshold.cost, 0.0484, 12);
    assert.strictEqual(threshold.longContext, false);
    const noRule = priced['long-context-gpt-5.2@2026-09-01'];
    closeTo(noRule.cost, 0.5075, 12);
    assert.strictEqual(noRule.longContext, false);
    // Of the whole file only long-context and long-context-null-cache take long-context rates.
    const a = aggregateIn(fixture('codex-epochs.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.strictEqual(a.total.longContext, 2);
    assert.strictEqual(a.byModel.find(([model]) => model === 'gpt-5.6-luna')[1].longContext, 2);
    assert.strictEqual(a.byModel.find(([model]) => model === 'gpt-5.2')[1].longContext, 0);
  });

  test('a Codex Turn with no recorded cache read on a long-context model is unpriced unless its input alone exceeds 272,000', () => {
    const priced = priceRowsIn(fixture('codex-epochs.jsonl'));
    assert.deepStrictEqual(priced['long-context-unknown@2026-09-01'], { unpriced: 'long-context-unknown' });
    const over = priced['long-context-null-cache@2026-09-01'];
    closeTo(over.byClass.input, 0.12, 12);
    closeTo(over.byClass.output, 0.018, 12);
    closeTo(over.cost, 0.138, 12);
    assert.strictEqual(over.longContext, true);
  });

  // Each flag written out from the model pages the price table cites, never read from USAGE_PRICES: a model
  // whose page prices a prompt over 272,000 tokens higher is true, one row per price epoch.
  test('every Codex price row marks long context exactly where its OpenAI model page prices it', () => {
    const flags = structuredClone(Object.fromEntries(Object.entries(USAGE_PRICES.codex).map(([model, rows]) => [model, rows.map((row) => row.longContext)])));
    assert.deepStrictEqual(flags, {
      'gpt-5': [false], 'gpt-5.1': [false], 'gpt-5-mini': [false],
      'gpt-5-codex': [false], 'gpt-5.1-codex': [false], 'gpt-5.1-codex-mini': [false], 'gpt-5.1-codex-max': [false],
      'gpt-5.2': [false], 'gpt-5.2-codex': [false], 'gpt-5.3-codex': [false], 'gpt-5.4': [true], 'gpt-5.4-mini': [false], 'gpt-5.5': [true],
      'gpt-5.6-luna': [true, true], 'gpt-5.6-terra': [true, true], 'gpt-5.6-sol': [true, true, true],
      'gpt-6-astra': [true], 'gpt-6-sol': [true], 'gpt-6-luna': [true], 'gpt-6.1-sol': [true], 'gpt-6.1-terra': [true], 'gpt-6.2-astra': [true], 'gpt-6.2-sol': [true], 'gpt-6.3-astra': [true],
    });
  });

  test('a gpt-reserve Codex Turn is unpriced as unknown-model, never zero, with its cache write counted in tokens', () => {
    const a = aggregateIn(fixture('codex.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.strictEqual(a.total.turns, 2);
    assert.strictEqual(a.total.cost, 0);
    assert.deepStrictEqual(a.total.unpriced, { count: 2, reasons: { 'unknown-model': 2, 'before-first-epoch': 0, 'before-first-mapping': 0, 'cache-write-ttl-unknown': 0, 'unknown-runtime': 0, 'long-context-unknown': 0 } });
    assert.strictEqual(a.total.tokens.cacheWrite, 400);
    assert.strictEqual(a.total.tokens.thinking, 30);
    // input 1,500 + cache read 400 + cache write 400 + output 300
    assert.strictEqual(a.tokensProcessed, 2600);
  });

  test('a runtime other than Claude Code or Codex is unpriced as unknown-runtime, never priced from either table', () => {
    const priced = (() => {
      const parsed = parseUsageJsonl(fixture('codex.jsonl'));
      if (parsed.corrupt) throw new Error(parsed.reason);
      const codex = parsed.rows[0];
      return ['gpt-5.5', 'claude-opus-5'].map((model) => structuredClone(priceTurn({ ...codex, model, runtime: 'gemini-cli' }, USAGE_PRICES)));
    })();
    assert.deepStrictEqual(priced, [{ unpriced: 'unknown-runtime' }, { unpriced: 'unknown-runtime' }]);
  });

  test("Antigravity Turns are priced at Google's or Anthropic's rate on their local date, every priced one a lower bound", () => {
    const parsed = parseUsageJsonl(fixture('basic.jsonl'));
    if (parsed.corrupt) throw new Error(parsed.reason);
    const turn = (turnId, model, date, inputTokens, cacheReadTokens, outputTokens) => ({
      ...parsed.rows[0], runtime: 'antigravity', turnId, model, timestamp: `${date}T12:00:00Z`, inputTokens, cacheReadTokens, outputTokens,
      outputRecorded: true, cacheWriteTokens: null, cacheWrite5mTokens: null, cacheWrite1hTokens: null, thinkingTokens: null,
    });
    // Rates per million (input / cache read / output): Gemini 4 Neon 3 / 0.15 / 15, Gemini 4 Hydrogen 1.50 / 0.075 / 7.50,
    // Gemini 3.8 Flash 0.75 / 0.075 / 3.75 to 2026-12-31 then 1.50 / 0.15 / 7.50, Claude Opus 5.5 4 / 0.20 / 20.
    const priced = [
      ['a', turn('a', 'gemini-4-neon-high', '2026-12-01', 1000, 10000, 2000), 0.0345, 34500000n, false],
      ['b', turn('b', 'gemini-4-hydrogen-xhigh', '2026-12-01', 2000, 4000, 1000), 0.0108, 10800000n, false],
      ['c', turn('c', 'gemini-3.8-flash-high', '2026-12-31', 1000, 1000, 1000), 0.004575, 4575000n, false],
      ['d', turn('d', 'gemini-3.8-flash-high', '2027-01-01', 1000, 1000, 1000), 0.00915, 9150000n, false],
      ['e', turn('e', 'claude-opus-5-5-high', '2026-12-01', 1000, 10000, 1000), 0.026, 26000000n, true],
      ['i', turn('i', 'gemini-4-neon-high', '2026-12-01', 1000, null, 2000), 0.033, 33000000n, true],
    ];
    const unpriced = [
      ['f', turn('f', 'gemini-4-hydrogen-tiered-high', '2026-12-01', 100, 0, 100), 'unknown-model'],
      ['g', turn('g', 'gemini-4-neon-high', '2026-11-17', 1, 0, 1), 'before-first-epoch'],
      ['h', turn('h', 'claude-opus-5-5-high', '2026-09-21', 1, 0, 1), 'before-first-epoch'],
    ];
    for (const [name, row, cost, exactCost, unreportedCache] of priced) {
      const result = priceTurn(row, USAGE_PRICES);
      assert.ok(Math.abs(result.cost - cost) < 1e-12, `${name}: ${result.cost} is not ${cost}`);
      assert.strictEqual(exactTotal(result.exact), exactCost, name);
      assert.strictEqual(result.unreportedCache, unreportedCache, name);
      assert.strictEqual(result.chargesUnlogged, true, name);
    }
    for (const [name, row, reason] of unpriced) {
      assert.deepStrictEqual(structuredClone(priceTurn(row, USAGE_PRICES)), { unpriced: reason }, name);
    }
    const total = (rows) => aggregateUsage(rows, { preset: 'all', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, new Date(2027, 0, 2)).total;
    const all = total([...priced, ...unpriced].map(([, row]) => row));
    assert.deepStrictEqual([all.chargesUnlogged, all.unreportedCache, all.unpriced.count], [6, 2, 3]);
    assert.deepStrictEqual(structuredClone(usageLowerBoundReasons(all)), ['cache', 'unlogged', 'unpriced']);
    assert.deepStrictEqual(structuredClone(usageLowerBoundReasons(total([priced[2][1]]))), ['unlogged']);
  });

  test('an Antigravity Turn counts toward the Antigravity cache-write-unreported tally, a Claude Code or Codex Turn does not', () => {
    const parsed = parseUsageJsonl(fixture('basic.jsonl'));
    if (parsed.corrupt) throw new Error(parsed.reason);
    const turn = (runtime, turnId, model) => ({
      ...parsed.rows[0], runtime, turnId, model, cacheWriteTokens: null, cacheWrite5mTokens: null, cacheWrite1hTokens: null,
    });
    const rows = [turn('antigravity', 'agy', 'gemini-4-neon-high'), turn('claude-code', 'cc', parsed.rows[0].model), turn('codex', 'cx', 'gpt-reserve')];
    const { total } = aggregateUsage(rows, { preset: 'all', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, new Date(2026, 8, 23));
    assert.deepStrictEqual([total.turns, total.cacheWriteUnreported, total.antigravityCacheWriteUnreported, total.codexCacheWriteUnreported], [3, 3, 1, 1]);
  });

  // The oracle is the table itself: opus-5's first row is dated in 2026, so a Turn in year 50 predates it.
  test('a Turn in a year below 100 is priced on that year, before the first epoch', () => {
    const [first, priced] = (() => {
      const parsed = parseUsageJsonl(fixture('basic.jsonl'));
      if (parsed.corrupt) throw new Error(parsed.reason);
      const t1 = parsed.rows[0];
      return structuredClone([USAGE_PRICES['claude-code'][t1.model][0].effectiveFrom, priceTurn({ ...t1, timestamp: '0050-03-15T12:00:00.000Z' }, USAGE_PRICES)]);
    })();
    assert.strictEqual('0050-03-15' < first, true);
    assert.deepStrictEqual(priced, { unpriced: 'before-first-epoch' });
  });

  test('an output-unrecorded Turn prices its input and cache classes only; a recovered Turn prices its telemetry count', () => {
    const priced = priceRowsIn(fixture('output-unrecorded.jsonl'));
    const unrecorded = priced.req_unrecorded;
    closeTo(unrecorded.cost, 0.0225, 12);
    closeTo(unrecorded.byClass.input, 0.005, 12);
    closeTo(unrecorded.byClass.cacheRead, 0.005, 12);
    closeTo(unrecorded.byClass.cacheWrite, 0.0125, 12);
    assert.strictEqual(unrecorded.byClass.output, 0);
    assert.strictEqual(unrecorded.outputUnrecorded, true);
    const costs = { req_recovered: 0.02, req_recorded: 0.019, req_keyless: 0.001, codex_keyless: 0.008 };
    for (const [turnId, cost] of Object.entries(costs)) {
      const price = priced[turnId];
      closeTo(price.cost, cost, 12, turnId);
      assert.strictEqual(price.outputUnrecorded, undefined, turnId);
    }

    const a = aggregateIn(fixture('output-unrecorded.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.strictEqual(a.total.turns, 5);
    closeTo(a.total.cost, 0.0705, 12);
    assert.strictEqual(a.total.tokens.output, 1720);
    assert.strictEqual(a.tokensProcessed, 24820);
    assert.deepStrictEqual([a.total.outputUnrecorded, a.total.outputRecovered, a.total.outputUnchecked], [1, 1, 1]);
    // A keyless Codex Turn is never counted as unchecked.
    const codex = aggregateIn(fixture('output-unrecorded.jsonl'), { preset: 'all' }, [2026, 9, 23], undefined, undefined, null, 'codex');
    assert.deepStrictEqual([codex.total.turns, codex.total.outputUnrecorded, codex.total.outputRecovered, codex.total.outputUnchecked], [1, 0, 0, 0]);
    // Every Turn of basic.jsonl is recorded from its transcript: nothing to flag.
    const basic = aggregateIn(fixture('basic.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.deepStrictEqual([basic.total.outputUnrecorded, basic.total.outputRecovered, basic.total.outputUnchecked], [0, 0, 0]);
  });
});

describe('usage aggregation', () => {
  test('the range bounds are local calendar days anchored to today', () => {
    // The clocks go forward on 2026-03-29, so a walk of fixed 24-hour days lands a day early.
    try {
      process.env.TZ = 'Europe/London';
      const bounds = (() => {
        const ymd = (d) => d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const today = new Date(2026, 3, 2, 17, 45);
        return ['7d', '14d', '30d', 'all', 'from'].map((preset) => {
          const b = usageRangeBounds(preset, preset === 'from' ? new Date(2026, 2, 15) : null, today);
          return [preset, ymd(b.start), ymd(b.end)];
        });
      })();
      assert.deepStrictEqual(bounds, [
        ['7d', '2026-03-27', '2026-04-02'],   // today and the six days before it
        ['14d', '2026-03-20', '2026-04-02'],  // today and the thirteen days before it
        ['30d', '2026-03-04', '2026-04-02'],  // Mar 4-31 (28) + Apr 1-2 (2) = 30 days
        ['all', null, null],                  // resolved from the first and last usage day
        ['from', '2026-03-15', '2026-04-02'],
      ]);
    } finally {
      process.env.TZ = 'UTC';
    }
  });

  test('every day of the range is emitted, zero days included; figures follow the house definitions', () => {
    // 2026-09-10 to 2026-09-13 holds T1..T5.
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13]);
    assert.deepStrictEqual(a.days.map((d) => [d.day, d.turns]), [['2026-09-10', 2], ['2026-09-11', 0], ['2026-09-12', 2], ['2026-09-13', 1]]);
    assert.strictEqual(a.days[1].cost, 0);
    closeTo(a.days[0].cost, 0.054, 12);    // T1 + T2
    closeTo(a.days[2].cost, 0.0415, 12);   // T3 + T4
    assert.strictEqual(a.days[3].unpriced.count, 1);         // T5
    // Average per day = priced cost over every calendar day in the range: 0.0955 / 4.
    closeTo(a.averageCostPerDay, 0.023875, 12);
    // Tokens: input 14,500; cache read 35,000; 5m 3,000; 1h 1,000; output 4,600.
    assert.deepStrictEqual(a.total.tokens, { input: 14500, cacheRead: 35000, cacheWrite5m: 3000, cacheWrite1h: 1000, cacheWrite: 0, output: 4600, thinking: 300 });
    assert.strictEqual(a.total.thinkingReported, 2);
    assert.strictEqual(a.tokensProcessed, 58100);
    // Cache hit ratio = cache read / (input + cache read + 5m + 1h) = 35,000 / 53,500.
    closeTo(a.cacheHitRatio, 35000 / 53500, 12);
    assert.strictEqual(a.total.sessions, 3);
    // 2026-09-10 (Thursday) to 2026-09-13 (Sunday) is one Monday-start week and one month.
    assert.deepStrictEqual(a.byWeek, [['2026-09-07', 5]]);
    assert.deepStrictEqual(a.byMonth, [['2026-09-01', 5]]);
  });

  test('all time spans the first to the last usage day inclusive', () => {
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.deepStrictEqual([a.start, a.end], ['2026-07-20', '2026-09-14']);
    // Jul 20-31 (12) + Aug (31) + Sep 1-14 (14) = 57 days.
    assert.strictEqual(a.days.length, 57);
    closeTo(a.averageCostPerDay, 0.0955 / 57, 12);
  });

  test('an empty file aggregates to no days and no average', () => {
    const a = aggregateIn(fixture('empty.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    assert.deepStrictEqual([a.start, a.end, a.days.length, a.total.turns, a.averageCostPerDay], [null, null, 0, 0, null]);
    const week = aggregateIn(fixture('empty.jsonl'), { preset: '7d' }, [2026, 9, 23]);
    assert.deepStrictEqual(week.days.map((d) => d.turns), [0, 0, 0, 0, 0, 0, 0]);
    assert.strictEqual(week.averageCostPerDay, 0);
    assert.strictEqual(week.cacheHitRatio, null);
  });

  test('repository and branch filters narrow every figure', () => {
    const repo = aggregateIn(fixture('basic.jsonl'), { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13], 'github.com/acme/app');
    assert.strictEqual(repo.total.turns, 3);                 // T1, T2, T4
    closeTo(repo.total.cost, 0.071, 12);
    const branch = aggregateIn(fixture('basic.jsonl'), { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13], 'github.com/acme/app', 'main');
    assert.strictEqual(branch.total.turns, 2);               // T1, T4
    closeTo(branch.total.cost, 0.052, 12);
    assert.strictEqual(branch.days.length, 4);
  });

  // fixtures/usage-view/runtimes.jsonl, all dated 2026-09-10..13:
  //   C1 opus-5    1,000 in, 10,000 read, 2,000 5m, 0 1h, 500 out   = $0.035, 13,500 tokens
  //   C2 sonnet-5  2,000 in,  5,000 read, 0 5m, 1,000 1h, 1,000 out = $0.019,  9,000 tokens
  //   C3 haiku     10,000 in, 20,000 read, 0 5m, 0 1h, 1,000 out    = $0.017, 31,000 tokens
  //   X1 codex gpt-5.6-sol 09-13 (4 / 0.40 / 20)  3,000 in, 7,000 read, 400 out, every cache write null, thinking 50
  //      = (12,000 + 2,800 + 8,000) / 1e6 = $0.0228, 10,400 tokens
  //   X2 codex codex-auto-review 09-13, so gpt-5.6-luna (0.20 / 0.02 / 1.20)  800 in, 200 read, 100 out, every cache write null, thinking 20
  //      = (160 + 4 + 120) / 1e6 = $0.000284, 1,100 tokens
  // All tools: 5 Turns, $0.094084, 0 unpriced, cache write unreported on 2, 65,000 tokens.
  // Claude Code: 3 Turns, $0.071, 0 unpriced, 0 unreported, 53,500 tokens.
  // Codex: 2 Turns, $0.023084, 0 unpriced, 2 unreported, 11,500 tokens; codex-auto-review is one of them.
  test('the runtime filter and the cache-write-unreported count equal the hand sums for runtimes.jsonl', () => {
    const text = fixture('runtimes.jsonl');
    const all = aggregateIn(text, { preset: 'all' }, [2026, 9, 14]);
    assert.strictEqual(all.total.turns, 5);
    closeTo(all.total.cost, 0.094084, 12);
    assert.strictEqual(all.total.unpriced.count, 0);
    assert.strictEqual(all.total.unreportedCache, 0);
    assert.strictEqual(all.total.cacheWriteUnreported, 2);
    assert.strictEqual(all.tokensProcessed, 65000);
    const claude = aggregateIn(text, { preset: 'all' }, [2026, 9, 14], undefined, undefined, null, 'claude-code');
    assert.strictEqual(claude.total.turns, 3);
    closeTo(claude.total.cost, 0.071, 12);
    assert.strictEqual(claude.total.unpriced.count, 0);
    assert.strictEqual(claude.total.cacheWriteUnreported, 0);
    assert.strictEqual(claude.tokensProcessed, 53500);
    const codex = aggregateIn(text, { preset: 'all' }, [2026, 9, 14], undefined, undefined, null, 'codex');
    assert.strictEqual(codex.total.turns, 2);
    closeTo(codex.total.cost, 0.023084, 12);
    assert.strictEqual(codex.total.unpriced.count, 0);
    assert.strictEqual(codex.total.cacheWriteUnreported, 2);
    assert.strictEqual(codex.total.tokens.thinking, 70);
    assert.strictEqual(codex.tokensProcessed, 11500);
    const review = new Map(codex.byModel).get('codex-auto-review');
    assert.strictEqual(review.turns, 1);
    closeTo(review.cost, 0.000284, 12);
    assert.strictEqual(review.cacheWriteUnreported, 1);
  });

  test('every grouping is prototype-safe', () => {
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13]);
    arrayContaining(a.repositoryBranches, [
      ['github.com/acme/app', [['main', 2], ['__proto__', 1]]], [null, [['feature/x', 1]]], ['github.com/acme/api', [['main', 1]]],
    ]);
    assert.strictEqual(a.repositoryBranches.length, 3);
    // Agent types hold subagent Turns only: T2 "constructor" and T4 "Explore"; T1, T3 and T5 are main thread.
    arrayContaining(a.byAgentType.map(([k, t]) => [k, t.turns]), [['constructor', 1], ['Explore', 1]]);
    assert.strictEqual(a.byAgentType.length, 2);
    arrayContaining(a.byRepository.map(([k, t]) => [k, t.turns]), [['github.com/acme/app', 3], [null, 1], ['github.com/acme/api', 1]]);
    assert.strictEqual(a.byModel.length, 4);
    assert.strictEqual(a.bySession.length, 3);
    assert.strictEqual(a.prototypeTouched, false);
  });

  test('Turns split by thread, and by local weekday and hour', () => {
    const a = aggregateIn(fixture('basic.jsonl'), { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13]);
    // Main thread: T1 $0.035, T3 $0.0245, T5 unpriced; subagent: T2 $0.019, T4 $0.017.
    const thread = Object.fromEntries(a.byThread.map(([k, t]) => [k, t]));
    assert.deepStrictEqual(Object.keys(thread).sort(), ['main', 'subagent']);
    assert.deepStrictEqual([thread.main.turns, thread.main.unpriced.count], [3, 1]);
    closeTo(thread.main.cost, 0.0595, 12);
    assert.strictEqual(thread.subagent.turns, 2);
    closeTo(thread.subagent.cost, 0.036, 12);
    // In UTC: T1 Thursday 10:00, T2 Thursday 12:00, T3 Saturday 09:00, T4 Saturday 15:00, T5 Sunday 08:00
    // (getDay: Sunday 0, Thursday 4, Saturday 6).
    assert.strictEqual(a.byWeekdayHour.length, 7);
    assert.strictEqual(a.byWeekdayHour.every((hours) => hours.length === 24), true);
    const cells = a.byWeekdayHour.flatMap((hours, day) => hours.map((n, hour) => [day, hour, n])).filter(([, , n]) => n > 0);
    assert.deepStrictEqual(cells, [[0, 8, 1], [4, 10, 1], [4, 12, 1], [6, 9, 1], [6, 15, 1]]);
  });

  test('a subagent Turn without an agent type is the Unattributed agent type', () => {
    const text = fixture('basic.jsonl').replace('"agentType":"Explore"', '"agentType":null');
    const a = aggregateIn(text, { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13]);
    arrayContaining(a.byAgentType.map(([k, t]) => [k, t.turns]), [['constructor', 1], [null, 1]]);
    assert.strictEqual(a.byAgentType.length, 2);
  });

  // 09-10..09-13 holds T1..T5: T3's branch is empty, T5's repository is spaces and T4's agent type is
  // a tab, so each groups with the Unattributed (null) bucket; T1's empty model stays a model.
  test('a blank repository, branch or agent type groups as Unattributed; a blank model stays a model', () => {
    const text = fixture('basic.jsonl').replace('"branch":"feature/x"', '"branch":""')
      .replace('"repository":"github.com/acme/api"', '"repository":"   "').replace('"agentType":"Explore"', '"agentType":"\\t"')
      .replace('"model":"claude-opus-5"', '"model":""');
    const a = aggregateIn(text, { preset: 'from', from: [2026, 9, 10] }, [2026, 9, 13]);
    const turnsBy = (entries) => entries.map(([k, t]) => [k, t.turns]);
    // Repositories: app T1, T2, T4; null T3 and T5.
    arrayContaining(turnsBy(a.byRepository), [['github.com/acme/app', 3], [null, 2]]);
    assert.strictEqual(a.byRepository.length, 2);
    // Branches stay inside each repository: app T1, T2, T4; null T3 and T5.
    assert.deepStrictEqual(a.repositoryBranches, [
      ['github.com/acme/app', [['main', 2], ['__proto__', 1]]], [null, [[null, 1], ['main', 1]]],
    ]);
    arrayContaining(turnsBy(a.byAgentType), [['constructor', 1], [null, 1]]);
    assert.strictEqual(a.byAgentType.length, 2);
    const blankModel = a.byModel.find(([m]) => m === '')[1];
    assert.deepStrictEqual([blankModel.turns, blankModel.cost, blankModel.unpriced.reasons['unknown-model']], [1, 0, 1]);
  });

  // basic.jsonl plus T6 again as "req_year_one", dated 0001-01-01, so all time spans 0001-01-01..2026-09-14.
  // Counted from the proleptic Gregorian calendar, not the page: 0001-01-01 to 1970-01-01 is
  // 1,969 x 365 + 477 leap days (492 - 19 + 4) = 719,162 days; 1970-01-01 to 2026-09-14 is
  // 56 x 365 + 14 leap days + 256 = 20,710 days, which Date.UTC(2026, 8, 14) / 864e5 confirms;
  // inclusive of both ends, 719,162 + 20,710 + 1 = 739,873 days, over the 1,830-day cap.
  test('a range longer than the day cap counts its days without expanding them', () => {
    assert.strictEqual(Date.UTC(2026, 8, 14) / 864e5, 20710);
    const text = fixture('basic.jsonl');
    const t6 = JSON.parse(text.split('\n')[6]);
    assert.strictEqual(t6.turnId, 'req_before_first_epoch');
    const yearOne = JSON.stringify({ ...t6, turnId: 'req_year_one', timestamp: '0001-01-01T12:00:00.000Z' });
    const result = (() => {
      const parsed = parseUsageJsonl(`${text.trimEnd()}\n${yearOne}\n`);
      if (parsed.corrupt) throw new Error(parsed.reason);
      const a = aggregateUsage(parsed.rows, { preset: 'all', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, new Date(2026, 8, 23));
      const ymd = (d) => d && `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return { start: ymd(a.start), end: ymd(a.end), dayCount: a.dayCount, days: a.days && a.days.length, turns: a.total.turns, cost: a.total.cost, averageCostPerDay: a.averageCostPerDay };
    })();
    assert.deepStrictEqual([result.start, result.end, result.dayCount, result.days, result.turns], ['0001-01-01', '2026-09-14', 739873, null, 8]);
    closeTo(result.cost, 0.0955, 12);
    closeTo(result.averageCostPerDay, 0.0955 / 739873, 15);
    // Within the cap the count and the expanded days agree: 57 days, as above.
    const within = aggregateIn(text, { preset: 'all' }, [2026, 9, 23]);
    assert.deepStrictEqual([within.dayCount, within.days.length], [57, 57]);
  });

  // basic.jsonl plus T6 again dated 0050-03-15: T6 keys July 2026, T1-T5 and T7 September 2026.
  test('a Turn in a year below 100 keys its month in that year, never 19xx', () => {
    const text = fixture('basic.jsonl');
    const t6 = JSON.parse(text.split('\n')[6]);
    assert.strictEqual(t6.turnId, 'req_before_first_epoch');
    const yearFifty = JSON.stringify({ ...t6, turnId: 'req_year_fifty', timestamp: '0050-03-15T12:00:00.000Z' });
    const months = (() => {
      const parsed = parseUsageJsonl(`${text.trimEnd()}\n${yearFifty}\n`);
      if (parsed.corrupt) throw new Error(parsed.reason);
      const a = aggregateUsage(parsed.rows, { preset: 'all', from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, new Date(2026, 8, 23));
      const ymd = (d) => `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return [...a.byMonth.entries()].map(([k, t]) => [ymd(new Date(k)), t.turns]);
    })();
    assert.deepStrictEqual(months.sort(), [['0050-03-01', 1], ['2026-07-01', 1], ['2026-09-01', 6]]);
  });

  // From 0050-01-01 to today 0051-01-03: year 50 is not a leap year (50 is not a multiple of 4), so
  // 365 days of year 50 plus 3 of year 51 = 368 days, each listed once from UTC arithmetic below.
  test('a range in a year below 100 steps day by day through that year, never 19xx', () => {
    const t1 = JSON.parse(fixture('basic.jsonl').split('\n')[1]);
    const turns = ['0050-03-15', '0050-03-16'].map((day, i) => JSON.stringify({ ...t1, turnId: `req_year_fifty_${i}`, timestamp: `${day}T12:00:00.000Z` }));
    const days = (() => {
      const parsed = parseUsageJsonl(`${JSON.stringify({ kind: 'header', schema: 1, displayName: null })}\n${turns.join('\n')}\n`);
      if (parsed.corrupt) throw new Error(parsed.reason);
      const local = (y, m, d) => { const date = new Date(0); date.setFullYear(y, m, d); date.setHours(0, 0, 0, 0); return date; };
      const a = aggregateUsage(parsed.rows, { preset: 'from', from: local(50, 0, 1) }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, local(51, 0, 3));
      const ymd = (d) => `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return a.days.map(({ day, tally }) => [ymd(day), tally.turns]);
    })();
    const first = new Date(0).setUTCFullYear(50, 0, 1);
    const count = (new Date(0).setUTCFullYear(51, 0, 3) - first) / 864e5 + 1;
    assert.strictEqual(count, 368);
    const expected = Array.from({ length: count }, (_, i) => {
      const d = new Date(first + i * 864e5);
      const ymd = `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      return [ymd, ymd === '0050-03-15' || ymd === '0050-03-16' ? 1 : 0];
    });
    assert.deepStrictEqual(structuredClone(days), expected);
  });
});

// The cost trend marks a week or month only partly inside the range partial: it compares the range's calendar days in
// the period with the period's length, 7 or the month's. Ranges are 'between' days over no Turns; the tally is empty.
describe('usage cost periods', () => {
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const periodsIn = (from, to, granularity) => {
    const range = { preset: 'between', from: new Date(...from), to: new Date(...to) };
    const a = aggregateUsage([], range, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES, new Date(2026, 8, 14));
    return structuredClone(usageCostPeriods(a, a.days, granularity).map(({ start, from, to, partial, tally }) => ({ start: ymd(start), from: from && ymd(from), to: to && ymd(to), partial, turns: tally.turns })));
  };

  test('usage cost periods a whole Monday to Sunday week and a whole calendar month are not partial', () => {
    // 2026-08-03 is a Monday and 2026-08-09 the Sunday after it.
    assert.deepStrictEqual(periodsIn([2026, 7, 3], [2026, 7, 9], 'week'), [{ start: '2026-08-03', from: '2026-08-03', to: '2026-08-09', partial: false, turns: 0 }]);
    assert.deepStrictEqual(periodsIn([2026, 5, 1], [2026, 5, 30], 'month'), [{ start: '2026-06-01', from: '2026-06-01', to: '2026-06-30', partial: false, turns: 0 }]);
  });

  test('usage cost periods a leap February is whole at 29 days and partial at 28', () => {
    assert.deepStrictEqual(periodsIn([2028, 1, 1], [2028, 1, 29], 'month').map(({ partial }) => partial), [false]);
    assert.deepStrictEqual(periodsIn([2028, 1, 1], [2028, 1, 28], 'month').map(({ start, from, to, partial }) => ({ start, from, to, partial })),
      [{ start: '2028-02-01', from: '2028-02-01', to: '2028-02-28', partial: true }]);
  });

  test('usage cost periods a range inside one week is partial with its own first and last day and an empty tally', () => {
    // 2026-09-08 is a Tuesday and 2026-09-13 the Sunday of that week, which starts Monday 2026-09-07.
    assert.deepStrictEqual(periodsIn([2026, 8, 8], [2026, 8, 13], 'week'), [{ start: '2026-09-07', from: '2026-09-08', to: '2026-09-13', partial: true, turns: 0 }]);
    const days = periodsIn([2026, 8, 8], [2026, 8, 13], 'day');
    assert.strictEqual(days.length, 6);
    assert.deepStrictEqual(days.map(({ partial }) => partial), Array(6).fill(false));
  });
});

// A top figure's change from the previous period. Every expected value is hand-worked from the house rule:
// the ratio is (current - previous) / previous, the percent its absolute value x 100 rounded to the nearest whole
// percent with a half rounding up, and a previous figure of zero or unpriced has no ratio at all.
describe('usage change from the previous period', () => {
  test('a top figure change is its whole percent rise or fall on the previous figure, worded Up, Down or Same, and a previous figure of zero or unpriced has none', () => {
    const cases = [
      [5, 3, { kind: 'change', direction: 'up', phrase: 'Up 67%' }],
      [6600, 8800, { kind: 'change', direction: 'down', phrase: 'Down 25%' }],
      [0.038, 0.06, { kind: 'change', direction: 'down', phrase: 'Down 37%' }],
      // 5500 / 8800 falls exactly 37.5%: the half rounds up to 38.
      [5500, 8800, { kind: 'change', direction: 'down', phrase: 'Down 38%' }],
      // 0.1% rounds to 0, which reads "less than 1".
      [1001, 1000, { kind: 'change', direction: 'up', phrase: 'Up less than 1%' }],
      [8800, 8800, { kind: 'change', direction: 'same', phrase: 'Same' }],
      [0, 4, { kind: 'change', direction: 'down', phrase: 'Down 100%' }],
      [12, 0, { kind: 'none-before' }],
      [null, 0.06, { kind: 'unpriced-now' }],
      [0.038, null, { kind: 'unpriced-before' }],
      [null, null, { kind: 'unpriced-now' }],
    ];
    for (const [current, previous, expected] of cases) {
      const got = structuredClone(usageFigureChange(current, previous));
      const label = `${current} on ${previous}`;
      if (expected.kind === 'change') {
        assert.strictEqual(got.kind, 'change', label);
        assert.strictEqual(got.direction, expected.direction, label);
        assert.strictEqual(got.phrase, expected.phrase, label);
      } else {
        assert.deepStrictEqual(got, { kind: expected.kind }, label);
      }
    }
  });

  test('the change basis is the period of the same length before the range, unrecorded or partly recorded when the usage file starts after its first day, and none for All time', () => {
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const basisIn = (preset, startDay, dayCount, firstTimestamp) => {
      const [y, m, d] = startDay.split('-').map(Number);
      const basis = usageChangeBasis(preset, new Date(y, m - 1, d), dayCount, Date.parse(firstTimestamp));
      return basis.kind === 'all' ? { kind: 'all' } : {
        kind: basis.kind, from: ymd(basis.previous.from), to: ymd(basis.previous.to),
        ...(basis.kind === 'recorded' ? {} : { firstDay: ymd(basis.firstDay) }),
      };
    };
    assert.deepStrictEqual(basisIn('all', '2026-08-18', 28, '2026-08-01T10:00:00Z'), { kind: 'all' });
    assert.deepStrictEqual(basisIn('from', '2026-08-18', 28, '2026-08-01T10:00:00Z'), { kind: 'partial', from: '2026-07-21', to: '2026-08-17', firstDay: '2026-08-01' });
    // The period starts on the first day: all of it is on record.
    assert.deepStrictEqual(basisIn('30d', '2026-08-16', 30, '2026-07-17T23:00:00Z'), { kind: 'recorded', from: '2026-07-17', to: '2026-08-15' });
    assert.deepStrictEqual(basisIn('between', '2026-07-25', 52, '2026-08-01T10:00:00Z'), { kind: 'unrecorded', from: '2026-06-03', to: '2026-07-24', firstDay: '2026-08-01' });
    // The period ends on the first day: only that day is on record, so it is partial, not unrecorded.
    assert.deepStrictEqual(basisIn('7d', '2026-08-02', 7, '2026-08-01T10:00:00Z'), { kind: 'partial', from: '2026-07-26', to: '2026-08-01', firstDay: '2026-08-01' });
  });
});

// The page refuses a store exactly where Rust's parse_store (src-tauri/src/usage/store.rs) would, plus a
// timestamp that does not parse and a line over the 1 MiB cap. Each case is one edit to a valid file.
describe('usage file parsing', () => {
  const HEADER = '{"kind":"header","schema":1,"displayName":null}';
  const baseRow = () => JSON.parse(fixture('basic.jsonl').split('\n')[1]);
  const withRow = (row) => `${HEADER}\n${JSON.stringify(baseRow())}\n${JSON.stringify(row)}\n`;
  const without = (key) => { const r = { ...baseRow(), turnId: 'req_other' }; delete r[key]; return r; };

  test('valid fixtures parse with their header and every row', () => {
    const counts = [fixture('basic.jsonl'), fixture('empty.jsonl'), fixture('codex.jsonl'), fixture('codex-epochs.jsonl'), fixture('xss.jsonl'), fixture('output-unrecorded.jsonl')].map((t) => {
      const p = parseUsageJsonl(t);
      return structuredClone(p.corrupt ? p : { header: p.header, rows: p.rows.length });
    });
    assert.deepStrictEqual(counts, [
      { header: { schema: 1, displayName: 'Test Person' }, rows: 7 },
      { header: { schema: 1, displayName: null }, rows: 0 },
      { header: { schema: 1, displayName: null }, rows: 2 },
      { header: { schema: 1, displayName: null }, rows: 52 },
      { header: { schema: 1, displayName: '<img id=xss-name src=x onerror=window.__xss=1>"><img id=xss-name-attr src=x onerror=window.__xss=1>' }, rows: 2 },
      { header: { schema: 1, displayName: null }, rows: 5 },
    ]);
    // A file written before output counts were checked has neither key: both read as null, never as recorded.
    const flags = (() => { const p = parseUsageJsonl(fixture('output-unrecorded.jsonl')); return structuredClone(p.corrupt ? p : p.rows.map((r) => [r.turnId, r.outputRecorded, r.outputSource])); })();
    assert.deepStrictEqual(flags, [
      ['req_unrecorded', false, 'transcript'], ['req_recovered', true, 'telemetry'], ['req_recorded', true, 'transcript'],
      ['req_keyless', null, null], ['codex_keyless', null, null],
    ]);
    const xss = (() => { const p = parseUsageJsonl(fixture('xss.jsonl')); return structuredClone(p.corrupt ? p : p.rows[1]); })();
    assert.strictEqual(xss.model, '"><img id=xss-model-attr src=x onerror=window.__xss=1>');
    assert.strictEqual(xss.branch, '"><img id=xss-branch-attr src=x onerror=window.__xss=1>');
  });

  test('hostile input makes the whole file corrupt, never throws and never prices', () => {
    const long = { ...baseRow(), turnId: 'req_long', workingDirectory: '/'.padEnd(1024 * 1024, 'a') };
    const cases = [
      ['empty file', ''],
      ['the corrupt fixture (a cut line)', fixture('corrupt.jsonl')],
      ['a line that is not JSON', `${HEADER}\n${JSON.stringify(baseRow())}\nnot json\n`],
      ['a string count', withRow({ ...baseRow(), turnId: 'req_other', inputTokens: '12' })],
      ['a negative count', withRow({ ...baseRow(), turnId: 'req_other', outputTokens: -1 })],
      ['a fractional count', withRow({ ...baseRow(), turnId: 'req_other', cacheReadTokens: 1.5 })],
      ['a missing timestamp', withRow(without('timestamp'))],
      ['an unparseable timestamp', withRow({ ...baseRow(), turnId: 'req_other', timestamp: 'yesterday-ish' })],
      ['a missing required string', withRow(without('model'))],
      ['an unknown thread', withRow({ ...baseRow(), turnId: 'req_other', thread: 'side' })],
      ['a row that is not an object', `${HEADER}\n[1,2,3]\n`],
      ['a missing header', `${JSON.stringify(baseRow())}\n`],
      ['a header of the wrong kind', `{"kind":"turn","schema":1,"displayName":null}\n`],
      ['a duplicate (runtime, turnId)', withRow({ ...baseRow(), outputTokens: 1 })],
      ['an outputRecorded that is not a boolean', withRow({ ...baseRow(), turnId: 'req_other', outputRecorded: 'yes' })],
      ['an outputRecorded of 0', withRow({ ...baseRow(), turnId: 'req_other', outputRecorded: 0 })],
      ['an unknown outputSource', withRow({ ...baseRow(), turnId: 'req_other', outputSource: 'bogus' })],
      ['an outputSource that is not a string', withRow({ ...baseRow(), turnId: 'req_other', outputSource: true })],
      ['a line over 1 MiB', withRow(long)],
    ];
    const results = cases.map(([name, text]) => {
      try { return [name, structuredClone(parseUsageJsonl(text))]; } catch (e) { return [name, `threw ${e}`]; }
    });
    for (const [name, result] of results) assert.deepStrictEqual(result, { corrupt: true, reason: { kind: 'usage-file-corrupt' } }, name);
  });

  // The writer produces only four (outputRecorded, outputSource) pairs; any other pair contradicts itself.
  test('a contradictory outputRecorded and outputSource pair makes the file corrupt', () => {
    const flags = (runtime, outputRecorded, outputSource) =>
      withRow({ ...baseRow(), turnId: 'req_other', runtime, outputRecorded, outputSource });
    const read = (texts) => texts.map((t) => {
      const p = parseUsageJsonl(t);
      return structuredClone(p.corrupt ? p : p.rows.map((r) => [r.runtime, r.outputRecorded, r.outputSource]));
    });
    const refused = read([
      flags('claude-code', false, 'telemetry'),
      flags('claude-code', true, null),
      flags('claude-code', null, 'transcript'),
      flags('codex', false, 'transcript'),
      flags('codex', true, 'telemetry'),
    ]);
    for (const result of refused) assert.deepStrictEqual(result, { corrupt: true, reason: { kind: 'usage-file-corrupt' } });
    const admitted = read([
      flags('claude-code', null, null),
      flags('codex', true, 'transcript'),
      flags('claude-code', true, 'telemetry'),
      flags('claude-code', false, 'transcript'),
    ]);
    assert.deepStrictEqual(admitted.map((rows) => rows[1]), [
      ['claude-code', null, null],
      ['codex', true, 'transcript'],
      ['claude-code', true, 'telemetry'],
      ['claude-code', false, 'transcript'],
    ]);
  });

  test('a newer schema names its version', () => {
    const result = structuredClone(parseUsageJsonl(
      '{"kind":"header","schema":3,"displayName":null}\n{"kind":"turn","shape":"new"}\n'));
    assert.deepStrictEqual(result, { corrupt: true, reason: { kind: 'usage-file-schema', schema: 3 } });
  });

  test('a line at exactly 1 MiB is still read', () => {
    const row = { ...baseRow(), turnId: 'req_edge' };
    const bare = JSON.stringify({ ...row, workingDirectory: '' }).length;
    const edge = JSON.stringify({ ...row, workingDirectory: ''.padEnd(1024 * 1024 - bare, 'a') });
    assert.strictEqual(edge.length, 1024 * 1024);
    const result = (() => { const p = parseUsageJsonl(`${HEADER}\n${edge}\n`); return p.corrupt ? p : p.rows.length; })();
    assert.strictEqual(result, 1);
  });
});

test('weekly allowance decodes and rejects corrupt records', () => {
  const readings = [
    { kind: 'weeklyAllowance', runtime: 'codex', timestamp: '2026-09-11T10:00:00Z', usedPercent: 0, resetsAtSeconds: null },
    { kind: 'weeklyAllowance', runtime: 'codex', timestamp: '2026-09-11T10:00:00Z', usedPercent: 41.5, resetsAtSeconds: 1789473600 },
  ];
  const file = (schema, records) =>
    [JSON.stringify({ kind: 'header', schema, displayName: null }), ...records.map((record) => JSON.stringify(record))].join('\n') + '\n';
  const raw = (text) => structuredClone(parseUsageJsonl(text));
  const expected = { corrupt: false, header: { schema: 2, displayName: null }, rows: [], allowanceReadings: readings };
  assert.deepStrictEqual(raw(file(2, readings)), expected, 'valid schema 2 export');

  const legacy = { corrupt: false, header: { schema: 1, displayName: null }, rows: [] };
  assert.deepStrictEqual(raw(file(1, [])), legacy, 'schema 1 export');
  const future = { corrupt: true, reason: { kind: 'usage-file-schema', schema: 3 } };
  assert.deepStrictEqual(raw(file(3, readings)), future, 'newer schema export');

  const corrupt = { corrupt: true, reason: { kind: 'usage-file-corrupt' } };
  const invalidFields = [
    ['invalid date', { timestamp: '2026-02-30T10:00:00Z' }],
    ['non-string timestamp', { timestamp: 1789473600 }],
    ['negative percentage', { usedPercent: -1 }],
    ['non-numeric percentage', { usedPercent: '41.5' }],
    ['milliseconds as reset seconds', { resetsAtSeconds: 1789473600000 }],
    ['non-numeric reset', { resetsAtSeconds: '1789473600' }],
    ['unexpected runtime', { runtime: 'claude-code' }],
  ];
  const invalidRecords = [
    ...invalidFields.map(([name, fields]) => [name, [readings[0], { ...readings[1], ...fields }]]),
    ['exact duplicate', [...readings, readings[0]]],
    ['array in place of a record', [readings]],
  ];
  for (const [name, records] of invalidRecords) {
    assert.deepStrictEqual(raw(file(2, records)), corrupt, `${name} in export`);
  }
  assert.deepStrictEqual(raw(file(2, readings).replace('"usedPercent":41.5', '"usedPercent":1e309')), corrupt, 'non-finite percentage in export');
  assert.deepStrictEqual(raw(file(1, readings)), corrupt, 'schema 1 export with allowance');
});

test('start types are checked in the file text', () => {
  const text = fixture('columns.jsonl');
  const [header, firstTurn, , legacyTurn] = text.split('\n');
  const categoriesOf = (answer) => {
    const parsed = parseUsageJsonl(answer);
    assert.strictEqual(parsed.corrupt, false);
    return Array.from(parsed.rows, ({ turnId, startType }) => [turnId, startType]);
  };
  const expected = [
    ['req_c1', 'desktop-app'], ['req_c2', 'unattributed'], ['req_c3', 'unattributed'],
    ['codex_1', 'launcher'], ['req_c4', 'unattributed'], ['other_1', 'unattributed'],
  ];
  assert.deepStrictEqual(categoriesOf(text), expected, 'text categories');

  const row = JSON.parse(legacyTurn);
  const legacy = [['req_c3', 'unattributed']];
  assert.deepStrictEqual(categoriesOf([header, legacyTurn].join('\n')), legacy, 'legacy text');
  assert.deepStrictEqual(categoriesOf([header, JSON.stringify({ ...row, startType: null })].join('\n')), legacy, 'null in text');

  const corrupt = { corrupt: true, reason: { kind: 'usage-file-corrupt' } };
  const recordedTurn = JSON.parse(firstTurn);
  for (const invalid of ['__proto__', { value: 'desktop-app' }]) {
    const badText = [header, JSON.stringify({ ...recordedTurn, startType: invalid }), legacyTurn].join('\n');
    assert.deepStrictEqual(structuredClone(parseUsageJsonl(badText)), corrupt, 'invalid start type in text');
  }
});

// ── held row facts are never reused stale (wiring: tests/usage-breakdowns.spec.ts) ──
// Every Turn's dates and price are worked out once per rows array, price table and time zone. The oracle is
// fixtures/usage-view/midnight.jsonl: two opus-5 Turns at 2026-09-01T14:30Z and 15:30Z, 100 in and 10 out, no
// cache, so each is 100 x $5/M + 10 x $25/M = 0.0005 + 0.00025 = $0.00075 and the pair is $0.0015.
describe('held usage row facts', () => {
  const ALL_TIME = { preset: 'all', from: null };
  const rowsOf = (text) => {
    const parsed = parseUsageJsonl(text);
    if (parsed.corrupt) throw new Error(`fixture parsed as corrupt: ${parsed.reason}`);
    return parsed.rows;
  };
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const aggregate = (rows, facts, prices = USAGE_PRICES, range = ALL_TIME, today = new Date(2026, 8, 23)) =>
    aggregateUsage(rows, range, USAGE_FILTER_ALL, USAGE_FILTER_ALL, prices, today, USAGE_FILTER_ALL, facts);
  const cost = (a) => a.total.cost.toFixed(6);

  test('a daylight saving day keeps its local days, weeks, hours and cost through held facts', () => {
    // New York's clocks go back on 2026-11-01, so that local day has 25 hours. Turns at 00:30 EDT, 01:30 EST and
    // 23:30 EST on 11-01 and 00:30 EST on 11-02. Each is 100 in and 10 out, $0.00075 at opus-5's $5/M and $25/M;
    // the first also reads 100 cached at $0.50/M. Total 4 x $0.00075 + $0.00005 = $0.00305.
    try {
      process.env.TZ = 'America/New_York';
      const template = JSON.parse(fixture('midnight.jsonl').split('\n')[1]);
      const turns = [
        { turnId: 'req_dst_1', timestamp: '2026-11-01T04:30:00.000Z', cacheReadTokens: 100 },
        { turnId: 'req_dst_2', timestamp: '2026-11-01T06:30:00.000Z' },
        { turnId: 'req_dst_3', timestamp: '2026-11-02T04:30:00.000Z' },
        { turnId: 'req_dst_4', timestamp: '2026-11-02T05:30:00.000Z' },
      ].map((turn) => JSON.stringify({ ...template, ...turn }));
      const rows = rowsOf([fixture('midnight.jsonl').split('\n')[0], ...turns].join('\n'));
      const facts = usageRowFacts(rows, USAGE_PRICES);
      aggregate(rows, facts);
      const a = aggregate(rows, facts);
      assert.deepStrictEqual(Array.from(a.days, (d) => d.tally.turns), [3, 1]);
      assert.strictEqual(a.dayCount, 2);
      assert.deepStrictEqual(Array.from(a.byWeek.keys(), (k) => ymd(new Date(k))), ['2026-10-26', '2026-11-02']);
      assert.deepStrictEqual(Array.from(a.byMonth.keys(), (k) => ymd(new Date(k))), ['2026-11-01']);
      assert.deepStrictEqual([a.byWeekdayHour[0][0], a.byWeekdayHour[0][1], a.byWeekdayHour[0][23], a.byWeekdayHour[1][0]], [1, 1, 1, 1]);
      assert.strictEqual(cost(a), '0.003050');
      assert.strictEqual(a.tokensProcessed, 540);
      closeTo(a.cacheHitRatio, 0.2, 12);
      assert.strictEqual(a.averageCostPerDay.toFixed(6), '0.001525');
    } finally {
      process.env.TZ = 'UTC';
    }
  });

  test('one facts object gives the default path\'s figures whichever of the aggregate and the repository work runs first', () => {
    for (const name of ['basic.jsonl', 'compare.jsonl', 'codex.jsonl', 'runtimes.jsonl', 'output-unrecorded.jsonl', 'midnight.jsonl']) {
      const rows = rowsOf(fixture(name));
      const work = (bounds, repository, facts = usageRowFacts(rows, USAGE_PRICES)) =>
        usageAnalyzePullRequests(facts, bounds, { repository, branch: USAGE_FILTER_ALL, runtime: USAGE_FILTER_ALL, read: null }).scoped;
      const expected = aggregate(rows);
      const repositories = [...expected.byRepository.keys()];
      const expectedWork = repositories.map((repository) => work(expected, repository));
      const aggregateFirst = usageRowFacts(rows, USAGE_PRICES);
      const aggregated = aggregate(rows, aggregateFirst);
      const worked = repositories.map((repository) => work(expected, repository, aggregateFirst));
      const workFirst = usageRowFacts(rows, USAGE_PRICES);
      const workedFirst = repositories.map((repository) => work(expected, repository, workFirst));
      const aggregatedLast = aggregate(rows, workFirst);
      assert.deepStrictEqual([aggregated, worked], [expected, expectedWork], `${name}: aggregate first`);
      assert.deepStrictEqual([aggregatedLast, workedFirst], [expected, expectedWork], `${name}: repository work first`);
    }
  });

  test('a second pass over held facts reuses each Turn\'s calendar parts', () => {
    // Identity is the oracle: a rebuilt calendar part is a new object, whatever its figures.
    const rows = rowsOf(fixture('basic.jsonl'));
    const facts = usageRowFacts(rows, USAGE_PRICES);
    aggregate(rows, facts);
    const first = Array.from(facts.calendar);
    assert.strictEqual(first.length, rows.length);
    first.forEach((held, i) => assert.strictEqual(typeof held, 'object', `row ${i}`));
    aggregate(rows, facts);
    first.forEach((held, i) => assert.strictEqual(facts.calendar[i], held, `row ${i}`));
  });
});

test('comparison cost reconciles recorded prices at the safe token limit', () => {
  const [header, claudeLine, , codexLine] = fixture('compare.jsonl').split('\n');
  const claude = JSON.parse(claudeLine);
  const codex = JSON.parse(codexLine);
  const largeRepo = 'github.com/acme/large';
  const haikuRepo = 'github.com/acme/haiku';
  const turn = (template, index, day, fields) => ({
    ...template, turnId: `comparison-${index}`,
    sessionId: `00000041-0000-4000-8000-${String(index).padStart(12, '0')}`,
    timestamp: `2026-11-${day}T10:00:00.000Z`, inputTokens: 0, outputTokens: 0, ...fields,
  });
  const largeInput = { model: 'gpt-5', inputTokens: Number.MAX_SAFE_INTEGER, repository: largeRepo };
  const turns = [
    turn(codex, 1, '10', largeInput),
    turn(claude, 2, '10', {
      repository: haikuRepo, model: 'claude-haiku-5-5', cacheWrite5mTokens: 100_001, cacheWrite1hTokens: 1,
      outputTokens: 400, outputRecorded: false,
    }),
    turn(codex, 3, '11', largeInput),
    turn(codex, 4, '11', { repository: largeRepo, model: 'gpt-6-luna', cacheReadTokens: 1 }),
    turn(codex, 5, '11', {
      repository: null, repositoryRule: 'unattributed', model: 'codex-auto-review',
      inputTokens: 200_000, cacheReadTokens: 100_000, outputTokens: 10_000,
    }),
  ];
  const parsed = parseUsageJsonl([header, ...turns.map((row) => JSON.stringify(row))].join('\n'));
  assert.strictEqual(parsed.corrupt, false);
  const { rows } = parsed;
  const aggregate = (rows, day, prices, facts, captureComparisonCost) =>
    aggregateUsage(rows, { preset: 'between', from: day, to: day }, USAGE_FILTER_ALL, USAGE_FILTER_ALL,
      prices, day, USAGE_FILTER_ALL, facts, captureComparisonCost);
  const beforeDay = new Date(2026, 10, 10);
  const afterDay = new Date(2026, 10, 11);
  const facts = usageRowFacts(rows, USAGE_PRICES);
  const ordinaryBefore = aggregate(rows, beforeDay, USAGE_PRICES, facts);
  const before = aggregate(rows, beforeDay, USAGE_PRICES, facts, true);
  assert.strictEqual(before.comparisonCost.total, 11258999068488740375n);

  const after = aggregate(rows, afterDay, USAGE_PRICES, facts, true);
  assert.strictEqual(before.total.cost, ordinaryBefore.total.cost);
  assert.strictEqual(after.comparisonCost.total, 11258999068528238760n);
  assert.deepStrictEqual(structuredClone(before.comparisonCost.byRepository), new Map([
    [largeRepo, 11258999068426238750n],
    [haikuRepo, 62501625n],
  ]));
  assert.deepStrictEqual(structuredClone(after.comparisonCost.byRepository), new Map([
    [largeRepo, 11258999068426238760n],
    [null, 102000000n],
  ]));
  const sum = (byRepository) => [...byRepository.values()].reduce((total, amount) => total + amount, 0n);
  const signedChange = sum(after.comparisonCost.byRepository) - sum(before.comparisonCost.byRepository);
  assert.strictEqual(signedChange, 39498385n);
  assert.strictEqual(after.comparisonCost.total - before.comparisonCost.total, signedChange);

  const unsupportedRows = rows.filter((row) => row.model === 'gpt-6-luna');
  const unsupportedPrices = { ...USAGE_PRICES, codex: { ...USAGE_PRICES.codex,
    'gpt-6-luna': USAGE_PRICES.codex['gpt-6-luna'].map((epoch) => ({ ...epoch, cacheRead: 0.1251 })),
  } };
  const unsupportedFacts = usageRowFacts(unsupportedRows, unsupportedPrices);
  const ordinary = aggregate(unsupportedRows, afterDay, unsupportedPrices, unsupportedFacts);
  const unsupported = aggregate(unsupportedRows, afterDay, unsupportedPrices, unsupportedFacts, true);
  assert.strictEqual(unsupported.comparisonCost.total, null);
  assert.strictEqual(unsupported.total.unpriced.count, 0);
  closeTo(ordinary.total.cost, 0.0000001251, 15);
  assert.strictEqual(unsupported.total.cost, ordinary.total.cost);
});

// ── usage sessions (the Largest sessions list and a session's detail) ─────────
// Each figure is hand-worked from the per-Turn sums in the header above, in UTC. Tokens processed are the
// prompt plus the cache write and the output:
//   basic.jsonl S1 = T1 13,500 + T2 9,000 = 22,500, $0.035 + $0.019 = $0.054, first 2026-09-10T10:00Z
//   S2 = T3 4,000 + T4 31,000 = 35,000, $0.0245 + $0.017 = $0.0415 (T3's cache fields are unreported)
//   S3 = T5, 500 + 100 = 600 unpriced; S5 = T7, 100 + 300 + 50 = 450 unpriced; S4 = T6 falls before the 30 days.
describe('usage sessions', () => {
  const RANGE_30D = { preset: '30d', from: null };
  const TODAY = new Date(2026, 8, 14);
  const rowsOf = (text) => {
    const parsed = parseUsageJsonl(text);
    if (parsed.corrupt) throw new Error(`fixture parsed as corrupt: ${parsed.reason}`);
    return parsed.rows;
  };
  const ymd = (day) => new Date(day).toISOString().slice(0, 10);
  const processed = ({ tokens: t }) => t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.cacheWrite + t.output;
  const sessionId = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`;
  const at = (iso) => Date.parse(iso);
  // The model runs in the vm context, whose arrays are not this realm's, so deep equality reads a clone.
  const select = (rows, repo = USAGE_FILTER_ALL, branch = USAGE_FILTER_ALL, runtime = USAGE_FILTER_ALL) => {
    const facts = usageRowFacts(rows, USAGE_PRICES);
    return aggregateUsage(rows, RANGE_30D, repo, branch, USAGE_PRICES, TODAY, runtime, facts);
  };
  const rank = (rows, repo, branch, runtime) => {
    const usage = select(rows, repo, branch, runtime);
    return { usage, ranked: usageRankSessions(usage.sessionSelection) };
  };
  const detail = (rows, id, repo = USAGE_FILTER_ALL, branch = USAGE_FILTER_ALL, runtime = USAGE_FILTER_ALL) => {
    const usage = select(rows, repo, branch, runtime);
    return usageSessionDetail(usage.sessionSelection, id);
  };
  const figures = (tally) => ({ turns: tally.turns, cost: tally.cost, tokens: processed(tally), unreported: tally.unreportedCache });

  test('sessions rank costliest first and wholly unpriced sessions last, each with its tools, repositories and first Turn', () => {
    const rows = rowsOf(fixture('basic.jsonl'));
    const { usage, ranked } = rank(rows);
    assert.deepStrictEqual(structuredClone(ranked.map((s) => s.sessionId)), [sessionId(1), sessionId(2), sessionId(3), sessionId(5)]);
    assert.strictEqual(ranked.length, usage.total.sessions.size);
    ranked.forEach((s) => assert.strictEqual(s.tally, usage.sessionSelection.byId.get(s.sessionId).tally));
    const [s1, s2, s3, s5] = ranked.map((s) => ({ ...figures(s.tally), ...structuredClone({ runtimes: s.runtimes, repositories: s.repositories }), first: s.first }));
    const claude = new Set(['claude-code']);
    closeTo(s1.cost, 0.054, 6);
    closeTo(s2.cost, 0.0415, 6);
    assert.deepStrictEqual([s1.turns, s1.tokens, s1.runtimes, s1.repositories, s1.first], [2, 22500, claude, new Set(['github.com/acme/app']), at('2026-09-10T10:00:00Z')]);
    assert.deepStrictEqual([s2.turns, s2.tokens, s2.unreported, s2.runtimes, s2.repositories, s2.first], [2, 35000, 1, claude, new Set(['github.com/acme/app', null]), at('2026-09-12T09:00:00Z')]);
    assert.deepStrictEqual([s3.turns, s3.cost, s3.tokens, s3.repositories, s3.first], [1, 0, 600, new Set(['github.com/acme/api']), at('2026-09-13T08:00:00Z')]);
    assert.deepStrictEqual([s5.turns, s5.cost, s5.tokens, s5.repositories, s5.first], [1, 0, 450, new Set(['github.com/acme/app']), at('2026-09-14T10:00:00Z')]);
    assert.deepStrictEqual(structuredClone(ranked.map((s) => s.tally.unpriced.count)), [0, 0, 1, 1]);

    // A repository filter narrows the tools and repositories to the Turns that pass it, and the first Turn with them.
    const narrowed = rank(rows, 'github.com/acme/app').ranked.find((s) => s.sessionId === sessionId(2));
    assert.deepStrictEqual(structuredClone({ repositories: narrowed.repositories, first: narrowed.first }), { repositories: new Set(['github.com/acme/app']), first: at('2026-09-12T15:00:00Z') });
  });

  test('a cost tie breaks by tokens processed, then the first Turn, then the session id, and the filters narrow the sessions', () => {
    const template = JSON.parse(fixture('basic.jsonl').split('\n')[1]);
    const turn = (id, overrides) => JSON.stringify({
      ...template, turnId: `req_${id}`, sessionId: id, timestamp: '2026-09-10T10:00:00.000Z', model: 'claude-opus-5',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheWriteTokens: null,
      thinkingTokens: null, branch: 'main', repository: 'github.com/acme/app', ...overrides,
    });
    const rows = rowsOf([
      fixture('basic.jsonl').split('\n')[0],
      turn('B-session', { inputTokens: 1000 }),
      turn('A-session', { inputTokens: 1000 }),
      turn('__proto__', { cacheReadTokens: 10000 }),
      turn('A-later', { inputTokens: 1000, timestamp: '2026-09-10T11:00:00.000Z' }),
      turn('zero-priced', {}),
      turn('unpriced', { model: 'claude-future-9', inputTokens: 500, repository: 'github.com/acme/api' }),
    ].join('\n'));
    const ids = (ranked) => structuredClone(ranked.map((s) => s.sessionId));
    const everything = rank(rows);
    assert.deepStrictEqual(ids(everything.ranked), ['__proto__', 'A-session', 'B-session', 'A-later', 'zero-priced', 'unpriced']);
    assert.deepStrictEqual(structuredClone(everything.ranked.map((s) => s.tally.unpriced.count)), [0, 0, 0, 0, 0, 1]);
    assert.deepStrictEqual(ids(rank(rows, 'github.com/acme/app').ranked), ['__proto__', 'A-session', 'B-session', 'A-later', 'zero-priced']);
    assert.strictEqual(pageObject().turns, undefined);
  });

  test('one session splits its Turns by model, by local day with its first and last Turn, and by the work item each names', () => {
    // T4 joins S1, T2 names job/42 and T3 a Jira key, and T1's folder names job 9 over its branch's Jira key.
    const swap = (text, from, to) => {
      assert.strictEqual(text.split(from).length, 2, from);
      return text.replace(from, to);
    };
    let text = fixture('basic.jsonl');
    text = swap(text, `"sessionId":"${sessionId(2)}","timestamp":"2026-09-12T15:00:00.000Z"`, `"sessionId":"${sessionId(1)}","timestamp":"2026-09-12T15:00:00.000Z"`);
    text = swap(text, '"branch":"__proto__"', '"branch":"job/42"');
    text = swap(text, '"branch":"feature/x"', '"branch":"feature/PROJ-7-retry"');
    const lines = text.split('\n');
    const priced = lines.findIndex((line) => line.includes('req_opus5_priced'));
    lines[priced] = swap(lines[priced], '"workingDirectory":"/home/test/app","branch":"main"', '"workingDirectory":"/home/test/app/.claude/worktrees/job-9","branch":"PROJ-8-x"');
    const rows = rowsOf(lines.join('\n'));

    const s1 = detail(rows, sessionId(1));
    const entries = (map) => [...map].map(([key, tally]) => [key, tally.turns, tally.cost]);
    const byModel = Object.fromEntries(entries(s1.byModel).map(([model, turns, cost]) => [model, [turns, cost]]));
    assert.deepStrictEqual(Object.keys(byModel).sort(), ['claude-haiku-4-5-20251001', 'claude-opus-5', 'claude-sonnet-5']);
    closeTo(byModel['claude-opus-5'][1], 0.035, 6);
    closeTo(byModel['claude-sonnet-5'][1], 0.019, 6);
    closeTo(byModel['claude-haiku-4-5-20251001'][1], 0.017, 6);
    assert.deepStrictEqual([byModel['claude-opus-5'][0], byModel['claude-sonnet-5'][0], byModel['claude-haiku-4-5-20251001'][0]], [1, 1, 1]);

    assert.deepStrictEqual(structuredClone(s1.days.map((d) => [ymd(d.day), d.tally.turns, d.first, d.last])), [
      ['2026-09-10', 2, at('2026-09-10T10:00:00Z'), at('2026-09-10T12:00:00Z')],
      ['2026-09-12', 1, at('2026-09-12T15:00:00Z'), at('2026-09-12T15:00:00Z')],
    ]);
    closeTo(s1.days[0].tally.cost, 0.054, 6);
    closeTo(s1.days[1].tally.cost, 0.017, 6);

    const work = Object.fromEntries(entries(s1.byWorkItem).map(([key, turns, cost]) => [String(key), [turns, cost]]));
    assert.deepStrictEqual(Object.keys(work).sort(), ['github.com/acme/app#42', 'github.com/acme/app#9', 'null']);
    assert.deepStrictEqual([work['github.com/acme/app#9'][0], work['github.com/acme/app#42'][0], work['null'][0]], [1, 1, 1]);
    closeTo(work['github.com/acme/app#9'][1], 0.035, 6);
    closeTo(work['github.com/acme/app#42'][1], 0.019, 6);
    closeTo(work['null'][1], 0.017, 6);

    const s2 = detail(rows, sessionId(2));
    assert.deepStrictEqual(structuredClone([...s2.byWorkItem.keys()]), ['PROJ-7']);
    closeTo(s2.byWorkItem.get('PROJ-7').cost, 0.0245, 6);
    assert.deepStrictEqual([s2.byWorkItem.get('PROJ-7').turns, s2.byWorkItem.get('PROJ-7').unreportedCache], [1, 1]);
    // A filter that holds none of the session's Turns leaves nothing to split.
    const none = detail(rows, sessionId(1), 'github.com/acme/api');
    assert.strictEqual(none, null);
  });
});

// ── cost per merged pull request (wiring: tests/usage-pull-request-cost.spec.ts) ──
// fixtures/usage-view/pull-requests.jsonl, UTC. Each Turn is 1,000 input tokens of claude-opus-4-7 at $5 per
// million = $0.005, except `mixed` (future-model, unpriced, output not recorded):
//   #42 job/6 merged 09-11: before (09-01), during (09-10) and mixed = 3 Turns, $0.010, 1 unpriced, 1 output unrecorded
//   #43 closed merged 09-06: closed (09-05) = 1 Turn, $0.005; `after` (09-10) is after its merge and left out
//   #44 reused branch, #47 fork head, #48 no Turn: merged in the range with no matched usage
//   #45 open, #46 head repository unavailable: never merged. #49 merged 09-02, before a range from 09-06.
const MERGED_REPOSITORY = { id: 'R_APP', installationId: 101, nameWithOwner: 'acme/app', isPrivate: true, isArchived: false, hasIssues: false };
const mergedPr = (number, branch, extra = {}) => ({ id: `PR_${number}`, number, title: `Work ${number}`, state: 'OPEN', isDraft: false,
  createdAt: '2026-08-30T10:00:00Z', closedAt: null, mergedAt: null, headRefName: branch,
  headRepository: { id: MERGED_REPOSITORY.id, nameWithOwner: MERGED_REPOSITORY.nameWithOwner }, ...extra });
const mergedAt = (at) => ({ state: 'MERGED', closedAt: at, mergedAt: at });
const MERGED_READ = { repository: MERGED_REPOSITORY, defaultBranch: 'develop', readAt: '2026-09-14T10:00:00Z', pullRequests: [
  mergedPr(42, 'job/6', mergedAt('2026-09-11T10:00:00Z')), mergedPr(43, 'closed', mergedAt('2026-09-06T10:00:00Z')),
  mergedPr(44, 'reused', mergedAt('2026-09-12T10:00:00Z')), mergedPr(45, 'reused'), mergedPr(46, 'deleted', { headRepository: null }),
  mergedPr(47, 'fork', { ...mergedAt('2026-09-12T10:00:00Z'), headRepository: { id: 'R_FORK', nameWithOwner: 'fork/app' } }),
  mergedPr(48, 'no-local-turn', mergedAt('2026-09-12T10:00:00Z')), mergedPr(49, 'old', mergedAt('2026-09-02T10:00:00Z')),
] };
const mergedCosts = (bounds, branch = USAGE_FILTER_ALL, runtime = USAGE_FILTER_ALL) => {
  const rows = parseUsageJsonl(fixture('pull-requests.jsonl')).rows;
  const { merged, costs } = structuredClone(usageAnalyzePullRequests(usageRowFacts(rows, USAGE_PRICES), bounds, {
    repository: 'github.com/acme/app', branch, runtime, read: MERGED_READ,
  }).cohort);
  return { merged, costs: costs.map(({ pr, tally }) => [pr.number, tally.turns, tally.cost.toFixed(6), tally.unpriced.count, tally.outputUnrecorded]).sort((a, b) => a[0] - b[0]) };
};
const FROM_SEP_6 = usageRangeBounds('from', new Date(2026, 8, 6), new Date(2026, 8, 14));
const LAST_30_DAYS = usageRangeBounds('30d', null, new Date(2026, 8, 14));

test('merged pull request cost summary matches hand calculated figures and sample limits', () => {
  const base = JSON.parse(fixture('pull-requests.jsonl').split('\n')[1]);
  const counts = [480_000, 44_199, 1_472_000, 368_000, 758_000, 72_000];
  const turns = counts.map((outputTokens, i) => ({ ...base, timestamp: '2026-09-10T10:00:00Z',
    turnId: `summary-${i}`, branch: `summary-${i}`, inputTokens: 0, outputTokens }));
  const unknown = { ...turns[0], turnId: 'summary-unknown', branch: 'summary-unknown', model: 'future-model' };
  const requests = [...turns, unknown].map((row, i) => mergedPr(100 + i, row.branch, mergedAt('2026-09-12T10:00:00Z')));
  const calculate = (selected, prs) => {
    const text = [JSON.stringify({ kind: 'header', schema: 1, displayName: 'Summary' }), ...selected.map(row => JSON.stringify(row))].join('\n');
    const parsed = parseUsageJsonl(text);
    assert.strictEqual(parsed.corrupt, false);
    return usageAnalyzePullRequests(usageRowFacts(parsed.rows, USAGE_PRICES), FROM_SEP_6, {
      repository: 'github.com/acme/app', branch: USAGE_FILTER_ALL, runtime: USAGE_FILTER_ALL,
      read: { ...MERGED_READ, pullRequests: prs },
    }).cohort;
  };
  const result = calculate([...turns, unknown], requests);
  assert.ok(result.summary, 'six priced requests have a summary');
  assert.strictEqual(result.priced.length, 6);
  for (const [key, expected] of Object.entries({ total: 79.854975, median: 10.60, p85: 23.4125,
    mean: 13.3091625, topThreeShare: 67.75 / 79.854975 })) {
    assert.ok(Math.abs(result.summary[key] - expected) < 1e-10, key);
  }
  const five = calculate(turns.filter(row => row.outputTokens !== 1_472_000), requests);
  assert.strictEqual(five.priced.length, 5);
  assert.ok(Math.abs(five.summary.median - 9.20) < 1e-10);
  assert.ok(Math.abs(five.summary.p85 - 14.78) < 1e-10);
  assert.strictEqual(calculate(turns.slice(0, 4), requests).summary, null);
  assert.strictEqual(calculate([], requests).summary, null);
  const zeros = calculate(turns.slice(0, 5).map(row => ({ ...row, outputTokens: 0 })), requests);
  assert.strictEqual(zeros.priced.length, 5);
  assert.deepStrictEqual(structuredClone(zeros.summary), { total: 0, median: 0, p85: 0, mean: 0, topThreeShare: null });
});

test('repository token flows partition Turns by tool and outcome', () => {
  const ledger = fixture('pull-requests.jsonl');
  const codex = {
    ...JSON.parse(ledger.split('\n')[1]), runtime: 'codex', model: 'gpt-5.4',
    timestamp: '2026-09-10T10:00:00Z', inputTokens: 0,
  };
  const added = [
    { turnId: 'codex-match', branch: 'job/6', inputTokens: 3, cacheReadTokens: 5, outputTokens: 2, thinkingTokens: 1 },
    { turnId: 'codex-default', branch: 'develop' },
    { turnId: 'codex-after-close', branch: 'closed', inputTokens: 1 },
  ].map((turn) => JSON.stringify({ ...codex, ...turn }));
  const { corrupt, rows } = parseUsageJsonl([ledger.trimEnd(), ...added].join('\n'));
  assert.strictEqual(corrupt, false, 'the mixed ledger is admitted');

  const repository = 'github.com/acme/app';
  const facts = usageRowFacts(rows, USAGE_PRICES);
  const scoped = aggregateUsage(rows, { preset: '30d', from: null }, repository, USAGE_FILTER_ALL,
    USAGE_PRICES, new Date(2026, 8, 14), USAGE_FILTER_ALL, facts);
  const work = (read, includeFlows) => usageAnalyzePullRequests(facts, scoped, {
    repository, branch: USAGE_FILTER_ALL, runtime: USAGE_FILTER_ALL, read, includeFlows,
  }).scoped;
  const flows = work(MERGED_READ, true).flows ?? new Map();
  const observed = Object.fromEntries(Array.from(flows, ([tool, outcomes]) => [
    tool, Object.fromEntries(Array.from(outcomes, ([outcome, groups]) => [
      outcome, Object.fromEntries(Array.from(groups, ([key, tally]) => [
        key, [tally.turns, usageTokensProcessed(tally.tokens), tally.outputUnrecorded],
      ])),
    ])),
  ]));
  const branchReason = (branch, reason) => JSON.stringify([branch, reason]);
  const defaultReason = 'Main/default-branch work';
  // Each group shows Turns, recorded tokens and Turns missing output.
  assert.deepStrictEqual(observed, {
    'claude-code': {
      matched: { PR_42: [3, 3_000, 1], PR_43: [1, 1_000, 0] },
      'default-branch': {
        [branchReason('develop', defaultReason)]: [1, 1_000, 0],
        [branchReason('main', defaultReason)]: [1, 1_000, 0],
        [branchReason('master', defaultReason)]: [1, 1_000, 0],
      },
      'unlinked-branch': {
        [branchReason('fork', 'No matching PR')]: [1, 1_000, 0],
        [branchReason('job/7', 'No matching PR')]: [1, 1_000, 0],
        [branchReason('Job/6', 'No matching PR')]: [1, 1_000, 0],
      },
      'other-unlinked': {
        [branchReason('closed', 'Recorded after PR closed')]: [1, 1_000, 0],
        [branchReason('reused', 'Ambiguous reused branch')]: [1, 1_000, 0],
        [branchReason('deleted', 'Head repository unavailable')]: [1, 1_000, 0],
        [branchReason(null, 'Branch not recorded')]: [1, 1_000, 0],
      },
    },
    codex: {
      matched: { PR_42: [1, 10, 0] },
      'default-branch': { [branchReason('develop', defaultReason)]: [1, 0, 0] },
      'other-unlinked': { [branchReason('closed', 'Recorded after PR closed')]: [1, 1, 0] },
    },
  }, 'the admitted repository partitions recorded usage by tool, outcome and group');

  const groups = Object.values(observed).flatMap((outcomes) => Object.values(outcomes).flatMap(Object.values));
  const scopeTotal = [scoped.total.turns, scoped.tokensProcessed];
  assert.deepStrictEqual(scopeTotal, [17, 14_011]);
  assert.deepStrictEqual([
    groups.reduce((sum, [turns]) => sum + turns, 0),
    groups.reduce((sum, [, tokens]) => sum + tokens, 0),
  ], scopeTotal, 'flow tallies reconcile to the selected repository');
  assert.deepStrictEqual(structuredClone(work(null, true).flows), new Map(), 'unchecked work has no flows');
  assert.deepStrictEqual(structuredClone(work(MERGED_READ).flows), new Map(), 'the default call has no flows');
});

test('cost per merged pull request counts the pull requests merged on a day of the range and costs each one up to its merge, Turns from before the range included', () => {
  const costs = [[42, 3, '0.010000', 1, 1], [43, 1, '0.005000', 0, 0]];
  assert.deepStrictEqual(mergedCosts(FROM_SEP_6), { merged: 5, costs });
  // The 30 days reach 08-16, so #49 (merged 09-02) joins the cohort without usage to cost.
  assert.deepStrictEqual(mergedCosts(LAST_30_DAYS), { merged: 6, costs });
});

test('cost per merged pull request counts only the Turns the tool and branch filters pick, never fewer merged pull requests', () => {
  assert.deepStrictEqual(mergedCosts(FROM_SEP_6, USAGE_FILTER_ALL, 'codex'), { merged: 5, costs: [] });
  assert.deepStrictEqual(mergedCosts(FROM_SEP_6, 'closed'), { merged: 5, costs: [[43, 1, '0.005000', 0, 0]] });
});

// ── overview metrics ────────────────────────────────────────────
// Pure functions over the received pull request figures: a cohort's priced entries as usageReceivePullRequests decodes
// them, and the repository flows as Maps of runtime, outcome and {tally, groups, reasons?}.
const deliveryTally = (turns, output) => ({ turns, tokens: { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0, output } });
const HOUR = 3_600_000;
const DELIVERY_CREATED = Date.parse('2026-09-10T10:00:00Z');
// Priced entries numbered 1 upward, each merged `cycleMs[i]` after its creation at 2026-09-10T10:00:00Z.
const pricedMergedAfter = (cycleMs) => cycleMs.map((cycle, i) => ({
  pr: mergedPr(i + 1, `job/${i + 1}`, { ...mergedAt(new Date(DELIVERY_CREATED + cycle).toISOString().replace('.000Z', 'Z')), createdAt: '2026-09-10T10:00:00Z' }),
}));
// Six priced merged pull requests costing $1, $2, $4, $4, $6 and $7, cycling 0.01h (36 seconds), 10h, 5h, 8h, 2h and 5h.
const DELIVERY_CYCLES = [36_000, 10 * HOUR, 5 * HOUR, 8 * HOUR, 2 * HOUR, 5 * HOUR];
const near = (actual, expected) => closeTo(actual, expected, 9);

// The in-range flows of two tools, in the received shape (outcome -> {tally, groups by pull request id, reasons}), over
// the read of the Sankey cases: #42 MERGED, #45 OPEN and #50 CLOSED.
const flowOf = (turns, output, groups = {}, reasons) => ({
  tally: deliveryTally(turns, output), groups: new Map(Object.entries(groups).map(([id, [t, o]]) => [id, deliveryTally(t, o)])),
  ...(reasons ? { reasons } : {}),
});
const SANKEY_READ = { ...MERGED_READ, pullRequests: [...MERGED_READ.pullRequests,
  mergedPr(50, 'job/50', { state: 'CLOSED', closedAt: '2026-09-12T10:00:00Z' })] };
const SANKEY_FLOWS = new Map([
  ['claude-code', new Map([
    ['matched', flowOf(4, 4_000, { PR_42: [3, 3_000], PR_45: [1, 1_000] })],
    ['default-branch', flowOf(3, 3_000)],
    ['unlinked-branch', flowOf(3, 3_000)],
    ['other-unlinked', flowOf(4, 4_000, {}, [
      { reason: 'Ambiguous reused branch', turns: 1, tokens: 1_000 }, { reason: 'Branch not recorded', turns: 1, tokens: 1_000 },
      { reason: 'Head repository unavailable', turns: 1, tokens: 1_000 }, { reason: 'Recorded after PR closed', turns: 1, tokens: 1_000 }])],
  ])],
  ['codex', new Map([
    ['matched', flowOf(3, 15, { PR_42: [1, 10], PR_50: [2, 5] })],
    ['default-branch', flowOf(1, 0)],
    ['other-unlinked', flowOf(1, 1, {}, [{ reason: 'Recorded after PR closed', turns: 1, tokens: 1 }])],
  ])],
]);

test('the Sankey destinations partition each tool\'s tokens into merged, in flight, main, unlinked and other, counting a closed pull request as other', () => {
  const destinations = structuredClone(usageSankeyDestinations(SANKEY_FLOWS, SANKEY_READ));
  assert.deepStrictEqual(destinations, {
    // claude-code: #42 merged 3,000; #45 open 1,000 in flight; default-branch 3,000; unlinked-branch 3,000; other-unlinked 4 x 1,000.
    'claude-code': { merged: 3_000, inflight: 1_000, main: 3_000, unlinked: 3_000, other: 4_000, otherReasons: [
      { reason: 'Ambiguous reused branch', tokens: 1_000 }, { reason: 'Branch not recorded', tokens: 1_000 },
      { reason: 'Head repository unavailable', tokens: 1_000 }, { reason: 'Recorded after PR closed', tokens: 1_000 }] },
    // codex: #42 merged 10; the CLOSED #50 group's 5 tokens join other-unlinked's 1, so other = 1 + 5 = 6 and its reasons
    // are 'Recorded after PR closed' 1 then one 'Closed without merging' entry of 5; the empty default-branch flow holds 0.
    codex: { merged: 10, inflight: 0, main: 0, unlinked: 0, other: 6, otherReasons: [
      { reason: 'Recorded after PR closed', tokens: 1 }, { reason: 'Closed without merging', tokens: 5 }] },
  });
});

test('the merged token share is the merged destination\'s share of every recorded token in the scoped flows', () => {
  // Tokens in all flows: claude-code 4,000 + 3,000 + 3,000 + 4,000 = 14,000 and codex 15 + 0 + 1 = 16, so 14,016;
  // merged: #42 under claude-code 3,000 and under codex 10 = 3,010.
  near(usageMergedTokenShare(SANKEY_FLOWS, SANKEY_READ), 3_010 / 14_016);
  assert.strictEqual(usageMergedTokenShare(new Map(), SANKEY_READ), null, 'no recorded tokens has no share');
});

// A day of the range holding `turns` Turns (2 unless given), `unpriced` of them unpriced, and a priced cost of `cost`.
const peakDay = (date) => new Date(2026, 8, date);
const peakDayOf = (date, cost, unpriced, turns = 2) => ({ day: peakDay(date), tally: { turns, cost, unpriced: { count: unpriced } } });

test('the peak day is the costliest day, a tie going to the earliest, with that day\'s merged count', () => {
  const daysOf = (costs, unpriced) => costs.map((cost, i) => peakDayOf(9 + i, cost, unpriced[i]));
  const counts = [1, 0, 3, 2].map((count, i) => ({ day: peakDay(9 + i), count }));
  // Costs by day: 9 September $3, 10 September $5 with one of its two Turns unpriced, 11 September $5, 12 September $2.
  // The 10th and 11th tie at $5, so the earlier 10th wins; the most-merges rule would pick the 11th (3 merges). The 10th
  // holds an unpriced Turn, so its $5 is a lower bound. Its merged count is 0, read from the counts of that day.
  const peak = usagePeakDay(daysOf([3, 5, 5, 2], [0, 1, 0, 0]), counts);
  assert.strictEqual(peak.day.getTime(), peakDay(10).getTime());
  assert.deepStrictEqual([peak.cost, peak.lowerBound, peak.merged], [5, true, 0]);
  // A day whose Turns all have a price but whose tally has one Turn with its output unrecorded: 10 September $6 beats
  // 9 September $4 and 11 September $2, and its cost is a lower bound though no Turn is unpriced. Its merges are 0.
  const unrecorded = [peakDayOf(9, 4, 0), { ...peakDayOf(10, 6, 0), tally: { ...peakDayOf(10, 6, 0).tally, outputUnrecorded: 1 } }, peakDayOf(11, 2, 0)];
  const lower = usagePeakDay(unrecorded, counts);
  assert.strictEqual(lower.day.getTime(), peakDay(10).getTime());
  assert.deepStrictEqual([lower.cost, lower.lowerBound, lower.merged], [6, true, 0]);
  // No day in range has a priced Turn: there is no peak.
  assert.strictEqual(usagePeakDay(daysOf([0, 0, 0, 0], [2, 2, 2, 2]), counts), null);
});

test('daily merged counts place each merge on its local day inside the range', () => {
  const days = [9, 10, 11, 12].map(day => ({ day: new Date(2026, 8, day), tally: deliveryTally(0, 0) }));
  const prs = [
    mergedPr(1, 'a', mergedAt('2026-09-10T00:00:00Z')), mergedPr(2, 'b', mergedAt('2026-09-10T23:59:59Z')),
    mergedPr(3, 'c', mergedAt('2026-09-12T10:00:00Z')), mergedPr(4, 'before', mergedAt('2026-09-08T23:59:59Z')),
    mergedPr(5, 'after', mergedAt('2026-09-13T00:00:00Z')), mergedPr(6, 'open'),
  ];
  // The zone is UTC: 10 September holds #1 (its first second) and #2 (its last), 12 September holds #3; #4 and #5 fall
  // outside the range and the open #6 has no merge.
  const counts = Array.from(usageDailyMergedCounts({ ...MERGED_READ, pullRequests: prs }, days), ({ day, count }) => [day.getTime(), count]);
  assert.deepStrictEqual(counts, [[9, 0], [10, 2], [11, 0], [12, 1]].map(([day, count]) => [new Date(2026, 8, day).getTime(), count]));
});

test('turns per pull request is the mean of the cohort pull requests\' Turns, null with none', () => {
  // Turns 1 to 6: 21 / 6 = 3.5.
  assert.strictEqual(usageTurnsPerPr([1, 2, 3, 4, 5, 6].map(turns => ({ turns }))), 3.5);
  assert.strictEqual(usageTurnsPerPr([]), null);
});

test('turns per session percentiles expand the session Turn counts', () => {
  // [[1,1],[2,1],[5,1]] is sessions of 1, 2 and 5 Turns: P50 = 2; P85 at index 0.85 x 2 = 1.7, so 2 + (5 - 2) x 0.7 = 4.1.
  const three = usageSessionPercentiles([[1, 1], [2, 1], [5, 1]]);
  assert.strictEqual(three.p50, 2);
  closeTo(three.p85, 4.1, 9);
  // [[1,3],[4,1]] is 1, 1, 1 and 4: P50 at index 1.5 is (1 + 1) / 2 = 1; P85 at index 2.55 is 1 + (4 - 1) x 0.55 = 2.65.
  const counted = usageSessionPercentiles([[1, 3], [4, 1]]);
  assert.strictEqual(counted.p50, 1);
  closeTo(counted.p85, 2.65, 9);
});

test('the median merged pull request cycle is the middle of the priced pull requests\' merge-minus-creation hours', () => {
  // Six pull requests costing $1, $2, $4, $4, $6, $7 with cycles 36 s = 0.01 h, 10 h, 5 h, 8 h, 2 h and 5 h; sorted 0.01,
  // 2, 5, 5, 8, 10, so the median is the mean of the middle pair, (5 + 5) / 2 = 5.
  assert.strictEqual(usageMedianCycleHours(pricedMergedAfter(DELIVERY_CYCLES)), 5);
  // Without the $6 (2 h) and $7 (5 h) pull requests the cycles are 0.01, 10, 5, 8, sorted 0.01, 5, 8, 10: (5 + 8) / 2 = 6.5.
  assert.strictEqual(usageMedianCycleHours(pricedMergedAfter(DELIVERY_CYCLES.slice(0, 4))), 6.5);
  // One pull request merged one second after creation: 1 / 3,600 h.
  near(usageMedianCycleHours(pricedMergedAfter([1000])), 1 / 3600);
  assert.strictEqual(usageMedianCycleHours([]), null);
});

// A received cohort: each [number, createdAt, mergedAt, turns, priced record or null] is a costs entry, and a priced
// record {cost, lowerBound} also gives a priced entry for the same pull request, as usageReceivePullRequests decodes them.
const factsCohort = (entries) => {
  const costs = [], priced = [];
  for (const [number, createdAt, merged, turns, record] of entries) {
    const pr = mergedPr(number, `job/${number}`, { ...mergedAt(merged), createdAt });
    costs.push({ pr, tally: deliveryTally(turns, 0), tools: new Set(['claude-code']) });
    if (record) priced.push({ pr, ...record, tools: new Set(['claude-code']), primaryTool: 'claude-code' });
  }
  return { costs, priced };
};
const factFields = (fact) => [fact.pr.number, fact.priced, fact.cost, fact.lowerBound, fact.primaryTool, fact.costPerHour, fact.turnsPerHour];

// new behaviour
test('usagePrFacts states cycle time, cost per hour and turns per hour for each merged pull request', () => {
  const facts = usagePrFacts(factsCohort([
    [1, '2026-09-10T10:00:00Z', '2026-09-10T10:03:00Z', 8, { cost: 2, lowerBound: false }],
    [2, '2026-09-10T10:00:00Z', '2026-09-10T12:00:00Z', 2, { cost: 1, lowerBound: true }],
    [3, '2026-09-10T10:00:00Z', '2026-09-10T16:00:00Z', 3, null],
  ]));
  assert.strictEqual(facts.length, 3);
  // #1: 3 minutes is 0.05h, so $2 / 0.05h = $40 an hour and 8 Turns / 0.05h = 160 an hour.
  const [first, lower, unpriced] = facts;
  near(first.cycleHours, 0.05);
  near(first.costPerHour, 40);
  near(first.turnsPerHour, 160);
  assert.deepStrictEqual([first.pr.number, first.priced, first.cost, first.lowerBound, first.primaryTool], [1, true, 2, false, 'claude-code']);
  assert.strictEqual(first.tally.turns, 8);
  assert.ok(first.tools.has('claude-code'));
  // #2 is priced as a lower bound and keeps that mark: $1 over 2h is $0.50 an hour, 2 Turns over 2h is 1 an hour.
  assert.deepStrictEqual(factFields(lower), [2, true, 1, true, 'claude-code', 0.5, 1]);
  // #3 has only unpriced Turns: no cost, no cost rate and no primary tool, but 3 Turns over 6h is 0.5 an hour.
  assert.deepStrictEqual(factFields(unpriced), [3, false, null, false, null, null, 0.5]);
  assert.strictEqual(unpriced.cycleHours, 6);
});

// new behaviour
test('usagePrFacts leaves both rates null when a pull request has no elapsed time', () => {
  const facts = usagePrFacts(factsCohort([[1, '2026-09-10T10:00:00Z', '2026-09-10T10:00:00Z', 4, { cost: 3, lowerBound: false }]]));
  assert.strictEqual(facts.length, 1);
  const [fact] = facts;
  assert.strictEqual(fact.cycleHours, 0);
  assert.deepStrictEqual([fact.costPerHour, fact.turnsPerHour], [null, null]);
});

// new behaviour
test('usagePrQuickPicks picks highest cost, fastest and latest, breaking ties on the lower number', () => {
  // Higher numbers come first, so a pick that keeps the first of a tie names the wrong pull request: #5 and #2 both
  // cost $3, so the highest cost is #2; #4 and #3 both took 4h, so the fastest is #3; #5, #4 and #1 all merged at
  // 2026-09-12T10:00:00Z, so the latest is #1.
  const facts = usagePrFacts(factsCohort([
    [5, '2026-09-12T00:00:00Z', '2026-09-12T10:00:00Z', 1, { cost: 3, lowerBound: false }],
    [4, '2026-09-12T06:00:00Z', '2026-09-12T10:00:00Z', 1, { cost: 1, lowerBound: false }],
    [2, '2026-09-10T04:00:00Z', '2026-09-10T10:00:00Z', 1, { cost: 3, lowerBound: false }],
    [3, '2026-09-11T06:00:00Z', '2026-09-11T10:00:00Z', 1, { cost: 1, lowerBound: false }],
    [1, '2026-09-12T02:00:00Z', '2026-09-12T10:00:00Z', 1, { cost: 2, lowerBound: false }],
  ]));
  assert.deepStrictEqual(structuredClone(usagePrQuickPicks(facts)), { highestCost: 2, fastest: 3, latest: 1 });
  assert.deepStrictEqual(structuredClone(usagePrQuickPicks([])), { highestCost: null, fastest: null, latest: null });
});

test('no scoped flows have no Sankey destinations, and flows recording no tokens have no merged token share', () => {
  assert.deepStrictEqual(structuredClone(usageSankeyDestinations(new Map(), SANKEY_READ)), {});
  // Three Codex Turns, two matched to the merged #42 and one on the default branch, all with 0 recorded tokens: every
  // destination holds 0 tokens, and 0 merged over 0 recorded has no share.
  const tokenless = new Map([['codex', new Map([['matched', flowOf(2, 0, { PR_42: [2, 0] })], ['default-branch', flowOf(1, 0)]])]]);
  assert.deepStrictEqual(structuredClone(usageSankeyDestinations(tokenless, SANKEY_READ)),
    { codex: { merged: 0, inflight: 0, main: 0, unlinked: 0, other: 0, otherReasons: [] } });
  assert.strictEqual(usageMergedTokenShare(tokenless, SANKEY_READ), null);
});

test('an empty or wholly unpriced range has no peak day, and a lone priced day is the peak with its merged count', () => {
  assert.strictEqual(usagePeakDay([], []), null);
  // 9 and 10 September hold only unpriced Turns (2 of 2 and 1 of 1), so no day has a priced Turn: no peak.
  assert.strictEqual(usagePeakDay([peakDayOf(9, 0, 2), peakDayOf(10, 0, 1, 1)], [{ day: peakDay(9), count: 1 }]), null);
  // 11 September alone at $4 with every Turn priced, 2 merges that day.
  const peak = usagePeakDay([peakDayOf(11, 4, 0)], [{ day: peakDay(11), count: 2 }]);
  assert.strictEqual(peak.day.getTime(), peakDay(11).getTime());
  assert.deepStrictEqual([peak.cost, peak.lowerBound, peak.merged], [4, false, 2]);
  // The same day with no merged count recorded for it has 0 merges.
  assert.strictEqual(usagePeakDay([peakDayOf(11, 4, 0)], []).merged, 0);
  // 9 September is wholly unpriced; 12 September's two priced Turns cost exactly $0, which is still a priced day: it is
  // the peak at $0, exact, with its 1 merge.
  const free = usagePeakDay([peakDayOf(9, 0, 2), peakDayOf(12, 0, 0)], [{ day: peakDay(12), count: 1 }]);
  assert.strictEqual(free.day.getTime(), peakDay(12).getTime());
  assert.deepStrictEqual([free.cost, free.lowerBound, free.merged], [0, false, 1]);
});

test('daily merged counts over an empty range are empty, and a range with no merge inside it counts zero each day', () => {
  const prs = [mergedPr(1, 'before', mergedAt('2026-09-08T23:59:59Z')), mergedPr(2, 'open')];
  const read = { ...MERGED_READ, pullRequests: prs };
  assert.deepStrictEqual(Array.from(usageDailyMergedCounts(read, [])), []);
  // #1 merged on 8 September, outside 9 to 10 September; #2 is open.
  const days = [9, 10].map(date => ({ day: new Date(2026, 8, date) }));
  assert.deepStrictEqual(Array.from(usageDailyMergedCounts(read, days), ({ count }) => count), [0, 0]);
});

test('a lone pull request\'s Turns are its Turns per pull request, and a lone session\'s Turns are both its percentiles', () => {
  // One pull request with 7 Turns: 7 / 1 = 7. One session of 4 Turns: every percentile of [4] is 4.
  assert.strictEqual(usageTurnsPerPr([{ turns: 7 }]), 7);
  assert.deepStrictEqual(structuredClone(usageSessionPercentiles([[4, 1]])), { p50: 4, p85: 4 });
});

test('turns per session percentiles are null with no sessions, never a zero that reads as real', () => {
  // No sessions have no Turn count to rank, so there is no median or P85, as usageTurnsPerPr and usagePeakDay answer null.
  assert.strictEqual(usageSessionPercentiles([]), null);
});

// ── price conformance snapshot (fixtures/usage_price_conformance.json) ────────
// The frozen Turns the Rust price catalogue is held to. Each Turn carries the JavaScript engine's own price.
const PRICE_SNAPSHOT_TURN_LIMIT = 1000;
const PRICE_SNAPSHOT_TURN_KEYS = ['origin', 'runtime', 'model', 'localDate', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'cacheWriteTokens', 'js'];
const PRICE_SNAPSHOT_COUNT_KEYS = PRICE_SNAPSHOT_TURN_KEYS.slice(4, 10);
const priceSnapshotTurns = () => JSON.parse(readFileSync(resolve('fixtures', 'usage_price_conformance.json'), 'utf8'));

// The JavaScript price of one snapshot Turn at UTC noon of its local date (this file pins TZ=UTC).
const priceSnapshotTurn = (turn) => priceTurn({
  kind: 'turn', runtime: turn.runtime, model: turn.model, timestamp: `${turn.localDate}T12:00:00Z`,
  inputTokens: turn.inputTokens, cacheReadTokens: turn.cacheReadTokens, cacheWrite5mTokens: turn.cacheWrite5mTokens,
  cacheWrite1hTokens: turn.cacheWrite1hTokens, cacheWriteTokens: turn.cacheWriteTokens, thinkingTokens: null,
  ...(turn.outputTokens === null
    ? { outputTokens: 0, outputRecorded: false, outputSource: 'transcript' }
    : { outputTokens: turn.outputTokens, outputRecorded: null, outputSource: null }),
}, USAGE_PRICES);

test('every Turn in the price conformance snapshot holds only its tool, model, local date, token counts and JavaScript price, within the owner\'s limit', () => {
  const snapshot = priceSnapshotTurns();
  assert.deepStrictEqual(Object.keys(snapshot), ['turns']);
  const { turns } = snapshot;
  assert.ok(Array.isArray(turns) && turns.length > 0, 'turns is not a non-empty array');
  const problems = [];
  if (turns.length > PRICE_SNAPSHOT_TURN_LIMIT) problems.push(`${turns.length} Turns exceed the limit of ${PRICE_SNAPSHOT_TURN_LIMIT}`);
  turns.forEach((turn, index) => {
    const keys = Object.keys(turn);
    for (const key of keys) if (!PRICE_SNAPSHOT_TURN_KEYS.includes(key)) problems.push(`Turn ${index}: key ${key} is not allowed`);
    for (const key of PRICE_SNAPSHOT_TURN_KEYS) if (!keys.includes(key)) problems.push(`Turn ${index}: key ${key} is missing`);
    if (turn.origin !== 'synthetic') problems.push(`Turn ${index}: origin ${JSON.stringify(turn.origin)} is not "synthetic"`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(turn.localDate) || new Date(`${turn.localDate}T00:00:00Z`).toISOString().slice(0, 10) !== turn.localDate) {
      problems.push(`Turn ${index}: localDate ${JSON.stringify(turn.localDate)} is not a real YYYY-MM-DD date`);
    }
    for (const key of PRICE_SNAPSHOT_COUNT_KEYS) {
      const count = turn[key];
      if (count !== null && !(Number.isSafeInteger(count) && count >= 0)) problems.push(`Turn ${index}: ${key} ${JSON.stringify(count)} is not a safe nonnegative integer or null`);
    }
    if (turn.inputTokens === null) problems.push(`Turn ${index}: inputTokens is null`);
    if (turn.outputTokens === null && turn.runtime !== 'claude-code') problems.push(`Turn ${index}: outputTokens is null for runtime ${JSON.stringify(turn.runtime)}`);
  });
  assert.ok(problems.length === 0, problems.join('\n'));
});

test('the price conformance snapshot covers every pricing case the JavaScript engine distinguishes', () => {
  const { turns } = priceSnapshotTurns();
  const dayBefore = (date) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const claudePrompt = (turn) => turn.inputTokens + (turn.cacheReadTokens ?? 0) + (turn.cacheWrite5mTokens ?? 0) + (turn.cacheWrite1hTokens ?? 0);
  const codexPrompt = (turn) => turn.inputTokens + (turn.cacheReadTokens ?? 0);
  const epochOn = (epochs, date) => epochs.filter((epoch) => epoch.effectiveFrom <= date).at(-1);
  const priced = (result) => result.unpriced === undefined;
  const claude = USAGE_PRICES['claude-code'];
  const cases = [];
  const add = (name, matches) => cases.push({ name, matches });

  for (const reason of USAGE_UNPRICED_REASONS) add(`unpriced: ${reason}`, (turn, result) => result.unpriced === reason);

  const [, sonnetCut] = claude['claude-sonnet-5-5'];
  for (const [label, date] of [['on', sonnetCut.effectiveFrom], ['the day before', dayBefore(sonnetCut.effectiveFrom)]]) {
    add(`claude-sonnet-5-5 with cache reads ${label} its cache-read cut ${sonnetCut.effectiveFrom}`,
      (turn, result) => priced(result) && turn.runtime === 'claude-code' && turn.model === 'claude-sonnet-5-5' && turn.localDate === date && turn.cacheReadTokens > 0);
  }

  for (const [alias, mappings] of Object.entries(USAGE_CODEX_ALIASES)) {
    mappings.forEach((mapping, index) => {
      const dates = index === 0 ? [mapping.effectiveFrom] : [mapping.effectiveFrom, dayBefore(mapping.effectiveFrom)];
      for (const date of dates) {
        add(`${alias} priced on ${date} (mapping ${mapping.effectiveFrom} to ${mapping.model})`,
          (turn, result) => priced(result) && turn.runtime === 'codex' && turn.model === alias && turn.localDate === date);
      }
    });
  }

  const [, opusCut] = claude['claude-opus-4-6'];
  const claudeAbove = USAGE_CLAUDE_LONG_CONTEXT.above;
  for (const [label, test] of [['exactly at', (prompt) => prompt === claudeAbove], ['above', (prompt) => prompt > claudeAbove]]) {
    add(`claude-opus-4-6 before ${opusCut.effectiveFrom} ${label} ${claudeAbove} with unequal 5m and 1h writes`,
      (turn, result) => priced(result) && turn.model === 'claude-opus-4-6' && turn.localDate < opusCut.effectiveFrom && test(claudePrompt(turn))
        && turn.cacheWrite5mTokens !== null && turn.cacheWrite1hTokens !== null && turn.cacheWrite5mTokens !== turn.cacheWrite1hTokens);
  }

  const haikuAbove = claude['claude-haiku-5-5'][0].longContextAbove;
  for (const [label, test] of [['exactly at', (prompt) => prompt === haikuAbove], ['above', (prompt) => prompt > haikuAbove]]) {
    add(`claude-haiku-5-5 ${label} ${haikuAbove}`,
      (turn, result) => priced(result) && turn.model === 'claude-haiku-5-5' && test(claudePrompt(turn)));
  }

  const codexAbove = USAGE_OPENAI_LONG_CONTEXT.above;
  for (const [label, expected] of [['exactly at', false], ['above', true]]) {
    add(`a Codex long-context model ${label} ${codexAbove}`,
      (turn, result) => priced(result) && turn.runtime === 'codex' && Object.hasOwn(USAGE_PRICES.codex, turn.model)
        && epochOn(USAGE_PRICES.codex[turn.model], turn.localDate)?.longContext === true
        && result.longContext === expected && (expected ? codexPrompt(turn) > codexAbove : codexPrompt(turn) === codexAbove));
  }

  add('a dated model id priced by fallback', (turn, result) => priced(result) && turn.runtime !== 'antigravity' && /-\d{8}$/.test(turn.model)
    && Object.hasOwn(USAGE_PRICES[turn.runtime], turn.model.replace(/-\d{8}$/, '')) && !Object.hasOwn(USAGE_PRICES[turn.runtime], turn.model));
  add('a priced Antigravity Turn on the Claude route', (turn, result) => priced(result) && turn.runtime === 'antigravity' && USAGE_ANTIGRAVITY_MODELS[turn.model]?.startsWith('claude-'));
  add('a priced Antigravity Turn on the Gemini route', (turn, result) => priced(result) && turn.runtime === 'antigravity' && USAGE_ANTIGRAVITY_MODELS[turn.model]?.startsWith('gemini-'));
  add('a claude-code Turn with outputTokens null', (turn, result) => priced(result) && turn.runtime === 'claude-code' && turn.outputTokens === null && result.outputUnrecorded === true);
  const claudeEpoch = (turn) => epochOn(claude[Object.hasOwn(claude, turn.model) ? turn.model : turn.model.replace(/-\d{8}$/, '')] ?? [], turn.localDate);
  const claudeThreshold = (epoch) => epoch.longContextAbove ?? USAGE_CLAUDE_LONG_CONTEXT.above;
  const claudeLong = (turn) => turn.runtime === 'claude-code' && claudeEpoch(turn)?.longContext === true;
  add('a claude-code Turn on a long-context row with a missing cache count at or under its threshold, unpriced: long-context-unknown',
    (turn, result) => result.unpriced === 'long-context-unknown' && claudeLong(turn) && claudePrompt(turn) <= claudeThreshold(claudeEpoch(turn)));
  add('a claude-code Turn on a long-context row with both TTL write counts and a positive unclassified write, unpriced: cache-write-ttl-unknown',
    (turn, result) => result.unpriced === 'cache-write-ttl-unknown' && claudeLong(turn)
      && turn.cacheWrite5mTokens !== null && turn.cacheWrite1hTokens !== null && turn.cacheWriteTokens > 0);
  add('a priced claude-code Turn above its long-context threshold with unreportedCache',
    (turn, result) => priced(result) && result.unreportedCache === true && claudeLong(turn) && claudePrompt(turn) > claudeThreshold(claudeEpoch(turn)));
  add('a priced claude-code Turn with unreportedCache', (turn, result) => priced(result) && turn.runtime === 'claude-code' && result.unreportedCache === true);
  add('a priced Codex Turn with unreportedCache', (turn, result) => priced(result) && turn.runtime === 'codex' && result.unreportedCache === true);
  add('a priced Antigravity Turn on the Gemini route with unreportedCache',
    (turn, result) => priced(result) && turn.runtime === 'antigravity' && USAGE_ANTIGRAVITY_MODELS[turn.model]?.startsWith('gemini-') && result.unreportedCache === true);
  add(`a gpt-5 Turn with inputTokens ${Number.MAX_SAFE_INTEGER} and an exact cost past i64`,
    (turn, result) => priced(result) && turn.model === 'gpt-5' && turn.inputTokens === Number.MAX_SAFE_INTEGER && result.exact !== null && exactTotal(result.exact) > 2n ** 63n - 1n);
  add('a priced Codex Turn with nonzero cacheWriteTokens', (turn, result) => priced(result) && turn.runtime === 'codex' && turn.cacheWriteTokens > 0);
  for (const runtime of ['claude-code', 'codex', 'antigravity']) add(`runtime ${runtime}`, (turn) => turn.runtime === runtime);

  const results = turns.map(priceSnapshotTurn);
  const missing = cases.filter(({ matches }) => !turns.some((turn, index) => matches(turn, results[index]))).map(({ name }) => name);
  assert.ok(missing.length === 0, `${missing.length} pricing cases have no Turn:\n${missing.join('\n')}`);
});

// The fixture's `js` shape for a price: BigInt exact cost as decimal text, flags false where the engine omits them.
const priceSnapshotAnswer = (result) => {
  if (result.unpriced !== undefined) return { unpriced: result.unpriced };
  assert.ok(result.exact !== undefined, 'a priced result carries no exact amount');
  return {
    cost: result.cost,
    byClass: { ...result.byClass },
    exactCost: result.exact === null ? null : exactTotal(result.exact).toString(),
    unreportedCache: result.unreportedCache === true,
    outputUnrecorded: result.outputUnrecorded === true,
    chargesUnlogged: result.chargesUnlogged === true,
    ...(result.longContext === undefined ? {} : { longContext: result.longContext }),
  };
};

test('every Turn in the price conformance snapshot carries the JavaScript engine\'s price for it', () => {
  const { turns } = priceSnapshotTurns();
  const mismatches = [];
  turns.forEach((turn, index) => {
    const answer = priceSnapshotAnswer(priceSnapshotTurn(turn));
    if (!isDeepStrictEqual(answer, turn.js)) mismatches.push(`Turn ${index}: the engine now answers ${JSON.stringify(answer)}`);
  });
  assert.ok(mismatches.length === 0, `${mismatches.length} Turns carry a stale JavaScript price:\n${mismatches.join('\n')}`);
});

// fixtures/usage-view/midnight.jsonl: two Turns at 2026-09-01T14:30Z and 15:30Z.
// Asia/Tokyo is UTC+9: 23:30 on 1 Sept and 00:30 on 2 Sept.
describe('usage days in Asia/Tokyo', () => {
  test('a Turn after local midnight lands on the next day', () => {
    try {
      process.env.TZ = 'Asia/Tokyo';
      const a = aggregateIn(fixture('midnight.jsonl'), { preset: 'all' }, [2026, 9, 23]);
      assert.deepStrictEqual(a.days.map((d) => [d.day, d.turns]), [['2026-09-01', 1], ['2026-09-02', 1]]);
    } finally {
      process.env.TZ = 'UTC';
    }
  });
});
