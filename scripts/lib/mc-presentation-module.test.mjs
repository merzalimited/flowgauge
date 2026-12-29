import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

process.env.TZ = 'Europe/London';

// The extracted MC result-presentation module (10b-mc-presentation.js) — mcMemoKey's cache-key
// format and mcDistributionMarkers. Counterpart of tests/mc-presentation-module.spec.ts; the
// mcLadderRows test stays in the browser there. The key assertions are relationship-based (equality,
// distinctness), never a hardcoded key string. The chance of finishing by a day, from 19a-mc-results.js,
// is pinned to hand-worked values.

const { mcMemoKey } = loadPage(pageSource(['10b-mc-presentation']), ['mcMemoKey']).page;

describe('MC presentation module', () => {
  test('mcMemoKey: distinct inputs produce distinct keys, identical inputs collide (memo hit)', () => {
    const POOL = 'POOL';
    // Every GENUINELY distinct (poolKey, question) combo used below, named once.
    // No entry here duplicates another's inputs — that's what the Set check proves.
    const distinctInputs = [
      ['howMany 28',        mcMemoKey(POOL, { kind: 'howMany', days: 28 })],
      ['howMany 29',        mcMemoKey(POOL, { kind: 'howMany', days: 29 })],
      ['howMany 14',        mcMemoKey(POOL, { kind: 'howMany', days: 14 })],
      ['sprint 14',         mcMemoKey(POOL, { kind: 'sprint', days: 14 })],
      ['sprint 21',         mcMemoKey(POOL, { kind: 'sprint', days: 21 })],
      ['when 1-20/1-1',     mcMemoKey(POOL, { kind: 'when', scope: { lo: 1, hi: 20 }, splitRate: { lo: 1, hi: 1 } })],
      ['when 1-21/1-1',     mcMemoKey(POOL, { kind: 'when', scope: { lo: 1, hi: 21 }, splitRate: { lo: 1, hi: 1 } })],
      ['when 1-20/1-2',     mcMemoKey(POOL, { kind: 'when', scope: { lo: 1, hi: 20 }, splitRate: { lo: 1, hi: 2 } })],
      ['howMany 28 pool A', mcMemoKey('A', { kind: 'howMany', days: 28 })],
      ['howMany 28 pool B', mcMemoKey('B', { kind: 'howMany', days: 28 })],
    ];
    const keys = Object.fromEntries(distinctInputs);
    const howMany28Again = mcMemoKey(POOL, { kind: 'howMany', days: 28 });
    const distinctSet = new Set(distinctInputs.map(p => p[1]));
    const r = {
      keys,
      howMany28First: keys['howMany 28'],
      howMany28Again,
      distinctCount: distinctSet.size,
      inputCount: distinctInputs.length,
    };

    // Same inputs ⇒ same key (the memo-hit case).
    assert.strictEqual(r.howMany28Again, r.howMany28First);

    // Distinct inputs, varied one at a time ⇒ distinct keys.
    assert.notStrictEqual(r.keys['howMany 28'], r.keys['howMany 29']);
    assert.notStrictEqual(r.keys['sprint 14'], r.keys['sprint 21']);
    assert.notStrictEqual(r.keys['when 1-20/1-1'], r.keys['when 1-21/1-1']);
    assert.notStrictEqual(r.keys['when 1-20/1-1'], r.keys['when 1-20/1-2']);
    assert.notStrictEqual(r.keys['howMany 14'], r.keys['sprint 14']);   // cross-shape
    assert.notStrictEqual(r.keys['howMany 28 pool A'], r.keys['howMany 28 pool B']);

    // Every distinct-input key collected into a Set is fully distinct (no accidental
    // collision across the whole matrix, e.g. via the '#' separator).
    assert.strictEqual(r.distinctCount, r.inputCount);
  });
});

// existing behaviour
describe('MC presentation module', () => {
  test('mcDistributionMarkers: low→high order, values/labels track pct, censored rungs drop out', () => {
    // The real colours need the page's theme; the stand-in still tells each pct's colour apart.
    const mcConfColor = pct => 'colour ' + pct;
    const { mcDistributionMarkers } = loadPage(pageSource(['10b-mc-presentation']), ['mcDistributionMarkers'], { mcConfColor }).page;
    const full = mcDistributionMarkers({ p50: 10, p70: 8, p85: 6, p95: 4 });
    const censored = mcDistributionMarkers({ p50: 10, p70: 8, p85: null, p95: null });
    const r = structuredClone({
      fullPcts: full.map(m => m.pct),
      fullVals: full.map(m => m.val),
      fullLabels: full.map(m => m.label),
      fullColors: full.map(m => m.color),
      oracleColors: [50, 70, 85, 95].map(pct => mcConfColor(pct)),
      censoredLen: censored.length,
      censoredPcts: censored.map(m => m.pct),
    });

    assert.deepStrictEqual(r.fullPcts, [50, 70, 85, 95]);
    assert.deepStrictEqual(r.fullVals, [10, 8, 6, 4]);
    assert.deepStrictEqual(r.fullLabels, ['50%', '70%', '85%', '95%']);
    assert.deepStrictEqual(r.fullColors, r.oracleColors);           // independent oracle: mcConfColor per pct
    assert.strictEqual(r.censoredLen, 2);
    assert.deepStrictEqual(r.censoredPcts, [50, 70]);                // null rungs filtered out
  });
});

// existing behaviour
describe('MC chance of finishing by a day', () => {
  const { mcChanceFinishedBy, formatMCCompletionProbability } = loadPage(
    pageSource(['10b-mc-presentation', '19a-mc-results']), ['mcChanceFinishedBy', 'formatMCCompletionProbability'],
  ).page;

  test('the chance of finishing by a day counts unfinished simulations in the total', () => {
    // 4 finished samples are the 0.8 that did not run away, so the total is 4 / 0.8 = 5.
    const when = { samples: [5, 10, 10, 20], runawayFraction: 0.2 };
    closeTo(mcChanceFinishedBy(when, 4).probability, 0);     // 0 of 5
    closeTo(mcChanceFinishedBy(when, 5).probability, 0.2);   // 1 of 5
    closeTo(mcChanceFinishedBy(when, 10).probability, 0.6);  // 3 of 5
    closeTo(mcChanceFinishedBy(when, 20).probability, 0.8);  // 4 of 5
  });

  test('a completion chance reads 100% only when no simulation missed the date', () => {
    // 999 of 1,000 simulations take 1 day and the last takes 2: 99.9% rounds to 100 but one missed day 1.
    const when = { samples: [...new Array(999).fill(1), 2], runawayFraction: 0 };
    assert.strictEqual(mcChanceFinishedBy(when, 1).text, '99%');
    assert.strictEqual(mcChanceFinishedBy(when, 2).text, '100%');  // all 1,000 finished
    // 84.96% rounds to 85, a confidence threshold the simulations did not reach.
    assert.strictEqual(formatMCCompletionProbability(0.8496, true), 'Under 85%');
  });
});
