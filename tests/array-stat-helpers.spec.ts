import { test, expect } from '@playwright/test';
import { INDEX_HTML, sharedPageDescribe } from './_helpers';

// Built-artifact check for the shared arithmetic mean, including its NaN empty case.

sharedPageDescribe('array-stat helper: mean()', async (page) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
}, (getPage) => {
  // Guards the mean(arr) helper — the shared arithmetic mean that replaced
  // the bare `reduce((a,b)=>a+b,0) / arr.length` sum-then-divide form duplicated across
  // blocker-clusters (avgTimeInStatus) and the CFD rolling average.
  //
  // The load-bearing assertion is the EMPTY-ARRAY case: mean([]) must be NaN (0/0), never
  // silently 0. Every real call site length-guards before calling mean(), so the NaN never
  // surfaces in the UI — but a mutation that "fixes" the empty case to return 0 would make
  // mean() diverge silently from the sum/length form it replaces, and this is the only test
  // that would catch it (the guarded call sites never exercise the empty branch).
  test('mean(): hand-computed values, including the NaN empty-array edge', async () => {
    const page = getPage();
    expect(await page.evaluate(() => mean([2, 4, 6]))).toBe(4);
    expect(await page.evaluate(() => mean([10]))).toBe(10);
    expect(await page.evaluate(() => mean([1, 2]))).toBe(1.5);
    // Load-bearing: goes red if mean([]) regresses to returning 0 instead of NaN.
    expect(await page.evaluate(() => Number.isNaN(mean([])))).toBe(true);
  });

});
