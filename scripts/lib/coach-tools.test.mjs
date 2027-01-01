import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPage } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// ── AI Flow Coach — Layer 3: the engine tools (07d-coach-ai-tools.js) ──────────
// The model decides what to compute; Flowgauge computes it. Each tool is a CALLER into
// the shared resolvers and metric functions, so every figure it returns must equal what
// the dashboard shows for the same scope, and a resolver change must move the tool's
// answer. These tests call aiRunTool on the shipped pieces with real fixtures uploaded
// through the page's own CSV path: no model, no provider.
//   • oracle   — a hand-built constant-throughput board whose forecast has an exact answer.
//   • honesty  — the sample facts count the items a percentile rests on; an uncomputable
//     answer says why.
// Results cross the vm boundary, so an object or array is cloned into this realm before it is compared.
// (browser half: tests/coach-ai-tools.spec.ts)

const NO_FILTER = { assignee: '', type: '', label: '', project: '', from: '', to: '' };

const uploadFixture = (name, options) => loadUploadedPage(readFileSync(`fixtures/${name}`, 'utf8'), name, options);

// The board is uploaded once for the tests that only read it. A test that sets anything on `state`, the clock or
// a page function uploads its own.
let constant;
const constantBoard = () => constant ??= uploadFixture('jira_constant_throughput.csv');

const run = (context, name, input, session) => {
  const r = context.aiRunTool(name, input, session);
  return { isError: r.isError, result: JSON.parse(r.content) };
};

// existing behaviour
describe('definitions — strict provider schemas', () => {
  test('every tool is strict, requires every property, and forbids extras, recursively', () => {
    const tools = structuredClone(loadPage('', ['AI_TOOLS'], loadUploadedPage(null)).page.AI_TOOLS);
    assert.deepEqual(tools.map(t => t.name), ['filterBoard', 'percentileOf', 'forecast', 'agingAndBlocked', 'searchItems', 'readItem', 'calculate', 'showOnChart']);
    const check = (schema) => {
      assert.equal(schema.type, 'object');
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
      for (const p of Object.values(schema.properties)) if (p.type === 'object') check(p);
    };
    for (const t of tools) { assert.equal(t.strict, true); check(t.input_schema); }
    // showOnChart takes only the six allowlisted charts and item keys as strings: no label, no figures.
    const showOnChart = tools.find(t => t.name === 'showOnChart').input_schema;
    assert.deepEqual(Object.keys(showOnChart.properties).sort(), ['chart', 'keys']);
    assert.deepEqual(showOnChart.properties.chart.enum, ['leadScatter', 'cycleScatter', 'aging', 'throughput', 'cfd', 'abandoned']);
    assert.equal(showOnChart.properties.keys.items.type, 'string');
  });
});

// existing behaviour
describe('percentileOf — the cycle sample facts count the items the percentile rests on', () => {
  test('sample.items is the computable series length and sample.delivered the cohort, and why says so', () => {
    const context = uploadFixture('jira_partial_cycle.csv');
    const cs = context.getCycleTimeSeries();
    const oracle = { series: cs.series.length, delivered: cs.totalCompleted };
    // Positive control from the fixture's own rows: 4 of its 10 delivered items carry a time in status.
    assert.equal(oracle.series, 4);
    assert.equal(oracle.delivered, 10);
    const { result } = run(context, 'percentileOf', { metric: 'cycle', percentile: '85', filter: NO_FILTER });
    assert.equal(result.sample.items, 4);
    assert.equal(result.sample.delivered, 10);
    assert.ok(result.sample.why.includes('rests on the 4 of them with a computable Cycle Time'), result.sample.why);
  });
});

