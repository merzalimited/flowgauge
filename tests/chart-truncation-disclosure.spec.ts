import { test, expect, type Page } from '@playwright/test';
import { buildAllCharts, figure, INDEX_HTML, uploadCsv } from './_helpers';


// Weekly bug flow keeps the most recent 1,000 weeks and discloses omitted history.
test.describe('bug flow chart discloses 1000-bucket left-truncation', () => {
  test('Weekly bug flow discloses omitted weeks and clears the note on a shorter range', async ({ page }) => {
    const rows = [
      'BUG-1,Bug,Done,Done,15/02/2000,20/02/2000',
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

    const subtitle = page.locator('#bugChartSubtitle');
    await expect(subtitle).toContainText(/most recent 1,?000 weeks/);
    await expect(subtitle).toContainText('earlier omitted');
    await page.locator('#filtersToggle').click();
    await page.locator('#dateFrom').fill('2021-01-01');
    await page.locator('#dateFrom').dispatchEvent('change');
    await page.locator('#filtersClose').click();
    await buildAllCharts(page);
    await expect(subtitle).toHaveText('');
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

// The CFD builders set .dropped (unit-tested in scripts/lib/cfd-bands.test.mjs);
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
    const [opened, closed] = await readFlowBars(page, 'bugs', ['--chart-opened', '--chart-closed']);
    expect(opened.label).toBe('Opened');
    expect(closed.label).toBe('Closed');
    expectPartialWeeksMarked(opened);
    expectPartialWeeksMarked(closed);
  });

  test('bug cadence chart counts no week from after its end when bugs opened before FROM', async ({ page }) => {
    // January openings are carried into February and all four close in the last week.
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

    const { opened, closed, lines } = await page.evaluate(() => {
      const chart = state.charts.bugs!;
      const afterBody = (chart.options.plugins as any).tooltip.callbacks.afterBody;
      return {
        opened: { label: chart.data.datasets[0].label, counts: chart.data.datasets[0].data.map((p: any) => p.y) },
        closed: chart.data.datasets[1].data.map((p: any) => p.y),
        lines: chart.data.datasets[0].data.map((_: any, i: number) => afterBody([{ dataIndex: i }]).join(' ')),
      };
    });
    expect(opened.label).toBe('Opened');
    expect(opened.counts).toEqual([0, 0, 0, 0, 0]);
    expect(closed).toEqual([0, 0, 0, 0, 4]);
    await page.locator('#bugCardBody [data-kpi-action="quality-flow"]').click();
    await expect(page.locator('#detailPanel')).toContainText(figure('Start 4'));
    await expect(page.locator('#detailPanel')).toContainText(figure('End 0'));

    const dayOf = (text: string) => Date.parse(text.replace(/^(\d+) (\w+) (\d+)$/, '$1 $2 20$3'));
    lines.forEach((line, i) => {
      const counted = line.match(/counted (\d+ \w+ \d+) to (\d+ \w+ \d+)/);
      if (counted) expect(dayOf(counted[1]), `bar ${i}: ${line}`).toBeLessThanOrEqual(dayOf(counted[2]));
    });
    for (let i = 1; i <= 3; i++) expect(lines[i], `whole week ${i}`).toBe('');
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

const setQuietWindow = async (page: Page) => {
  await page.locator('#dateFrom').fill('2026-06-01');
  await page.locator('#dateFrom').dispatchEvent('change');
  await page.locator('#dateTo').fill('2026-06-14');
  await page.locator('#dateTo').dispatchEvent('change');
  // The bug chart is built only once its card nears the viewport.
  await page.locator('#bugCardBody').scrollIntoViewIfNeeded();
};

const narrowToPersonA = async (page: Page) => {
  await page.locator('#filtersToggle').click();
  const assignee = page.locator('#controlsCollapsible .multi-select[data-col="assignee"]');
  await assignee.getByRole('button', { name: 'None', exact: true }).click();
  await assignee.getByRole('checkbox', { name: 'Person A' }).check();
  await page.locator('#filtersClose').click();
};

// A 1 to 14 June window over the given bugs, between two delivered Stories that give it evidence.
const uploadQuietWindow = async (page: Page, bugRows: string[]) => {
  const csv = ['Issue key,Issue Type,Status,Status Category,Created,Resolved',
    'S-1,Story,Done,Done,2026-05-01,2026-06-03',
    'S-2,Story,Done,Done,2026-05-01,2026-06-14',
    ...bugRows,
  ].join('\n');
  await uploadCsv(page, { name: 'quiet-bugs.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await setQuietWindow(page);
};

test.describe('bug backlog in a quiet window', () => {
  const openMayBugs = (count: number) => Array.from({ length: count }, (_, i) => `B-${i + 1},Bug,To Do,To Do,2026-05-0${i + 4},`);
  const openMayBugsKeyed = (keys: string[]) => keys.map((key, i) => `${key},Bug,To Do,To Do,2026-05-0${i + 4},`);

  // One page takes the datasets in turn, so each is ordered or asserted so the one before it cannot satisfy it.
  test('quiet window keeps the backlog closed for three known bugs, an unsafe balance or repeated keys', async ({ page }) => {
    const soft = expect.configure({ soft: true });
    const card = page.locator('#bugCardBody');
    const backlog = page.locator('button[data-quality-mode="backlog"]');
    const weeks = page.locator('#bugWeeks');
    const scope = page.locator('#bugChartScope');
    const refused = async (message: string | RegExp) => {
      await soft(card).toContainText(message);
      await soft(backlog).toBeDisabled();
      await soft(weeks).toBeHidden();
    };
    const tooFew = 'Too few bugs in this view';
    // For a card already drawn: a short wait lets every missing sentence be listed within the test's time limit.
    const settled = expect.configure({ soft: true, timeout: 500 });
    const refusedForKeys = async () => {
      await refused(/Too few bugs in this view|keep this chart closed/);
      await settled(card).toContainText('Repeated or missing issue keys keep this chart closed.');
      await settled(card).toContainText('Without distinct keys, bugs already open before these dates cannot be counted. Load unique item identities and reload.');
      await settled(card).not.toContainText(tooFew);
    };
    await page.goto(INDEX_HTML);

    // Rows without a key cannot be told apart as distinct bugs. First on the fresh page.
    // new behaviour: with more than three rows carried in, the keys are named as the cause.
    await uploadQuietWindow(page, openMayBugsKeyed(['', '', '', '']));
    await refusedForKeys();

    // A Done bug with no Resolved date leaves the balance unknown; with four open bugs carried in, the dates are the reason.
    // The dataset above also says the backlog is unavailable, for its keys; only this one names the dates.
    await uploadQuietWindow(page, [...openMayBugs(4), 'B-9,Bug,Done,Done,2026-04-06,']);
    await soft(scope).toContainText('missing opening or exit dates');
    await refused(/Too few bugs in this view|keep this chart closed/);
    await settled(card).toContainText('Bugs with missing opening or exit dates keep this chart closed.');
    await settled(card).not.toContainText(tooFew);

    // The April bug takes the file past three bugs, so the chart's own card is what renders.
    // Its balance is known, unlike the dataset above.
    await uploadQuietWindow(page, [...openMayBugs(3), 'B-9,Bug,Done,Done,2026-04-06,2026-04-13']);
    await soft(scope).not.toContainText('Backlog unavailable');
    await refused(tooFew);

    // existing behaviour: the bugs in view still size the chart when the balance is unknown.
    // Two opened and two closed inside the window; the April bug has no Resolved date, so the balance is unknown.
    await uploadQuietWindow(page, [
      'B-1,Bug,To Do,To Do,2026-06-03,',
      'B-2,Bug,To Do,To Do,2026-06-10,',
      'B-3,Bug,Done,Done,2026-05-04,2026-06-04',
      'B-4,Bug,Done,Done,2026-05-05,2026-06-11',
      'B-9,Bug,Done,Done,2026-04-06,',
    ]);
    await soft(scope).toContainText(figure('2 opened · 2 closed · Net 0'));
    await soft(weeks).toBeVisible();
    await soft(scope).toContainText('Backlog unavailable');
    await soft(backlog).toBeDisabled();

    // Five rows for four bugs, so a balance of 5 would be wrong. It follows the weekly chart above.
    await uploadQuietWindow(page, openMayBugsKeyed(['B-1', 'B-1', 'B-2', 'B-3', 'B-4']));
    await refusedForKeys();

    // new behaviour: two carried rows are too few whatever their keys, and no affected row was opened or delivered
    // in the window, so Bug rate carries no row note.
    await uploadQuietWindow(page, [
      ...openMayBugsKeyed(['B-1', 'B-1']),
      'B-8,Bug,Done,Done,2026-04-06,2026-04-13',
      'B-9,Bug,Done,Done,2026-04-07,2026-04-14',
    ]);
    await refused(tooFew);
    const bugRate = page.locator('[data-signal="bug-rate"]');
    await soft(bugRate.locator('.quality-signal-value')).toHaveText('0.0%');
    await soft(bugRate.locator('.quality-signal-note')).not.toContainText('Counts rows');
    await soft(bugRate.locator('.kpi-tile-action')).toHaveAccessibleName('Bug rate, 0.0%. Inspect items');
  });

  // new behaviour
  test('repeated bug keys name the cause wherever the balance would show', async ({ page }) => {
    const soft = expect.configure({ soft: true });
    // For a view already drawn: a short wait lets every surface be reached and listed within the test's time limit.
    const settled = expect.configure({ soft: true, timeout: 500 });
    const panel = page.locator('#detailPanel');
    const summary = panel.locator('.detail-panel-summary');
    const scope = page.locator('#bugChartScope');
    const keyGap = 'Backlog unavailable: 2 bug rows with repeated or missing issue keys, so one bug can count more than once. Load unique item identities and reload.';
    const rowNote = 'Counts rows: 2 with repeated or missing issue keys';
    const tiles = {
      open: page.locator('#bugCardStats .tile-open'),
      closed: page.locator('#bugCardStats .tile-closed'),
      rate: page.locator('[data-signal="bug-rate"]'),
    };
    const close = async () => {
      await page.keyboard.press('Escape');
      await expect(panel).toHaveAttribute('aria-hidden', 'true');
    };
    const expectTile = async (tile: keyof typeof tiles, name: string, affected: boolean) => {
      const reading = affected ? `${name}. ${rowNote}` : name;
      await settled(tiles[tile].locator('.kpi-tile-action'), `${tile} tile name`).toHaveAccessibleName(`${reading}. Inspect items`);
      const note = settled(tiles[tile].locator('.quality-signal-note'), `${tile} tile note`);
      if (affected) await note.toContainText(rowNote);
      else await note.not.toContainText('Counts rows');
    };
    // Every place the balance would show names the keys and prints no balance.
    const expectWithheld = async () => {
      await settled(scope, 'scope line').toContainText(keyGap);
      await settled(scope, 'scope line').not.toContainText('Start ');
      await settled(page.locator('button[data-quality-mode="backlog"]')).toBeDisabled();

      await page.locator('#bugWeeks').click();
      await settled(panel, 'week list').toContainText(keyGap);
      await settled(panel, 'week list').not.toContainText('open at end');
      await panel.locator('.blocked-item').first().click();
      await settled(panel, 'week panel').toContainText(keyGap);
      await settled(panel, 'week panel').not.toContainText('Opening stock');
      await settled(panel, 'week panel').not.toContainText('Closing stock');
      await close();

      await page.locator('#bugCardBody [data-kpi-action="quality-flow"]').click();
      await settled(panel, 'chart info panel').toContainText(keyGap);
      await settled(panel, 'chart info panel').not.toContainText('Start ');
      await close();

      await tiles.closed.locator('.kpi-tile-action').click();
      await settled(panel, 'Bugs closed panel').toContainText(keyGap);
      await close();
    };
    await page.goto(INDEX_HTML);

    await uploadQuietWindow(page, [
      ...['B-1', 'B-1', 'B-2', 'B-3', 'B-4'].map((key, i) => `${key},Bug,To Do,To Do,2026-06-0${i + 2},`),
      'N-1,,To Do,To Do,2026-06-07,',
    ]);
    await soft(scope).toContainText(figure('5 opened · 0 closed'));
    await expectTile('open', 'Open bugs now, 5', true);
    await expectTile('closed', 'Bugs closed in the window, 0', false);
    await expectTile('rate', 'Bug rate, ≥ 250.0%', true);
    await settled(tiles.rate.locator('.quality-signal-note')).toContainText(figure('5 opened / 2 delivered'));
    await expectWithheld();

    const nextStep = `${rowNote}. Load unique item identities and reload.`;
    await tiles.open.locator('.kpi-tile-action').click();
    await settled(summary, 'open-bug list').toContainText(nextStep);
    await panel.getByRole('button', { name: /list statuses/i }).click();
    await settled(summary, 'List statuses panel').toContainText(nextStep);
    await close();

    await uploadQuietWindow(page, [
      'B-1,Bug,Done,Done,2026-05-04,2026-06-03',
      'B-1,Bug,Done,Done,2026-05-05,2026-06-03',
      ...[2, 3, 4, 5].map(n => `B-${n},Bug,To Do,To Do,2026-06-0${n + 2},`),
    ]);
    await soft(scope).toContainText(figure('4 opened · 2 closed'));
    await expectTile('open', 'Open bugs now, 4', false);
    await expectTile('closed', 'Bugs closed in the window, 2', true);
    await expectTile('rate', 'Bug rate, 100.0%', true);
    await settled(tiles.rate.locator('.quality-signal-note')).toContainText(figure('4 bugs created in this window / 4 delivered items'));
    await settled(tiles.rate.locator('.quality-signal-note')).toContainText(`can exceed 100%. ${rowNote}.`);
    await expectWithheld();
  });

  // new behaviour
  // Mutation proof: drop the note from the whole open count → the tile, open list and statuses panel lose it.
  test('a blank-key bug row in a status-history CSV is noted on the open bug count alone', async ({ page }) => {
    const soft = expect.configure({ soft: true });
    // For a view already drawn: a short wait lets every surface be reached and listed within the test's time limit.
    const settled = expect.configure({ soft: true, timeout: 500 });
    const panel = page.locator('#detailPanel');
    const summary = panel.locator('.detail-panel-summary');
    const openTile = page.locator('#bugCardStats .tile-open');
    const note = 'Not counted: 1 open bug row in the file with no issue key';
    const noneCounted = 'No open bugs among counted rows';
    const close = async () => {
      await page.keyboard.press('Escape');
      await expect(panel).toHaveAttribute('aria-hidden', 'true');
    };
    // Each keyed bug is one history row; the last bug row has no key, and the story was delivered on 9 June.
    const upload = async (bugRow: (day: number) => string) => {
      const csv = ['Issue key,Issue Type,Status,Status Category,Created,Resolved,Status Transition.date,Status Transition.from,Status Transition.to',
        ...[2, 3, 4, 5].map((day, i) => `B-${i + 1},Bug,${bugRow(day)}`),
        ',Bug,To Do,To Do,2026-06-06,,,,',
        'S-1,Story,Done,Done,2026-06-01,2026-06-09,2026-06-09 12:00,To Do,Done',
      ].join('\n');
      await uploadCsv(page, { name: 'bug-history.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
      await page.locator('#bugCardBody').scrollIntoViewIfNeeded();
    };
    await page.goto(INDEX_HTML);

    await upload(day => `To Do,To Do,2026-06-0${day},,,,`);
    await soft(page.locator('#bugChartScope')).toContainText('Backlog unavailable: 1 bug row in the file with no issue key');
    await settled(page.locator('button[data-quality-mode="backlog"]')).toBeDisabled();
    await settled(openTile.locator('.quality-signal-note')).toContainText(note);
    await settled(openTile.locator('.kpi-tile-action')).toHaveAccessibleName(`Open bugs now, 4. ${note}. Inspect items`);
    for (const other of [page.locator('#bugCardStats .tile-closed'), page.locator('[data-signal="bug-rate"]')]) {
      await expect(other.locator('.quality-signal-note')).toBeVisible();
      await settled(other).not.toContainText('Not counted');
      await settled(other.locator('.kpi-tile-action')).not.toHaveAccessibleName(/Not counted/);
    }
    await openTile.locator('.kpi-tile-action').click();
    await settled(summary, 'open-bug list').toContainText(note);
    await panel.getByRole('button', { name: /list statuses/i }).click();
    await settled(summary, 'List statuses panel').toContainText(note);
    await panel.locator('.blocked-item').filter({ hasText: 'To Do' }).click();
    await expect(panel).toContainText('Open bugs · To Do');
    await settled(summary, 'To Do list').not.toContainText('Not counted');
    await close();

    // Every keyed bug is now done, so only the row with no key is still open.
    await upload(day => `Shipped,Done,2026-06-0${day},2026-06-05 12:00,2026-06-05 12:00,To Do,Shipped`);
    await soft(openTile.locator('.quality-stat-value')).toHaveText('0');
    await settled(openTile.locator('.quality-signal-note')).toContainText(noneCounted);
    await settled(openTile.locator('.quality-signal-note')).toContainText(note);
    await openTile.locator('.kpi-tile-action').click();
    await settled(panel.locator('.detail-panel-body > p').first(), 'open categories').toContainText(noneCounted);
    await settled(panel.locator('.detail-empty'), 'empty list').toContainText(noneCounted);
    await settled(panel.locator('.card-empty'), 'empty chart').toContainText(noneCounted);
    await settled(summary, 'empty open-bug list').toContainText(note);
    for (const absent of ['No open bugs across all dates', 'No open bugs in the current filter', 'No open bugs in this view']) {
      await settled(openTile).not.toContainText(absent);
      await settled(panel).not.toContainText(absent);
    }
  });

  // new behaviour
  // Mutation proof: drop the sentence from the "Bug tracking gap" card → the card gives only the too-few-bugs reason.
  test('a blank-key bug row in a status-history CSV is named when filters leave too few bugs to chart', async ({ page }) => {
    // Four keyed bugs, three of them Person A's, and one done bug row with no key that the open tile cannot name.
    const csv = ['Issue key,Issue Type,Status,Status Category,Assignee,Created,Resolved,Status Transition.date,Status Transition.from,Status Transition.to',
      ...['Person A', 'Person A', 'Person A', 'Person B'].map((assignee, i) => `B-${i + 1},Bug,To Do,To Do,${assignee},2026-06-0${i + 2},,,,`),
      ',Bug,Done,Done,Person B,2026-06-06,2026-06-08,,,',
      'S-1,Story,Done,Done,Person A,2026-06-01,2026-06-09,2026-06-09 12:00,To Do,Done',
    ].join('\n');
    const card = page.locator('#bugCardBody');
    await page.goto(INDEX_HTML);
    await uploadCsv(page, { name: 'bug-history.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await card.scrollIntoViewIfNeeded();
    await expect(card).not.toContainText('Bug tracking gap.');

    await narrowToPersonA(page);

    await expect(card).toContainText('Bug tracking gap.');
    await expect(card).toContainText('Backlog unavailable: 1 bug row in the file with no issue key, so the backlog could miss a bug. Load unique item identities and reload.');
  });

  // new behaviour
  // Mutation proof: count no carried bugs while an unkeyed row withholds the balance → Weekly closes with the missing-keys message.
  test('an unkeyed status-history bug row withholds the backlog and leaves Weekly open in a quiet window', async ({ page }) => {
    const soft = expect.configure({ soft: true });
    // For a card already drawn: a short wait lets every missing figure be listed within the test's time limit.
    const settled = expect.configure({ soft: true, timeout: 500 });
    // Three keyed bugs carried in and one opened in the window, and one done bug row with no key.
    const csv = ['Issue key,Issue Type,Status,Status Category,Assignee,Created,Resolved,Status Transition.date,Status Transition.from,Status Transition.to',
      ...['2026-05-04', '2026-05-05', '2026-05-06', '2026-06-10'].map((created, i) => `B-${i + 1},Bug,To Do,To Do,Person A,${created},,,,`),
      ',Bug,Done,Done,Person B,2026-05-08,2026-05-20,,,',
      'S-1,Story,Done,Done,Person A,2026-05-01,2026-06-03,2026-06-03 12:00,To Do,Done',
      'S-2,Story,Done,Done,Person A,2026-05-01,2026-06-14,2026-06-14 12:00,To Do,Done',
    ].join('\n');
    const scope = page.locator('#bugChartScope');
    await page.goto(INDEX_HTML);
    await uploadCsv(page, { name: 'bug-history.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await setQuietWindow(page);
    await narrowToPersonA(page);

    await soft(page.locator('#bugWeeks')).toBeVisible();
    await settled(scope).toContainText(figure('1 opened · 0 closed · Net +1'));
    await settled(scope).toContainText('Backlog unavailable: 1 bug row in the file with no issue key');
    await settled(page.locator('button[data-quality-mode="weekly"]')).toBeEnabled();
    await settled(page.locator('button[data-quality-mode="backlog"]')).toBeDisabled();
  });

  // new behaviour
  // Mutation proof: put the old reason choice back → the chart blames issue keys or too few bugs.
  test('missing or reversed dates or a reopen are named when they keep the quiet-window bug chart closed', async ({ page }) => {
    const soft = expect.configure({ soft: true });
    // For a card already drawn: a short wait lets every wrong reason be listed within the test's time limit.
    const settled = expect.configure({ soft: true, timeout: 500 });
    const scope = page.locator('#bugChartScope');
    const message = page.locator('.chart-wrap:has(#bugChart) + .card-empty');
    const rest = 'Bugs already open before these dates cannot be counted. Check dates and status history, then reload.';
    const missing = `Bugs with missing opening or exit dates keep this chart closed. ${rest}`;
    const reversed = `Bugs with reversed dates or a reopen keep this chart closed. ${rest}`;
    const both = `Bugs with missing opening or exit dates, reversed dates or a reopen keep this chart closed. ${rest}`;

    const open = (n: number) => `B-${n},Bug,To Do,To Do,2026-05-0${n + 3},,,,`;
    const fourOpen = [1, 2, 3, 4].map(open);
    const noCreated = 'B-5,Bug,To Do,To Do,,,,,';
    // Done and back again before the window, so the bug is open and reopened.
    const reopened = (n: number) => [
      `B-${n},Bug,To Do,To Do,2026-05-0${n + 3},,2026-05-10 12:00,To Do,Done`,
      `B-${n},Bug,To Do,To Do,2026-05-0${n + 3},,2026-05-11 12:00,Done,To Do`,
    ];
    // A 1 to 14 June window over the given status-history bug rows, between two delivered Stories.
    const upload = async (bugRows: string[], { clearFrom = false } = {}) => {
      const csv = ['Issue key,Issue Type,Status,Status Category,Created,Resolved,Status Transition.date,Status Transition.from,Status Transition.to',
        'S-1,Story,Done,Done,2026-05-01,2026-06-03,2026-06-03 12:00,To Do,Done',
        'S-2,Story,Done,Done,2026-05-01,2026-06-14,2026-06-14 12:00,To Do,Done',
        ...bugRows,
      ].join('\n');
      await uploadCsv(page, { name: 'bug-history.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
      await setQuietWindow(page);
      if (clearFrom) {
        await page.locator('#dateFrom').fill('');
        await page.locator('#dateFrom').dispatchEvent('change');
      }
    };
    // The scope line's counts and key note tell each upload from the one before it.
    const expectClosed = async (label: string, gap: string, reason: string, unkeyed = false) => {
      await soft(scope, label).toContainText(figure(gap));
      if (unkeyed) await soft(scope, label).toContainText('1 bug row in the file with no issue key');
      else await soft(scope, label).not.toContainText('no issue key');
      await settled(message, label).toHaveText(reason);
      await settled(page.locator('#bugWeeks'), label).toBeHidden();
      await settled(page.locator('button[data-quality-mode="weekly"]'), label).toBeDisabled();
      await settled(page.locator('button[data-quality-mode="backlog"]'), label).toBeDisabled();
    };
    await page.goto(INDEX_HTML);

    // In this order, neighbouring datasets expect different reasons.
    const unkeyedRow = ',Bug,Done,Done,2026-05-08,2026-05-20,,,';
    const datasets = [
      { label: 'missing, with an unkeyed row', rows: [...fourOpen, noCreated, unkeyedRow], gap: '1 bug with missing opening or exit dates', reason: missing, unkeyed: true },
      { label: 'reversed', rows: [...fourOpen, 'B-5,Bug,Done,Done,2026-05-20,2026-05-10,,,'], gap: '1 bug with reversed dates or a reopen', reason: reversed },
      { label: 'both, with an unkeyed row', rows: [...fourOpen, noCreated, ...reopened(6), unkeyedRow], gap: '1 bug with missing opening or exit dates and 1 bug with reversed dates or a reopen', reason: both, unkeyed: true },
      { label: 'reopen', rows: [1, 2, 3, 4].flatMap(reopened), gap: '4 bugs with reversed dates or a reopen', reason: reversed },
    ];
    for (const { label, rows, gap, reason, unkeyed } of datasets) {
      await upload(rows);
      await expectClosed(label, gap, reason, unkeyed);
    }

    // new behaviour: with From blank and no bug carrying a Created date, the missing dates are still the reason.
    await upload([1, 2, 3, 4].map(n => `B-${n},Bug,To Do,To Do,,,,,`), { clearFrom: true });
    await expectClosed('no Created dates and no From date', '4 bugs with missing opening or exit dates', missing);
  });

  test('quiet window offers the known bug backlog', async ({ page }) => {
    const backlog = page.locator('button[data-quality-mode="backlog"]');
    const scope = page.locator('#bugChartScope');
    await page.goto(INDEX_HTML);

    await uploadQuietWindow(page, openMayBugs(4));
    await expect(page.locator('#bugWeeks')).toBeVisible();
    await expect(scope).toContainText(figure('0 opened · 0 closed · Net 0'));
    await expect(backlog).toBeEnabled();

    await backlog.click();
    await expect(scope).toContainText(figure('Start 4 · Peak 4 · End 4'));
    await expect.poll(() => page.evaluate(() => state.charts.bugs!.data.datasets[0].data.map((p: any) => p.y))).toEqual([4, 4]);

    await page.locator('#bugWeeks').click();
    await expect(page.locator('#detailPanel').getByText(figure('4 open at end'))).toHaveCount(2);

    // new behaviour: bugs opened in the window add to those carried in when sizing the chart.
    await uploadQuietWindow(page, [...openMayBugs(3), 'B-4,Bug,To Do,To Do,2026-06-10,']);
    await expect(page.locator('#bugWeeks')).toBeVisible();
    await expect(scope).toContainText(figure('1 opened · 0 closed · Net +1'));
    await expect(backlog).toBeEnabled();

    await backlog.click();
    await expect(scope).toContainText(figure('Start 3 · Peak 4 · End 4'));
    await expect.poll(() => page.evaluate(() => state.charts.bugs!.data.datasets[0].data.map((p: any) => p.y))).toEqual([3, 4]);
  });
});

test('cancelled bugs without an Updated column leave the backlog on their Resolved date', async ({ page }) => {
  // new behaviour
  const soft = expect.configure({ soft: true });
  // For a chart already drawn: a short wait lets both windows report within the test's time limit.
  const settled = expect.configure({ soft: true, timeout: 500 });
  await page.clock.setFixedTime(new Date('2026-10-01T12:00:00Z'));
  await page.goto(INDEX_HTML);
  const csv = ['Issue key,Issue Type,Status,Status Category,Created,Resolved',
    ...[1, 2, 3, 4].map(n => `B-${n},Bug,Cancelled,Done,2026-09-0${n} 12:00,2026-09-09 12:00`),
  ].join('\n');
  await uploadCsv(page, { name: 'cancelled-bugs.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });

  // The changed start in the second window proves the date controls took effect.
  for (const { from, to, start } of [{ from: '', to: '', start: 0 }, { from: '2026-09-02', to: '2026-09-30', start: 1 }]) {
    const label = from ? `${from} to ${to}` : 'no window';
    await page.locator('#dateFrom').fill(from);
    await page.locator('#dateFrom').dispatchEvent('change');
    await page.locator('#dateTo').fill(to);
    await page.locator('#dateTo').dispatchEvent('change');
    await page.locator('#bugCardBody').scrollIntoViewIfNeeded();
    await page.locator('button[data-quality-mode="backlog"]').click();
    await soft(page.locator('#bugChartScope'), label).toContainText(figure(`Start ${start} · Peak 4`));
    await settled(page.locator('#bugChartScope'), label).toContainText(figure(`Start ${start} · Peak 4 · End 0`));
    await settled(page.locator('#bugChartScope'), label).toContainText(figure('4 other exits'));
    await settled.poll(() => page.evaluate(() => state.charts.bugs!.data.datasets[0].data.map((p: any) => p.y)), { message: label }).toEqual([4, 0]);
  }
});
