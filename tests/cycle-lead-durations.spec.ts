import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { figure, INDEX_HTML, expandAdvisory, buildAllCharts, loadDashboard } from './_helpers';
import { fixtureWaitHours, percentileOf } from './_fast-fixture-oracle';

test.describe('Excluded items footnote by input format', () => {
  // The Cycle Time card's excluded-items footnote (renderCycleTimeCard,
  // 19-cycle-time-card.js) hardcoded the SNAPSHOT-only mechanism ("no work-start signal
  // in their TiS data") regardless of state.inputFormat. On a status-transition import,
  // Cycle Time is derived from the transition timeline (row.flow), never [CHART] Time in
  // Status — an item is excluded there because it never left the To Do category, not
  // because a field is missing. The sibling subtitle (line ~70) and the unavailable-state
  // explainer (renderCycleUnavailableHtml) already branch on inputFormat for exactly this
  // reason; this closes the same gap in the rendered-state footnote.
  //
  // Mutation-proof both ways: reverting the ternary to the snapshot literal makes test A's
  // `not.toContain('TiS data')` fail; a broken/inverted ternary that ALWAYS emits the
  // transition copy makes test B's `not.toContain('no recorded move')` fail. Together the
  // two pin both branches so neither direction of mutation survives.
  const SNAPSHOT_PARTIAL_CYCLE = path.resolve(__dirname, '..', 'fixtures', 'jira_partial_cycle.csv');

  const H = 'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,Status Transition.authorEmail,Status Transition.date,Status Transition.from,Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';

  // Month-first dates; every transition/resolved day is > 12 so date-format detection
  // locks M/d unambiguously (same precaution as reopened-rate.spec.ts).
  const dt = (day: number) => `1/${day}/2025 9:00:00`;
  const CREATED = dt(1);

  type Tr = [from: string, to: string, day: number];

  function issueRows(key: string, trs: Tr[], opts: { status: string; resolution: string; resolved: string }): string[] {
    const ids = trs.map((_, i) => `${key}-t${i + 1}`);
    const idList = `"${ids.join(',')}"`;
    return trs.map(([from, to, day], i) =>
      [key, opts.status, opts.resolution, idList, 'Alex', '', dt(day), from, ids[i], to, '', opts.status, opts.resolved, CREATED].join(','),
    );
  }

  const DONE = { status: 'Done', resolution: 'Done', resolved: '' };

  // 3 normal items that DO leave To Do (computable) + 1 item whose recorded transition
  // history stays entirely within To Do-category statuses (Backlog -> To Do) even though
  // its current Status/Resolved say Done — the "resolved via bulk edit without a logged
  // work-start transition" data-completeness gap the copy fix describes. 3 computable of
  // 4 completed = 75% availability (clears the 30% gate AND the 60% low-coverage caveat,
  // so the rendered footnote carries ONLY the excluded-items line, nothing else to confuse
  // the assertion).
  const rows = [
    ...issueRows('NORM-1', [['To Do', 'In Progress', 15], ['In Progress', 'Done', 20]], { ...DONE, resolved: dt(20) }),
    ...issueRows('NORM-2', [['To Do', 'In Progress', 16], ['In Progress', 'Done', 22]], { ...DONE, resolved: dt(22) }),
    ...issueRows('NORM-3', [['To Do', 'In Progress', 17], ['In Progress', 'Done', 24]], { ...DONE, resolved: dt(24) }),
    ...issueRows('BROKEN-1', [['Backlog', 'To Do', 18]], { ...DONE, resolved: dt(26) }),
  ];
  const TRANSITIONS_CSV = [H, ...rows].join('\n');

  test.describe('Cycle Time excluded-items footnote branches on input format', () => {
    test('A. transitions import: footnote cites "no recorded move out of the To Do category", never TiS data', async ({ page }) => {
      await page.goto(INDEX_HTML);
      await expect(page.locator('#fileInput')).toBeAttached();
      await page.locator('#fileInput').setInputFiles({ name: 'broken-commitment.csv', mimeType: 'text/csv', buffer: Buffer.from(TRANSITIONS_CSV) });
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
      expect(await page.evaluate(() => state.inputFormat)).toBe('transitions');
      // Card must be in the RENDERED (not "unavailable") state, else the footnote
      // assertion would be vacuous.
      await expect(page.locator('#cycleScatter')).toBeAttached({ timeout: 10_000 });

      const footnote = page.locator('#cycleFootnote');
      // Precondition: the exclusion genuinely fired (excludedCount > 0), so what
      // follows exercises the real branch, not an empty/absent footnote.
      await expect(footnote).toContainText('items excluded');
      await expect(footnote).toContainText(figure('1 of 4 items excluded'));
      await expect(footnote).toContainText('no recorded move out of the To Do category');
      await expect(footnote).not.toContainText('TiS data');
    });

    test('B. snapshot import (control): footnote keeps the original TiS-field copy', async ({ page }) => {
      await page.goto(INDEX_HTML);
      await expect(page.locator('#fileInput')).toBeAttached();
      await page.locator('#fileInput').setInputFiles(SNAPSHOT_PARTIAL_CYCLE);
      await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
      expect(await page.evaluate(() => state.inputFormat)).toBe('snapshot');
      await expect(page.locator('#cycleScatter')).toBeAttached({ timeout: 10_000 });

      const footnote = page.locator('#cycleFootnote');
      await expect(footnote).toContainText('items excluded');
      await expect(footnote).toContainText('no work-start signal in their TiS data');
      await expect(footnote).not.toContainText('no recorded move out of the To Do category');
    });
  });
});