// existing behaviour
describe('forecast — the dashboard\'s Monte Carlo over the scope, with an exact oracle', () => {
  test('with no dates named the tool inherits the card\'s sampling brush, so its gate and history equal the card\'s', () => {
    const context = uploadFixture('jira_constant_throughput.csv');
    // The page's own Date: the tool does not write out dates that come from another realm.
    const { Date: PageDate } = loadPage('', ['Date'], context).page;
    context.state.mcSamplingWindow = { from: new PageDate(2026, 7, 1), to: new PageDate(2026, 7, 10, 23, 59, 59, 999), preset: null };
    context.refresh();
    const card = context.getMCSampleSizeState();
    // The fixture resolves two items on each of 1 to 30 Aug 2026: the brush of 1 to 10 Aug holds
    // 20 items over 10 whole days.
    assert.equal(card.state, 'disable');   // ten days is under the card's own period floor
    assert.equal(card.counts, 10);
    assert.equal(card.rows, 20);
    const { result } = run(context, 'forecast', { kind: 'howMany', horizonDays: 10, items: 0, filter: NO_FILTER });
    assert.equal(result.sample.historyDays, 10);
    assert.equal(result.sample.items, 20);
    assert.equal(result.sample.dashboardForecastGate, 'off');
    assert.equal(result.unavailable, true);
    assert.ok(result.scope.dates.includes('the forecast card\'s own sampling window'), result.scope.dates);
    // A named window replaces the brush, and matches the card brushed to the same window: the
    // fixture's evidence ends on 30 Aug at 10:00, so the engine drops that partial day on both
    // and samples 29 of the 30 days.
    context.state.mcSamplingWindow = { from: new PageDate(2026, 7, 1), to: new PageDate(2026, 7, 30, 23, 59, 59, 999), preset: null };
    context.refresh();
    const wide = context.getMCSampleSizeState().counts;
    const named = run(context, 'forecast', { kind: 'howMany', horizonDays: 10, items: 0, filter: { ...NO_FILTER, from: '2026-08-01', to: '2026-08-30' } });
    assert.equal(wide, 29);
    assert.equal(named.result.sample.historyDays, 29);
    assert.equal(named.result.confidence.p50, 20);
  });
});

// existing behaviour
describe('calculate — arithmetic on received figures', () => {
  test('the five operations, and division by zero says so', () => {
    const context = constantBoard();
    assert.equal(run(context, 'calculate', { op: 'subtract', a: 12.5, b: 7.2 }).result.result, 5.3);
    assert.equal(run(context, 'calculate', { op: 'percentChange', a: 8, b: 10 }).result.result, 25);
    assert.equal(run(context, 'calculate', { op: 'divide', a: 9, b: 4 }).result.result, 2.25);
    const zero = run(context, 'calculate', { op: 'divide', a: 1, b: 0 });
    assert.equal(zero.isError, true);
    assert.ok(zero.result.error.includes('zero'), zero.result.error);
  });
});

