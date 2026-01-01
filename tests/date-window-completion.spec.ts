import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Guards getDateWindowAnchor(row) — the shared rule behind the global date filter
// (filterRow), the per-chart windows (withinChartWindow) and the preset anchor
// (datasetMaxEventDate). The bug it fixes: those three windowed completed items on
// `resolved || created`, but the canonical completion date is `resolved ||
// statusCategoryChanged` (getCompletionDate). So a Done item with a blank Resolved
// but a populated Status Category Changed (an "SCC-only completion") was windowed by
// its CREATED date — it vanished from a date-scoped chart even though throughput /
// Monte Carlo / getCompleted bucket it at its SCC completion date.
//
// Mutation-proof against both ways the helper can drift:
//   • revert to `resolved || created` (drop the SCC fallback) → the SCC-only item
//     anchors to Created, so anchorCompleted !== sccMs AND it no longer appears in a
//     window covering its completion date → asserts fail.
//   • drop the isCompleted gate (`getCompletionDate(row) || created`) → a WIP row's
//     last category MOVE (its statusCategoryChanged) would wrongly anchor it, so
//     anchorWip flips from Created to SCC → that assert fails.
//   • ungate the Resolved arm only (`resolved || (isCompleted ? scc : null) || created`) → a reopened row (stale Resolved, currently not-completed) anchors on the
//     stale Resolved instead of Created → the reopened-item assertions below fail.


