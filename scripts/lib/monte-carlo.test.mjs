import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

const transitionSource = readFileSync(resolve('src/script/02c-transition-flow.js'), 'utf8');
const throughputPoolSource = readFileSync(resolve('src/script/05b-throughput-pool.js'), 'utf8');
const adapterSource = readFileSync(resolve('src/script/08-mc-forecast-group.js'), 'utf8');
const percentilesSource = readFileSync(resolve('src/script/02d-percentiles.js'), 'utf8');
const calculationSource = readFileSync(resolve('src/script/10-monte-carlo.js'), 'utf8');
const normalizedIssuesSource = readFileSync(resolve('src/script/02h-normalized-issues.js'), 'utf8');
const coachForecastSource = readFileSync(resolve('src/script/08b-coach-forecast.js'), 'utf8');

// All eight three-day paths on [0,2], in binary trial order.
const EIGHT_BINARY_PATHS = [
  0, 0, 0, 0, 0, .75, 0, .75, 0, 0, .75, .75,
  .75, 0, 0, .75, 0, .75, .75, .75, 0, .75, .75, .75,
];

function calculations() {
  const math = Object.create(Math);
  math.random = () => { throw new Error('ambient randomness is unavailable'); };
  return vm.runInNewContext(`${percentilesSource}\n${calculationSource}\n;({ calculateMonteCarloHowMany, calculateMonteCarloWhen })`, { Math: math });
}

function drawTape(values) {
  let draws = 0;
  return {
    random: () => {
      assert.ok(draws < values.length, 'random tape exhausted');
      return values[draws++];
    },
    get draws() { return draws; },
  };
}

test('Monte Carlo calculations accept explicit randomness without browser state', () => {
  const { calculateMonteCarloHowMany, calculateMonteCarloWhen } = calculations();
  const tape = drawTape(EIGHT_BINARY_PATHS);
  const counts = Object.freeze([0, 2]);
  const result = calculateMonteCarloHowMany(3, counts, 8, tape.random);
  assert.deepEqual(Array.from(result.samples), [0, 2, 2, 4, 2, 4, 4, 6]);
  assert.equal(tape.draws, 24);
  const whenTape = drawTape([.5]);
  const when = calculateMonteCarloWhen(2, Object.freeze([2]), 1, 4, Object.freeze({ lo: 1, hi: 1 }), whenTape.random);
  assert.deepEqual(Array.from(when.samples), [1]);
  assert.equal(whenTape.draws, 1);
});

test('How many confidence uses floored lower tails and whole daily steps', () => {
  const { calculateMonteCarloHowMany } = calculations();
  const tape = drawTape(EIGHT_BINARY_PATHS);
  const { p50, p70, p85, p95 } = calculateMonteCarloHowMany(3, [0, 2], 8, tape.random);
  // Sorted totals [0,2,2,2,4,4,4,6]: P50=3, P30=P15=2, P5=.7.
  assert.deepEqual([p50, p70, p85, p95], [3, 2, 2, 0]);
  assert.equal(tape.draws, 24);
  for (const [days, expected] of [[0, 2], [1.49, 2], [1.5, 4], [2.5, 6]]) {
    let draws = 0;
    const result = calculateMonteCarloHowMany(days, [2], 1, () => { draws++; return 0; });
    assert.deepEqual(Array.from(result.samples), [expected]);
    assert.equal(draws, expected / 2);
  }
  assert.equal(calculateMonteCarloHowMany(3, [], 8, () => assert.fail('empty pool drew randomness')), null);
});

test('When draws scope then split then throughput and preserves fractional samples', () => {
  const { calculateMonteCarloWhen } = calculations();
  const tape = drawTape([.9, .25, 0, .5, .9, 0, .75, .9]);
  const scope = Object.freeze({ lo: 2, hi: 4 });
  const split = Object.freeze({ lo: 1, hi: 2 });
  const counts = Object.freeze([0, 2, 4]);
  // Trial 1: scope4 * split1.25 = target5; [0,2,4] takes 2.75d.
  // Trial 2: scope2 * split1.75 rounds to target4; [4] takes 1d.
  const result = calculateMonteCarloWhen(scope, counts, 2, 4, split, tape.random);
  assert.deepEqual(Array.from(result.samples), [1, 2.75]);
  assert.deepEqual([result.p50, result.p70, result.p85, result.p95], [2, 3, 3, 3]);
  assert.equal(result.runawayFraction, 0);
  assert.equal(tape.draws, 8);
  assert.deepEqual(scope, { lo: 2, hi: 4 });
  assert.deepEqual(split, { lo: 1, hi: 2 });
  assert.deepEqual(counts, [0, 2, 4]);
});