// existing behaviour
describe('read-only tools over the constant-throughput board', () => {
  describe('forecast — the dashboard\'s Monte Carlo over the scope, with an exact oracle', () => {
    test('a constant 2-a-day board forecasts exactly 2H items and ceil(K/2) days at every confidence', () => {
      const context = constantBoard();
      const howMany = run(context, 'forecast', { kind: 'howMany', horizonDays: 10, items: 0, filter: NO_FILTER });
      assert.equal(howMany.isError, false);
      assert.equal(howMany.result.unavailable, undefined);
      const { p50, p70, p85, p95 } = howMany.result.confidence;
      assert.deepEqual({ p50, p70, p85, p95 }, { p50: 20, p70: 20, p85: 20, p95: 20 });
      const { items, dashboardForecastGate } = howMany.result.sample;
      assert.deepEqual({ items, dashboardForecastGate }, { items: 60, dashboardForecastGate: 'ok' });
      const when = run(context, 'forecast', { kind: 'when', horizonDays: 0, items: 15, filter: NO_FILTER });
      const days = when.result.confidence;
      assert.deepEqual({ p50: days.p50, p70: days.p70, p85: days.p85, p95: days.p95 }, { p50: 8, p70: 8, p85: 8, p95: 8 });
    });

    test('the pool is the scope\'s own completion history, not the dashboard\'s', () => {
      // Ten days of the thirty: twenty delivered items clear the item gate, but ten days of
      // history is under the forecast card's period floor, so the tool must say the dashboard
      // shows no forecast at this history. Sampling the dashboard's own 30-day pool instead
      // would report thirty days and a figure.
      const { result } = run(constantBoard(), 'forecast', { kind: 'howMany', horizonDays: 10, items: 0, filter: { ...NO_FILTER, from: '2026-08-01', to: '2026-08-10' } });
      assert.equal(result.sample.items, 20);
      assert.equal(result.sample.historyDays, 10);
      assert.equal(result.sample.dashboardForecastGate, 'off');
      assert.equal(result.unavailable, true);
      assert.ok(result.why.includes('The dashboard shows no forecast at this history'), result.why);
    });
  });

  describe('validation and privacy — hostile input and the field allowlist', () => {
    test('a bad enum, a missing field, an extra field and an unknown tool are reported, never thrown', () => {
      const context = constantBoard();
      const cases = [
        ['percentileOf', { metric: 'lead', percentile: '99', filter: NO_FILTER }, 'must be one of'],
        ['percentileOf', { metric: 'lead', filter: NO_FILTER }, 'missing'],
        ['forecast', { kind: 'howMany', horizonDays: 5, items: 0, filter: NO_FILTER, extra: 1 }, 'not a field'],
        ['forecast', { kind: 'howMany', horizonDays: 2.5, items: 0, filter: NO_FILTER }, 'whole number'],
        ['readItem', { key: 'CT-1', constructor: 1 }, 'not a field'],
        ['filterBoard', { filter: { ...NO_FILTER, toString: 'x' } }, 'not a field'],
        ['__proto__', { key: 'CT-1' }, 'no tool named'],
        ['constructor', { key: 'CT-1' }, 'no tool named'],
        ['percentileOf', { metric: 'lead', percentile: '85', filter: { ...NO_FILTER, from: '31/12/2026' } }, 'YYYY-MM-DD'],
        ['percentileOf', { metric: 'lead', percentile: '85', filter: { ...NO_FILTER, from: '2026-13-01' } }, 'YYYY-MM-DD'],
        ['percentileOf', { metric: 'lead', percentile: '85', filter: { ...NO_FILTER, from: '2026-02-30' } }, 'YYYY-MM-DD'],
        ['showOnChart', { chart: 'leadHist', keys: [] }, 'input.chart must be one of leadScatter, cycleScatter, aging, throughput, cfd, abandoned'],
        ['showOnChart', { chart: 'leadScatter', keys: 'CT-1' }, 'input.keys must be a list of item keys'],
        ['showOnChart', { chart: 'leadScatter', keys: [1] }, 'input.keys must be a list of item keys'],
        ['showOnChart', { chart: 'leadScatter', keys: [], label: 'x' }, 'input.label is not a field of this tool'],
        ['showOnChart', { chart: 'throughput', keys: ['CT-1'] }, 'Throughput plots counts, not items: call showOnChart with an empty keys list to open it'],
        ['showOnChart', { chart: 'leadScatter', keys: Array.from({ length: 21 }, (_, i) => `CT-${i + 1}`) }, 'keys holds at most 20 item keys'],
        ['webSearch', { q: 'x' }, 'no tool named'],
      ];
      // An own __proto__ key comes only from JSON.parse: an object literal would apply it as a prototype.
      const proto = run(context, 'readItem', JSON.parse('{"key":"CT-1","__proto__":{"x":1}}'));
      assert.equal(proto.isError, true);
      assert.ok(proto.result.error.includes('not a field'), proto.result.error);
      // The card's own horizon ceiling, mirrored: an unbounded horizon is refused with the reason.
      const far = run(context, 'forecast', { kind: 'howMany', horizonDays: 1001, items: 0, filter: NO_FILTER });
      assert.equal(far.isError, false);
      assert.equal(far.result.unavailable, true);
      assert.ok(far.result.why.includes('at most 1000 days ahead'), far.result.why);
      for (const [name, input, msg] of cases) {
        const r = run(context, name, input);
        assert.equal(r.isError, true, name);
        assert.ok(r.result.error.includes(msg), `${name}: ${r.result.error}`);
      }
    });
  });

  describe('figure check: what a tool result supplies', () => {
    test('the figure check does not read a value a tool result repeats from its call, reads the dates of its window as names only, and still reads what Flowgauge worked out beside it', () => {
      const context = constantBoard();
      // The figures of an answer that one tool result, read as the check reads it, does not ground.
      const check = (name, input, answer) => structuredClone(
        context.aiUngroundedFigures(answer, [context.aiSourceText(context.aiToolSupplied(name, JSON.parse(context.aiRunTool(name, input).content)))], new Set()));
      // Every input carries a marker of its own. No item matches this scope, so a marker can only come back
      // as a copy of the call.
      const filter = { assignee: 'Zed 7321', type: 'Kind 7322', label: 'v7323', project: 'P7324', from: '2026-08-01', to: '2026-08-30' };
      // The two dates of the window as the call named them, which pass as names. Then what does not pass: the
      // same day in the other form Flowgauge writes a date, the bare year, and a date the call did not name.
      const scoped = 'Zed 7321, Kind 7322, v7323 and P7324 from 2026-08-01 to 2026-08-30, that is to 30 Aug 26 in August 2026, not 2026-09-15';
      const named = {
        filterBoard: check('filterBoard', { filter }, scoped),
        percentileOf: check('percentileOf', { metric: 'lead', percentile: '98', filter }, `${scoped} at the 98th percentile`),
        forecast: check('forecast', { kind: 'when', horizonDays: 0, items: 4321, filter }, `${scoped} to deliver 4321 items`),
        agingAndBlocked: check('agingAndBlocked', { filter }, scoped),
        searchItems: check('searchItems', { text: '311.5', filter }, `${scoped}, searching 311.5`),
        // Both inputs are above ten, so the check skips neither as a small count, and the answer states both.
        calculate: check('calculate', { op: 'multiply', a: 61.5, b: 12 }, 'From 61.5 and 12 it comes to 738.'),
        // The keys a model asks to ring are its own words, whatever the result says about them.
        showOnChart: check('showOnChart', { chart: 'leadScatter', keys: ['4321', '57.3'] }, 'It took 57.3 days and 4321 others are late.'),
      };
      // A forecast Flowgauge worked out: its 74 items ground, the horizon the call named does not.
      const plain = check('forecast', { kind: 'howMany', horizonDays: 37, items: 0, filter: NO_FILTER }, 'About 74 items within 37 days.');
      const unsupplied = ['7321', '7322', '7323', '7324', '30 Aug 26', '2026', '2026-09-15'];
      assert.deepEqual(named, {
        filterBoard: unsupplied,
        percentileOf: [...unsupplied, '98'],
        forecast: [...unsupplied, '4321'],
        agingAndBlocked: unsupplied,
        searchItems: [...unsupplied, '311.5'],
        calculate: ['61.5', '12'],
        showOnChart: ['57.3', '4321'],
      });
      assert.deepEqual(plain, ['37']);
    });
  });
});

