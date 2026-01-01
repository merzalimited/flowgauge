import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// The CFD departure pool's abandoned arm must not read raw
// `r.statusCategoryChanged` with NO fallback. A transition export lacking the "Status
// Category Changed" column leaves an abandoned row with resolved=null AND
// statusCategoryChanged=null, so the old code's departure map returned null for it —
// the cancelled item never left the in-flight pool, permanently inflating the 2-band
// WIP that the cfd-dysfunction detector analyses (a false-fire risk for the "work in progress
// has been climbing" advisory).
//
// The fix routes the abandoned arm through getCompletionDate(r) || r.updated — the
// same completion resolver + fallback 09-abandoned-signals.js already uses for its
// cancellation date — so the item departs on r.updated instead of being stuck forever.
//
// Rows are built as TRANSITION-import rows (state.inputFormat = 'transitions',
// row.flow.enteredActive = true) so effectiveStatusCategory resolves 'abandoned' via
// crossedCommitment's rung-1 (the timeline flag), matching how a real no-SCC
// transition export is classified — never a hand-forced raw statusCategory string.

test.describe('CFD abandoned departure without Status Category Changed', () => {
  test('a no-SCC abandoned row still departs the in-flight pool, on r.updated', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.dateRange = { from: null, to: null };
      state.inputFormat = 'transitions';
      // 'Cancelled' seeds as the 'abandoned' category regardless of the raw Status
      // Category column (categorizeStatusForFallback) — the transition-import
      // resolver keys statusCategoriesById by status NAME.
      state.statusCategoriesById = { 'In Progress': 'active', Done: 'done', Cancelled: 'abandoned' };

      const rows = [
        // A: genuine WIP, still in flight — arrives Jan 1, never departs.
        {
          created: new Date(2025, 0, 1), resolved: null, statusCategoryChanged: null,
          updated: new Date(2025, 0, 1), status: 'In Progress', statusCategory: 'In Progress',
          flow: { enteredActive: true },
        },
        // B: completed — arrives Jan 2, departs Jan 6 (Resolved).
        {
          created: new Date(2025, 0, 2), resolved: new Date(2025, 0, 6), statusCategoryChanged: null,
          updated: new Date(2025, 0, 6), status: 'Done', statusCategory: 'Done',
          flow: { enteredActive: true },
        },
        // C: abandoned, NO Status Category Changed column (the bug shape) — but it DID
        // cross commitment (flow.enteredActive), so effectiveStatusCategory === 'abandoned'.
        // resolved is also null (a cancelled item's Resolved is frequently blank too).
        // Only r.updated carries the cancellation date.
        {
          created: new Date(2025, 0, 3), resolved: null, statusCategoryChanged: null,
          updated: new Date(2025, 0, 10), status: 'Cancelled', statusCategory: 'Done',
          flow: { enteredActive: true },
        },
        // D: same no-SCC abandoned shape, a second cancelled row, cancelled Jan 12.
        {
          created: new Date(2025, 0, 4), resolved: null, statusCategoryChanged: null,
          updated: new Date(2025, 0, 12), status: 'Cancelled', statusCategory: 'Done',
          flow: { enteredActive: true },
        },
      ] as unknown as NormalizedIssue[];

      const abandonedFlags = rows.map(row => isAbandoned(row));
      const buckets = cfdDailyBuckets(rows)!;
      const last = buckets[buckets.length - 1];
      return {
        abandonedFlags,
        finalCreated: last.created,
        finalDone: last.done,
        finalWithdrawn: last.withdrawn,
        finalWip: last.wip,
      };
    });

    // Precondition: C and D really do classify as abandoned (crossed commitment, then
    // cancelled) — otherwise the scenario doesn't exercise the bug at all.
    expect(r.abandonedFlags).toEqual([false, false, true, true]);

    // Independent hand-count (a fact about the constructed data, not the code's own
    // arithmetic): 4 created. B completed. C and D are cancelled and MUST depart on
    // r.updated (Jan 10 / Jan 12) even with no SCC — leaving ONLY A (true WIP) in flight.
    // True still-in-flight count = N created (4) − N departed (B, C, D = 3) = 1.
    expect(r.finalCreated).toBe(4);
    expect(r.finalDone).toBe(1);          // B only
    expect(r.finalWithdrawn).toBe(2);     // C + D, via the r.updated fallback
    expect(r.finalWip).toBe(1);           // only A remains — NOT 3 (C/D pinned forever)
  });

  // Mutation-proof at the advisory layer: a dataset engineered so the ONLY reason the
  // in-flight band would look like it's climbing is the no-SCC cancellations getting
  // stuck in the pool forever. With the fix they depart normally (on r.updated, one day
  // after creation) so true WIP stays flat at 1 and wip-creep never fires. Reverting to
  // the old `r.statusCategoryChanged`-only read pins EVERY cancelled row in the WIP band
  // permanently: since none of them ever departs, cfdDailyBuckets' "still some WIP?"
  // heuristic also extends the right edge all the way to `Date.now()`, so the dataset is
  // anchored close to today (the base date is 55 days before now) — the pinned pool
  // climbs steadily inside the trailing 42-day window the advisory actually inspects and
  // trips the wip-creep growth/relative thresholds on data with no genuine bottleneck.
  test('the cfd-dysfunction advisory does not false-fire wip-creep from no-SCC cancellations', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.inputFormat = 'transitions';
      const DAY = 86400000;
      // Anchor near Date.now() (not a fixed calendar date): the reverted-bug's own
      // "still some WIP? extend to now" heuristic only lands the pinned growth inside
      // detectCfdDysfunction's trailing 42-day window when the dataset sits there too.
      const base = Date.now() - 55 * DAY;
      const at = (d: number) => new Date(base + d * DAY);

      const rows: any[] = [];
      // 50 days of steady flow: one item created AND completed same-day, every day —
      // real (active) WIP contributes nothing to the pool at all.
      // Alongside it, one no-SCC abandoned item created each day, departing (under the
      // fix) one day later on r.updated — true steady-state WIP from these stays flat
      // at 1, never climbing.
      for (let d = 0; d < 50; d++) {
        rows.push({
          created: at(d), resolved: at(d), statusCategoryChanged: null, updated: at(d),
          status: 'Done', statusCategory: 'Done', flow: { enteredActive: true },
        });
        rows.push({
          created: at(d), resolved: null, statusCategoryChanged: null, updated: at(d + 1),
          status: 'Cancelled', statusCategory: 'Done', flow: { enteredActive: true },
        });
      }

      state.rows = rows;
      // Fresh object identity busts the cfd-dysfunction advisory's memo (keyed on
      // state.rows + state.statusCategoriesById identity).
      state.statusCategoriesById = { 'In Progress': 'active', Done: 'done', Cancelled: 'abandoned' };
      const advisory = computeAdvisory('cfd-dysfunction') as CfdDysfunctionResult | null;
      return {
        advisory,
        hasCreep: !!(advisory && advisory.signals.some(s => s.kind === 'wip-creep')),
      };
    });

    expect(r.hasCreep).toBe(false);
  });
});
