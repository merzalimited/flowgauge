import { test, expect } from '@playwright/test';
import { expandAdvisory, INDEX_HTML } from './_helpers';

// parseJiraDate had a single numeric-slash parser hard-coded to month-first (M/d).
// Correct for the live connector (always US), but it also runs on manually-uploaded
// snapshots, so a day-first (EU) Jira export was silently misparsed — days ≤12 read a
// month off ("05/06" → 6 May instead of 5 Jun), days >12 dropped the whole row
// ("13/01" → month 13 → unparseable). A lone slash date is genuinely ambiguous, but a
// whole column usually isn't: detectSlashDateOrder votes across the dataset (any first
// field >12 ⇒ day-first; any second field >12 ⇒ month-first), defaulting to US when
// there's no signal, and parseJiraDate reads the result from state.slashDateOrder.
//
// Mutation-proof: hard-code state.slashDateOrder back to 'mdy' in the parser → the
// day-first parse + e2e assertions fail; make detectSlashDateOrder always 'mdy' → the
// detection + e2e assertions fail.


test.describe('Numeric slash dates — per-dataset M/d vs d/M auto-detect', () => {
  test('parseJiraDate honours state.slashDateOrder for numeric-slash dates', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const r = await page.evaluate(() => {
      const parse = (s: string, order: 'mdy' | 'dmy') => {
        state.slashDateOrder = order;
        const d = parseJiraDate(s);
        return d ? { mo: d.getMonth(), day: d.getDate(), y: d.getFullYear() } : null;
      };
      return {
        mdy0506: parse('05/06/2025 14:30', 'mdy'),
        dmy0506: parse('05/06/2025 14:30', 'dmy'),
        dmy1301: parse('13/01/2025 14:30', 'dmy'),
        mdy1301: parse('13/01/2025 14:30', 'mdy'),
      };
    });
    expect(r.mdy0506).toEqual({ mo: 4, day: 6, y: 2025 });   // May 6 (month-first)
    expect(r.dmy0506).toEqual({ mo: 5, day: 5, y: 2025 });   // Jun 5 (day-first)
    expect(r.dmy1301).toEqual({ mo: 0, day: 13, y: 2025 });  // Jan 13 (day-first)
    expect(r.mdy1301).toBeNull();                            // day>12 under month-first → unparseable (the old drop)
  });

  test('end-to-end: a DATE-ONLY day-first CSV auto-detects dmy and keeps day>12 rows', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const r = await page.evaluate(() => {
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,13/01/2025,20/01/2025',     // date-only, no time
        'PROJ-2,Story,In Progress,In Progress,05/06/2025,',
      ].join('\n');
      parseCSVFromText(csv, 'eu-dateonly.csv', false);
      const byKey: any = {};
      state.rows.forEach((row: any) => { byKey[row.key] = row; });
      const d1 = byKey['PROJ-1'].created, d2 = byKey['PROJ-2'].created;
      return {
        order: state.slashDateOrder, detection: state.slashDateDetection, n: state.rows.length,
        d1: { mo: d1.getMonth(), day: d1.getDate() },
        d2: { mo: d2.getMonth(), day: d2.getDate() },
      };
    });
    expect(r.detection).toBe('dmy');
    expect(r.order).toBe('dmy');
    expect(r.n).toBe(2);                        // the day>12 date-only row survived (was dropped before)
    expect(r.d1).toEqual({ mo: 0, day: 13 });   // 13 Jan
    expect(r.d2).toEqual({ mo: 5, day: 5 });    // 5 Jun, not 6 May
  });

  test('end-to-end: a day-first CSV auto-detects dmy and stops dropping day>12 rows', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const r = await page.evaluate(() => {
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,13/01/2025 09:00,20/01/2025 09:00',
        'PROJ-2,Story,In Progress,In Progress,05/06/2025 14:30,',
      ].join('\n');
      parseCSVFromText(csv, 'eu.csv', false);   // Papa.parse runs synchronously for string input
      const byKey: any = {};
      state.rows.forEach((row: any) => { byKey[row.key] = row; });
      const d1 = byKey['PROJ-1'].created, d2 = byKey['PROJ-2'].created;
      return {
        order: state.slashDateOrder, detection: state.slashDateDetection, n: state.rows.length,
        d1: { mo: d1.getMonth(), day: d1.getDate() },
        d2: { mo: d2.getMonth(), day: d2.getDate() },
      };
    });
    expect(r.detection).toBe('dmy');
    expect(r.order).toBe('dmy');
    expect(r.n).toBe(2);                        // the day>12 row survived (was dropped before)
    expect(r.d1).toEqual({ mo: 0, day: 13 });   // 13 Jan
    expect(r.d2).toEqual({ mo: 5, day: 5 });    // 5 Jun, not 6 May
  });

  test('end-to-end: an all-≤12 CSV defaults to month-first and shows the ambiguity banner note', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(() => {
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,05/06/2025 09:00,07/06/2025 09:00',
        'PROJ-2,Story,Done,Done,04/03/2025 09:00,06/03/2025 09:00',
      ].join('\n');
      parseCSVFromText(csv, 'ambig.csv', false);
    });
    expect(await page.evaluate(() => state.slashDateDetection)).toBe('ambiguous');
    expect(await page.evaluate(() => state.slashDateOrder)).toBe('mdy');
    await expandAdvisory(page, 'missing-data');
    // The banner tells the user we guessed US month-first and how to disambiguate.
    await expect(page.locator('#pageQualityBanner')).toContainText('ambiguous');
    await expect(page.locator('#pageQualityBanner')).toContainText('US month-first');
    await expect(page.locator('#pageQualityBanner')).not.toContainText('working normally');
  });

  test('end-to-end: a CSV evidencing BOTH orders flags "conflicting" and shows the inconsistent-export banner note', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(() => {
      // PROJ-1's Created (13/01) is day-first-only (first field 13 >12); PROJ-2's
      // Created (01/13) is month-first-only (second field 13 >12) — both orders are
      // evidenced, so the column is internally inconsistent → 'conflicting'.
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,13/01/2025 09:00,15/01/2025 09:00',
        'PROJ-2,Story,Done,Done,01/13/2025 09:00,01/15/2025 09:00',
      ].join('\n');
      parseCSVFromText(csv, 'conflicting.csv', false);
    });
    expect(await page.evaluate(() => state.slashDateDetection)).toBe('conflicting');
    expect(await page.evaluate(() => state.slashDateOrder)).toBe('mdy');
    await expandAdvisory(page, 'missing-data');
    // The 'conflicting' branch must surface its OWN wording — not the 'ambiguous'
    // sentence. 'inconsistent' / 'misparsed or dropped' are unique to the conflicting
    // message; 'ambiguous'/'US month-first' belong only to the sibling branch. Routing
    // 'conflicting' to the ambiguous string would drop these and turn the test red.
    await expect(page.locator('#pageQualityBanner')).toContainText('inconsistent');
    await expect(page.locator('#pageQualityBanner')).toContainText('misparsed or dropped');
  });

  // --- the in-app M/d⇄d/M re-parse toggle -------------------------------

  test('e2e: the banner toggle RE-PARSES the dataset day-first (05/06 → 5 Jun, not 6 May)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(() => {
      state.slashDateOverride = null;
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,05/06/2025 09:00,07/06/2025 09:00',
        'PROJ-2,Story,Done,Done,04/03/2025 09:00,06/03/2025 09:00',
      ].join('\n');
      parseCSVFromText(csv, 'ambig.csv', false);
    });
    await expandAdvisory(page, 'missing-data');
    // Default: ambiguous → month-first; the toggle is shown with month-first active.
    const before = await page.evaluate(() => {
      const r = state.rows.find((x: any) => x.key === 'PROJ-1');
      return { order: state.slashDateOrder, mo: r!.created!.getMonth(), day: r!.created!.getDate() };
    });
    expect(before).toEqual({ order: 'mdy', mo: 4, day: 6 });  // May 6 (month-first)
    await expect(page.locator('#dateOrderMdyBtn')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#dateOrderDmyBtn')).toHaveAttribute('aria-pressed', 'false');
    // Banner copy names the order actually in effect — month-first by default.
    await expect(page.locator('#pageQualityBanner')).toContainText('US month-first');

    // Click day-first → re-parse the SAME dataset.
    await page.locator('#dateOrderDmyBtn').click();
    const after = await page.evaluate(() => {
      const r = state.rows.find((x: any) => x.key === 'PROJ-1');
      return { order: state.slashDateOrder, override: state.slashDateOverride, mo: r!.created!.getMonth(), day: r!.created!.getDate() };
    });
    // Re-parsed day-first: 05/06/2025 → 5 Jun. Mutation (no re-parse / override ignored) → stays May 6 / mdy.
    expect(after).toEqual({ order: 'dmy', override: 'dmy', mo: 5, day: 5 });
    await expect(page.locator('#dateOrderDmyBtn')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#dateOrderMdyBtn')).toHaveAttribute('aria-pressed', 'false');
    // …and the banner copy flips with it: after choosing day-first it must NOT keep
    // claiming "US month-first" beside the now-active Day-first button.
    // Mutation (hard-coded "US month-first") → this pair goes red.
    await expect(page.locator('#pageQualityBanner')).toContainText('day-first');
    await expect(page.locator('#pageQualityBanner')).not.toContainText('US month-first');
  });

  test('persistence: the override is cached and a reload re-parses with it', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await page.evaluate(() => localStorage.clear());
    await page.evaluate(() => {
      state.slashDateOverride = null;
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,05/06/2025 09:00,07/06/2025 09:00',
        'PROJ-2,Story,Done,Done,04/03/2025 09:00,06/03/2025 09:00',
      ].join('\n');
      parseCSVFromText(csv, 'ambig.csv', /* persist */ true);
    });
    await expandAdvisory(page, 'missing-data');
    await page.locator('#dateOrderDmyBtn').click();  // re-parse + persist with persist=true
    // The choice is cached beside the CSV.
    const cached = await page.evaluate(() => localStorage.getItem('flowDash.cachedCsv.dateOrder'));
    expect(cached).toBe('dmy');
    // Simulate a fresh page reload: the in-memory override is gone; loadCachedCsv re-applies
    // the cached one BEFORE parse, so the rehydrated dataset reads day-first.
    const after = await page.evaluate(() => {
      state.slashDateOverride = null;
      loadCachedCsv();
      const r = state.rows.find((x: any) => x.key === 'PROJ-1');
      return { override: state.slashDateOverride, order: state.slashDateOrder, mo: r!.created!.getMonth(), day: r!.created!.getDate() };
    });
    expect(after).toEqual({ override: 'dmy', order: 'dmy', mo: 5, day: 5 });  // 5 Jun after reload
  });

  test('visibility: the toggle is gated to ambiguous/conflicting even when the banner IS shown for another reason', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const H = 'Issue key,Issue Type,Status,Status Category,Created,Resolved,Status Category Changed';
    const probe = async (csv: string) => {
      await page.evaluate((c) => { state.slashDateOverride = null; parseCSVFromText(c, 't.csv', false); }, csv);
      await expandAdvisory(page, 'missing-data');
      return page.evaluate(() => ({
        toggles: document.querySelectorAll('#dateOrderDmyBtn').length,
        bannerShown: (document.getElementById('pageQualityBanner')?.innerText || '').length > 0,
        detection: state.slashDateDetection,
      }));
    };
    // CLEAR day-first (every Created has a >12 first field), BUT also a resolved-hygiene
    // trigger (≥5 completed via SCC, 0% Resolved) so the missing-data banner DOES render.
    // The toggle must still be absent — attributable to the showDateToggle gate (detection
    // 'dmy'), NOT to an empty banner. (Mutation: widening the gate to `detection !== 'none'`
    // would show the toggle here → count 1 → red.)
    const clearRows = Array.from({ length: 6 }, (_, i) =>
      `P-${i + 1},Story,Done,Done,${13 + i}/01/2025 09:00,,${15 + i}/01/2025 09:00`);
    const clear = await probe([H, ...clearRows].join('\n'));
    // Ambiguous (all ≤12) → toggle offered.
    const ambig = await probe([H,
      'P-1,Story,Done,Done,05/06/2025 09:00,07/06/2025 09:00,',
      'P-2,Story,Done,Done,04/03/2025 09:00,06/03/2025 09:00,'].join('\n'));

    expect(clear.detection).toBe('dmy');
    expect(clear.bannerShown).toBe(true);   // banner renders (resolved-hygiene) …
    expect(clear.toggles).toBe(0);          // … but the date toggle is gated out by detection
    expect(ambig.detection).toBe('ambiguous');
    expect(ambig.toggles).toBe(1);          // guessed → toggle offered
  });

  test('snapshot persistence: a saved override is restored on snapshot load', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const result = await page.evaluate(async () => {
      state.slashDateOverride = null;
      const csv = [
        'Issue key,Issue Type,Status,Status Category,Created,Resolved',
        'PROJ-1,Story,Done,Done,05/06/2025 09:00,07/06/2025 09:00',
        'PROJ-2,Story,Done,Done,04/03/2025 09:00,06/03/2025 09:00',
      ].join('\n');
      parseCSVFromText(csv, 'ambig.csv', false);
      // User flips to day-first, then saves a snapshot capturing that choice.
      setSlashDateOverride('dmy');
      const savedOrder = state.slashDateOverride;
      await saveSnapshot('override-test');
      const id = state.currentSnapshotId as string;
      // Simulate moving on: clear the override and re-read month-first.
      state.slashDateOverride = null;
      parseCSVFromText(csv, 'ambig.csv', false);
      const beforeRestore = state.slashDateOrder;       // 'mdy' again
      // Restore the snapshot — the saved override must come back and re-parse day-first.
      await loadSnapshot(id);
      const r = state.rows.find((x: any) => x.key === 'PROJ-1');
      return { savedOrder, beforeRestore, restoredOverride: state.slashDateOverride, restoredOrder: state.slashDateOrder, mo: r!.created!.getMonth(), day: r!.created!.getDate() };
    });
    expect(result.savedOrder).toBe('dmy');
    expect(result.beforeRestore).toBe('mdy');           // genuinely reset before restore (non-vacuous)
    expect(result.restoredOverride).toBe('dmy');
    expect(result.restoredOrder).toBe('dmy');
    expect({ mo: result.mo, day: result.day }).toEqual({ mo: 5, day: 5 });  // 5 Jun — read day-first after restore
  });
});
