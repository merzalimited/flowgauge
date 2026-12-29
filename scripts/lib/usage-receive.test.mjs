import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource, usageReferenceEngineSource } from './page-source.mjs';

// new behaviour: the page decodes a Rust `usage_summary` answer, which carries its pull requests, work items and parent groups
// as indexes into the lists its query was encoded from, and every exact amount as a decimal string of billionths of a dollar.
// `usageReceiveSummary(answer, inventory)` reads them against the inventory `usageSummaryQuery` captured with the query, never
// against what the page holds when the answer arrives. The page's pieces are loaded as scripts/lib/usage-join.test.mjs loads
// them; each function is looked up where a test calls it, so a function the page lacks fails that test alone.
const source = pageSource(['00-saved-github', '01d-usage-prices', '01e-usage-model', '02c-transition-flow', '05b-throughput-pool', '06d-parent-items']);
// The filter is a const, which is no property of the context, so it is named at load.
const { context, page: { USAGE_FILTER_ALL } } = loadPage(source, ['USAGE_FILTER_ALL']);
const pageGlobal = (name) => context[name];
// The reference engine (tests/_usage-reference-engine.js) cuts a corpus answer to what the page receives, as
// scripts/lib/usage-summary-parity.test.mjs loads it.
const { wire } = loadPage(`${source}\n${usageReferenceEngineSource()}`, ['...usageReferenceEngine()']).page;
const received = (c) => wire(c.answer, c.query, c.lines.join('\n'));

const CORPUS = JSON.parse(readFileSync(resolve('src-tauri', 'fixtures', 'usage_summary_parity.json'), 'utf8'));
const corpusCase = (name) => CORPUS.find((c) => c.name === name);
const localDay = (date) => { const [year, month, day] = date.split('-').map(Number); return pageGlobal('usageLocalDay')(year, month - 1, day); };
const localNoon = (date) => { const [year, month, day] = date.split('-').map(Number); return new Date(year, month - 1, day, 12); };

// What the view holds when it asks: its selections as state.usage names them, the store's extent, the time, and the work items
// and pull request read the page has loaded. `usageSummaryQuery` answers { query, inventory }.
function encode(c, loaded) {
  process.env.TZ = c.zone;
  // A view range is a preset or From a day to today, so the one-day between range of the corpus is the From its day.
  const { preset, from } = c.js.range;
  const selection = { range: { preset: preset === 'between' ? 'from' : preset, from: from ? localDay(from) : null }, runtime: USAGE_FILTER_ALL, repo: USAGE_FILTER_ALL,
    branch: USAGE_FILTER_ALL, compare: { mode: 'off', from: null, to: null }, costDay: null, session: null,
    workItemStartType: USAGE_FILTER_ALL };
  const extent = { displayName: null, turns: 1, allowanceByRuntime: [], firstMs: Date.parse('2026-09-10T10:00:00Z'), lastMs: Date.parse('2026-09-10T10:00:00Z'),
    allowanceFirstMs: null, allowanceLastMs: null, runtimes: ['claude-code'], repositories: [], unattributedRepository: true };
  return pageGlobal('usageSummaryQuery')(selection, extent, localNoon(c.js.today), loaded);
}

// existing behaviour: the query's zone table spans the store's allowance readings, not only its Turns, so a reading far from every Turn keeps its offset.
test("the query's zone table holds the allowance reading's offset when no Turn is within two days of it", () => {
  process.env.TZ = 'America/Los_Angeles';
  // Los Angeles changes offset at 2026-03-08T10:00Z; the reading is before it, and every Turn, the 7-day range and its baseline
  // week start more than two days after it.
  const reading = Date.parse('2026-03-01T12:00:00Z');
  const turn = Date.parse('2026-03-30T12:00:00Z');
  const all = USAGE_FILTER_ALL;
  const selection = { range: { preset: '7d', from: null }, runtime: all, repo: all, branch: all, compare: { mode: 'off', from: null, to: null },
    costDay: null, session: null, workItemStartType: all };
  const extent = { displayName: null, turns: 1, allowanceByRuntime: [['codex', 1]], firstMs: turn, lastMs: turn, allowanceFirstMs: reading, allowanceLastMs: reading,
    runtimes: ['claude-code'], repositories: [], unattributedRepository: true };
  const { query } = pageGlobal('usageSummaryQuery')(selection, extent, new Date(turn), { workItems: null, pullRequests: null });
  const entry = [...query.zone].reverse().find(({ fromMs }) => fromMs <= reading);
  assert.strictEqual(entry.offsetMs, -new Date(reading).getTimezoneOffset() * 60000);
});