test('When point ranges skip draws and targets scale in calendar days', () => {
  const { calculateMonteCarloWhen } = calculations();
  const seeded = (scope) => {
    let seed = 1234567;
    let draws = 0;
    const result = calculateMonteCarloWhen(scope, [0, 2, 4], 8, 1000, { lo: 1, hi: 1 }, () => {
      draws++;
      seed = (seed * 48271) % 2147483647;
      return (seed - 1) / 2147483646;
    });
    return { result, draws };
  };
  assert.deepEqual(seeded(20), seeded(Object.freeze({ lo: 20, hi: 20 })));
  for (const [scope, split, expectedDays, expectedDraws] of [
    [20, { lo: 1, hi: 1 }, 10, 40],
    [40, { lo: 1, hi: 1 }, 20, 80],
    [20, { lo: 2, hi: 2 }, 20, 80],
  ]) {
    let draws = 0;
    const result = calculateMonteCarloWhen(scope, [2], 4, 1000, Object.freeze(split), () => { draws++; return .5; });
    assert.deepEqual(Array.from(result.samples), Array(4).fill(expectedDays));
    assert.deepEqual([result.p50, result.p70, result.p85, result.p95], Array(4).fill(expectedDays));
    assert.equal(draws, expectedDraws);
  }
});

test('When retains final horizon completions and rounds bounds upward', () => {
  const { calculateMonteCarloWhen } = calculations();
  for (const [horizon, cases] of [
    [1000, [[1998, 999, 999], [1999, 999.5, 1000], [2000, 1000, 1000]]],
    [2, [[2, 1, 1], [3, 1.5, 2], [4, 2, 2]]],
  ]) {
    for (const [target, sample, bound] of cases) {
      let draws = 0;
      const result = calculateMonteCarloWhen(target, [2], 4, horizon, { lo: 1, hi: 1 }, () => { draws++; return 0; });
      assert.deepEqual(Array.from(result.samples), Array(4).fill(sample));
      assert.deepEqual([result.p50, result.p70, result.p85, result.p95], Array(4).fill(bound));
      assert.equal(result.runawayFraction, 0);
      assert.equal(draws, Math.ceil(sample) * 4);
    }
    let draws = 0;
    assert.equal(calculateMonteCarloWhen(horizon * 2 + 1, [2], 4, horizon, { lo: 1, hi: 1 }, () => { draws++; return 0; }), null);
    assert.equal(draws, horizon * 4);
  }
  const noDraw = () => assert.fail('empty pool drew randomness');
  assert.equal(calculateMonteCarloWhen(2, [], 4, 2, { lo: 1, hi: 1 }, noDraw), null);
  let zeroDraws = 0;
  assert.equal(calculateMonteCarloWhen(2, [0], 4, 2, { lo: 1, hi: 1 }, () => { zeroDraws++; return 0; }), null);
  assert.equal(zeroDraws, 8);
});

test('When censoring keeps the full denominator and allows exactly half to survive', () => {
  const { calculateMonteCarloWhen } = calculations();
  const tape = drawTape([.75, .75, .75, 0, 0]);
  const result = calculateMonteCarloWhen(2, [0, 2], 4, 2, { lo: 1, hi: 1 }, tape.random);
  assert.deepEqual(Array.from(result.samples), [1, 1, 1]);
  assert.deepEqual([result.p50, result.p70, result.p85, result.p95], [1, null, null, null]);
  assert.equal(result.runawayFraction, .25);
  assert.equal(tape.draws, 5);
  const halfTape = drawTape([.75, .75, 0, 0, 0, 0]);
  const half = calculateMonteCarloWhen(2, [0, 2], 4, 2, { lo: 1, hi: 1 }, halfTape.random);
  assert.deepEqual(Array.from(half.samples), [1, 1]);
  assert.deepEqual([half.p50, half.p70, half.p85, half.p95], [null, null, null, null]);
  assert.equal(half.runawayFraction, .5);
  assert.equal(halfTape.draws, 6);
  const oneTape = drawTape([.75, 0, 0, 0, 0, 0, 0]);
  assert.equal(calculateMonteCarloWhen(2, [0, 2], 4, 2, { lo: 1, hi: 1 }, oneTape.random), null);
  assert.equal(oneTape.draws, 7);
});

