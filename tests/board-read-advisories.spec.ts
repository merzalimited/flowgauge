import { test, expect, Page } from '@playwright/test';
import path from 'path';
import { INDEX_HTML, expandAdvisory, sharedPageDescribe } from './_helpers';
import { SIMPLE_CONFIG, oneBoard, connectAndLoadBoard } from './_live-helpers';

test.describe('Time zone shift warning', () => {
  // TIMEZONE-SHIFT ADVISORY.
  //
  // The ambient browser timezone IS the detector's second input (alongside the raw cell
  // string) and is exactly the quantity under measurement, so it must be pinned for every
  // test in this block — never inherited from the CI runner's UTC default. The detector's
  // hand-built cases are pinned in scripts/lib/timezone-shift-advisory.test.mjs.
  test.use({ timezoneId: 'Pacific/Auckland' });

  const fx = (name: string) => path.resolve(__dirname, '..', 'fixtures', name);

  async function loadFresh(page: Page, fixture: string) {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    await page.locator('#fileInput').setInputFiles(fixture);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  }

  sharedPageDescribe('timezone-shift — wiring (fixtures/jira_offset_timestamps.csv)', (page) => loadFresh(page, fx('jira_offset_timestamps.csv')), (getPage) => {
    // Golden values hand-computed independently from the fixture bytes (not captured from
    // the detector): 11 offset-bearing cells across the 3 rows (Created, Status Category
    // Changed, Resolved where present, Status Transition.date), of which 6 cross a day
    // boundary in Pacific/Auckland — the +0300 stamps at local hour >= 15:00.
    test('detectTimezoneShift returns the hand-computed {shifted, offsetCells} on the real fixture', async () => {
      const page = getPage();
      const r = await page.evaluate(() => detectTimezoneShift(state.rawRows));
      expect(r).toEqual({ shifted: 6, offsetCells: 11 });
    });

    test('the advisory is reachable through the tray seam', async () => {
      const page = getPage();
      const advisories = await page.evaluate(() => getActiveAdvisories());
      const tz = advisories.find(a => a.id === 'timezone-shift');
      expect(tz).toBeTruthy();
      expect(tz!.label).toBe('Some dates land on a different day in your timezone');
    });
  });

  // Review finding: this entry must gate on header-recognition exactly like its `date-parse`
  // sibling. When the headers weren't recognised nothing is day-bucketed, so claiming the day
  // edges are off is noise on a board that computed nothing.
  test.describe('timezone-shift — suppressed under header-recognition', () => {
    test('an unrecognised-header export does not fire, even carrying a shifting offset cell', async ({ page }) => {
      await loadFresh(page, fx('jira_localized_headers.csv'));
      const r = await page.evaluate(() => {
        // Inject a cell that DOES cross a day boundary in Auckland. Rebind rather than push:
        // the registry memoises on state.rawRows by identity, so a mutation in place would be
        // served the pre-injection value and this test would prove nothing.
        state.rawRows = [...state.rawRows, { Erstellt: '2025-05-28T23:30:00.000+0300' }];
        return {
          headerRecognitionFired: computeAdvisory('header-recognition') !== null,
          bare: detectTimezoneShift(state.rawRows),
          gated: computeAdvisory('timezone-shift'),
        };
      });
      expect(r.headerRecognitionFired).toBe(true);
      expect(r.bare).toEqual({ shifted: 1, offsetCells: 1 });   // the input WOULD fire on its own...
      expect(r.gated).toBeNull();                               // ...but header-recognition owns this file
    });
  });
});