// new behaviour
test('readGuide returns each guide in full, and only a Local session has it', () => {
  const context = constantBoard();
  const local = { provider: 'local', endpoint: 'http://localhost:11434/v1', model: 'qwen3:8b' };
  const { COACH_GUIDES } = loadPage('', ['COACH_GUIDES'], context).page;
  for (const guide of COACH_GUIDES) {
    const { isError, result } = run(context, 'readGuide', { id: guide.id }, local);
    assert.equal(isError, false, result.error);
    assert.deepEqual({ id: result.id, title: result.title, summary: result.summary }, { id: guide.id, title: guide.title, summary: guide.summary });
    for (const section of guide.sections) {
      for (const text of [section.heading, ...context.coachGuideParagraphs(section), ...section.bullets]) assert.ok(result.text.includes(text), `${guide.id}: ${text}`);
    }
  }
  assert.equal(COACH_GUIDES.length, 19);

  const unknown = run(context, 'readGuide', { id: 'no-such-guide' }, local);
  assert.equal(unknown.isError, true);
  assert.ok(unknown.result.error.includes('must be one of'), unknown.result.error);

  const anthropic = run(context, 'readGuide', { id: 'flow-efficiency' }, { provider: 'anthropic', endpoint: null, model: 'claude-sonnet-5-5' });
  assert.deepEqual(anthropic, { isError: true, result: { error: 'no tool named readGuide' } });
});