test('Browser adapters retain defaults explicit overrides and effective split state', () => {
  let splitRate = { lo: 1, hi: 1 };
  let splitReads = 0;
  const events = [];
  const state = {
    throughputPeriod: 'week',
    mcThroughputScale: 1,
    get mcSplitRate() { splitReads++; events.push('split'); return splitRate; },
    set mcSplitRate(value) { splitRate = value; },
  };
  let providerReads = 0;
  let draws = 0;
  let random = () => { if (draws === 0) events.push('random'); draws++; return .5; };
  const math = Object.create(Math);
  math.random = () => random();
  const api = vm.runInNewContext(`${percentilesSource}\n${adapterSource}\n${calculationSource}\ngetMCForecastCounts = forecastCounts;\n;({ monteCarloHowMany, monteCarloWhen })`, {
    state,
    Math: math,
    forecastCounts: () => { providerReads++; events.push('counts'); return [2]; },
  });
  const howMany = api.monteCarloHowMany(2);
  assert.equal(howMany.samples.length, 10000);
  assert.ok(howMany.samples.every(sample => sample === 4));
  assert.equal(draws, 20000);
  assert.equal(providerReads, 1);
  assert.equal(splitReads, 0);
  assert.deepEqual(events, ['counts', 'random']);
  events.length = 0;
  draws = 0;
  const when = api.monteCarloWhen(20);
  assert.equal(when.samples.length, 10000);
  assert.ok(when.samples.every(sample => sample === 10));
  assert.equal(draws, 100000);
  assert.equal(providerReads, 2);
  assert.equal(splitReads, 1);
  assert.deepEqual(events, ['counts', 'split', 'random']);

  const explicitHowMany = api.monteCarloHowMany(2, 3, [4]);
  const explicitWhen = api.monteCarloWhen(20, 3, [4]);
  assert.deepEqual(Array.from(explicitHowMany.samples), [8, 8, 8]);
  assert.deepEqual(Array.from(explicitWhen.samples), [5, 5, 5]);
  assert.equal(providerReads, 2);
  state.mcThroughputScale = 2;
  assert.deepEqual(Array.from(api.monteCarloHowMany(1, 2).samples), [4, 4]);
  assert.deepEqual(Array.from(api.monteCarloWhen(20, 2).samples), [5, 5]);
  assert.deepEqual(Array.from(api.monteCarloHowMany(1, 2, [2]).samples), [2, 2]);
  assert.deepEqual(Array.from(api.monteCarloWhen(20, 2, [2]).samples), [10, 10]);
  state.mcThroughputScale = 1;

  for (const [target, sample] of [[1998, 999], [1999, 999.5], [2000, 1000]]) {
    assert.deepEqual(Array.from(api.monteCarloWhen(target, 4, [2]).samples), Array(4).fill(sample));
  }
  assert.equal(api.monteCarloWhen(2001, 4, [2]), null);
  state.mcSplitRate = { lo: 2, hi: 2 };
  assert.deepEqual(Array.from(api.monteCarloWhen(20, 2, [2]).samples), [20, 20]);
  state.mcSplitRate = { lo: 1, hi: 2 };
  const tape = drawTape([.9, .25, 0, .5, .9, 0, .75, .9]);
  random = tape.random;
  const ranged = api.monteCarloWhen({ lo: 2, hi: 4 }, 2, [0, 2, 4]);
  assert.deepEqual(Array.from(ranged.samples), [1, 2.75]);
  assert.equal(tape.draws, 8);

  random = () => { draws++; return .5; };
  for (const corrupt of [undefined, null, '1-2', {}, { lo: '1', hi: 2 }, { lo: 1, hi: '2' }, { lo: 0, hi: 2 }, { lo: 3, hi: 2 }, { lo: NaN, hi: 2 }, { lo: 1, hi: NaN }]) {
    state.mcSplitRate = corrupt;
    draws = 0;
    const result = api.monteCarloWhen(20, 1, [2]);
    assert.deepEqual(Array.from(result.samples), [10]);
    assert.equal(draws, 10);
  }
});

