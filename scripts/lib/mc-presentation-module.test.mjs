import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

process.env.TZ = 'Europe/London';

// The extracted MC result-presentation module (10b-mc-presentation.js) — mcMemoKey's cache-key
// format. Counterpart of tests/mc-presentation-module.spec.ts; the mcDistributionMarkers and
// mcLadderRows tests stay in the browser there. Assertions are relationship-based (equality,
// distinctness), never a hardcoded key string.

const sources = PIECES.filter(name => ['script/10b-mc-presentation.js'].includes(name))
  .map(name => readFileSync(resolve('src', name), 'utf8')).join('\n');
const context = vm.createContext({});
vm.runInContext(sources, context);
const { mcMemoKey } = vm.runInContext('({ mcMemoKey })', context);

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