test.describe('Statuses off the board warning', () => {
  const TRANSITIONS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

  // The off-board ("unmapped statuses") advisory fires on the LIVE board path only:
  // when an issue sits in a status that is NOT a column on the chosen board, the seed
  // auto-places it by guessing, and this advisory surfaces that guess for review.
  // Detection is a pure read over the existing fromBoardColumn flag (set in
  // normalizeRows only when liveBoardConfig is present), so the load-bearing gate is
  // state.liveBoardConfig — without it every CSV status would false-fire. These prove
  // the gate, the count>0 filter, the registry wiring, and the dismiss → bell path.
  const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();

  // The shared 3-column To Do/In Progress/Done board. Two statuses an issue touches
  // are NOT columns on it:
  //  • 'On Hold'  — OB-2's CURRENT status → off-board WITH work (count 1) → must fire.
  //  • 'Limbo'    — OB-1 only PASSED THROUGH it (ended Done) → off-board, count 0 → excluded.
  const CONFIG = SIMPLE_CONFIG;

  const ISSUES = {
    partial: false,
    errors: [],
    issues: [
      { key: 'OB-1', fields: { summary: 'Shipped', issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: D(1, 1), resolutiondate: D(1, 9), flagged: false },
        changelog: { histories: [
          { created: D(1, 2), items: [{ field: 'status', fromString: 'To Do', toString: 'Limbo' }] },
          { created: D(1, 3), items: [{ field: 'status', fromString: 'Limbo', toString: 'In Progress' }] },
          { created: D(1, 9), items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
        ] } },
      { key: 'OB-2', fields: { summary: 'Parked', issuetype: 'Story', status: 'On Hold', statusCategory: 'In Progress', created: D(1, 4), flagged: false },
        changelog: { histories: [
          { created: D(1, 5), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
          { created: D(1, 7), items: [{ field: 'status', fromString: 'In Progress', toString: 'On Hold' }] },
        ] } },
    ],
  };

  function stubTauri(page: import('@playwright/test').Page, opts: Record<string, unknown> = {}) {
    return page.addInitScript((o) => {
      (window as any).__TAURI__ = {
        core: {
          invoke: async (cmd: string) => {
            if (cmd === 'jira_connect') return { displayName: 'Test User' };
            if (cmd === 'jira_projects') return { values: [{ id: '1', key: 'TEAM', name: 'Team Project' }] };
            if (cmd === 'jira_boards') return (o as any).boards || { values: [] };
            if (cmd === 'jira_board_config') return (o as any).boardConfig || null;
            if (cmd === 'jira_fetch') return (o as any).fetch || { issues: [] };
            if (cmd === 'jira_disconnect') return null;
            return null;
          },
        },
      };
    }, opts as unknown as Record<string, unknown>);
  }

  test.describe('Off-board statuses advisory — live board path', () => {
    let pageErrors: string[];
    test.beforeEach(async ({ page }) => {
      pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await stubTauri(page, { boards: oneBoard(), boardConfig: CONFIG, fetch: ISSUES });
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      await connectAndLoadBoard(page);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
      // The first-load board-setup disclosure FOLDS these off-board statuses into itself; confirm
      // the workflow (as saving the stage editor would) so the STANDALONE off-board advisory — the
      // surface these tests target — is raised, then expand it from the bell, where it starts. The
      // folding itself is covered in board-disclosure.spec.
      await page.evaluate(() => {
        persistWorkflowDefinition(state.workflowDefinition, state.workflowDefStorageKey);
        refresh();
      });
      await expandAdvisory(page, 'off-board-statuses');
      await expect(page.locator('#offBoardBanner')).toBeVisible();
      expect(pageErrors, pageErrors.join('\n')).toEqual([]);
    });

    test('fires, names the off-board status, and opens the stage editor', async ({ page }) => {
      const banner = page.locator('#offBoardBanner');
      await expect(banner).toBeVisible();
      // Names the status that holds work but isn't a board column…
      await expect(page.locator('#pageOffBoardBanner')).toContainText('On Hold');
      // …and (n === 1) reads grammatically.
      await expect(page.locator('#offBoardBanner .pb-headline')).toContainText("isn't on your board");
      // The primary action opens the workflow stage editor.
      await page.click('#offBoardReview');
      await expect(page.locator('#stageEditorModal')).toHaveClass(/open/);
    });

    test('detector excludes board columns and count-0 history; registry lists it', async ({ page }) => {
      const m = await page.evaluate(() => ({
        off: detectOffBoardStatuses().map((o: any) => ({ name: o.name, count: o.count })),
        // The FULL detected set (name → flag + count) — so the exclusions below are proven
        // to come from the flag / count filter, not from a status simply being absent.
        detected: Object.fromEntries(state.detectedStatusIds.map((s: any) => [s.name || s.id, { board: !!s.fromBoardColumn, count: s.count }])),
        active: getActiveAdvisories().map((a: any) => a.id),
      }));
      // Only the off-board status that currently HOLDS work surfaces.
      expect(m.off).toEqual([{ name: 'On Hold', count: 1 }]);
      // 'Limbo' WAS detected from history (it's in the set), off-board, but count 0 (only
      // passed through) → it's the count>0 filter, not absence, that drops it.
      expect(m.detected['Limbo'], 'Limbo should be detected off-board with count 0').toEqual({ board: false, count: 0 });
      expect(m.off.map((o: any) => o.name)).not.toContain('Limbo');
      // 'In Progress' WAS visited (it's in the set) and is a real board column → excluded
      // because fromBoardColumn is true, not because it's missing.
      expect(m.detected['In Progress'], 'In Progress should be a detected board column').toMatchObject({ board: true });
      expect(m.off.map((o: any) => o.name)).not.toContain('In Progress');
      // It enters the notifications registry, so it tucks into the bell on dismissal.
      expect(m.active).toContain('off-board-statuses');
    });

    test('dismiss tucks it into the notifications bell', async ({ page }) => {
      await expect(page.locator('#offBoardBanner')).toBeVisible();
      await page.click('#offBoardDismiss');
      await expect(page.locator('#offBoardBanner')).toHaveCount(0);   // gone from the page
      await expect(page.locator('#notifBell')).toBeVisible();          // collapsed into the bell
      const tucked = await page.evaluate(() =>
        getTuckedAdvisories().map((a: any) => a.id),
      );
      expect(tucked).toContain('off-board-statuses');
    });
  });

  test.describe('Off-board statuses advisory — never fires off the live board path', () => {
    // The load-bearing gate: a CSV/transition import sets NO liveBoardConfig, so although
    // none of its statuses is fromBoardColumn, the advisory must stay silent. Without the
    // liveBoardConfig guard every CSV status would false-fire as "off-board".
    test('a transition CSV (no board) never shows the banner', async ({ page }) => {
      await page.goto(INDEX_HTML, { waitUntil: 'load' });
      await page.locator('#fileInput').setInputFiles(TRANSITIONS_CSV);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
      const m = await page.evaluate(() => ({
        board: state.liveBoardConfig,
        off: detectOffBoardStatuses(),
        // Statuses that currently hold work — these are exactly what WOULD fire if the
        // liveBoardConfig gate were removed (none is fromBoardColumn on a CSV import). Proving
        // there's at least one keeps this a real gate test, not a trivially-empty pass.
        liveCandidates: state.detectedStatusIds.filter((s: any) => !s.fromBoardColumn && (s.count || 0) > 0).length,
        active: getActiveAdvisories().map((a: any) => a.id),
      }));
      expect(m.board).toBeNull();
      expect(m.liveCandidates, 'fixture must hold count>0 statuses so the gate is what suppresses the advisory').toBeGreaterThan(0);
      expect(m.off).toEqual([]);
      expect(m.active).not.toContain('off-board-statuses');
      await expect(page.locator('#offBoardBanner')).toHaveCount(0);
    });
  });
});
