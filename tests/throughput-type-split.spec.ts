import { test, expect, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import { buildAllCharts, INDEX_HTML, openTools } from './_helpers';

// Fixture B: 18 completions in four whole Monday weeks of 2026, all Done, created 09:00 and resolved 12:00 the same day.
// Hand-counted by type (blank = no Issue Type):
//   week of  2 Feb: Story 2, 3 Feb; Bug 4 Feb                                        -> 3
//   week of  9 Feb: Story 9 Feb; Bug 10, 11, 12 Feb; blank 13 Feb                    -> 5
//   week of 16 Feb: Story 16, 17, 18, 19 Feb                                         -> 4
//   week of 23 Feb: Story 23, 24, 25 Feb; Bug 26, 27 Feb; blank 27 Feb (last row)   -> 6
// The last row's Updated is Mon 2 Mar 00:00, so the evidence cutoff closes the week of 23 Feb.
const FIXTURE_B_ROWS: Array<[string, string]> = [
  ['Story', '2026-02-02'], ['Story', '2026-02-03'], ['Bug', '2026-02-04'],
  ['Story', '2026-02-09'], ['Bug', '2026-02-10'], ['Bug', '2026-02-11'], ['Bug', '2026-02-12'], ['', '2026-02-13'],
  ['Story', '2026-02-16'], ['Story', '2026-02-17'], ['Story', '2026-02-18'], ['Story', '2026-02-19'],
  ['Story', '2026-02-23'], ['Story', '2026-02-24'], ['Story', '2026-02-25'], ['Bug', '2026-02-26'], ['Bug', '2026-02-27'], ['', '2026-02-27'],
];
const fixtureBCsv = () => {
  const lines = ['Issue key,Issue Type,Status,Status Category,Created,Resolved,Updated'];
  FIXTURE_B_ROWS.forEach(([type, day], i) => {
    const last = i === FIXTURE_B_ROWS.length - 1;
    lines.push(`B-${i + 1},${type},Done,Done,${day} 09:00,${day} 12:00,${last ? '2026-03-02 00:00' : `${day} 12:00`}`);
  });
  return lines.join('\n');
};

const loadFixtureB = async (page: Page) => {
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles({ name: 'fixture-b.csv', mimeType: 'text/csv', buffer: Buffer.from(fixtureBCsv()) });
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  await buildAllCharts(page);
};

const turnMovingAverageOn = async (page: Page) => {
  const toggle = page.locator('#throughputCard').getByRole('button', { name: 'Moving average', exact: true });
  await expect(toggle).toHaveCount(1);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await buildAllCharts(page);
};

// Reads the mounted Throughput datasets: every bar dataset's counts, the median line's values and the moving average's points.
const readThroughput = (page: Page) => page.evaluate(() => {
  const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
  const key = (x: any) => {
    const d = new Date(x);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const datasets = chart.data.datasets as any[];
  const bars = datasets.filter((ds) => (ds.type ?? 'bar') === 'bar');
  const median = datasets.find((ds) => /median/i.test(ds.label));
  const movingAverage = datasets.find((ds) => ds.label === '14-day moving average');
  const points = (ds: any) => Object.fromEntries(ds.data.map((p: any) => [key(p.x), p.y]));
  return {
    barLabels: bars.map((ds) => ds.label as string),
    barCounts: bars.map((ds) => ds.data.map((p: any) => p.y)),
    medianYs: median ? [...new Set(median.data.map((p: any) => p.y))] : null,
    movingAverage: movingAverage ? points(movingAverage) : null,
  };
});

// Fixture C: 28 completions in the week of 9 Feb, Monday to Friday, to exercise the fold into Other.
//   Story 7, Bug 6, Task 5, Spike 4, Chore 3, Improvement 2, blank 1 -> five named groups, Other = Improvement 2 + blank 1 = 3.
const FIXTURE_C_COUNTS: Array<[string, number]> = [['Story', 7], ['Bug', 6], ['Task', 5], ['Spike', 4], ['Chore', 3], ['Improvement', 2], ['', 1]];
const fixtureCCsv = () => {
  const lines = ['Issue key,Issue Type,Status,Status Category,Created,Resolved,Updated'];
  const days = ['2026-02-09', '2026-02-10', '2026-02-11', '2026-02-12', '2026-02-13'];
  const types = FIXTURE_C_COUNTS.flatMap(([type, n]) => Array<string>(n).fill(type));
  types.forEach((type, i) => {
    const day = days[i % days.length];
    const last = i === types.length - 1;
    lines.push(`C-${i + 1},${type},Done,Done,${day} 09:00,${day} 12:00,${last ? '2026-02-16 00:00' : `${day} 12:00`}`);
  });
  return lines.join('\n');
};

const loadCsv = async (page: Page, name: string, csv: string) => {
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  await buildAllCharts(page);
};

const chooseTypeBreakdown = async (page: Page) => {
  const type = page.locator('#breakdownToggle button[data-bd="type"]');
  await type.click();
  await expect(type).toHaveAttribute('aria-pressed', 'true');
  await buildAllCharts(page);
};

// Reads Throughput's bar datasets (label, counts, fill per period) and the Lead Time scatter's group colours.
const readSegments = (page: Page) => page.evaluate(() => {
  const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
  const bars = (chart.data.datasets as any[]).filter((ds) => (ds.type ?? 'bar') === 'bar');
  const fill = (ds: any, j: number) => (Array.isArray(ds.backgroundColor) ? ds.backgroundColor[j] : ds.backgroundColor);
  const lead = (Chart.getChart(document.getElementById('leadScatter') as HTMLCanvasElement) as any).data.datasets as any[];
  return {
    labels: bars.map((ds) => ds.label as string),
    counts: bars.map((ds) => ds.data.map((p: any) => p.y as number)),
    fills: bars.map((ds) => ds.data.map((_: any, j: number) => fill(ds, j) as string)),
    leadColours: Object.fromEntries(lead.map((ds) => [ds.label as string, ds.borderColor as string])),
  };
});

const scatterColour = (c: Awaited<ReturnType<typeof readSegments>>, type: string) => {
  const key = Object.keys(c.leadColours).find((l) => l.startsWith(`${type} (`));
  expect(key, `Lead Time scatter group for ${type}`).toBeDefined();
  return c.leadColours[key!];
};

test.describe('Throughput chart: work type split', () => {
  // existing behaviour
  test('with the breakdown off or set to Label Throughput draws one series with its median and moving average over every item', async ({ page }) => {
    await loadFixtureB(page);
    await turnMovingAverageOn(page);

    // Independently: weekly totals 3, 5, 4, 6 -> median of [3, 4, 5, 6] by linear interpolation = 4.5. The 14-day moving
    // average per week is the completions in the 14 days ending that week x 7 / 14: 9 Feb 3+5 = 8 -> 4, 16 Feb 5+4 = 9 -> 4.5,
    // 23 Feb 4+6 = 10 -> 5; the week of 2 Feb covers fewer than 14 days, so it has no point.
    const expected = (r: Awaited<ReturnType<typeof readThroughput>>) => {
      // One unsplit series: Fixture B has no labels, so a split under Label would still total the same in one group.
      expect(r.barLabels).toEqual(['Completed']);
      expect(r.barCounts).toEqual([[3, 5, 4, 6]]);
      expect(r.medianYs).toEqual([4.5]);
      expect(r.movingAverage).not.toBeNull();
      expect(r.movingAverage!['2026-02-02']).toBeUndefined();
      expect(r.movingAverage!['2026-02-09']).toBeCloseTo(4, 6);
      expect(r.movingAverage!['2026-02-16']).toBeCloseTo(4.5, 6);
      expect(r.movingAverage!['2026-02-23']).toBeCloseTo(5, 6);
    };

    expected(await readThroughput(page));

    await page.locator('#breakdownToggle button[data-bd="label"]').click();
    await expect(page.locator('#breakdownToggle button[data-bd="label"]')).toHaveAttribute('aria-pressed', 'true');
    await buildAllCharts(page);
    expected(await readThroughput(page));
  });

  // new behaviour
  test('under the Type breakdown each Throughput bar stacks one segment per type in its scatter colour and typeless items count in the none group', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    const off = await readThroughput(page);
    expect(off.barCounts).toEqual([[3, 5, 4, 6]]);

    await chooseTypeBreakdown(page);
    const split = await readSegments(page);
    // Independently from the Fixture B table: Story [2,1,4,3], Bug [1,3,0,2], (none) [0,1,0,1].
    expect(split.labels).toEqual(['Story', 'Bug', '(none)']);
    expect(split.counts).toEqual([[2, 1, 4, 3], [1, 3, 0, 2], [0, 1, 0, 1]]);
    // The segments sum to the breakdown-off bar total in every period.
    const sums = split.counts[0].map((_: any, j: number) => split.counts.reduce((t, c) => t + c[j], 0));
    expect(sums).toEqual(off.barCounts[0]);
    // Each complete period's segment fill is the Lead Time scatter's colour for the same type.
    ['Story', 'Bug'].forEach((type, i) => {
      for (const j of [0, 1, 2, 3]) expect(split.fills[i][j]).toBe(scatterColour(split, type));
    });

    // Under Throughput's own window on the week of 9 Feb, Bug outranks Story there, yet keeps its page-wide colour.
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 9), to: new Date(2026, 1, 15, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);
    const windowed = await readSegments(page);
    const bugAt = windowed.labels.indexOf('Bug');
    expect(bugAt).toBeGreaterThanOrEqual(0);
    expect(windowed.fills[bugAt][0]).toBe(scatterColour(windowed, 'Bug'));

    // Geometry: the second segment starts where the first ends, at the same x, in the week of 9 Feb.
    const geometry = await page.evaluate(() => {
      const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
      const weekIndex = chart.data.datasets[1].data.findIndex((p: any) => new Date(p.x).getDate() === 9);
      const first = chart.getDatasetMeta(0).data[weekIndex];
      const second = chart.getDatasetMeta(1).data[weekIndex];
      return { weekIndex, firstY: first.y as number, firstX: first.x as number, secondBase: second.base as number, secondX: second.x as number };
    });
    expect(geometry.weekIndex).toBeGreaterThanOrEqual(0);
    expect(geometry.secondX).toBeCloseTo(geometry.firstX, 1);
    expect(Math.abs(geometry.secondBase - geometry.firstY)).toBeLessThanOrEqual(0.5);

    // Fixture C: five named groups, then the scatters' Other group holding Improvement 2 + (none) 1.
    await loadCsv(page, 'fixture-c.csv', fixtureCCsv());
    await chooseTypeBreakdown(page);
    const folded = await readSegments(page);
    expect(folded.labels).toEqual(['Story', 'Bug', 'Task', 'Spike', 'Chore', 'Other (2 groups)']);
    expect(folded.counts[5]).toEqual([3]);
  });

  // new behaviour
  test('hiding a type chip removes its segment from Throughput and the Lead Time chip follows', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    const throughputChip = (type: string) => page.locator(`#throughputLegendBar button[data-key="${type}"]`);
    const leadChip = (type: string) => page.locator(`#leadLegendBar button[data-key="${type}"]`);
    const totals = (r: Awaited<ReturnType<typeof readSegments>>) => r.counts[0].map((_: any, j: number) => r.counts.reduce((t, c) => t + c[j], 0));

    await expect(throughputChip('Bug')).toHaveAttribute('aria-pressed', 'true');
    await throughputChip('Bug').click();
    await buildAllCharts(page);
    const hidden = await readSegments(page);
    // Independently from the Fixture B table: Story [2,1,4,3] + (none) [0,1,0,1], with Bug [1,3,0,2] removed.
    expect(hidden.labels).toEqual(['Story', '(none)']);
    expect(totals(hidden)).toEqual([2, 2, 4, 4]);
    await expect(throughputChip('Bug')).toHaveAttribute('aria-pressed', 'false');
    await expect(leadChip('Bug')).toHaveAttribute('aria-pressed', 'false');

    // Showing it again from the Lead Time chips brings the segment back on Throughput.
    await leadChip('Bug').click();
    await buildAllCharts(page);
    expect((await readSegments(page)).labels).toEqual(['Story', 'Bug', '(none)']);

    // Zero shown: 4 Feb alone holds one Bug and nothing else. Story stays visible on Lead Time, so hiding Bug there is
    // allowed, and Throughput has nothing left to draw.
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 4), to: new Date(2026, 1, 4, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);
    await leadChip('Bug').click();
    await buildAllCharts(page);
    await expect(page.locator('#throughputCard .card-empty')).toHaveText('Every work type delivered in this window is hidden. Show a type with its chip above the chart.');
    await expect(throughputChip('Bug')).toHaveAttribute('aria-pressed', 'false');
  });

  // new behaviour
  test("a split Throughput bar's tooltip and period lists give each shown type's count", async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    const detail = page.locator('#detailPanel');

    // Calls the mounted tooltip callbacks as Chart.js does for the first bar item of the week of 9 Feb.
    const tooltip = () => page.evaluate(() => {
      const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
      const dataIndex = chart.data.datasets[0].data.findIndex((p: any) => new Date(p.x).getMonth() === 1 && new Date(p.x).getDate() === 9);
      const item = { datasetIndex: 0, dataIndex, parsed: { y: chart.data.datasets[0].data[dataIndex].y }, dataset: chart.data.datasets[0] };
      const callbacks = chart.options.plugins.tooltip.callbacks;
      return { label: callbacks.label(item) as string, afterBody: callbacks.afterBody([item]) as string[] };
    });
    // Page coordinates of one segment's centre in the week of 9 Feb, and its dataset index.
    const segmentPoint = async (label: string) => {
      await page.locator('#throughputChart').scrollIntoViewIfNeeded();
      return page.evaluate((wanted) => {
        const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
        const i = (chart.data.datasets as any[]).findIndex((ds) => ds.label === wanted);
        const j = chart.data.datasets[i].data.findIndex((p: any) => new Date(p.x).getMonth() === 1 && new Date(p.x).getDate() === 9);
        const el = chart.getDatasetMeta(i).data[j];
        const box = chart.canvas.getBoundingClientRect();
        return { x: box.left + el.x, y: box.top + (el.y + el.base) / 2, datasetIndex: i };
      }, label);
    };
    const closeDetail = async () => {
      await page.keyboard.press('Escape');
      await expect(detail).not.toHaveClass(/\bopen\b/);
    };

    expect(await tooltip()).toEqual({ label: ' 5 completed · click to list', afterBody: ['Story: 1', 'Bug: 3', '(none): 1'] });

    // Bug is the second dataset, so a hit-test on dataset 0 alone would miss it.
    const bug = await segmentPoint('Bug');
    expect(bug.datasetIndex).toBe(1);
    await page.mouse.click(bug.x, bug.y);
    await expect(detail).toHaveClass(/\bopen\b/);
    await expect(detail.locator('.detail-panel-key')).toHaveText('5 items completed');
    await closeDetail();

    await page.locator('#throughputLegendBar button[data-key="Bug"]').click();
    await buildAllCharts(page);
    expect(await tooltip()).toEqual({ label: ' 2 completed · click to list', afterBody: ['Story: 1', '(none): 1'] });

    const none = await segmentPoint('(none)');
    await page.mouse.click(none.x, none.y);
    await expect(detail).toHaveClass(/\bopen\b/);
    await expect(detail.locator('.detail-panel-key')).toHaveText('2 items completed');
    await closeDetail();

    await page.locator('#throughputListBtn').click();
    await expect(detail).toHaveClass(/\bopen\b/);
    await expect(detail.locator('.blocked-item-age')).toHaveText(['2 items', '2 items', '4 items', '4 items']);
    await closeDetail();

    // Fixture C: the tooltip gives Other's total, then each type folded into it on its own line with its count.
    await loadCsv(page, 'fixture-c.csv', fixtureCCsv());
    await chooseTypeBreakdown(page);
    const folded = await page.evaluate(() => {
      const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
      const item = { datasetIndex: 0, dataIndex: 0, parsed: { y: chart.data.datasets[0].data[0].y }, dataset: chart.data.datasets[0] };
      return chart.options.plugins.tooltip.callbacks.afterBody([item]) as string[];
    });
    expect(folded).toEqual(['Story: 7', 'Bug: 6', 'Task: 5', 'Spike: 4', 'Chore: 3', 'Other (2 groups): 3', '  Improvement: 2', '  (none): 1']);
  });

  // new behaviour
  test('under the Type breakdown a partial period fades its segments and the median and moving average stay whole lines above the bars', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);

    // Partial fill: a window ending mid-week on 25 Feb leaves the week of 23 Feb open, so it is the one partial period.
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 2), to: new Date(2026, 1, 25, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);
    const partial = await readSegments(page);
    // Independently: the page's own --bd-N-rgb tokens (Story is the page's most common type, slot 1; Bug slot 2) at the 0.35 alpha of the faded fill.
    const faded = await page.evaluate(() => {
      const channels = (n: number) => getComputedStyle(document.documentElement).getPropertyValue(`--bd-${n}-rgb`).trim().split(/\s+/).join(', ');
      return [1, 2].map((n) => `rgba(${channels(n)}, 0.35)`);
    });
    const storyAt = partial.labels.indexOf('Story');
    const bugAt = partial.labels.indexOf('Bug');
    expect(storyAt).toBeGreaterThanOrEqual(0);
    expect(bugAt).toBeGreaterThanOrEqual(0);
    expect(partial.counts[storyAt]).toHaveLength(4);
    [[storyAt, 'Story', faded[0]], [bugAt, 'Bug', faded[1]]].forEach(([at, type, fade]) => {
      for (const j of [0, 1, 2]) expect(partial.fills[at as number][j]).toBe(scatterColour(partial, type as string));
      expect(partial.fills[at as number][3]).toBe(fade);
      expect(partial.fills[at as number][3]).not.toBe(scatterColour(partial, type as string));
    });

    // Lines and legend on the whole Fixture B, with the moving average on.
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    await turnMovingAverageOn(page);
    const chart = await page.evaluate(() => {
      const c = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
      const datasets = c.data.datasets as any[];
      const median = datasets.findIndex((ds) => /median/i.test(ds.label));
      const average = datasets.findIndex((ds) => ds.label === '14-day moving average');
      const sorted = c.getSortedVisibleDatasetMetas().map((m: any) => m.index as number);
      const bars = datasets.map((ds, i) => ((ds.type ?? 'bar') === 'bar' ? i : -1)).filter((i) => i >= 0);
      const elementYs = (i: number) => c.getDatasetMeta(i).data.map((e: any) => e.y as number);
      const dayOf = (p: any) => `${new Date(p.x).getMonth() + 1}-${new Date(p.x).getDate()}`;
      const expectedAverage: Record<string, number> = { '2-9': 4, '2-16': 4.5, '2-23': 5 };
      return {
        medianY: elementYs(median),
        medianExpected: datasets[median].data.map(() => c.scales.y.getPixelForValue(4.5) as number),
        averageY: elementYs(average),
        averageExpected: datasets[average].data.map((p: any) => (dayOf(p) in expectedAverage ? c.scales.y.getPixelForValue(expectedAverage[dayOf(p)]) as number : null)),
        // Chart.js draws the sorted metas from last to first, so a line sorts before every bar.
        linesBeforeBars: [median, average].every((l) => bars.every((b) => sorted.indexOf(l) < sorted.indexOf(b))),
        legend: (c.legend.legendItems as any[]).map((item) => item.text as string),
        lineLabels: datasets.filter((ds) => ds.type === 'line').map((ds) => ds.label as string),
      };
    });
    expect(chart.medianY.length).toBeGreaterThan(0);
    chart.medianY.forEach((y: number, i: number) => expect(y).toBeCloseTo(chart.medianExpected[i], 1));
    expect(chart.averageExpected.filter((v: number | null) => v != null)).toHaveLength(3);
    chart.averageY.forEach((y: number, i: number) => {
      if (chart.averageExpected[i] != null) expect(y).toBeCloseTo(chart.averageExpected[i], 1);
    });
    expect(chart.linesBeforeBars).toBe(true);
    expect(chart.legend).toEqual(chart.lineLabels);
    expect(chart.legend).toHaveLength(2);
  });

  // new behaviour
  test('the Throughput median and moving average follow the shown types and the chart says which', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    await turnMovingAverageOn(page);
    const bugChip = page.locator('#throughputLegendBar button[data-key="Bug"]');
    const subtitle = page.locator('#throughputSubtitle');

    // All types shown, independently: weekly totals [3, 5, 4, 6] -> median 4.5; moving average 4 / 4.5 / 5 as in the unsplit test.
    const all = await readThroughput(page);
    expect(all.medianYs).toEqual([4.5]);
    expect(all.movingAverage!['2026-02-09']).toBeCloseTo(4, 6);
    expect(all.movingAverage!['2026-02-16']).toBeCloseTo(4.5, 6);
    expect(all.movingAverage!['2026-02-23']).toBeCloseTo(5, 6);

    // Bug hidden, independently: Story [2,1,4,3] + (none) [0,1,0,1] = [2,2,4,4]; median of [2,2,4,4] by linear interpolation = 3.
    // The 14-day moving average per week is the completions in the 14 days ending that week x 7 / 14:
    // 9 Feb 2+2 = 4 -> 2, 16 Feb 2+4 = 6 -> 3, 23 Feb 4+4 = 8 -> 4.
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'false');
    await buildAllCharts(page);
    const hidden = await readThroughput(page);
    expect(hidden.medianYs).toEqual([3]);
    const medianPixels = await page.evaluate(() => {
      const c = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
      const i = (c.data.datasets as any[]).findIndex((ds) => /median/i.test(ds.label));
      return { ys: c.getDatasetMeta(i).data.map((e: any) => e.y as number), expected: c.scales.y.getPixelForValue(3) as number };
    });
    expect(medianPixels.ys.length).toBeGreaterThan(0);
    medianPixels.ys.forEach((y: any) => expect(y).toBeCloseTo(medianPixels.expected, 1));
    expect(hidden.movingAverage!['2026-02-02']).toBeUndefined();
    expect(hidden.movingAverage!['2026-02-09']).toBeCloseTo(2, 6);
    expect(hidden.movingAverage!['2026-02-16']).toBeCloseTo(3, 6);
    expect(hidden.movingAverage!['2026-02-23']).toBeCloseTo(4, 6);
    await expect(subtitle).toContainText('median and moving average cover shown types only');
    await expect(page.locator('#throughputChart')).toHaveAttribute('aria-label', 'Throughput chart: items delivered per period over time, each bar split by work type. Its median line based on completed periods and its 14-day moving average line cover the shown types only.');

    // Showing Bug again restores the every-type copy.
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'true');
    await buildAllCharts(page);
    await expect(subtitle).toContainText('median and moving average cover every type');
  });

  // new behaviour
  test('leaving the Type breakdown clears the Throughput chips, an all-hidden window hides List periods and an in-progress tooltip gives the shown total', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    const chips = page.locator('#throughputLegendBar button');
    expect(await chips.count()).toBeGreaterThan(0);

    for (const bd of ['label', 'none']) {
      await page.locator(`#breakdownToggle button[data-bd="${bd}"]`).click();
      await expect(page.locator(`#breakdownToggle button[data-bd="${bd}"]`)).toHaveAttribute('aria-pressed', 'true');
      await buildAllCharts(page);
      await expect(chips).toHaveCount(0);
    }

    // In progress: the window ends Wednesday 11 Feb, so the week of 9 Feb is a trailing partial. Independently from the
    // Fixture B table: Story 9 Feb, Bug 10 and 11 Feb -> 3 completed so far with every type shown.
    await chooseTypeBreakdown(page);
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 9), to: new Date(2026, 1, 11, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);
    const label = await page.evaluate(() => {
      const chart = Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any;
      const dataIndex = chart.data.datasets[0].data.findIndex((p: any) => new Date(p.x).getMonth() === 1 && new Date(p.x).getDate() === 9);
      const item = { datasetIndex: 0, dataIndex, parsed: { y: chart.data.datasets[0].data[dataIndex].y }, dataset: chart.data.datasets[0] };
      return chart.options.plugins.tooltip.callbacks.label(item) as string;
    });
    expect(label).toBe(' 3 completed so far · week in progress · click to list');

    // All hidden: 4 Feb alone holds one Bug, so hiding Bug leaves nothing to list.
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 4), to: new Date(2026, 1, 4, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);
    await expect(page.locator('#throughputListBtn')).toBeVisible();
    await page.locator('#leadLegendBar button[data-key="Bug"]').click();
    await buildAllCharts(page);
    await expect(page.locator('#throughputListBtn')).toBeHidden();
  });

  // new behaviour
  test('with every delivered type hidden the Throughput subtitle shows no figure and the label names no line', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    await turnMovingAverageOn(page);
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 4), to: new Date(2026, 1, 4, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);
    await page.locator('#leadLegendBar button[data-key="Bug"]').click();
    await buildAllCharts(page);

    await expect(page.locator('#throughputCard .card-empty')).toHaveText('Every work type delivered in this window is hidden. Show a type with its chip above the chart.');
    await expect(page.locator('#throughputSubtitle')).toHaveText('');
    await expect(page.locator('#throughputChart')).toHaveAttribute('aria-label', 'Throughput chart: items delivered per period over time, each bar split by work type.');
  });

  // new behaviour
  test('over weeks with every type hidden the Throughput subtitle and label name no median or moving average', async ({ page }) => {
    // Bug alone completes in the weeks of 2, 9 and 16 Feb (two per week); Story completes only in the week of 23 Feb,
    // outside Throughput's window below, so the Lead Time scatter (default window) keeps Story visible when Bug is hidden.
    const rows: Array<[string, string]> = [
      ['Bug', '2026-02-02'], ['Bug', '2026-02-03'], ['Bug', '2026-02-09'], ['Bug', '2026-02-10'],
      ['Bug', '2026-02-16'], ['Bug', '2026-02-17'], ['Story', '2026-02-23'], ['Story', '2026-02-24'],
    ];
    const lines = ['Issue key,Issue Type,Status,Status Category,Created,Resolved,Updated'];
    rows.forEach(([type, day], i) => {
      const last = i === rows.length - 1;
      lines.push(`W-${i + 1},${type},Done,Done,${day} 09:00,${day} 12:00,${last ? '2026-03-02 00:00' : `${day} 12:00`}`);
    });
    await loadCsv(page, 'bug-weeks.csv', lines.join('\n'));
    await chooseTypeBreakdown(page);
    await turnMovingAverageOn(page);
    await page.evaluate(() => {
      state.chartDateRanges = { throughput: { from: new Date(2026, 1, 2), to: new Date(2026, 1, 22, 23, 59, 59, 999), preset: null } };
      refresh();
    });
    await buildAllCharts(page);

    // Precondition: three completed weeks, so the median and the moving average are drawn before hiding.
    const before = await readThroughput(page);
    expect(before.medianYs!.length).toBeGreaterThan(0);
    expect(Object.keys(before.movingAverage!).length).toBeGreaterThan(0);

    const bugChip = page.locator('#leadLegendBar button[data-key="Bug"]');
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'false');
    await buildAllCharts(page);

    await expect(page.locator('#throughputCard .card-empty')).toHaveText('Every work type delivered in this window is hidden. Show a type with its chip above the chart.');
    await expect(page.locator('#throughputSubtitle')).toHaveText('');
    await expect(page.locator('#throughputChart')).toHaveAttribute('aria-label', 'Throughput chart: items delivered per period over time, each bar split by work type.');
  });

  // new behaviour
  test('under the Type breakdown the Throughput subtitle counts only the shown types and names only the lines it draws', async ({ page }) => {
    const subtitle = page.locator('#throughputSubtitle');
    const chart = page.locator('#throughputChart');
    const setWindow = async (from: [number, number], to: [number, number]) => {
      await page.evaluate(([f, t]) => {
        state.chartDateRanges = { throughput: { from: new Date(2026, f[0], f[1]), to: new Date(2026, t[0], t[1], 23, 59, 59, 999), preset: null } };
        refresh();
      }, [from, to] as const);
      await buildAllCharts(page);
    };
    const plainLabel = 'Throughput chart: items delivered per period over time, each bar split by work type.';
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);

    // 9-11 Feb: the week of 9 Feb is a trailing partial; with Bug hidden only Story 9 Feb is shown -> 1 item, no line drawn.
    await setWindow([1, 9], [1, 11]);
    const bugChip = page.locator('#throughputLegendBar button[data-key="Bug"]');
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'false');
    await buildAllCharts(page);
    await expect(subtitle).toHaveText('1 item · current week in progress · no completed weeks to establish a median');
    await expect(chart).toHaveAttribute('aria-label', plainLabel);

    // 16-22 Feb: one completed week of 4 Story; its median is a one-point line, which paints nothing, so none is named.
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'true');
    await buildAllCharts(page);
    await setWindow([1, 16], [1, 22]);
    await expect(subtitle).toHaveText('4 items · delivered in one completed week · not enough history to establish a median');
    await expect(chart).toHaveAttribute('aria-label', plainLabel);

    // 2-15 Feb: weeks of 2 Feb (3) and 9 Feb (5) -> median 4 over two points; the moving average has one point, so it is not named.
    await turnMovingAverageOn(page);
    await setWindow([1, 2], [1, 15]);
    expect(Object.keys((await readThroughput(page)).movingAverage!)).toEqual(['2026-02-09']);
    await expect(subtitle).toHaveText('4 items · typical week · median of completed weeks · median covers every type');
    await expect(chart).toHaveAttribute('aria-label', `${plainLabel} Its median line based on completed periods covers every type.`);
  });

  // new behaviour
  test('a downloaded split Throughput image carries a key naming each shown type in its colour', async ({ page }) => {
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);
    const colours = await page.evaluate(() => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      const norm = (c: string) => { ctx.fillStyle = c; return ctx.fillStyle as string; };
      const lead = (Chart.getChart(document.getElementById('leadScatter') as HTMLCanvasElement) as any).data.datasets as any[];
      const of = (type: string) => norm(lead.find((ds) => (ds.label as string).startsWith(`${type} (`)).borderColor);
      return { Story: of('Story'), Bug: of('Bug'), none: of('(none)') };
    });
    const typeLabels = ['Story', 'Bug', '(none)'];

    // Downloads the Throughput image, recording the detached (export) canvas's fillText and fillRect calls.
    const download = async () => {
      await page.evaluate(() => {
        const w = window as any;
        w.__exportDraws = { texts: [] as Array<{ text: string; fillStyle: string }>, rects: [] as Array<{ fillStyle: string }> };
        const proto = CanvasRenderingContext2D.prototype as any;
        w.__origFillText = w.__origFillText || proto.fillText;
        w.__origFillRect = w.__origFillRect || proto.fillRect;
        proto.fillText = function (this: CanvasRenderingContext2D, text: string, ...rest: any[]) {
          if (!this.canvas.isConnected) w.__exportDraws.texts.push({ text: String(text), fillStyle: String(this.fillStyle) });
          return w.__origFillText.call(this, text, ...rest);
        };
        proto.fillRect = function (this: CanvasRenderingContext2D, ...args: any[]) {
          if (!this.canvas.isConnected) w.__exportDraws.rects.push({ fillStyle: String(this.fillStyle) });
          return w.__origFillRect.apply(this, args);
        };
      });
      await openTools(page);
      await page.locator('#exportBtn').click();
      await expect(page.locator('#exportPanel')).toHaveClass(/open/);
      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#exportChipGrid .export-chip[data-chart-name="throughput"]').click(),
      ]);
      const b64 = fs.readFileSync(await dl.path() as string).toString('base64');
      await page.keyboard.press('Escape');
      return page.evaluate(async (data) => {
        const img = new Image();
        const loaded = new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = reject; });
        img.src = 'data:image/png;base64,' + data;
        await loaded;
        const w = window as any;
        const proto = CanvasRenderingContext2D.prototype as any;
        proto.fillText = w.__origFillText;
        proto.fillRect = w.__origFillRect;
        return {
          pngHeight: img.naturalHeight,
          chartHeight: (Chart.getChart(document.getElementById('throughputChart') as HTMLCanvasElement) as any).canvas.height as number,
          texts: w.__exportDraws.texts as Array<{ text: string; fillStyle: string }>,
          rects: w.__exportDraws.rects as Array<{ fillStyle: string }>,
        };
      }, b64);
    };
    const keyTexts = (d: Awaited<ReturnType<typeof download>>) => d.texts.map((t) => t.text).filter((t) => typeLabels.includes(t));

    // Independently from the Fixture B table: three types delivered, first seen Story, Bug, then the blank-type group.
    const all = await download();
    expect(all.pngHeight).toBeGreaterThan(all.chartHeight);
    expect(keyTexts(all)).toEqual(['Story', 'Bug', '(none)']);
    for (const colour of [colours.Story, colours.Bug, colours.none]) {
      expect(all.rects.some((r) => r.fillStyle === colour), `a key swatch filled ${colour}`).toBe(true);
    }

    // Hiding Bug takes its entry out of the key.
    const bugChip = page.locator('#throughputLegendBar button[data-key="Bug"]');
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'false');
    await buildAllCharts(page);
    const hidden = await download();
    expect(keyTexts(hidden)).toEqual(['Story', '(none)']);
    expect(hidden.texts.some((t) => t.text === 'Bug')).toBe(false);

    // With the breakdown off the image is the chart alone, as before.
    const none = page.locator('#breakdownToggle button[data-bd="none"]');
    await none.click();
    await expect(none).toHaveAttribute('aria-pressed', 'true');
    await buildAllCharts(page);
    const off = await download();
    expect(off.pngHeight).toBe(off.chartHeight);
    expect(keyTexts(off)).toEqual([]);
  });

  // new behaviour
  test('with a type hidden the partial and single-week Throughput captions count only the shown types', async ({ page }) => {
    const subtitle = page.locator('#throughputSubtitle');
    const setWindow = async (from: [number, number], to: [number, number]) => {
      await page.evaluate(([f, t]) => {
        state.chartDateRanges = { throughput: { from: new Date(2026, f[0], f[1]), to: new Date(2026, t[0], t[1], 23, 59, 59, 999), preset: null } };
        refresh();
      }, [from, to] as const);
      await buildAllCharts(page);
    };
    await loadCsv(page, 'fixture-b.csv', fixtureBCsv());
    await chooseTypeBreakdown(page);

    // 10-15 Feb: Bug 10, 11, 12 and blank 13 are delivered; with Bug hidden only the blank one is shown -> 1 item in one partial week.
    await setWindow([1, 10], [1, 15]);
    const bugChip = page.locator('#throughputLegendBar button[data-key="Bug"]');
    await bugChip.click();
    await expect(bugChip).toHaveAttribute('aria-pressed', 'false');
    await buildAllCharts(page);
    await expect(subtitle).toHaveText('1 item · delivered in one partial week · no completed weeks to establish a median');

    // 11-17 Feb: blank 13 (week of 9 Feb, cut at its start) and Story 16, 17 (week of 16 Feb, cut at its end) -> 3 items in two partial weeks.
    await setWindow([1, 11], [1, 17]);
    await expect(subtitle).toHaveText('3 items · delivered in two partial weeks · no completed weeks to establish a median');

    // 23 Feb-1 Mar: Story 3 and blank 1 are shown (Bug 2 hidden) -> 4 items in one completed week.
    await setWindow([1, 23], [2, 1]);
    await expect(subtitle).toHaveText('4 items · delivered in one completed week · not enough history to establish a median');
  });
});