// Every BigInt, string and Map in a decoded answer, wherever it sits.
function walk(value, found = { bigints: [], strings: [], maps: [] }, seen = new Set()) {
  if (typeof value === 'bigint') found.bigints.push(value);
  else if (typeof value === 'string') found.strings.push(value);
  else if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    if (Object.prototype.toString.call(value) === '[object Map]') {
      found.maps.push(value);
      for (const [key, entry] of value) { walk(key, found, seen); walk(entry, found, seen); }
    } else for (const entry of Object.prototype.toString.call(value) === '[object Set]' ? value : Object.values(value)) walk(entry, found, seen);
  }
  return found;
}

test('an exact amount decodes to its BigInt, never through Number', () => {
  // comparison-safe-limit: a comparison total of 11258999068488740375, which no double holds; Number gives 11258999068488740864.
  const c = corpusCase('comparison-safe-limit');
  assert.strictEqual(c.answer.figures.comparisonCost.total, '11258999068488740375');
  const { inventory } = encode(c, { workItems: null, pullRequests: null });
  const found = walk(pageGlobal('usageReceiveSummary')(received(c), inventory));
  assert.ok(found.bigints.includes(11258999068488740375n), `a BigInt of the exact total is held, not ${found.bigints}`);
  assert.ok(!found.bigints.includes(BigInt(Number('11258999068488740375'))), 'no amount went through Number');
  assert.ok(!found.strings.includes('11258999068488740375'), 'no amount is left as its string');
});

test('a reply decodes against the inventory its query captured', () => {
  // work-items-30d: the answer names work items by their index in the list its query was encoded from. The page's list is
  // reordered after the query is encoded, as a reload of the Project would, and the answer arrives after.
  const c = corpusCase('work-items-30d');
  const items = c.js.workItems.items.map((item) => ({ ...item, completionDate: item.completionDate && new Date(item.completionDate) }));
  const { inventory } = encode(c, { workItems: { source: c.js.workItems.source, items }, pullRequests: null });
  items.reverse();
  const expected = c.answer.workItems.matchedItemTools.map(([index, tools]) => [c.js.workItems.items[index].key, tools]);
  assert.ok(expected.length > 1, 'the answer matches several work items');
  const found = walk(pageGlobal('usageReceiveSummary')(received(c), inventory));
  const keyed = found.maps.filter((map) => [...map.keys()].every((key) => typeof key === 'object' && typeof key?.key === 'string') && map.size > 0);
  assert.strictEqual(keyed.length, 1, 'one map holds the matched tools per work item');
  assert.deepStrictEqual([...keyed[0]].map(([item, tools]) => [item.key, [...tools]]), expected);
});

// new behaviour: Rust refuses a Day before 1970 (src-tauri/src/usage/summary.rs) and holds each zone entry's `fromMs` as a u64, so a query the page sends
// holds neither. The oracle is that contract: a date string compared against '1970-01-01' and a zone entry against 0.
const queryDates = ({ range, baseline, comparison, today, costDay }) =>
  [range, baseline, comparison].flatMap((span) => (span?.kind === 'between' ? [span.from, span.to] : [])).concat(today, costDay ?? []);

function assertNothingBefore1970(query) {
  assert.deepStrictEqual(queryDates(query).filter((date) => date < '1970-01-01'), [], 'no date before 1970');
  assert.deepStrictEqual([...query.zone].filter(({ fromMs }) => fromMs < 0), [], 'no zone entry before 0');
}

