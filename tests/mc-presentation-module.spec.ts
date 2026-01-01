import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// pure-function specs for the extracted MC result-presentation module
// (10b-mc-presentation.js) — mcDistributionMarkers, mcLadderRows, mcMemoKey.
// PRESENTATION-ONLY extraction: no CSV needed, no simulation engine involved.
// All assertions are relationship-based (order, equality, distinctness) against
// an independent oracle (mcConfColor, MC_RISK_WORDS) — never a hardcoded string.
//
// The mcMemoKey test moved to scripts/lib/mc-presentation-module.test.mjs; the
// mcDistributionMarkers and mcLadderRows tests stay here.

test.describe('MC presentation module', () => {
  test('mcDistributionMarkers: low→high order, values/labels track pct, censored rungs drop out', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      const full = mcDistributionMarkers({ p50: 10, p70: 8, p85: 6, p95: 4 });
      const censored = mcDistributionMarkers({ p50: 10, p70: 8, p85: null, p95: null });
      return {
        fullPcts: full.map(m => m.pct),
        fullVals: full.map(m => m.val),
        fullLabels: full.map(m => m.label),
        fullColors: full.map(m => m.color),
        oracleColors: [50, 70, 85, 95].map(pct => mcConfColor(pct)),
        censoredLen: censored.length,
        censoredPcts: censored.map(m => m.pct),
      };
    });

    expect(r.fullPcts).toEqual([50, 70, 85, 95]);
    expect(r.fullVals).toEqual([10, 8, 6, 4]);
    expect(r.fullLabels).toEqual(['50%', '70%', '85%', '95%']);
    expect(r.fullColors).toEqual(r.oracleColors);           // independent oracle: mcConfColor per pct
    expect(r.censoredLen).toBe(2);
    expect(r.censoredPcts).toEqual([50, 70]);                // null rungs filtered out
  });

  test('mcLadderRows: rows in 95→85→70→50 order, each labelled from MC_RISK_WORDS, each carrying its own value', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      const result = { p50: 1, p70: 2, p85: 3, p95: 4 };
      const markup = mcLadderRows(result, (pct: number, val: any) => html`<v data-pct="${pct}">${val}</v>`);
      const div = document.createElement('div');   // detached — never appended to document
      div.innerHTML = String(markup);
      const rows = Array.from(div.querySelectorAll('.mc-result-row'));
      return {
        count: rows.length,
        pctOrder: rows.map(row => {
          const cls = Array.from(row.classList).find(c => /^p\d+$/.test(c));
          return cls ? Number(cls.slice(1)) : null;
        }),
        labels: rows.map(row => row.querySelector('.mc-result-label')?.textContent),
        oracleLabels: [95, 85, 70, 50].map(pct => `${MC_RISK_WORDS[pct].charAt(0).toUpperCase()}${MC_RISK_WORDS[pct].slice(1)} · ${pct}% chance`),
        stubVals: rows.map(row => {
          const v = row.querySelector('v');
          return v ? { pct: Number(v.getAttribute('data-pct')), val: Number(v.textContent) } : null;
        }),
      };
    });

    expect(r.count).toBe(4);
    expect(r.pctOrder).toEqual([95, 85, 70, 50]);            // safest rung first, top-down
    expect(r.labels).toEqual(r.oracleLabels);                // MC_RISK_WORDS is the independent oracle
    // Each row's injected stub carries the SAME pct as its own class, and the value
    // that pct maps to in `result` (result['p' + pct]).
    for (const s of r.stubVals) {
      expect(s).not.toBeNull();
    }
    expect(r.stubVals.map((s: any) => s.pct)).toEqual([95, 85, 70, 50]);
    expect(r.stubVals.map((s: any) => s.val)).toEqual([4, 3, 2, 1]);   // result['p95']..result['p50']
  });

});