test('When preserves scope rejection without consuming randomness', () => {
  const { calculateMonteCarloWhen } = calculations();
  const noDraw = () => assert.fail('invalid scope drew randomness');
  for (const scope of [null, undefined, 0, -1, NaN, { lo: 0, hi: 2 }, { lo: 3, hi: 2 }, { lo: NaN, hi: 3 }, { lo: 1, hi: NaN }]) {
    assert.equal(calculateMonteCarloWhen(scope, [2], 4, 1000, { lo: 1, hi: 1 }, noDraw), null);
  }
});


test('a modest runaway rate censors only the 95% bound', () => {
  const state = { mcThroughputScale: 1, mcSplitRate: { lo: 1, hi: 1 } };
  let seed = 1234567;
  const math = Object.create(Math);
  math.random = () => {
    seed = (seed * 48271) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const { monteCarloWhen } = vm.runInNewContext(`${percentilesSource}\n${adapterSource}\n${calculationSource}\n;({ monteCarloWhen })`, { state, Math: math });
  const mild = monteCarloWhen(18, 10000, Array(39).fill(0).concat([1]));
  assert.notEqual(mild, null);
  assert.ok(mild.runawayFraction > 0);
  assert.ok(mild.runawayFraction < 0.5);
  assert.equal(mild.p95, null);
  assert.ok(Number.isFinite(mild.p50));
  assert.ok(Number.isFinite(mild.p70));
  assert.ok(Number.isFinite(mild.p85));
  assert.ok(mild.p70 >= mild.p50);
  assert.ok(mild.p85 >= mild.p70);
  assert.ok(mild.p85 > mild.p50);
  assert.ok(mild.samples.length < 10000);
});


function calendarDeadlines(fixedTime) {
  const fixedMs = Date.parse(fixedTime);
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedMs])); }
    static now() { return fixedMs; }
  }
  return vm.runInNewContext(`${transitionSource}\n${percentilesSource}\n${throughputPoolSource}\n${adapterSource}\n;({ inclusiveDaysUntil })`, { Date: FixedDate });
}

test('inclusive calendar deadlines count yesterday, today and two days ahead exactly', () => {
  const { inclusiveDaysUntil } = calendarDeadlines('2025-02-10T12:00:00+00:00');
  assert.deepEqual([
    inclusiveDaysUntil('2025-02-09'),
    inclusiveDaysUntil('2025-02-10'),
    inclusiveDaysUntil('2025-02-12'),
  ], [0, 1, 3]);
});


test('inclusive calendar deadlines span the London spring clock change', () => {
  const { inclusiveDaysUntil } = calendarDeadlines('2025-03-29T12:00:00+00:00');
  assert.equal(inclusiveDaysUntil('2025-03-31'), 3);
});


test('inclusive calendar deadlines span the London autumn clock change', () => {
  const { inclusiveDaysUntil } = calendarDeadlines('2025-10-25T12:00:00+01:00');
  assert.equal(inclusiveDaysUntil('2025-10-27'), 3);
});

// The forecast card and the Coach forecast tool over one global selection, in a fresh sandbox
// so the coverage memo starts empty. getCompleted is identity: every fixture row is delivered.
// The returned reader evaluates a name inside the sandbox.
function forecastSandbox(fields) {
  const state = { breakdownBy: 'none', mcForecastGroup: '__all', mcSamplingWindow: null, dateRange: { from: null, to: null }, ...fields };
  const context = vm.createContext({
    state,
    getCompleted: (rows = state.filtered) => rows,
    getDateWindowAnchor: row => row.resolved,
    getBreakdownGroups: rows => [{ key: 'Bug', rows: rows.filter(r => r.type === 'Bug') }],
    plural: (n, word) => `${n} ${word}`,
  });
  vm.runInContext(`${transitionSource}\n${normalizedIssuesSource}\n${percentilesSource}\n${throughputPoolSource}\n${adapterSource}\n${coachForecastSource}\n${calculationSource}`, context);
  return name => vm.runInContext(name, context);
}

