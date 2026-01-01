import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { buildAllCharts, loadDashboard } from './_helpers';

// Item-level duration formatters never read a positive duration as zero: the list panels'
// compact badge (fmtAgeDaysCompact) drops to whole minutes, then "<1m", under an hour, and
// the item detail's Time in Status rows read "<0.1h" under 0.05 hours. Exactly zero still
// reads zero, and hour- and day-scale badges keep their old format.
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
    expect(await page.evaluate(() => fmtAgeDaysCompact(0))).toBe('0h');

    // A delivered item's Done stay is exactly zero: it enters Done at resolution and never leaves.
    // The Time in Status formatter lives inside openItemDetail, so drive the real detail render.
    await page.evaluate(() => {
      const row = state.filtered.find((r: any) => r.key === 'INST-1')!;
      openItemDetail(row, null, { context: 'leadtime', leadTimeDays: row.leadTime });
    });
    const done = page.locator('#detailPanel .detail-tis-row').filter({ has: page.getByText('Done', { exact: true }) });
    await expect(done.locator('.detail-tis-value')).toHaveText('0.0h');
  });

  test('day-scale and hour-scale badges are unchanged', async ({ page }) => {
    await load(page);
    const cases: [number | null, string][] = [
      [null, '—'],
      [5 / 24, '5h'],
      [0.99, '24h'],
      [1, '1d'],
      [3.7, '3d'],
      [42.2, '42d'],
      [10 / 86_400, '<1m'],
      [12.5 / 1440, '12m'],
      [59.9 / 1440, '59m'],
    ];
    const got = await page.evaluate(inputs => inputs.map(d => fmtAgeDaysCompact(d)), cases.map(([d]) => d));
    expect(got).toEqual(cases.map(([, s]) => s));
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
