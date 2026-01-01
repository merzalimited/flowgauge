import { test, expect } from '@playwright/test';
import path from 'path';
import { buildAllCharts, loadDashboard } from './_helpers';

// Guards the transition WIP "live commitment-age" tick. The flow engine caps a WIP
// item's open interval at the normalize-time `now` (flow.asOf) and refresh() never
// re-normalizes — so a transition age would FREEZE for a page left open while the
// calendar-age fallback ticked live (two clocks on one aging chart). getCommitmentAge
// extends a still-open committed item's age to the LIVE `now` it's called with, by
// adding (now − flow.asOf). Unlike the old active-age, the commitment clock ticks for
// EVERY committed WIP item regardless of current status (no active-only gate);
// never-committed and resolved items have no commitment age at all.
const TRANSITIONS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

test.describe('Transition WIP commitment-age ticks against the live now', () => {
  test('real transition rows carry flow.asOf on WIP and null when resolved (wiring)', async ({ page }) => {
    await loadDashboard(page, TRANSITIONS_CSV);
    await buildAllCharts(page);

    const r = await page.evaluate(() => {
      const by = (k: string) => state.rows.find((x: any) => x.key === k);
      const wip = by('TEAM-4')!;      // committed, not resolved
      const done = by('TEAM-1')!;     // resolved
      return {
        wipAsOfType: typeof wip.flow!.asOf,
        wipResolved: wip.flow!.resolved,
        doneAsOf: done.flow!.asOf,
        doneResolved: done.flow!.resolved,
      };
    });

    expect(r.wipResolved).toBe(false);
    expect(r.wipAsOfType).toBe('number');   // a live clock to extend against
    expect(r.doneResolved).toBe(true);
    expect(r.doneAsOf).toBeNull();          // resolved → no open interval
  });

  // VALUE-PIN: the live tick must reach the RENDERED chart,
  // not just the pure getCommitmentAge function. renderAgingChart maps each WIP row
  // through getCommitmentAge(r, now) with a live `now`, so a committed transition
  // item's plotted dot EXTENDS past the frozen engine value flow.ageDays (capped at
  // normalize-time flow.asOf). If the renderer instead read flow.ageDays directly,
  // the dot would freeze and stop ticking for a page left open.
  test('the rendered aging dot extends past the frozen flow.ageDays via the live tick (not the engine value)', async ({ page }) => {
    await loadDashboard(page, TRANSITIONS_CSV);
    await buildAllCharts(page);

    await page.evaluate(() => {
      state.activeTab = 'risk';
      applyActiveTab();
    });
    await buildAllCharts(page);

    const r = await page.evaluate(() => {
      const DAY = 86400000;
      const wip = state.rows.find((x: any) => x.key === 'TEAM-4')!; // committed, not resolved
      const frozen = wip.flow!.ageDays; // the engine value the renderer must NOT freeze at

      // Backdate flow.asOf by a KNOWN, large offset so the live extension is
      // measurable and unmistakable: (renderNow − asOf) ≈ EXTRA days. The expected
      // bar = frozen + EXTRA is derived OUTSIDE the renderer (we set EXTRA and read
      // flow.ageDays), so this can't pass on a frozen renderer.
      const EXTRA_DAYS = 40;
      wip.flow!.asOf = Date.now() - EXTRA_DAYS * DAY;

      // Drive the real aging chart with just this committed WIP row.
      state.activeTab = 'risk';
      applyActiveTab();
      state.filtered = [wip];
      renderAgingChart();

      const pts = state.charts.aging!.data.datasets[0].data as any[];
      const p = pts.find((q: any) => q.key === 'TEAM-4');
      return { frozen, EXTRA_DAYS, plotted: p ? p.y : null, estimated: p ? p.estimated : null };
    });

    // Sanity: a real committed WIP item carries a non-trivial engine age.
    expect(r.frozen).toBeGreaterThan(1);
    // The plotted dot is the LIVE-extended age, ~EXTRA_DAYS beyond the frozen value.
    expect(r.plotted).toBeCloseTo(r.frozen! + r.EXTRA_DAYS, 1);
    // Crucially, it EXCEEDS the frozen engine value — the live extension was applied,
    // it did not freeze at flow.ageDays. (Half a day of slack well under EXTRA_DAYS.)
    expect(r.plotted).toBeGreaterThan(r.frozen! + r.EXTRA_DAYS - 0.5);
    // Not the calendar-age fallback (a commitment-aged dot is not flagged estimated).
    expect(r.estimated).toBe(false);
  });
});