const dailySampleFor = fields => Array.from(forecastSandbox(fields)('getMCForecastCounts')());

test('a date window with no brush opens the forecast daily sample on its first whole day but never before the first delivery in the selection, for a breakdown group too, while a brush or a damaged start keeps the old start', () => {
  const at = (day, hour) => new Date(2025, 0, day, hour);
  const parent = { resolved: new Date(2024, 11, 20, 12) };
  const a = { type: 'Story', resolved: at(2, 12) };
  const b = { type: 'Bug', resolved: at(10, 12) };
  const c = { type: 'Bug', resolved: at(12, 12), updated: at(13, 0) };
  const data = { rows: [parent, a, b, c], filteredNoDate: [a, b, c] };
  assert.deepEqual({
    quietOpening: dailySampleFor({ ...data, filtered: [b, c], dateRange: { from: at(6, 0), to: null } }),
    startInsideDay: dailySampleFor({ ...data, filtered: [b, c], dateRange: { from: at(6, 15), to: null } }),
    windowBeforeData: dailySampleFor({ ...data, filtered: [a, b, c], dateRange: { from: at(1, 0), to: null } }),
    groupWindowBeforeData: dailySampleFor({ ...data, filtered: [a, b, c], dateRange: { from: at(1, 0), to: null }, breakdownBy: 'type', mcForecastGroup: 'Bug' }),
    brushSet: dailySampleFor({ ...data, filtered: [b, c], dateRange: { from: at(6, 0), to: null }, mcSamplingWindow: { from: at(8, 0), to: new Date(2025, 0, 12, 23, 59, 59, 999), preset: null } }),
    damagedStart: dailySampleFor({ ...data, filtered: [b, c], dateRange: { from: new Date('not a date'), to: null } }),
  }, {
    quietOpening: [0, 0, 0, 0, 1, 0, 1],
    startInsideDay: [0, 0, 0, 1, 0, 1],
    windowBeforeData: [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1],
    groupWindowBeforeData: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1],
    brushSet: [0, 0, 1, 0, 1],
    damagedStart: [1, 0, 1],
  });
  // The start itself is null, not a window holding an Invalid Date, for a damaged start
  // and for a selection with no delivery.
  const floorFor = fields => forecastSandbox(fields)('mcDateWindowSampleStart')();
  assert.deepEqual({
    damagedStart: floorFor({ ...data, filtered: [b, c], dateRange: { from: new Date('not a date'), to: null } }),
    noDelivery: floorFor({ rows: [c], filteredNoDate: [], filtered: [], dateRange: { from: at(6, 0), to: null } }),
  }, { damagedStart: null, noDelivery: null });
});

test('with a date window and no named dates the Coach forecast tool samples the same history days as the forecast card', () => {
  const december = { resolved: new Date(2024, 11, 20, 12) };
  const ten = Array.from({ length: 10 }, () => ({ resolved: new Date(2025, 0, 20, 12), updated: new Date(2025, 1, 1) }));
  const read = forecastSandbox({ rows: [december, ...ten], filteredNoDate: [december, ...ten], filtered: ten, dateRange: { from: new Date(2025, 0, 1), to: null } });
  const { sample, unavailable } = read('aiForecast')({ kind: 'howMany', horizonDays: 1, items: 0, filter: { assignee: '', type: '', label: '', project: '', from: '', to: '' } });
  assert.deepEqual(
    { cardDays: read('getMCForecastCounts')().length, coach: { days: sample.historyDays, gate: sample.dashboardForecastGate, unavailable } },
    { cardDays: 31, coach: { days: 31, gate: 'ok', unavailable: undefined } },
  );
});