// A From range and Compare over a store with one Turn at `turn`, in `zone`, as the view asks at `now`.
function askFrom(zone, turn, from, compare, now) {
  process.env.TZ = zone;
  const all = USAGE_FILTER_ALL;
  const selection = { range: { preset: 'from', from: localDay(from) }, runtime: all, repo: all, branch: all, compare, costDay: null, session: null, workItemStartType: all };
  const extent = { displayName: null, turns: 1, allowanceByRuntime: [], firstMs: turn, lastMs: turn, allowanceFirstMs: null, allowanceLastMs: null,
    runtimes: ['claude-code'], repositories: [], unattributedRepository: true };
  return pageGlobal('usageSummaryQuery')(selection, extent, new Date(now), { workItems: null, pullRequests: null }).query;
}

const OFF = { mode: 'off', from: null, to: null };
const TURN = Date.parse('2026-09-10T10:00:00Z');
const NOW = Date.parse('2026-12-18T12:00:00Z');

test('the query holds no date before 1970 and no zone entry before 0 when the period before a From date starts before 1970', () => {
  const query = askFrom('America/Los_Angeles', TURN, '1998-01-01', OFF, NOW);
  assert.strictEqual(query.baseline, null);
  assertNothingBefore1970(query);
});

test('the query asks for no comparison period that starts before 1970', () => {
  // (a) Previous period; (b) the Custom period the view seeds from that previous period, 1969-01-14..1997-12-31.
  const cases = { previous: { mode: 'previous', from: null, to: null }, between: { mode: 'between', from: localDay('1969-01-14'), to: localDay('1997-12-31') } };
  for (const [name, compare] of Object.entries(cases)) {
    const query = askFrom('America/Los_Angeles', TURN, '1998-01-01', compare, NOW);
    assert.strictEqual(query.comparison, null, `${name}: no comparison period`);
    assertNothingBefore1970(query);
  }
});

test("the query sends no baseline before 1970 when the store's first Turn is at the epoch in a zone behind UTC", () => {
  // Local 1970-01-01 22:00 in Los Angeles; the store's first day is local 1969-12-31, so the day before the range counts as recorded.
  const query = askFrom('America/Los_Angeles', 0, '1970-01-01', OFF, Date.parse('1970-01-02T06:00:00Z'));
  assertNothingBefore1970(query);
});

// new behaviour: the usage change basis floors the store's first day at local 1970-01-01, so a previous period before 1970 is never recorded.
// The epoch Turn in Los Angeles falls on local 1969-12-31, the day that floor clamps away.
test("the period before a range starting 1970-01-01 is not on record when the store's first Turn is at the epoch in a zone behind UTC", () => {
  process.env.TZ = 'America/Los_Angeles';
  const basis = pageGlobal('usageChangeBasis')('from', localDay('1970-01-01'), 1, 0);
  assert.strictEqual(basis.kind, 'unrecorded');
});

