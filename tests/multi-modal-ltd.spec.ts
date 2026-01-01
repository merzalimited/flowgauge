import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// ── AI Flow Coach — Layer-1 detector `multiModalLTD` ───────
// A pure SHAPE read of the whole lead-time distribution (NOT a trend like the two
// sibling detectors). It flags two distinct pathologies the canon (Vacanti/AA "Lead
// Time Distributions") teaches to read off the histogram, each routed to its own move:
//   • BIMODAL (>=2 humps + a real valley) -> "you are mixing populations: split by type"
//   • HEAVY-TAIL (one hump, a FEW items far past the body) -> "chase the variability"
// primary='bimodal' takes precedence (disaggregate before hunting special-cause).
//
// Two structural correctness points proven in scripts/lib/multi-modal-ltd.test.mjs:
//   • The right-skew guard is STRUCTURAL: a smoothed monotone-non-increasing histogram has
//     exactly one local max -> bimodal can NEVER fire on a healthy right-skewed LTD (case A).
//   • Heavy-tail needs the THIRD (concentration) gate: ratio AND share rise together on
//     ordinary fat skew, so only tailCountFrac discriminates the "few items dominate" case
//     (C fires) from broad fat skew (D stays null — the dedicated mutation proof of the gate).
//
// All goldens are HAND-COMPUTED against the real percentile/computeAdaptiveHistogram and
// mutation-proven (a broken src line turns a NAMED assertion red — see the // MUTATION notes).
// The pure core detectMultiModalShape(values) is driven directly (the hand-goldenable bar);
// one wrapper test confirms the rows->getLeadTimeSeries->core wiring end-to-end.
//
// The pure shape core's tests (A-NEAR, H) and the wrapper's bimodal test moved to scripts/lib/multi-modal-ltd.test.mjs,
// which also holds an identical copy of the one kept here: the wrapper's heavy-tail end-to-end test.

// ── computeMultiModalLTD — the rows wrapper (universal, reads only lead time) ──
test.describe('computeMultiModalLTD — rows wrapper', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('drives getLeadTimeSeries on snapshot-shaped rows -> same verdict as the pure core', async ({ page }) => {
    // Build case C as completed snapshot rows (leadTime only — no flow/TiS), confirming the
    // rows->getLeadTimeSeries->detectMultiModalShape wiring matches the pure core on the same
    // values, and that the detector degrades to every import path (reads only lead time).
    const r = await page.evaluate(() => {
      state.completionRule = 'resolution';
      // @ts-expect-error — a deliberately null date window, which the lead-time path this test drives never reads
      state.dateRange = null;
      const rows: any[] = [];
      const push = (lt: number, k: number) => {
        for (let i = 0; i < k; i++) {
          const resolved = new Date(2024, 0, 1);
          const created = new Date(resolved.getTime() - lt * 86400000);
          rows.push({ created, resolved, leadTime: lt, resolution: 'Done', status: 'Done', type: 'Story' });
        }
      };
      push(4, 35); push(60, 5);
      state.rows = rows; state.filtered = rows;
      return computeMultiModalLTD(state.filtered);
    });
    expect(r).not.toBeNull();
    expect(r!.primary).toBe('heavy-tail');
    expect(r!.heavyTail.tailCount).toBe(5);
    expect(r!.n).toBe(40);
    // MUTATION: sourcing values from a transition-only field would under-count snapshot rows -> null.
  });
});