test('forecast sample-size gate disables below 14 days or 6 items, warns below 28 days or 10 items, and the worse gate wins with a tie naming periods', () => {
  const { getMCSampleSizeBounds, mcSampleSizeStateFor } = vm.runInNewContext(`${percentilesSource}\n${adapterSource}\n${calculationSource}\n;({ getMCSampleSizeBounds, mcSampleSizeStateFor })`, { state: {} });
  const bounds = getMCSampleSizeBounds();
  assert.deepEqual(structuredClone(bounds), { warn: 28, disable: 14, rowsWarn: 10, rowsDisable: 6 });
  const gate = (days, items) => {
    const result = mcSampleSizeStateFor(Array(days).fill(1), Array(items).fill({}), bounds);
    return [result.state, result.gate];
  };
  assert.deepEqual(
    [[13, 10], [14, 10], [27, 10], [28, 10], [28, 5], [28, 6], [28, 9], [20, 8], [14, 5], [0, 10]].map(([days, items]) => gate(days, items)),
    [
      ['disable', 'periods'], ['warn', 'periods'], ['warn', 'periods'], ['ok', null], ['disable', 'rows'],
      ['warn', 'rows'], ['warn', 'rows'], ['warn', 'periods'], ['disable', 'rows'], ['none', null],
    ],
  );
});

// ── Engine tests alongside the forecast specs ──────────────────────
// From tests/monte-carlo-how-many.spec.ts, tests/mc-split-rate.spec.ts, tests/mc-whatif-pace.spec.ts and
// tests/mc-ranged-scope.spec.ts; each spec keeps its own browser tests of the forecast card.
// Each browser test opened a fresh page, so each test below takes a fresh sandbox: the adapter over the
// page's default scenario state, with Math.random and getMCForecastCounts open to the stubs the browser
// test installed.
function forecastPage() {
  const page = vm.createContext({ state: { mcThroughputScale: 1, mcSplitRate: { lo: 1, hi: 1 } }, Math: Object.create(Math) });
  vm.runInContext(`${percentilesSource}\n${adapterSource}\n${calculationSource}`, page);
  return page;
}

// The browser tests' Park-Miller seed, so every draw sequence is the browser one.
function seedMathRandom(page) {
  let s = 1234567;
  page.Math.random = () => { s = (s * 48271) % 2147483647; return (s - 1) / 2147483646; };
}

// Drive monteCarloHowMany deterministically: stub the global counts source and seed Math.random, so
// the sampled totals — and hence the percentiles — are reproducible rather than RNG-dependent.
function runHowMany(counts, days) {
  const page = forecastPage();
  seedMathRandom(page);
  page.getMCForecastCounts = () => counts;
  const r = page.monteCarloHowMany(days);
  return r === null ? null : { p50: r.p50, p70: r.p70, p85: r.p85, p95: r.p95, n: r.samples.length };
}

// monteCarloHowMany returns percentiles(totals, [50, 30, 15, 5]): higher confidence guarantees FEWER
// items, and the pool is daily, so `days` is the draw count.
describe('Monte Carlo "how many" — confidence inversion (higher confidence => fewer guaranteed items)', () => {
  test('zero-variance counts collapse all four confidence levels onto the hand-computable total', () => {
    // Every daily count is 4 and we forecast 3 days, so EVERY simulated total is
    // exactly 4*3 = 12 — a point mass. Independently of which percentile ranks are
    // requested, all four must equal 12 (floor of an exact 12 is 12).
    const r = runHowMany([4, 4, 4, 4], 3);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.p50, 12);
    assert.strictEqual(r.p70, 12);
    assert.strictEqual(r.p85, 12);
    assert.strictEqual(r.p95, 12);
  });

  test('the horizon is day-exact: N days means exactly N draws', () => {
    // Constant 2/day over a 10-day horizon must give exactly 20 — not a week-rounded
    // 14 (round(10/7)=1 week) or 28 (2 weeks). Pins the deleted whole-week rounding.
    const r = runHowMany([2], 10);
    assert.notStrictEqual(r, null);
    assert.strictEqual(r.p50, 20);
    assert.strictEqual(r.p70, 20);
    assert.strictEqual(r.p85, 20);
    assert.strictEqual(r.p95, 20);
  });
});

