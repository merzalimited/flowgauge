import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

// Check for the shared arithmetic mean, including its NaN empty case.

const { mean } = loadPage(pageSource(['00-safe-html', '20-helpers']), ['mean']).page;

describe('array-stat helper: mean()', () => {
  // Guards the mean(arr) helper — the shared arithmetic mean that replaced
  // the bare `reduce((a,b)=>a+b,0) / arr.length` sum-then-divide form duplicated across
  // blocker-clusters (avgTimeInStatus) and the CFD rolling average.
  //
  // The load-bearing assertion is the EMPTY-ARRAY case: mean([]) must be NaN (0/0), never
  // silently 0. Every real call site length-guards before calling mean(), so the NaN never
  // surfaces in the UI — but a mutation that "fixes" the empty case to return 0 would make
  // mean() diverge silently from the sum/length form it replaces, and this is the only test
  // that would catch it (the guarded call sites never exercise the empty branch).
  test('mean(): hand-computed values, including the NaN empty-array edge', () => {
    assert.strictEqual(mean([2, 4, 6]), 4);
    assert.strictEqual(mean([10]), 10);
    assert.strictEqual(mean([1, 2]), 1.5);
    // Load-bearing: goes red if mean([]) regresses to returning 0 instead of NaN.
    assert.strictEqual(Number.isNaN(mean([])), true);
  });
});