// The hosted demo's written conversation (07e-coach-sample.js) types its figures in, and nothing feeds them from the
// tools. The page moves every stamp by whole weeks so that the newest is at most seven days old, so the unshifted
// board read at the newest stamp and just under seven days later spans every age the page can show.
describe('the sample Coach conversation', () => {
  test('every figure in the sample Coach conversation matches the sample board', async (t) => {
    const csv = readFileSync('fixtures/jira_demo_showcase.csv', 'utf8');
    const newest = Math.max(...csv.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/g).map((stamp) => Date.parse(`${stamp}Z`)));
    for (const now of [newest, newest + 7 * 86_400_000 - 60_000]) await t.test(new Date(now).toISOString(), () => {
      const context = loadUploadedPage(null, undefined, { now });
      // The two wait stages loadSampleData (25-init.js) sets before it parses the sample.
      context.state.pendingStatusOverrides = {
        'Code Review': { category: 'wait', name: 'Code Review' },
        'Ready for Release': { category: 'wait', name: 'Ready for Release' },
      };
      assert.equal(context.parseCSVFromText(csv, 'sample-team-board.csv', false), true);

      const read = (name, input) => {
        const { isError, result } = run(context, name, input);
        assert.equal(isError, false, result.error);
        return result;
      };
      const [p50, p85, p95] = ['50', '85', '95'].map((percentile) => read('percentileOf', { metric: 'cycle', percentile, filter: NO_FILTER }));
      const aging = read('agingAndBlocked', { filter: NO_FILTER });
      // The list ends with a count of the younger items it leaves out, which has no age.
      const [oldest, second, third] = aging.items.filter((item) => item.ageDays !== undefined).sort((a, b) => b.ageDays - a.ageDays);

      const { COACH_SAMPLE_TURNS } = loadPage('', ['COACH_SAMPLE_TURNS'], context).page;
      const answers = COACH_SAMPLE_TURNS.filter((turn) => turn.role === 'assistant').map((turn) => turn.text.replaceAll('**', ''));
      assert.equal(answers.length, 2);
      const [first, standUp] = answers;
      const days = first.match(/Cycle Time of ([\d.]+) days or less, and (\d+)% took ([\d.]+) days or less\. That is based on (\d+) delivered items\..+ once started, ([\d.]+) days is the safer answer\./);
      assert.notEqual(days, null, first);
      const [, median, share85, within85, delivered, safer] = days.map(Number);
      assert.match(first, /^Half of your delivered items/);
      assert.equal(p50.percentile, 50);
      assert.equal(median, p50.days, 'days at 50 percent');
      assert.equal(share85, p85.percentile, 'the 85 percent share');
      assert.equal(within85, p85.days, 'days at 85 percent');
      assert.equal(safer, p85.days, 'the safer answer');
      assert.equal(delivered, p50.sample.delivered, 'delivered items');
      assert.equal(delivered, p50.sample.items, 'items the percentile rests on');

      const start = standUp.match(/^Start with (NOVA-\d+) and (NOVA-\d+)\. They are your two oldest items in progress, both are in (.+?) and both are flagged as blocked\. Each is already older than ([\d.]+) days, the Cycle Time that (\d+)% of your delivered items stayed within\. (NOVA-\d+) is blocked too, in (.+?)\. /);
      assert.notEqual(start, null, standUp);
      const [, firstKey, secondKey, stage, within95, share95, otherKey, otherStage] = start;
      assert.equal(firstKey, oldest.key, 'the oldest item');
      assert.equal(secondKey, second.key, 'the second oldest item');
      assert.ok(third.ageDays < second.ageDays, 'no tie for second oldest');
      assert.equal(Number(within95), p95.days, 'days at 95 percent');
      assert.equal(Number(share95), p95.percentile, 'the 95 percent share');
      for (const item of [oldest, second]) {
        assert.equal(item.status, stage, `${item.key} stage`);
        assert.equal(item.blocked, true, `${item.key} blocked flag`);
        assert.ok(item.ageDays > Number(within95), `${item.key} age`);
      }
      assert.equal(aging.blocked.find((item) => item.key === otherKey)?.status, otherStage, `${otherKey} blocked in its stage`);
    });
  });
});