// Split-rate inflates each When simulation's drawn backlog by a factor from state.mcSplitRate; the
// default {lo:1,hi:1} consumes ZERO extra Math.random() calls, so every seeded forecast stays
// byte-for-byte unchanged. WHEN only: how-many keeps fixed scope.
describe('Monte Carlo split-rate multiplier', () => {
  test('engine: the default {1,1} (and an absent field) is the no-op — zero extra draws', () => {
    const page = forecastPage();
    const state = page.state;
    const seeded = (fn) => { seedMathRandom(page); return fn(); };
    page.getMCForecastCounts = () => [2];   // constant 2/day
    state.mcThroughputScale = 1;

    state.mcSplitRate = { lo: 1, hi: 1 };
    const def = seeded(() => page.monteCarloWhen(60));           // 60 items ÷ 2/day = 30 days
    delete state.mcSplitRate;                                    // helper must fall back to identity
    const unset = seeded(() => page.monteCarloWhen(60));
    state.mcSplitRate = { lo: 1, hi: 1 };
    const r = {
      match: def.p50 === unset.p50 && def.p85 === unset.p85 && def.p95 === unset.p95,
      p50: def.p50,
    };
    // Identity default === absent state (the helper's fallback), and the deterministic
    // point-scope answer is unchanged from before the feature (60 / 2 = 30).
    assert.strictEqual(r.match, true);
    assert.strictEqual(r.p50, 30);
  });

  test('engine: a split range inflates the backlog and opens the spread', () => {
    const page = forecastPage();
    const state = page.state;
    const seeded = (fn) => { seedMathRandom(page); return fn(); };
    page.getMCForecastCounts = () => [2];
    state.mcThroughputScale = 1;

    state.mcSplitRate = { lo: 1, hi: 1 };
    const noSplit = seeded(() => page.monteCarloWhen(100));      // 100 / 2 = 50 days, zero spread
    state.mcSplitRate = { lo: 1, hi: 3 };
    const split = seeded(() => page.monteCarloWhen(100));        // backlog 100..300 → 50..150 days
    state.mcSplitRate = { lo: 1, hi: 1 };
    const r = {
      noSplitSpread: noSplit.p95 - noSplit.p50,
      noSplitP50: noSplit.p50,
      splitSpread: split.p95 - split.p50,
      splitVsNoSplitP95: split.p95 > noSplit.p95,
    };
    assert.strictEqual(r.noSplitSpread, 0);          // fixed scope + no split = point mass
    assert.strictEqual(r.noSplitP50, 50);
    assert.ok(r.splitSpread > 0, `${r.splitSpread} should be > 0`); // split uncertainty widens the forecast
    assert.strictEqual(r.splitVsNoSplitP95, true);   // and pushes the slow tail out
  });

  test('engine: split multiplies the TARGET, orthogonal to pace scaling the POOL (validate-math)', () => {
    const page = forecastPage();
    const state = page.state;
    const seeded = (fn) => { seedMathRandom(page); return fn(); };
    page.getMCForecastCounts = () => [2];

    // All point values + a single-value pool ⇒ fully deterministic, hand-computable.
    state.mcSplitRate = { lo: 1, hi: 1 }; state.mcThroughputScale = 1;
    const base = seeded(() => page.monteCarloWhen(100));          // 100 / 2 = 50 days
    state.mcSplitRate = { lo: 2, hi: 2 }; state.mcThroughputScale = 1;
    const split2 = seeded(() => page.monteCarloWhen(100));        // 200 / 2 = 100 days (2× target)
    state.mcSplitRate = { lo: 2, hi: 2 }; state.mcThroughputScale = 2;
    const split2pace2 = seeded(() => page.monteCarloWhen(100));   // 200 / 4 = 50 days (cancels)
    state.mcSplitRate = { lo: 1, hi: 1 }; state.mcThroughputScale = 1;
    const r = { base: base.p50, split2: split2.p50, split2pace2: split2pace2.p50 };
    assert.strictEqual(r.base, 50);
    assert.strictEqual(r.split2, 100);          // a deterministic 2× split doubles the days…
    assert.strictEqual(r.split2pace2, 50);      // …and a 2× pace cancels it back to baseline
  });

  test('engine: how-many is never affected by split rate', () => {
    const page = forecastPage();
    const state = page.state;
    page.getMCForecastCounts = () => [4, 4, 4, 4];
    state.mcThroughputScale = 1;
    state.mcSplitRate = { lo: 1, hi: 1 };
    const baseline = page.monteCarloHowMany(3).p50;     // 3 days × 4/day = 12, point mass
    state.mcSplitRate = { lo: 1, hi: 3 };               // arm split — how-many must ignore it
    const withSplit = page.monteCarloHowMany(3).p50;
    state.mcSplitRate = { lo: 1, hi: 1 };
    const r = { baseline, withSplit };
    assert.strictEqual(r.baseline, 12);
    assert.strictEqual(r.withSplit, 12);
  });
});

