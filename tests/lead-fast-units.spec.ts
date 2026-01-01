import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { buildAllCharts, restoreDistributionStrips, INDEX_HTML, loadDashboard } from './_helpers';
import { FAST_CSV, PINNED_CSV, fixtureCycleHours, fixtureLeadDays, percentileOf } from './_fast-fixture-oracle';
import { CEILING_HOURS, cappedHourTicks, clusterBadges, drawScatters, expectBandsOnly, openScatterCluster, openScatterItem } from './_scatter-drive';

// A team whose requests are delivered within hours reads Lead Time in hours: when the global
// Lead series' 85th percentile is under one day, the tile, its median line, the distribution
// strip, the KPI-row export text, the Coach ladder, the Lead item detail, the Lead co-located
// list, the Lead histogram, the Lead scatter, the Coach heavy-tail sentence switch to hours. Lead chooses its unit on its own series, independently of Cycle Time.
const TAIL_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_tail.csv');
const INSTANT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_instant.csv');

// A chart as these tests read it: the Chart.js members the page's MountedChart declaration leaves out or opaque.
type ChartRead = MountedChart & {
  draw(): void;
  scales: { y: { ticks: { label: string }[] } };
  options: {
    scales: { x: { title: { text: string } }; y: { max: number; title: { text: string } } };
    plugins: { tooltip: { callbacks: { label(item: { chart: ChartRead; datasetIndex: number; raw: unknown }): string } } };
  };
};

async function load(page: Page, csv: string) {
  await loadDashboard(page, csv);
  await buildAllCharts(page);
}