// new behaviour: the page model holds the S1 fields the reply carries. Every expected value is
// hand-worked from the fixture lines of the corpus case usage-tab-delivery (zone UTC, range 2026-09-09 to 2026-09-11, D0 2026-09-08).
test("a reply's per-tool days, session Turn counts, Other reasons, primary tools and session work items reach the page model", () => {
  const c = corpusCase('usage-tab-delivery');
  // encode selects every repository, so its query carries no read; the page holds the case's read for its repository, which the answer's pull requests name.
  const inventory = { ...encode(c, { workItems: null, pullRequests: null }).inventory, read: c.js.pullRequests.read };
  const model = pageGlobal('usageReceiveSummary')(received(c), inventory);
  // The reply is built in the reference engine's vm context, so its arrays are not this realm's; compare them as plain JSON.
  const plain = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
  // Turns sit on 2026-09-08 (D0, before the range) and on 2026-09-09 to 2026-09-11, so per-tool days exist for the last three only.
  const days = [...new Set((model.dailyByTool ?? []).map(({ day }) => day.getTime()))];
  assert.deepStrictEqual(days, ['2026-09-09', '2026-09-10', '2026-09-11'].map((date) => localDay(date).getTime()), 'entries exist only for the three days in range');
  // The one Antigravity Turn (agy-unpriced, gemini-unknown-1, 2026-09-09T12:00Z) has no price, so that day's Antigravity cost is incomplete.
  const antigravity = (model.dailyByTool ?? []).find(({ day, runtime }) => runtime === 'antigravity' && day.getTime() === localDay('2026-09-09').getTime());
  assert.strictEqual(antigravity?.costComplete, false);
  // Every entry, in day then runtime order, from the in-range lines. claude-opus-5 output costs $25 and gpt-5.6-sol output (from 2026-08-21)
  // $20 per million tokens; every input and cache count in range is 0 except agy-unpriced's input.
  const entry = (date, runtime, turns, tokens, cost, costComplete) => ({ day: localDay(date).getTime(), runtime, turns, tokens, cost, costComplete });
  assert.deepStrictEqual(plain((model.dailyByTool ?? []).map((received) => ({ ...received, day: received.day.getTime() }))), [
    entry('2026-09-09', 'antigravity', 1, 1500, 0, false), // agy-unpriced: input 1,000 + output 500; gemini-unknown-1 has no price
    entry('2026-09-09', 'claude-code', 2, 120000, 3, true), // pr12-claude 80,000 + pr11-claude-d1 40,000 output: $2.00 + $1.00
    entry('2026-09-09', 'codex', 1, 100000, 2, true), // pr12-codex 100,000 output: $2.00
    entry('2026-09-10', 'claude-code', 2, 20000, 0.5, true), // no-pr 10,000 + default-branch 10,000 output: $0.25 + $0.25
    entry('2026-09-10', 'codex', 1, 300, 0, false), // pr13-codex-unpriced 300 output; gpt-reserve has no price
    entry('2026-09-11', 'codex', 1, 5000, 0.1, true), // after-merge 5,000 output: $0.10
  ]);
  // The sessions hold 1, 2 and 5 Turns (the 5-Turn one is 00000064-...0005), one session each, though sessionLimit 1 ranks only the costliest.
  assert.deepStrictEqual(plain(model.sessionTurns), [[1, 1], [2, 1], [5, 1]]);
  // The Codex job/12 Turn after-merge (2026-09-11T09:00Z, Recorded after PR closed) has 5,000 output tokens and no input or cache counts.
  const reasons = model.pullRequests?.scoped.flows.get('codex')?.get('other-unlinked')?.reasons;
  assert.deepStrictEqual(plain(reasons), [{ reason: 'Recorded after PR closed', turns: 1, tokens: 5000 }]);
  // PR #11: Claude Code $0.50 (D0) + $1.00 = $1.50, Codex $3.00 (D0), so Codex costs most. PR #12: $2.00 each, and claude-code sorts before codex.
  const primaryTool = (number) => model.pullRequests?.cohort.priced.find(({ pr }) => pr.number === number)?.primaryTool;
  assert.deepStrictEqual([primaryTool(11), primaryTool(12)], ['codex', 'claude-code']);
  // The ranked 5-Turn session names #12's work item first (pr12-claude, 2026-09-09T09:00Z), then #11's (pr11-claude-d1, 11:00Z).
  assert.deepStrictEqual(plain(model.figures.sessions.ranked[0]?.workItems), ['github.com/acme/app#12', 'github.com/acme/app#11']);
});

test('a Usage rejection that is not a named kind shows only the floor sentence', () => {
  const { page } = loadPage(pageSource(['01b-live-board-load', '01c-usage-file']), ['liveFailureText', 'usageErrorWording', 'usageReadWording']);
  const wordings = [
    [page.usageErrorWording(), 'Flowgauge couldn’t update the usage file. Try again.'],
    [page.usageReadWording(), 'Flowgauge couldn’t read the usage file. Try again.'],
  ];
  const rejections = [
    'busy',
    null,
    { kind: '__proto__' },
    { kind: 'surprise' },
    { kind: 'io', error: '<img src=x>' },
    { kind: 'usage-file-schema', schema: '9' },
    { kind: 'usage-folders-missing', claude: 5, codex: '/x' },
  ];
  for (const [wording, floor] of wordings) {
    for (const rejection of rejections) assert.equal(page.liveFailureText(wording, rejection), floor, JSON.stringify(rejection));
  }
});