// The what-if pace multiplier: state.mcThroughputScale scales the SAMPLED daily counts via getMCSimCounts.
describe('Monte Carlo what-if pace multiplier', () => {
  test('engine: scale 2 doubles the how-many forecast and pulls the when forecast in', () => {
    const page = forecastPage();
    const state = page.state;
    seedMathRandom(page);
    page.getMCForecastCounts = () => [4, 4, 4, 4];

    state.mcThroughputScale = 1;
    const hmBase = page.monteCarloHowMany(3);          // 3 days × 4/day = 12, point mass
    const whenBase = page.monteCarloWhen(20);          // 20 items ÷ 4/day = 5 days exactly

    state.mcThroughputScale = 2;
    const hmScaled = page.monteCarloHowMany(3);        // 3 days × 8/day = 24
    const whenScaled = page.monteCarloWhen(20);        // 20 ÷ 8 = 2.5 → ceil 3 days

    state.mcThroughputScale = 1;
    const r = {
      hmBase: hmBase.p50, hmScaled: hmScaled.p50,
      whenBase: whenBase.p50, whenScaled: whenScaled.p50,
    };
    assert.strictEqual(r.hmBase, 12);
    assert.strictEqual(r.hmScaled, 24);
    assert.strictEqual(r.whenBase, 5);
    assert.strictEqual(r.whenScaled, 3);
  });
});

// Ranged scope on the when-card: monteCarloWhen accepts { lo, hi } and draws each simulation's backlog
// size uniformly from the range; an unparseable input is rejected, never silently defaulted.
describe('Monte Carlo ranged scope', () => {
  test('parser: numbers, ranges (either order), and rejects with no silent fallback', () => {
    const { parseMCItemsInput } = forecastPage();
    const r = {
      plain: parseMCItemsInput('20'),
      range: parseMCItemsInput('100-150'),
      swapped: parseMCItemsInput('150-100'),
      spaced: parseMCItemsInput(' 10 - 12 '),
      zero: parseMCItemsInput('0'),
      empty: parseMCItemsInput(''),
      sci: parseMCItemsInput('1e3'),
      junk: parseMCItemsInput('abc'),
      negative: parseMCItemsInput('-5'),
    };
    assert.deepStrictEqual(structuredClone(r.plain), { lo: 20, hi: 20 });
    assert.deepStrictEqual(structuredClone(r.range), { lo: 100, hi: 150 });
    assert.deepStrictEqual(structuredClone(r.swapped), { lo: 100, hi: 150 });
    assert.deepStrictEqual(structuredClone(r.spaced), { lo: 10, hi: 12 });
    assert.strictEqual(r.zero, null);
    assert.strictEqual(r.empty, null);
    assert.strictEqual(r.sci, null);      // parseInt would read this as 1 item
    assert.strictEqual(r.junk, null);
    assert.strictEqual(r.negative, null);
  });

  test('engine: ranged scope widens the spread on constant pace', () => {
    const page = forecastPage();
    const seeded = (fn) => { seedMathRandom(page); return fn(); };
    page.getMCForecastCounts = () => [2];   // constant 2/day
    page.state.mcThroughputScale = 1;

    // Fixed scope at the range's midpoint: deterministic 125/2 = 62.5 → ceil 63
    // at every percentile (zero spread).
    const mid = seeded(() => page.monteCarloWhen(125));
    // Ranged scope 100-150: per-sim backlog varies, so days run 50..75 and the
    // p95−p50 spread opens up even though the pace is constant.
    const ranged = seeded(() => page.monteCarloWhen({ lo: 100, hi: 150 }));
    const r = {
      midSpread: mid.p95 - mid.p50,
      rangedSpread: ranged.p95 - ranged.p50,
      rangedP50: ranged.p50,
    };
    assert.strictEqual(r.midSpread, 0);
    assert.ok(r.rangedSpread > 0, `${r.rangedSpread} should be > 0`);
    // The ranged median sits near the midpoint scope's deterministic answer.
    assert.ok(r.rangedP50 >= 55, `${r.rangedP50} should be >= 55`);
    assert.ok(r.rangedP50 <= 70, `${r.rangedP50} should be <= 70`);
  });
});