test.describe('Lead Time reads hours for fast delivery', () => {
  const lead = fixtureLeadDays(PINNED_CSV);
  const values = [...lead.values()];
  const h = (p: number) => `${(percentileOf(values, p) * 24).toFixed(1)}h`;

  test('the Lead tile headline, its median line and the Lead distribution strip read hours', async ({ page }) => {
    expect(percentileOf(values, 85), 'fixture premise: the Lead 85th percentile is under one day').toBeLessThan(1);
    await restoreDistributionStrips(page);
    await load(page, PINNED_CSV);

    const tile = page.locator('#kpiRow .pred-lead-tile');
    await expect(tile.locator('.kpi-unit')).toHaveText('hours');
    await expect(tile.locator('.kpi-value')).toHaveText(`${(percentileOf(values, 85) * 24).toFixed(1)}hours`);
    await tile.locator('.info-btn').click();
    await page.locator('#tooltipPopover .tt-headline-link').click();
    await expect(page.locator('#headlineDetailsBody .headline-details-block').last().locator('p')).toHaveText(`typical ${h(50)} (median)`);
    await page.getByRole('button', { name: 'Back to headline', exact: true }).click();

    // The strip shows the default markers (50th, 85th, 95th, 98th) in value order.
    await expect(page.locator('#kpiRow .pred-lead-dist .dist-val')).toHaveText([h(50), h(85), h(95), h(98)]);
    await expect(page.locator('#kpiRow .pred-lead-dist .kpi-distribution-viz')).toHaveAttribute('aria-label',
      `Lead Time distribution: ${[50, 85, 95, 98].map(p => `${p}th ${(percentileOf(values, p) * 24).toFixed(1)} hours`).join(', ')}`);
  });

  test('the KPI-row export text reads the Lead tile and Lead strip in hours', async ({ page }) => {
    await load(page, PINNED_CSV);

    const rows = await page.evaluate(() => Object.fromEntries(buildPredictabilityKpis(computeKpiContext())
      .filter(k => ['lead-dist', 'lead'].includes(k.id))
      .map(k => [k.id, kpiRowText(k).text])));
    expect(rows['lead-dist']).toBe([50, 70, 85, 95, 98].map(p => `P${p} ${h(p)}`).join(' · '));
    expect(rows.lead).toBe(`${(percentileOf(values, 85) * 24).toFixed(1)} hours`);
  });

  test('the Coach Lead Time percentile ladder reads hours', async ({ page }) => {
    await load(page, PINNED_CSV);

    await page.locator('.tab-strip button[data-tab="coach"]').click();
    await page.locator('.coach-view-btn[data-coach-view="guides"]').click();
    await page.locator('.coach-guide-nav[data-coach-guide-id="lead-time"]').click();
    await expect(page.locator('.coach-guide[data-coach-guide-id="lead-time"] .coach-ladder .coach-ladder-value'))
      .toHaveText([50, 70, 85, 95, 98].map(h));
  });

  test('the item detail opened from the Lead scatter reads its headline, percentile line and copy preview in hours', async ({ page }) => {
    await load(page, PINNED_CSV);

    await openScatterItem(page, 'leadScatter', 'PIN-4');
    const panel = page.locator('#detailPanel.open');
    const headline = (lead.get('PIN-4')! * 24).toFixed(1);
    await expect(panel.locator('.detail-age-value').first()).toHaveText(`${headline}hours`);
    await expect(panel.locator('.detail-age-context')).toHaveText(`Team lead time distribution: 50th ${h(50)} · 85th ${h(85)} · 95th ${h(95)}`);
    const preview = (await panel.locator('#itemDetailsPreview').textContent())!;
    expect(preview).toContain(`*Lead time: ${headline} hours`);
    expect(preview).toContain(`*Team distribution: 50th ${h(50)} · 85th ${h(85)} · 95th ${h(95)}*`);
  });

  test('the co-located list opened from the Lead scatter reads each item in hours', async ({ page }) => {
    await load(page, PINNED_CSV);

    // PIN-15 and PIN-16 were created and resolved at the same instants, so they share one Lead dot.
    const keys = await openScatterCluster(page, 'leadScatter', 'PIN-15');
    expect([...keys].sort(), 'fixture premise: two items stack on one Lead dot').toEqual(['PIN-15', 'PIN-16']);
    expect(await clusterBadges(page)).toEqual(Object.fromEntries(keys.map(k => [k, `${(lead.get(k)! * 24).toFixed(1)}h lead`])));
  });

  test('the Lead histogram bins whole hours with an hour overflow and hour-scale percentile markers', async ({ page }) => {
    const hours = values.map(v => v * 24);
    // Oracle: one-hour bins up to the 98th percentile, capped at one day; the rest overflow.
    const visibleMax = Math.min(24, Math.max(1, Math.ceil(percentileOf(hours, 98))));
    const expectedCounts = new Array(visibleMax + 1).fill(0);
    for (const v of hours) expectedCounts[v >= visibleMax ? visibleMax : Math.floor(v)]++;
    const expectedLabels = [...Array.from({ length: visibleMax }, (_, i) => String(i)), `${visibleMax}h+`];
    const [p50, p70, p85, p95] = [50, 70, 85, 95].map(p => percentileOf(hours, p));
    expect(expectedCounts[visibleMax], 'fixture premise: PIN-15 and PIN-16 overflow').toBe(2);
    expect(p95, 'fixture premise: the 95th percentile is beyond one day').toBeGreaterThan(CEILING_HOURS);
    await load(page, PINNED_CSV);

    const r = await page.evaluate(() => {
      const chart = state.charts.leadHist as ChartRead;
      // Record the marker labels the shared percentile plugin draws on a fresh draw.
      const drawn: string[] = [];
      const fillText = chart.ctx.fillText;
      chart.ctx.fillText = function (text: string, ...rest: [number, number, number?]) { drawn.push(text); return fillText.call(this, text, ...rest); };
      chart.draw();
      chart.ctx.fillText = fillText;
      return {
        labels: chart.data.labels,
        counts: chart.data.datasets[0].data,
        xTitle: chart.options.scales.x.title.text,
        aria: chart.canvas.getAttribute('aria-label'),
        payload: chartRenderPayload.leadHist!,
        drawn,
      };
    });

    expect(r.labels).toEqual(expectedLabels);
    expect(r.counts).toEqual(expectedCounts);
    expect(r.xTitle).toBe('Lead time bucket (hours)');
    expect(r.aria).toBe('Lead time distribution histogram. Stacked labels show the hour value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range.');
    expect(r.payload.unitSuffix).toBe('h');
    expect(r.payload.overflowLabel).toBe(`${visibleMax}h+`);
    expect(r.payload.binSize).toBe(1);
    expect(r.payload.visibleMax).toBe(visibleMax);
    expect(r.payload.p50).toBeCloseTo(p50, 9);
    expect(r.payload.p70).toBeCloseTo(p70, 9);
    expect(r.payload.p85).toBeCloseTo(p85, 9);
    expect(r.payload.p95).toBeCloseTo(p95, 9);
    // On-axis markers read hours; the 95th, beyond the one-day ceiling, reads days.
    expect(r.drawn).toEqual(expect.arrayContaining([
      `${p50.toFixed(1)}h`, `${p70.toFixed(1)}h`, `${p85.toFixed(1)}h`, `${(p95 / 24).toFixed(1)}d (in ${visibleMax}h+)`,
    ]));
  });

  test('the Lead scatter reads hours on whole-hour ticks capped at one day, pinning the longer items and reading them in days', async ({ page }) => {
    const beyond = [...lead].filter(([, d]) => d * 24 > CEILING_HOURS);
    expect(beyond.map(([k]) => k).sort(), 'fixture premise: two items take longer than a day').toEqual(['PIN-15', 'PIN-16']);
    const longest = Math.max(...beyond.map(([, d]) => d));
    const p95 = percentileOf(values, 95);
    expect(p95 * 24, 'fixture premise: the 95th percentile is beyond the axis').toBeGreaterThan(CEILING_HOURS);
    await load(page, PINNED_CSV);

    const r = await page.evaluate(() => {
      const chart = state.charts.leadScatter as ChartRead;
      const drawn: string[] = [];
      const fillText = chart.ctx.fillText;
      chart.ctx.fillText = function (text: string, ...rest: [number, number, number?]) { drawn.push(text); return fillText.call(this, text, ...rest); };
      chart.draw();
      chart.ctx.fillText = fillText;
      const tooltip = (di: number, raw: unknown) => chart.options.plugins.tooltip.callbacks.label({ chart, datasetIndex: di, raw });
      const pin4: { text: string; y: number }[] = [];
      const pinned: { y: number; keys: string[]; itemYs: number[]; tooltip: string }[] = [];
      chart.data.datasets.forEach((ds: any, di: number) => ds.data.forEach((raw: any) => {
        if (raw.key === 'PIN-4' && (raw.count || 1) === 1) pin4.push({ text: tooltip(di, raw), y: raw.y });
        if (raw._clipped) pinned.push({ y: raw.y, keys: raw.items.map((it: any) => it.key).sort(), itemYs: raw.items.map((it: any) => it.y), tooltip: tooltip(di, raw) });
      }));
      return {
        max: chart.options.scales.y.max,
        ticks: chart.scales.y.ticks.map((t: any) => t.label),
        title: chart.options.scales.y.title.text,
        aria: document.getElementById('leadScatter')!.getAttribute('aria-label'),
        pin4,
        pinned,
        drawn,
      };
    });

    expect(r.max).toBe(CEILING_HOURS / 24);
    expect(r.ticks).toEqual(cappedHourTicks);
    expect(r.title).toBe('Lead time (hours)');
    expect(r.aria).toBe("Lead time scatter plot: each completed item's lead time in hours, by completion date. Percentile summaries are in the Lead Time KPI tiles."
      + ` 2 items beyond the axis are pinned at the top and still count in every percentile. The 95th percentile, ${p95.toFixed(1)} days, is beyond the axis.`);
    expect(r.pin4).toHaveLength(1);
    expect(r.pin4[0].text).toBe(`PIN-4: ${(lead.get('PIN-4')! * 24).toFixed(1)} hours · click for details`);
    // Points stay in days: clustering, overlays and click-through all read days.
    expect(r.pin4[0].y).toBeCloseTo(lead.get('PIN-4')!, 9);

    // PIN-15 and PIN-16 share one dot (same created and resolved instants), pinned at the
    // one-day top edge; each member keeps its true value.
    expect(r.pinned.map(p => ({ y: p.y, keys: p.keys }))).toEqual([{ y: CEILING_HOURS / 24, keys: ['PIN-15', 'PIN-16'] }]);
    for (const y of r.pinned[0].itemYs) expect(y).toBeCloseTo(longest, 9);
    expect(r.pinned[0].tooltip).toMatch(/^2 items: PIN-1[56], PIN-1[56] · click to list$/);
    // Beyond the one-day axis they read days: the caption and the 95th's pinned gutter label.
    expect(r.drawn).toContain(`+2 beyond the axis, up to ${longest.toFixed(1)} days`);
    expect(r.drawn).toContain(`95th · ${p95.toFixed(1)}d ↑`);
    // On-axis gutter labels read hours, each within rounding of the oracle's percentile.
    for (const p of [50, 70, 85]) {
      const drawnLabel = r.drawn.find(t => t.startsWith(`${p}th · `));
      expect(drawnLabel, `no ${p}th gutter label`).toMatch(new RegExp(`^${p}th · \\d+\\.\\dh$`));
      const shown = Number(drawnLabel!.slice(`${p}th · `.length, -1));
      expect(Math.abs(shown - percentileOf(values, p) * 24)).toBeLessThanOrEqual(0.05 + 1e-9);
    }
  });

  test('the capped hours Lead split panels read hours on a one-day axis', async ({ page }) => {
    const types = new Set(fs.readFileSync(PINNED_CSV, 'utf8').trim().split('\n').slice(1)
      .map(line => line.replace(/"[^"]*"/g, 'ids').split(',')[14]));
    expect(types.size, 'fixture premise: more than one type panel').toBeGreaterThan(1);
    await load(page, PINNED_CSV);

    await page.locator('#breakdownToggle button[data-bd="type"]').click();
    await page.locator('#leadScatterViewToggle button[data-scatterview="split"]').click();
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#leadScatterHost .sm-panel').length), { timeout: 5_000 })
      .toBe(types.size);
    await buildAllCharts(page);
    const panels = await page.evaluate(() => Object.keys(state.charts)
      .filter(k => k.startsWith('leadScatter::'))
      .map(k => {
        const c = state.charts[k] as ChartRead;
        return {
          ticks: c.scales.y.ticks.map((t: any) => t.label),
          max: c.options.scales.y.max,
          title: c.options.scales.y.title.text,
          aria: c.canvas.getAttribute('aria-label'),
        };
      }));
    expect(panels).toHaveLength(types.size);
    for (const panel of panels) {
      expect(panel.title).toBe('Lead time (hours)');
      expect(panel.aria).toContain("each completed item's lead time in hours");
      // The pooled 98th percentile is beyond a day, so the one-day ceiling is the lower cap.
      expect(panel.max).toBe(1);
      expect(panel.ticks).toEqual(cappedHourTicks);
    }
  });
});

test('the Lead scatter draws the percentile bands and no other line, in days and in hours, combined and split', async ({ page }) => {
  for (const [csv, unit] of [[FAST_CSV, 'days'], [PINNED_CSV, 'hours']] as const) {
    await page.goto(INDEX_HTML);
    await page.evaluate(() => localStorage.clear());   // the breakdown choice persists across loads
    await page.locator('#fileInput').setInputFiles(csv);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#kpiRow .pred-lead-tile .kpi-unit')).toHaveText(unit);
    await buildAllCharts(page);
    const combined = await drawScatters(page, 'leadScatter');
    expect(combined.map(d => d.name), `${unit}: combined`).toEqual(['leadScatter']);
    await page.locator('#breakdownToggle button[data-bd="type"]').click();
    await page.locator('#leadScatterViewToggle button[data-scatterview="split"]').click();
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#leadScatterHost .sm-panel').length), { timeout: 5_000 })
      .toBeGreaterThan(1);
    await buildAllCharts(page);
    const panels = await drawScatters(page, 'leadScatter');
    expect(panels.length, `${unit}: split panels`).toBeGreaterThan(1);
    for (const d of panels) expect(d.name, `${unit}: split`).toMatch(/^leadScatter::/);
    for (const d of [...combined, ...panels]) expectBandsOnly(d);
  }
});

test('the Coach heavy-tail sentence reads its slowest-finish and median figures in hours', async ({ page }) => {
  // The detector reads every completed item's Lead Time, so the oracle runs over all of them.
  const tail = [...fixtureLeadDays(TAIL_CSV).values()];
  const [p50, p85, p95] = [50, 85, 95].map(p => percentileOf(tail, p));
  expect(tail.length, 'fixture premise: enough items for the detector to read the shape').toBeGreaterThanOrEqual(40);
  expect(p85, 'fixture premise: the Lead 85th percentile is under one day').toBeLessThan(1);
  await load(page, TAIL_CSV);

  await page.locator('.tab-strip button[data-tab="coach"]').click();
  await expect(page.locator('#coachPane [data-coach-card="multiModalLTD"] .coach-detail')).toHaveText(
    `About ${tail.filter(v => v > 3 * p50).length} items sit far out in the tail: the slowest finish around ` +
    `${(p95 * 24).toFixed(1)} hours, roughly ${(p95 / p50).toFixed(1)} times your median of ${(p50 * 24).toFixed(1)} hours.`);
});

test('a positive duration under 0.05 hours reads <0.1, never 0.0, on the Lead and Cycle tiles, strips, export text and histogram percentile markers', async ({ page }) => {
  // Oracle: the fixture's own timestamps, every item done within three minutes of Created.
  const lead = [...fixtureLeadDays(INSTANT_CSV).values()];
  const cycle = [...fixtureCycleHours(INSTANT_CSV).values()];
  for (const v of lead) expect(v * 24, 'fixture premise: each Lead Time positive and under 3 minutes').toBeGreaterThan(0);
  expect(Math.max(...lead) * 24 * 60, 'fixture premise: each Lead Time under 3 minutes').toBeLessThan(3);
  for (const v of cycle) expect(v, 'fixture premise: each Cycle Time positive and under 0.05 hours').toBeGreaterThan(0);
  expect(Math.max(...cycle), 'fixture premise: each Cycle Time under 0.05 hours').toBeLessThan(0.05);
  await restoreDistributionStrips(page);
  await load(page, INSTANT_CSV);

  for (const cls of ['pred-lead-tile', 'pred-cycle-tile']) {
    const tile = page.locator(`#kpiRow .${cls}`);
    await expect(tile.locator('.kpi-value')).toHaveText('<0.1hours');
    await tile.locator('.info-btn').click();
    await page.locator('#tooltipPopover .tt-headline-link').click();
    await expect(page.locator('#headlineDetailsBody .headline-details-block').last().locator('p')).toHaveText('typical <0.1h (median)');
    await page.getByRole('button', { name: 'Back to headline', exact: true }).click();
  }
  for (const cls of ['pred-lead-dist', 'pred-cycle-dist']) {
    await expect(page.locator(`#kpiRow .${cls} .dist-val`)).toHaveText(['<0.1h', '<0.1h', '<0.1h', '<0.1h']);
  }
  const rows = await page.evaluate(() => Object.fromEntries(buildPredictabilityKpis(computeKpiContext())
    .filter(k => ['lead-dist', 'lead', 'cycle-dist', 'cycle'].includes(k.id))
    .map(k => [k.id, kpiRowText(k).text])));
  for (const id of ['lead-dist', 'cycle-dist']) expect(rows[id]).toBe(['P50', 'P70', 'P85', 'P95', 'P98'].map(p => `${p} <0.1h`).join(' · '));
  for (const id of ['lead', 'cycle']) expect(rows[id]).toBe('<0.1 hours');
  for (const cls of ['pred-lead-tile', 'pred-cycle-tile', 'pred-lead-dist', 'pred-cycle-dist']) {
    await expect(page.locator(`#kpiRow .${cls}`)).not.toContainText('0.0');
  }
  for (const text of Object.values(rows)) expect(text).not.toContain('0.0');

  // The histograms' percentile markers (50th, 70th, 85th, 95th), recorded from a fresh draw: all four
  // fall in one bucket, so they share one label.
  const drawn = await page.evaluate(() => Object.fromEntries(['leadHist', 'cycleHist'].map(name => {
    const chart = state.charts[name] as ChartRead;
    const texts: string[] = [];
    const fillText = chart.ctx.fillText;
    chart.ctx.fillText = function (text: string, ...rest: [number, number, number?]) { texts.push(text); return fillText.call(this, text, ...rest); };
    chart.draw();
    chart.ctx.fillText = fillText;
    return [name, texts];
  })));
  for (const name of ['leadHist', 'cycleHist']) {
    expect(drawn[name].filter((t: string) => t === '<0.1h'), `${name} percentile markers`).toHaveLength(1);
    expect(drawn[name], `${name} shared rank label`).toContain('50–95%');
    expect(drawn[name].filter((t: string) => t.includes('0.0')), `${name} draws no zero`).toEqual([]);
  }
});

test('the Lead and Cycle chart takeaway headlines read <0.1 hours, never 0.0, for work done within minutes', async ({ page }) => {
  // Oracle: the literal the KPI tiles show for the same fixture, every item done within three minutes.
  expect(Math.max(...fixtureLeadDays(INSTANT_CSV).values()) * 24 * 60, 'fixture premise: each Lead Time under 3 minutes').toBeLessThan(3);
  await load(page, INSTANT_CSV);

  for (const id of ['leadDiagnosticTakeaway', 'cycleDiagnosticTakeaway']) {
    await expect(page.locator(`#${id} .diagnostic-takeaway-value`)).toHaveText('<0.1 hours');
    await expect(page.locator(`#${id}`)).not.toContainText('0.0');
  }
});

test('day-scale Lead charts read exactly as before', async ({ page }) => {
  const p85 = percentileOf([...fixtureLeadDays(FAST_CSV).values()], 85);
  expect(p85, 'fixture premise: Lead reads days').toBeGreaterThanOrEqual(1);
  await load(page, FAST_CSV);
  // The histogram pools every item when no breakdown is hidden, so its takeaway reads the global 85th.
  await expect(page.locator('#leadDiagnosticTakeaway .diagnostic-takeaway-value')).toHaveText(`${p85.toFixed(1)} days`);

  const r = await page.evaluate(() => {
    const scatter = state.charts.leadScatter as ChartRead;
    const hist = state.charts.leadHist as ChartRead;
    return {
      scatterTitle: scatter.options.scales.y.title.text,
      scatterMax: scatter.options.scales.y.max,
      scatterAria: document.getElementById('leadScatter')!.getAttribute('aria-label'),
      histTitle: hist.options.scales.x.title.text,
      histAria: hist.canvas.getAttribute('aria-label'),
    };
  });
  // Oracle: the literal days-mode strings the Lead charts carried before hours mode existed.
  expect(r.scatterTitle).toBe('Lead time (days)');
  expect(r.scatterAria).toBe("Lead time scatter plot: each completed item's lead time in days, by completion date. Percentile summaries are in the Lead Time KPI tiles.");
  expect(r.histTitle).toBe('Lead time bucket (days)');
  expect(r.histAria).toBe('Lead time distribution histogram. Stacked labels show the day value above its percentage: 50%, 70%, 85%, or 95%. Markers too close to tell apart share one label showing their range.');
  expect(r.scatterMax).toBeUndefined();
});

test('Lead chooses its unit independently of Cycle: fast Cycle reads hours while slower Lead reads days', async ({ page }) => {
  const cycle = [...fixtureCycleHours(FAST_CSV).values()];
  const lead = [...fixtureLeadDays(FAST_CSV).values()];
  expect(percentileOf(cycle, 85), 'fixture premise: Cycle 85th percentile under a day').toBeLessThan(24);
  expect(percentileOf(lead, 85), 'fixture premise: Lead 85th percentile at least a day').toBeGreaterThanOrEqual(1);
  await load(page, FAST_CSV);

  await expect(page.locator('#kpiRow .pred-cycle-tile .kpi-unit')).toHaveText('hours');
  await expect(page.locator('#kpiRow .pred-cycle-tile .kpi-value')).toHaveText(`${percentileOf(cycle, 85).toFixed(1)}hours`);
  const leadTile = page.locator('#kpiRow .pred-lead-tile');
  await expect(leadTile.locator('.kpi-unit')).toHaveText('days');
  await expect(leadTile.locator('.kpi-value')).toHaveText(`${percentileOf(lead, 85).toFixed(1)}days`);
  await leadTile.locator('.info-btn').click();
  await page.locator('#tooltipPopover .tt-headline-link').click();
  await expect(page.locator('#headlineDetailsBody .headline-details-block').last().locator('p')).toHaveText(`typical ${percentileOf(lead, 50).toFixed(1)}d (median)`);
  await page.getByRole('button', { name: 'Back to headline', exact: true }).click();
});