test.describe('getDateWindowAnchor — completed items window by completion date, not created', () => {
  test('SCC-only completion anchors on SCC; WIP anchors on Created; all three windowing sites agree', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      // Deterministic completion rule + neutralise the non-date filters so a
      // synthetic row reaches the date block on its own merits.
      state.completionRule = 'resolutionDone';
      state.childSplitExclusion = 'none';
      state.filterableCols = [];

      const created = new Date(2020, 0, 15); // 15 Jan 2020 — when it was filed
      const scc = new Date(2020, 5, 15);     // 15 Jun 2020 — when it actually finished

      // A Done item with NO Resolved date but a populated Status Category Changed.
      const completedSccOnly = {
        resolved: null, statusCategoryChanged: scc, created,
        resolution: 'Done', status: 'Done', statusCategory: 'Done', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;
      // An in-flight item carrying a statusCategoryChanged (its last category MOVE).
      const wip = {
        resolved: null, statusCategoryChanged: scc, created,
        resolution: '', status: 'In Progress', statusCategory: 'In Progress', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;

      const anchorCompleted = +getDateWindowAnchor(completedSccOnly)!;
      const anchorWip = +getDateWindowAnchor(wip)!;

      // Global date filter (filterRow): window covering the COMPLETION date (Jun)
      // must include it; a window covering only the CREATED date (Jan) must not.
      state.dateRange = { from: new Date(2020, 4, 1), to: new Date(2020, 6, 1) }; // May–Jul
      const inCompletionWindow = filterRow(completedSccOnly);
      state.dateRange = { from: new Date(2020, 0, 1), to: new Date(2020, 1, 1) }; // Jan–Feb
      const inCreatedWindow = filterRow(completedSccOnly);

      // Per-chart window (withinChartWindow) shares the same anchor.
      const chartCompletionWindow = withinChartWindow(completedSccOnly, { from: new Date(2020, 4, 1), to: new Date(2020, 6, 1) });
      const chartCreatedWindow = withinChartWindow(completedSccOnly, { from: new Date(2020, 0, 1), to: new Date(2020, 1, 1) });

      // Preset anchor (datasetMaxEventDate) — the latest "activity" of an SCC-only
      // completion is its completion date, not its creation date.
      state.rows = [completedSccOnly];
      const maxEvent = +datasetMaxEventDate()!;

      return {
        anchorCompleted, anchorWip, maxEvent,
        sccMs: +scc, createdMs: +created,
        inCompletionWindow, inCreatedWindow, chartCompletionWindow, chartCreatedWindow,
      };
    });

    // Core fix: a completed SCC-only item anchors on its completion date (SCC), not Created.
    expect(r.anchorCompleted).toBe(r.sccMs);
    expect(r.anchorCompleted).not.toBe(r.createdMs);
    // Over-broad-fix guard: a WIP row's category-move date must NOT anchor it — it stays on Created.
    expect(r.anchorWip).toBe(r.createdMs);
    expect(r.anchorWip).not.toBe(r.sccMs);
    // The item is visible in a window covering when it finished, hidden in one covering only when it was filed.
    expect(r.inCompletionWindow).toBe(true);
    expect(r.inCreatedWindow).toBe(false);
    // Per-chart windows agree with the global filter.
    expect(r.chartCompletionWindow).toBe(true);
    expect(r.chartCreatedWindow).toBe(false);
    // The preset anchor reads the completion date too.
    expect(r.maxEvent).toBe(r.sccMs);
  });

  // Value-pin: a row with NO resolved, NO statusCategoryChanged
  // AND no created has no anchorable date at all — getDateWindowAnchor returns null and
  // every windowing site must EXCLUDE it (rather than, say, falling back to a fixed
  // timestamp like epoch 0, which would silently sweep dateless rows into every window).
  // The expectations are derived independently of the helper: a row with literally no
  // date field can have no membership in a bounded window, so all three sites are false/null.
  test('a row with no resolved/SCC/created anchors to null and is excluded by all three sites', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      const DAY = 86400000;
      // Neutralise the non-date filters so the row reaches the date block on its merits.
      state.completionRule = 'resolutionDone';
      state.childSplitExclusion = 'none';
      state.filterableCols = [];

      // No completion date AND no creation date — nothing to anchor on.
      const dateless = {
        resolved: null, statusCategoryChanged: null, created: null,
        resolution: '', status: 'Backlog', statusCategory: 'To Do', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;

      const anchor = getDateWindowAnchor(dateless);

      // A bounded window straddling an arbitrary instant; the row carries no date so it
      // cannot fall inside (or outside-by-date) — it is simply unanchorable.
      const anchorInstant = +new Date(2020, 5, 15);
      const win = { from: new Date(anchorInstant - DAY), to: new Date(anchorInstant + DAY) };

      state.dateRange = { from: win.from, to: win.to };
      const filterRowResult = filterRow(dateless);
      const chartResult = withinChartWindow(dateless, win);

      // datasetMaxEventDate over a dataset whose only row is dateless: no event date exists.
      state.rows = [dateless];
      const maxEvent = datasetMaxEventDate();

      return {
        anchorIsNull: anchor === null,
        filterRowResult,
        chartResult,
        maxEventIsNull: maxEvent === null,
      };
    });

    // No anchor → the helper returns null, and the three sites all exclude/skip the row.
    expect(r.anchorIsNull).toBe(true);
    expect(r.filterRowResult).toBe(false);
    expect(r.chartResult).toBe(false);
    expect(r.maxEventIsNull).toBe(true);
  });

  // Value-pin: an ABANDONED item (cancelled after commitment) with
  // a blank Resolved must anchor on CREATED, not on its Status Category Changed. isCompleted
  // short-circuits to false via isAbandoned BEFORE the completionRule switch, so the SCC
  // fallback in getDateWindowAnchor never fires for it. Independence: completionRule is set
  // to 'resolution' (any non-empty resolution = completed) so that WITHOUT the isAbandoned
  // short-circuit this row's non-empty "Won't Do" resolution would mark it completed and
  // anchor it on SCC — the mutation flips createdMs → sccMs. The expected createdMs/sccMs
  // come from the constructed dates, not from the code path.
  test('an abandoned item with no Resolved anchors on Created, not SCC (isAbandoned short-circuit)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      // 'resolution' rule: a non-empty resolution = completed — so absent the isAbandoned
      // short-circuit, "Won't Do" would (wrongly) count as completed and anchor on SCC.
      state.completionRule = 'resolution';

      const created = new Date(2020, 0, 15); // 15 Jan 2020 — filed
      const scc = new Date(2020, 5, 15);     // 15 Jun 2020 — last category move (cancellation)

      const abandoned = {
        resolved: null, statusCategoryChanged: scc, created,
        resolution: "Won't Do", status: 'Cancelled', statusCategory: 'Done', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;

      return {
        anchor: +getDateWindowAnchor(abandoned)!,
        isAbandonedTrue: isAbandoned(abandoned),
        isCompletedFalse: isCompleted(abandoned) === false,
        createdMs: +created,
        sccMs: +scc,
      };
    });

    // Precondition: the row IS abandoned and therefore NOT completed under the active rule.
    expect(r.isAbandonedTrue).toBe(true);
    expect(r.isCompletedFalse).toBe(true);
    // The anchor is Created (filed date), NOT the cancellation's SCC date.
    expect(r.anchor).toBe(r.createdMs);
    expect(r.anchor).not.toBe(r.sccMs);
  });

  // a COMPLETED timeline row (row.flow.completedMs set) anchors on its first-Done
  // completion, in lockstep with getCompletionDate; an ABANDONED timeline row stays on
  // Created even though its flow carries a completedMs (the Resolved/SCC fallback). Mutation
  // targets: dropping the `row.flow.completedMs` branch → completed anchors on resolved
  // (wrong); dropping the `&& isCompleted(row)` gate → abandoned anchors on completedMs (the
  // out-of-scope shift this gate prevents).
  test('a completed flow row anchors on flow.completedMs; an abandoned flow row stays on Created', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.completionRule = 'statusCategory'; // completed = effectiveStatusCategory==='done'
      const created = new Date(2021, 0, 10);
      const firstDone = new Date(2021, 0, 20);
      const resolved = new Date(2021, 1, 28); // later than firstDone — must NOT be the anchor
      const scc = new Date(2021, 1, 28);

      // Completed timeline row: flow.completedMs = first-Done; current status Done.
      const completedFlow = {
        flow: { completedMs: +firstDone }, resolved, statusCategoryChanged: scc, created,
        resolution: 'Done', status: 'Done', statusCategory: 'Done', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;
      // Abandoned timeline row (isCompleted false): flow.completedMs is the Resolved/SCC
      // fallback, NOT a first-Done date — must still anchor on Created. enteredActive=true so
      // crossedCommitment classifies it abandoned (worked then cancelled), not discarded.
      const abandonedFlow = {
        flow: { completedMs: +scc, enteredActive: true }, resolved: null, statusCategoryChanged: scc, created,
        resolution: "Won't Do", status: 'Cancelled', statusCategory: 'Done', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;
      return {
        completedAnchor: +getDateWindowAnchor(completedFlow)!,
        completedIsCompleted: isCompleted(completedFlow),
        abandonedAnchor: +getDateWindowAnchor(abandonedFlow)!,
        abandonedIsAbandoned: isAbandoned(abandonedFlow),
        firstDoneMs: +firstDone, resolvedMs: +resolved, createdMs: +created, sccMs: +scc,
      };
    });

    expect(r.completedIsCompleted).toBe(true);
    expect(r.completedAnchor).toBe(r.firstDoneMs);     // first-Done, not the later Resolved
    expect(r.completedAnchor).not.toBe(r.resolvedMs);
    expect(r.abandonedIsAbandoned).toBe(true);
    expect(r.abandonedAnchor).toBe(r.createdMs);       // gate holds: abandoned → Created
    expect(r.abandonedAnchor).not.toBe(r.sccMs);
  });

  // a REOPENED item: it carries a stale Resolved from a PRIOR resolution but is
  // currently not-completed (empty resolution under the 'resolutionDone' rule, still In
  // Progress). getDateWindowAnchor's isCompleted gate must cover the Resolved arm too, not
  // just the SCC fallback — otherwise a reopened row anchors on its stale Resolved instead
  // of Created, contradicting the function's own "in-flight anchors on Created" rule.
  // Mutation target: reverting to `row.resolved || (isCompleted(row) ? scc : null) || created`
  // ungates the Resolved arm, so the anchor flips to staleResolvedMs — the asserts below fail.
  test('a reopened item (stale Resolved, currently not-completed) anchors on Created, not the stale Resolved', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const r = await page.evaluate(() => {
      state.completionRule = 'resolutionDone'; // empty resolution + In Progress ⇒ isCompleted false
      state.childSplitExclusion = 'none';
      state.filterableCols = [];

      const created = new Date(2020, 0, 15);       // 15 Jan 2020 — filed
      const scc = new Date(2020, 2, 1);            // 1 Mar 2020 — moved into In Progress on reopen
      const staleResolved = new Date(2020, 1, 10); // 10 Feb 2020 — a PRIOR resolution, now stale

      const reopened = {
        resolved: staleResolved, statusCategoryChanged: scc, created,
        resolution: '', status: 'In Progress', statusCategory: 'In Progress', type: 'Story',
      } as Partial<NormalizedIssue> as NormalizedIssue;

      const anchor = +getDateWindowAnchor(reopened)!;

      // A window covering CREATED must include it; a window covering only the stale
      // Resolved date must NOT.
      state.dateRange = { from: new Date(2020, 0, 1), to: new Date(2020, 0, 31) }; // Jan
      const inCreatedWindow = filterRow(reopened);
      state.dateRange = { from: new Date(2020, 1, 1), to: new Date(2020, 1, 29) }; // Feb
      const inStaleResolvedWindow = filterRow(reopened);

      return {
        anchor,
        isCompletedFalse: !isCompleted(reopened),
        createdMs: +created,
        staleResolvedMs: +staleResolved,
        inCreatedWindow,
        inStaleResolvedWindow,
      };
    });

    expect(r.isCompletedFalse).toBe(true);
    expect(r.anchor).toBe(r.createdMs);
    expect(r.anchor).not.toBe(r.staleResolvedMs);
    expect(r.inCreatedWindow).toBe(true);
    expect(r.inStaleResolvedWindow).toBe(false);
  });
});
