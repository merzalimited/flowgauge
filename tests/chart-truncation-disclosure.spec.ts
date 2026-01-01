import { test, expect, type Page } from '@playwright/test';
import { buildAllCharts, figure, INDEX_HTML } from './_helpers';


// The bug (and abandoned) opened-vs-closed flow chart left-truncates to the most
// recent MAX_PERIOD_BUCKETS (1000) via gapFilledPeriodAxis, which sets axis.dropped. Before the
// fix neither renderBugChart nor renderAbandonedChart read that flag, and their card shells had
// no subtitle, so a >1000-day span at DAY granularity silently dropped its oldest bars — the
// exact "a truncated series reads as the full dataset" failure the throughput subtitle already
// discloses. This drives a bug cohort spanning ~5 years, toggles to Days (weekly needs ~19
// years to trip the 1000 cap), and asserts the subtitle now says so out loud.
//
// Mutation it catches: revert the axis.dropped read in renderBugChart → the subtitle stays
// empty even though the oldest history was dropped.
test.describe('bug flow chart discloses 1000-bucket left-truncation', () => {
  test('at Day granularity over a >1000-day span, the bug subtitle discloses the omitted history', async ({ page }) => {
    // > 3 bugs (fewer collapses to a coaching note) whose Created/Resolved span ~5 years.
    // Day-first dates with day > 12 lock DMY parsing; the exact days are irrelevant — only
    // the ~1950-day span matters (at daily granularity gapFilledPeriodAxis fills > 1000
    // interior buckets and drops the oldest).
    const rows = [
      'BUG-1,Bug,Done,Done,15/02/2020,20/02/2020',
      'BUG-2,Bug,Done,Done,15/06/2021,20/06/2021',
      'BUG-3,Bug,Done,Done,15/06/2022,20/06/2022',
      'BUG-4,Bug,Done,Done,15/06/2023,20/06/2023',
      'BUG-5,Bug,Done,Done,15/06/2025,20/06/2025',
    ];
    const csv = ['Issue key,Issue Type,Status,Status Category,Created,Resolved', ...rows].join('\n');

    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles({ name: 'wide-bugs.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await buildAllCharts(page);

    // Sanity: at the WEEKLY default (~283 weeks < 1000) there is nothing to disclose.
    expect((await page.locator('#bugChartSubtitle').textContent() || '').trim()).toBe('');

    // Toggle to Days — now the span is ~1950 daily buckets > the 1000 cap.
    await page.locator('.period-toggle button[data-period="day"]').first().click();
    await buildAllCharts(page);

    const sub = (await page.locator('#bugChartSubtitle').textContent() || '').trim();
    expect(sub).toContain('earlier omitted');
    expect(sub).toMatch(/most recent [\d,]+ days/);

    // Toggling back to Weeks clears the note (no stale disclosure lingers).
    await page.locator('.period-toggle button[data-period="week"]').first().click();
    await buildAllCharts(page);
    expect((await page.locator('#bugChartSubtitle').textContent() || '').trim()).toBe('');
  });

  // The abandoned "over time" chart shares renderBugChart's gap and fix — a separate DOM
  // element (#abandonedChartSubtitle) set by renderAbandonedChart. Its base text is a static
  // description, so the disclosure APPENDS to it (unlike the bug chart, which is blank when
  // there's nothing to disclose). Cancelled/"Won't Do" rows classify as abandoned on a
  // snapshot import (no timeline → crossedCommitment unknowable → the name rule applies).
  test('the abandoned chart, at Day granularity over a >1000-day span, appends the omitted-history note', async ({ page }) => {
    const rows = [
      "AB-1,Story,Cancelled,Done,Won't Do,15/02/2020,20/02/2020",
      "AB-2,Story,Cancelled,Done,Won't Do,15/06/2021,20/06/2021",
      "AB-3,Story,Cancelled,Done,Won't Do,15/06/2022,20/06/2022",
      "AB-4,Story,Cancelled,Done,Won't Do,15/06/2025,20/06/2025",
    ];
    const csv = ['Issue key,Issue Type,Status,Status Category,Resolution,Created,Resolved', ...rows].join('\n');

    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles({ name: 'wide-abandoned.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    // Guard against a vacuous test: the rows MUST classify as abandoned (Cancelled/"Won't Do"
    // via the snapshot name rule), else the chart is empty and the subtitle stays at base for
    // the wrong reason.
    const abandonedCount = await page.evaluate(() => state.filtered.filter((r: any) => isAbandoned(r)).length);
    expect(abandonedCount).toBe(4);

    // The period control lives on the default ("now") tab, so toggle to Day there FIRST,
    // then open the "risk" tab that hosts the abandoned chart so its renderer runs at day
    // granularity (buildAllCharts skips off-tab canvases).
    await page.locator('.period-toggle button[data-period="day"]').first().click();
    await page.locator('button[data-tab="risk"]').click();
    await buildAllCharts(page);

    const sub = (await page.locator('#abandonedChartSubtitle').textContent() || '').trim();
    expect(sub).toContain('Items cancelled after the commitment point'); // base description preserved
    expect(sub).toContain('earlier omitted');                            // truncation clause appended
    expect(sub).toMatch(/most recent [\d,]+ days/);
  });
});

// The CFD builders set .dropped (unit-tested in cfd-departure.spec.ts);
// this proves renderCFDChart READS it and discloses in the footnote + aria, mirroring the
// throughput subtitle. Mutation it catches: drop the footnote/aria append → a >730-day CFD
// draws only the recent window with no note, reading as the full history.
test.describe('CFD footnote discloses 730-day left-truncation', () => {
  test('a 2-band CFD spanning > 730 days discloses the omitted history in the footnote and aria', async ({ page }) => {
    // Snapshot import (no timeline) → 2-band path. One item stays open (In Progress) so the
    // right edge extends to today; the earliest Created is 2020, so the span >> 730 days.
    const rows = [
      'C-1,Story,Done,Done,15/02/2020,20/02/2020',
      'C-2,Story,Done,Done,15/06/2021,20/06/2021',
      'C-3,Story,In Progress,In Progress,15/06/2021,',
    ];
    const csv = ['Issue key,Issue Type,Status,Status Category,Created,Resolved', ...rows].join('\n');

    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles({ name: 'wide-cfd.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await buildAllCharts(page);

    const footnote = (await page.locator('#cfdFootnote').textContent() || '');
    expect(footnote).toContain('most recent 730 days');
    expect(footnote).toContain('earlier omitted');
    const aria = (await page.locator('#cfdChart').getAttribute('aria-label')) || '';
    expect(aria).toContain('earlier omitted');
  });
});

// Fixture F: the weekly bug and abandoned bar charts fade a partial week at either end and name its counted
// days. Each line is [day, items], all finished at 12:00 local and created at 09:00 the same day (Opened and Closed
// carry the same weekly counts), loaded as real rows through the app's loader:
//   week of  2 Feb: Thu 5 Feb 1                  -> first sample 5 Feb, so the week is partial (5 to 8 Feb)
//   week of  9 Feb: 2 + 2 = 4   week of 16 Feb: 3 + 3 = 6   week of 23 Feb: 4 + 4 = 8   (whole weeks)
//   week of  2 Mar: Mon 2 Mar 2, evidence reaches Tue 3 Mar 12:00 (one Updated), so the week is partial (2 to 3 Mar)
const FIXTURE_F_DAYS: Array<[string, number]> = [
  ['2026-02-05', 1], ['2026-02-09', 2], ['2026-02-10', 2], ['2026-02-16', 3], ['2026-02-17', 3],
  ['2026-02-23', 4], ['2026-02-24', 4], ['2026-03-02', 2],
];
const fixtureFCsv = (kind: 'bug' | 'abandoned') => {
  const lines = ['Issue key,Issue Type,Status,Status Category,Resolution,Created,Resolved,Updated'];
  let n = 0;
  for (const [day, items] of FIXTURE_F_DAYS) {
    for (let i = 0; i < items; i++) {
      n++;
      const updated = day === '2026-03-02' && i === items - 1 ? '2026-03-03 12:00' : `${day} 12:00`;
      lines.push(kind === 'bug'
        ? `F-${n},Bug,Done,Done,Done,${day} 09:00,${day} 12:00,${updated}`
        : `F-${n},Story,Cancelled,Done,Won't Do,${day} 09:00,${day} 12:00,${updated}`);
    }
  }
  return lines.join('\n');
};

// What each dataset of a flow bar chart draws: per bar the fill as [r, g, b, alpha] (a canvas normalises any colour to
// '#rrggbb' or 'rgba(...)'), the dataset's border, and the text the tooltip shows for that bar with it active.
const readFlowBars = (page: Page, chartName: string, seriesTokens: string[]) => page.evaluate(({ name, tokens }) => {
  // page declaration gap: MountedChart declares no tooltip, the Chart.js instance the page mounts has it
  const chart = state.charts[name]! as MountedChart<any> & { tooltip: any };
  const probe = document.createElement('canvas').getContext('2d')!;
  const channels = (colour: string) => {
    probe.fillStyle = colour;
    const v = probe.fillStyle;
    if (v.startsWith('#')) return [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16)).concat(1);
    const n = v.match(/[\d.]+/g)!.map(Number);
    return [n[0], n[1], n[2], n.length > 3 ? n[3] : 1];
  };
  const style = getComputedStyle(document.documentElement);
  return chart.data.datasets.map((ds: any, datasetIndex: number) => ({
    label: ds.label,
    counts: ds.data.map((p: any) => p.y),
    fills: ds.data.map((_: any, i: number) => channels(Array.isArray(ds.backgroundColor) ? ds.backgroundColor[i] : ds.backgroundColor)),
    border: channels(ds.borderColor),
    tooltips: chart.getDatasetMeta(datasetIndex).data.map((bar: any, index: number) => {
      chart.tooltip.setActiveElements([{ datasetIndex, index }], { x: bar.x, y: bar.y });
      chart.update('none');
      const { title, beforeBody, body, afterBody, footer } = chart.tooltip;
      return [...title, ...beforeBody, ...body.flatMap((item: any) => [...item.before, ...item.lines, ...item.after]), ...afterBody, ...footer].join(' ');
    }),
    // The series' own colour, from the theme token that names it.
    own: channels(style.getPropertyValue(tokens[datasetIndex]).trim()),
  }));
}, { name: chartName, tokens: seriesTokens });

type FlowBars = Awaited<ReturnType<typeof readFlowBars>>[number];
const expectPartialWeeksMarked = (series: FlowBars) => {
  // Non-vacuity: the hand-counted weeks, five bars.
  expect(series.counts, `${series.label} weekly counts`).toEqual([1, 4, 6, 8, 2]);
  const rgb = (c: number[]) => c.slice(0, 3);
  // Every bar, partial or not, stays in the series' own colour and the border stays that colour at full opacity.
  for (const fill of series.fills) expect.soft(rgb(fill), `${series.label} fill colour`).toEqual(rgb(series.own));
  expect.soft(series.border, `${series.label} border`).toEqual(series.own);
  // A partial week at either end is drawn at a reduced alpha, below the whole weeks' (which are opaque).
  const wholeAlpha = series.fills[1][3];
  expect.soft(wholeAlpha, `${series.label} whole-week alpha`).toBe(1);
  for (const whole of [2, 3]) expect.soft(series.fills[whole][3]).toBe(wholeAlpha);
  for (const end of [0, 4]) {
    expect.soft(series.fills[end][3], `${series.label} partial bar ${end} alpha`).toBeLessThan(wholeAlpha);
    expect.soft(series.fills[end][3], `${series.label} partial bar ${end} alpha`).toBeGreaterThan(0);
  }
  // The tooltip names the days counted: Thu 5 Feb to Sun 8 Feb, and Mon 2 Mar to Tue 3 Mar where the evidence ends.
  expect.soft(series.tooltips[0], `${series.label} first-week tooltip`).toMatch(figure('Partial week: counted 05 Feb 26 to 08 Feb 26.'));
  expect.soft(series.tooltips[4], `${series.label} last-week tooltip`).toMatch(figure('Partial week: counted 02 Mar 26 to 03 Mar 26.'));
  for (const whole of [1, 2, 3]) expect.soft(series.tooltips[whole], `${series.label} whole-week tooltip`).not.toContain('Partial week');
};

test.describe('partial weeks on the weekly flow bar charts', () => {
  const upload = async (page: Page, kind: 'bug' | 'abandoned') => {
    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles({ name: `fixture-f-${kind}.csv`, mimeType: 'text/csv', buffer: Buffer.from(fixtureFCsv(kind)) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  };

  test('bug cadence chart marks partial weeks', async ({ page }) => {
    await upload(page, 'bug');
    await buildAllCharts(page);
    const [opened, closed] = await readFlowBars(page, 'bugs', ['--p95', '--p50']);   // Opened takes the 95th percentile ink, Closed the 50th
    expect(opened.label).toBe('Opened');
    expect(closed.label).toBe('Closed');
    expectPartialWeeksMarked(opened);
    expectPartialWeeksMarked(closed);
  });

  test('bug cadence chart counts no week from after its end when bugs opened before FROM', async ({ page }) => {
    // Four bugs created at 12:00 on Mon 5 to Thu 8 Jan 2026 and completed at 12:00 on Mon 23 to Thu 26 Feb stay selected
    // under FROM Sun 1 Feb, because a delivered row matches by its completion date, so Opened plots the January week.
    // The chart's first covered instant is then the first plotted event, Mon 5 Jan: the weeks from 5 Jan to 16 Feb are whole
    // and no bar is counted from after its own end. The last week's cut depends on the coverage cutoff and is not asserted.
    const days = [5, 6, 7, 8];
    const csv = ['Issue key,Issue Type,Status,Status Category,Resolution,Created,Resolved,Updated',
      ...days.map((day, i) => `B-${i + 1},Bug,Done,Done,Done,2026-01-0${day} 12:00,2026-02-${day + 18} 12:00,2026-02-${day + 18} 12:00`),
    ].join('\n');
    await page.goto(INDEX_HTML);
    await page.locator('#fileInput').setInputFiles({ name: 'bugs-opened-before-from.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await page.locator('#dateFrom').fill('2026-02-01');
    await page.locator('#dateFrom').dispatchEvent('change');
    await buildAllCharts(page);

    const { opened, lines } = await page.evaluate(() => {
      const chart = state.charts.bugs!;
      const afterBody = (chart.options.plugins as any).tooltip.callbacks.afterBody;
      return {
        opened: { label: chart.data.datasets[0].label, counts: chart.data.datasets[0].data.map((p: any) => p.y) },
        lines: chart.data.datasets[0].data.map((_: any, i: number) => afterBody([{ dataIndex: i }]).join(' ')),
      };
    });
    // Non-vacuity: the January week holds the four Opened events, and the weeks run on to the end of February.
    expect(opened.label).toBe('Opened');
    expect(opened.counts[0]).toBe(4);
    expect(lines.length).toBeGreaterThanOrEqual(8);

    const dayOf = (text: string) => Date.parse(text.replace(/^(\d+) (\w+) (\d+)$/, '$1 $2 20$3'));
    lines.forEach((line, i) => {
      const counted = line.match(/counted (\d+ \w+ \d+) to (\d+ \w+ \d+)/);
      if (counted) expect(dayOf(counted[1]), `bar ${i}: ${line}`).toBeLessThanOrEqual(dayOf(counted[2]));
    });
    // Weeks of Mon 5 Jan to Mon 16 Feb are bars 0 to 6.
    for (let i = 0; i <= 6; i++) expect(lines[i], `week ${i} from 5 Jan`).toBe('');
  });

  test('abandoned chart marks partial weeks', async ({ page }) => {
    await upload(page, 'abandoned');
    // Non-vacuity: all 21 rows classify as abandoned (Cancelled / "Won't Do" on a snapshot import).
    expect(await page.evaluate(() => state.filtered.filter((r: any) => isAbandoned(r)).length)).toBe(21);
    await page.locator('button[data-tab="risk"]').click();
    await buildAllCharts(page);
    const [abandoned] = await readFlowBars(page, 'abandoned', ['--p95']);
    expect(abandoned.label).toBe('Abandoned');
    expectPartialWeeksMarked(abandoned);
  });
});