test.describe('Completion dated before creation', () => {
  // A delivered item whose completion date is earlier than its Created date has no Lead Time: it
  // is counted and explained export-wide (the `completed-before-created` advisory), named on the
  // Lead Time tile's limitation chip, blank in the metrics export and the period list, and the
  // item detail says why.
  //
  // The fixture is the oracle by construction: eight items, seven delivered, exactly one of them
  // (BETA-6, a Bug) completed five days before it was created, one (BETA-7) completed at the very
  // instant it was created (a Lead Time of 0, not a fault), and one still in progress. So the
  // advisory counts 1 of 7, and the Lead Time series holds the other 6.
  //
  // Mutation-proof: drop the registry entry -> the label and chip id are missing; drop the
  // detail line -> the reason is missing; revert the Lead Time guard -> the series holds
  // the reversed key, the export cell reads -5 and the badge "-120h lead".

  const REVERSED = 'BETA-6';
  const HEADER = 'Summary,Issue key,Issue id,Issue Type,Status,Project key,Project name,Priority,Resolution,Assignee,Reporter,Created,Updated,Resolved,Labels,Status Category,Status Category Changed';
  // [key, type, status, status category, Created, Resolved]
  const ITEMS: [string, string, string, string, string, string][] = [
    ['BETA-1', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-03 09:00'],
    ['BETA-2', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-05 09:00'],
    ['BETA-3', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-07 09:00'],
    ['BETA-4', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-09 09:00'],
    ['BETA-5', 'Story', 'Done', 'Done', '2026-05-01 09:00', '2026-05-11 09:00'],
    [REVERSED, 'Bug', 'Done', 'Done', '2026-05-12 09:00', '2026-05-07 09:00'],
    ['BETA-7', 'Story', 'Done', 'Done', '2026-05-09 09:00', '2026-05-09 09:00'],
    ['BETA-8', 'Story', 'In Progress', 'In Progress', '2026-05-10 09:00', ''],
  ];
  const CSV = [
    HEADER,
    ...ITEMS.map(([key, type, status, category, created, resolved], i) =>
      `Item ${i + 1},${key},3000${i + 1},${type},${status},BETA,Beta Project,Medium,${resolved ? 'Done' : ''},Person 1,Person 1,${created},${resolved || created},${resolved},,${category},${resolved || created}`),
  ].join('\n');

  async function loadCsv(page: Page): Promise<void> {
    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles({ name: 'completed-before-created.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
    await expect.poll(() => page.evaluate(() => state.rows.length)).toBe(8);
    await expect(page.locator('#dashboardContent')).toBeVisible();
  }

  test.describe('an item completed before its Created date', () => {
    test('an item completed before its Created date is counted, explained and left out of Lead Time', async ({ page }) => {
      await loadCsv(page);

      // Typed out here, never read from the page: the spec is the independent oracle for the wording.
      const LABEL = '1 delivered item was completed before it was created';
      const labels = await page.evaluate(() => getActiveAdvisories().map(a => a.label));
      expect(labels).toContain(LABEL);

      await expandAdvisory(page, 'completed-before-created');
      const banner = page.locator('#pageCompletedBeforeCreatedBanner');
      await expect(banner).toContainText('Some items were completed before they were created');
      await expect(banner).toContainText('1 delivered item out of 7 in this export has a completion date earlier than its Created date, so no Lead Time can be worked out for it.');
      await expect(banner).toContainText('It is left out of the Lead Time figures, including the Lead Time tiles and the Lead Time card, and its Lead Time is blank in the metrics export.');
      await expect(banner).toContainText('Check those dates in the source, then reload the data.');

      // The Lead Time tile names the advisory on its limitation chip.
      const chip = page.locator('#kpiRow button.limit-chip[data-limit-surface="kpi:lead"]');
      await expect(chip).toHaveAttribute('data-limit-ids', /(^| )completed-before-created( |$)/);

      // Seven delivered items, one of them reversed: six Lead Times, none of them the reversed key.
      const lead = await page.evaluate(() => getLeadTimeSeries(state.filtered).series.map(s => s.row.key));
      expect(lead).toHaveLength(6);
      expect(lead).not.toContain(REVERSED);

      // The metrics export leaves the reversed item's Lead Time cell blank.
      const csv = await page.evaluate(() => buildMetricsCsv());
      const cells = await page.evaluate(csv => {
        const rows = (window as any).Papa.parse(csv, { header: true }).data;
        return Object.fromEntries(rows.map((r: any) => [r.Key, r['Lead Time (days)']]));
      }, csv);
      expect(cells[REVERSED]).toBe('');
    });

    test('the period list and item detail show no Lead Time and say why', async ({ page }) => {
      await loadCsv(page);
      const panel = page.locator('#detailPanel');

      await page.evaluate(key => {
        const row = state.rows.find((r: any) => r.key === key)!;
        openPeriodListPanel('throughput', bucketDate(getCompletionDate(row)!, state.throughputPeriod).getTime());
      }, REVERSED);
      const item = panel.locator(`.blocked-item[data-key="${REVERSED}"]`);
      await expect(item).toBeVisible();
      await expect(item.locator('.blocked-item-age')).toHaveText('');

      await item.click();
      await expect(panel.locator('.detail-age-value')).toHaveText(/^—/);
      await expect(panel.locator('.detail-age-context')).toContainText(/not computable[^.]*earlier than the Created date/);
    });
  });
});

test.describe('Item duration badges', () => {
  // Item-level duration formatters never read a positive duration as zero: the list panels'
  // compact badge (fmtAgeDaysCompact) drops to whole minutes, then "<1m", under an hour, and
  // the item detail's Time in Status rows read "<0.1h" under 0.05 hours. Exactly zero still
  // reads zero, and hour- and day-scale badges keep their old format.
  // The badge formatter's own cases are in scripts/lib/cycle-time-records.test.mjs.
  const INSTANT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_instant.csv');
  const FAST_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast.csv');

  function toMs(s: string): number {
    const [date, time] = s.split(' ');
    const [m, d, y] = date.split('/').map(Number);
    const [h, mi, sec] = time.split(':').map(Number);
    return Date.UTC(y, m - 1, d, h, mi, sec);
  }

  // Oracle straight from the fixture's own timestamps: per item, its lead time in seconds
  // (Created to Resolved) and each status stay in seconds (from one transition to the next).
  function fixtureItems(csv = INSTANT_CSV) {
    const items = new Map<string, { created: number; leadSec: number; stays: Map<string, number> }>();
    const transitions = new Map<string, { at: number; from: string }[]>();
    for (const line of fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1)) {
      const cells = line.replace(/"[^"]*"/g, 'ids').split(',');
      const [key, at, from, resolved, created] = [cells[0], cells[6], cells[7], cells[12], cells[13]];
      items.set(key, { created: toMs(created), leadSec: (toMs(resolved) - toMs(created)) / 1000, stays: new Map() });
      transitions.set(key, [...(transitions.get(key) || []), { at: toMs(at), from }]);
    }
    for (const [key, list] of transitions) {
      list.sort((a, b) => a.at - b.at);
      let since = items.get(key)!.created;
      for (const t of list) {
        items.get(key)!.stays.set(t.from, (t.at - since) / 1000);
        since = t.at;
      }
    }
    return items;
  }

  async function load(page: Page) {
    await loadDashboard(page, INSTANT_CSV);
  }

  test.describe('Item-level durations never read positive time as zero', () => {
    test('fast work never reads as zero in item badges or Time in Status rows', async ({ page }) => {
      const items = fixtureItems();
      for (const [, it] of items) expect(it.leadSec, 'fixture premise: every lead is 1 to 3 minutes').toBeGreaterThanOrEqual(60);
      await load(page);
      await buildAllCharts(page);

      // The tallest Throughput bar, clicked through Chart.js' onClick as a real bar click is.
      const bar = await page.evaluate(() => {
        const chart = state.charts.throughput as MountedChart<{ y: number }> & {
          options: { onClick: (event: unknown, elements: { datasetIndex: number; index: number }[], chart: MountedChart) => void };
        };
        const bars = chart.data.datasets[0].data;
        const index = bars.reduce((best: number, p: any, i: number) => (p.y > bars[best].y ? i : best), 0);
        chart.options.onClick({}, [{ datasetIndex: 0, index }], chart);
        return bars[index].y;
      });
      expect(bar, 'fixture premise: a non-empty Throughput bar').toBeGreaterThan(0);
      const panel = page.locator('#detailPanel');
      await expect(panel).toHaveClass(/open/);
      const rows = panel.locator('.blocked-item');
      await expect(rows).toHaveCount(bar);
      const keys = await rows.evaluateAll(els => els.map(el => el.getAttribute('data-key')!));
      for (const key of keys) {
        const badge = panel.locator(`.blocked-item[data-key="${key}"] .blocked-item-age`);
        await expect(badge).toHaveText(`${Math.floor(items.get(key)!.leadSec / 60)}m lead`);
      }

      const key = keys[0];
      const it = items.get(key)!;
      await panel.locator(`.blocked-item[data-key="${key}"]`).click();
      // Each stay the CSV's transitions bound (To Do, In Progress) is positive and under 0.05 hours.
      expect(it.stays.size, 'fixture premise: the To Do and In Progress stays').toBe(2);
      for (const [status, sec] of it.stays) {
        expect(sec, 'fixture premise: each stay positive').toBeGreaterThan(0);
        expect(sec / 3600, 'fixture premise: each stay under 0.05 hours').toBeLessThan(0.05);
        const value = panel.locator('.detail-tis-row').filter({ has: page.getByText(status, { exact: true }) }).locator('.detail-tis-value');
        await expect(value).toHaveText('<0.1h');
      }
    });

    test('an exactly-zero duration still reads zero', async ({ page }) => {
      await load(page);
      // A delivered item's Done stay is exactly zero: it enters Done at resolution and never leaves.
      // The Time in Status formatter lives inside openItemDetail, so drive the real detail render.
      await page.evaluate(() => {
        const row = state.filtered.find((r: any) => r.key === 'INST-1')!;
        openItemDetail(row, null, { context: 'leadtime', leadTimeDays: row.leadTime });
      });
      const done = page.locator('#detailPanel .detail-tis-row').filter({ has: page.getByText('Done', { exact: true }) });
      await expect(done.locator('.detail-tis-value')).toHaveText('0.0h');
    });

    test('day-scale Time in Status rows are unchanged', async ({ page }) => {
      // fmtDays lives inside openItemDetail, so drive real detail renders on a fixture whose
      // own timestamps give one item an hour-scale To Do stay and another a day-scale one.
      const items = fixtureItems(FAST_CSV);
      const hourStayDays = items.get('FAST-1')!.stays.get('To Do')! / 86_400;
      const dayStayDays = items.get('FAST-16')!.stays.get('To Do')! / 86_400;
      expect(hourStayDays * 24, 'fixture premise: FAST-1 To Do stay is hour-scale').toBeGreaterThan(0.05);
      expect(hourStayDays, 'fixture premise: FAST-1 To Do stay is under a day').toBeLessThan(1);
      expect(dayStayDays, 'fixture premise: FAST-16 To Do stay is at least a day').toBeGreaterThanOrEqual(1);

      await loadDashboard(page, FAST_CSV);

      const cases: [string, string][] = [
        ['FAST-1', `${(hourStayDays * 24).toFixed(1)}h`],
        ['FAST-16', `${dayStayDays.toFixed(1)}d`],
      ];
      for (const [key, expected] of cases) {
        await page.evaluate(k => {
          const row = state.filtered.find((r: any) => r.key === k)!;
          openItemDetail(row, null, { context: 'leadtime', leadTimeDays: row.leadTime });
        }, key);
        const todo = page.locator('#detailPanel .detail-tis-row').filter({ has: page.getByText('To Do', { exact: true }) });
        await expect(todo.locator('.detail-tis-value')).toHaveText(expected);
      }
    });
  });
});

test.describe('Wait Time units', () => {
  // A team whose waits are under one day reads Wait Time and its export in hours.
  // The Coach guide names no unit. Day-scale and all-zero waiting remain in days.
  const WAIT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_wait.csv');
  const DAY_WAIT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_day_wait.csv');
  const PINNED_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_pinned.csv');

  async function load(page: Page, csv: string) {
    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles(csv);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 15_000 });
  }

  test.describe('Wait Time reads hours when its own 85th percentile is under a day', () => {
    const wait = fixtureWaitHours(WAIT_CSV, ['Ready for Review']);
    const hours = [...wait.values()];
    const median = percentileOf(hours, 50).toFixed(1);

    test('the Wait tile headline and its KPI-row export text read hours', async ({ page }) => {
      expect(percentileOf(hours, 85), 'fixture premise: the wait 85th percentile is under one day').toBeLessThan(24);
      expect(Math.min(...hours), 'fixture premise: every item waits').toBeGreaterThan(0);
      await load(page, WAIT_CSV);

      const tile = page.locator('#kpiRow .pred-wait');
      await expect(tile.locator('.kpi-unit')).toHaveText('hours');
      await expect(tile.locator('.kpi-value')).toHaveText(`${median}hours`);

      const text = await page.evaluate(() => kpiRowText(buildPredictabilityKpis(computeKpiContext()).find(k => k.id === 'wait')!).text);
      expect(text).toBe(`${median} hours`);
    });

    test('the Coach Wait Time guide names no unit', async ({ page }) => {
      await load(page, WAIT_CSV);

      await page.locator('.tab-strip button[data-tab="coach"]').click();
      await page.locator('.coach-view-btn[data-coach-view="guides"]').click();
      await page.locator('.coach-guide-nav[data-coach-guide-id="wait-time"]').click();
      const guide = page.locator('.coach-guide[data-coach-guide-id="wait-time"]');
      await expect(guide).toContainText('shows the waiting as time');
      await expect(guide).not.toContainText('waiting in days');
    });
  });

  test.describe('Wait Time keeps days exactly as before', () => {
    test('a day-scale board reads its Wait median in days', async ({ page }) => {
      const wait = fixtureWaitHours(DAY_WAIT_CSV, ['Ready for Review']);
      const days = [...wait.values()].map(h => h / 24);
      expect(percentileOf(days, 85), 'fixture premise: the wait 85th percentile is at least one day').toBeGreaterThanOrEqual(1);
      await load(page, DAY_WAIT_CSV);

      const tile = page.locator('#kpiRow .pred-wait');
      await expect(tile.locator('.kpi-unit')).toHaveText('days');
      // Oracle: the one-decimal days literals the tile shows in days mode.
      await expect(tile.locator('.kpi-value')).toHaveText(`${percentileOf(days, 50).toFixed(1)}days`);
    });

    test('a board that records no waiting reads 0.0 days, not hours', async ({ page }) => {
      // Mid-flow returns to To Do count as waiting too, so the premise checks both.
      const hours = [...fixtureWaitHours(PINNED_CSV, ['Ready for Review', 'To Do']).values()];
      expect(hours.length, 'fixture premise: delivered items').toBeGreaterThan(0);
      expect(hours.every(h => h === 0), 'fixture premise: every wait is zero').toBe(true);
      await load(page, PINNED_CSV);

      const tile = page.locator('#kpiRow .pred-wait');
      await expect(tile.locator('.kpi-unit')).toHaveText('days');
      await expect(tile.locator('.kpi-value')).toHaveText('0.0days');
    });
  });
});
