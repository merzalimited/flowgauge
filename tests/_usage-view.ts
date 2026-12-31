import { expect, type Locator, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { figure, INDEX_HTML, installUsageStub, pickUsageSubview, type UsageScript } from './_helpers';

// THE USAGE VIEW on the desktop: 01f-usage-view.js owns the section, opener and controls;
// 01g-usage-results.js owns the reader and figures. A section of <main> beside the storefront and the
// dashboard, shown by the desktop's fifth view tab, Usage, which reads the usage store's extent and summary through usage_extent and usage_summary on every open and
// shows the three headline tiles for the picked range. Pinned against the plan's copy and hand sums, never the page's own output.
// The web build's absence of the whole surface is pinned in desktop-seam.spec.ts.
//
// Tile oracle, fixtures/usage-view/basic.jsonl in America/Los_Angeles with today 2026-09-14 (the
// per-Turn arithmetic is in the header of scripts/lib/usage-model.test.mjs; every Turn lands on its UTC date):
//   T1 09-10 $0.035, T2 09-10 $0.019, T3 09-12 $0.0245 (1h write null), T4 09-12 $0.017;
//   T5 09-13 unknown model, T6 07-20 before the first price row, T7 09-14 cache write of unknown TTL.
//   Tokens processed = input + cache read + cache write (5m, 1h and TTL-less) + output:
//   T1 13,500 + T2 9,000 + T3 4,000 + T4 31,000 + T5 600 + T6 200 + T7 450.
//   Last 30 days (08-16..09-14): T1-T5, T7 = 6 Turns, $0.0955, 2 unpriced, 58,550 tokens,
//     $0.0955 / 30 days = $0.0032 a day.
//   Last 7 days (09-08..09-14): the same 6 Turns, $0.0955 / 7 = $0.0136 a day.
//   All time (07-20..09-14, 57 days): 7 Turns, 3 unpriced, 58,750 tokens, $0.0955 / 57 = $0.0017 a day.
//   From 09-12 (09-12..09-14): T3, T4, T5, T7 = 4 Turns, $0.0415, $0.0415 / 3 = $0.0138 a day.

export const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'usage-view');
export const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
export const TODAY = new Date('2026-09-14T12:00:00-07:00');
// A hand-built usage file: the basic fixture's header and one Turn of `inputTokens` input tokens per row, each [id, local time, model, tokens].
export const handFile = (...rows: [string, string, string, number][]) => `${fixture('basic.jsonl').split('\n')[0]}\n${rows.map(([turnId, timestamp, model, inputTokens]) => JSON.stringify({
  kind: 'turn', runtime: 'claude-code', turnId, sessionId: '00000009-0000-4000-8000-000000000009', timestamp, model,
  inputTokens, outputTokens: 0, outputRecorded: true, outputSource: 'transcript', cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheWriteTokens: null, thinkingTokens: null,
  thread: 'main', agentType: null, workingDirectory: '/home/test/app', branch: 'main', repository: 'github.com/acme/app', repositoryRule: 'remote',
})).join('\n')}\n`;
export const COST_LABEL = 'Equivalent list-price API cost, not what you pay';
// A lower-bound figure's text: its marker, announced "At least", then the figure.
export const AL = 'At least ≥';
export const CORRUPT = 'The old usage file could not be read, so nothing was changed. Move usage.jsonl out of the app data folder to keep it, then press Regenerate usage file.';

export const view = (page: Page) => page.locator('#usageView');
// The sections below the top figures paint after them, and the view stays busy until the last has painted.
export const sectionsPainted = (page: Page) => expect(view(page)).not.toHaveAttribute('aria-busy', 'true');
export async function openPricing(page: Page, selector?: string) {
  const popup = page.locator('#usagePricingPop');
  if (await popup.isHidden()) await page.locator('#usagePricingBtn').click();
  await expect(popup).toBeVisible();
  if (selector) {
    const closed = popup.locator('details:not([open])').filter({ has: page.locator(selector) });
    for (let count = await closed.count(); count > 0; count--) await closed.first().locator(':scope > summary').click();
  }
}

export async function pickBranch(page: Page, name: string) {
  const input = page.locator('#usageBranch');
  await input.click();
  await input.fill(name);
  await page.locator('#usageBranchList').getByRole('option', { name: name || 'All branches', exact: true }).click();
  await expect(input).toHaveAttribute('aria-expanded', 'false');
}

export const status = (page: Page) => page.locator('#usageViewStatus');
export const subviewButton = (page: Page, name: string) => page.locator('#usageSubviews').getByRole('button', { name, exact: true });
export const tile = (page: Page, label: string) => view(page).locator('.kpi').filter({ has: page.locator('.kpi-label', { hasText: label }) });
export const averageCost = (page: Page) => view(page).locator('.usage-average-cost');
// An empty selection paints the four cards, each valued "No usage" with the next action as its context and no popover button.
export async function expectEmptyCards(page: Page, message: string) {
  await expect(view(page).locator('.kpi')).toHaveCount(4);
  await expect(view(page).locator('#usageViewFigures .kpi-value')).toHaveText(Array(4).fill('No usage'));
  await expect(view(page).locator('#usageViewFigures .kpi-context')).toHaveText(Array(4).fill(message));
  await expect(view(page).locator('.usage-kpi-more')).toHaveCount(0);
}
export const turnTimeline = (card: Locator) => card.getByRole('region', { name: 'Tokens by Turn', exact: true });
export const timelineTurn = (timeline: Locator, n: number) => timeline.getByRole('radio', { name: new RegExp('^' + figure(`Turn ${n}`).source) });

export async function expectTurnDetails(timeline: Locator, date: string, time: string, model: string, counts: (string | RegExp)[]) {
  const details = timeline.getByRole('region', { name: 'Turn details', exact: true });
  await expect(details).toHaveCount(1);
  await expect(details).toBeVisible();
  await expect(details).toContainText(figure(date));
  await expect(details).toContainText(figure(time));
  await expect(details.locator('p')).toHaveText(new RegExp(`${figure(` · ${model}`).source}$`));
  await expect(details.getByRole('term')).toHaveText(['Input', 'Cache read', 'Cache write', 'Output'], { useInnerText: true });
  await expect(details.getByRole('definition')).toHaveText(counts, { useInnerText: true });
}

export async function load(page: Page, script: UsageScript, errors: string[] = []) {
  page.on('pageerror', (err) => errors.push(err.message));
  await installUsageStub(page, script);
  await page.clock.setFixedTime(TODAY);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
}

// Breakdown oracle, basic.jsonl in America/Los_Angeles with today 2026-09-14, last 30 days (08-16..09-14,
// so 09-10 is day 25, 09-11 day 26, 09-12 day 27, 09-13 day 28, 09-14 day 29). Rates are per million
// tokens from src/script/01d-usage-prices.js; every Turn lands on its UTC date, at these local hours:
//   T1 Thu 09-10 03:00 main     opus-5   session 1  app  main       /home/test/app      $0.035
//   T2 Thu 09-10 05:00 subagent sonnet-5 session 1  app  __proto__  constructor          $0.019
//   T3 Sat 09-12 02:00 main     sonnet-5 session 2  (no repository) feature/x  /home/test/scratch  $0.0245
//   T4 Sat 09-12 08:00 subagent haiku    session 2  app  main       Explore              $0.017
//   T5 Sun 09-13 01:00 main     future-9 session 3  api  main       /home/test/api       unpriced (unknown model)
//   T7 Mon 09-14 03:00 main     opus-5   session 5  app  main                            unpriced (cache write TTL unknown)
//   T6 Mon 07-20 03:00 main     opus-5   session 4  app  main       outside 30 days      unpriced (before first price)
// Cost by model, per class (cache read, cache write, output, input):
//   sonnet-5 T2+T3: read 5,000x0.20 = $0.001; write 1,000x4 + 1,000x2.50 = $0.0065; output 3,000x10 = $0.03;
//            input 3,000x2 = $0.006; total $0.0435
//   opus-5   T1:    read 10,000x0.50 = $0.005; write 2,000x6.25 = $0.0125; output 500x25 = $0.0125; input 1,000x5 = $0.005
//   haiku    T4:    read 20,000x0.10 = $0.002; write 0; output 1,000x5 = $0.005; input 10,000x1 = $0.01
//   future-9 T5:    $0 in every class, 1 of 1 Turn unpriced
// Tokens: input 1,000 + 2,000 + 1,000 + 10,000 + 500 + 100 = 14,600; cache read 10,000 + 5,000 + 20,000 = 35,000;
//   cache write 5m 2,000 + 1,000, 1h 1,000, TTL-less 300 = 4,300; output 500 + 1,000 + 2,000 + 1,000 + 100 + 50 = 4,650;
//   thinking T1 200 + T3 100 = 300, reported on 2 of 6 Turns.
//   Cache hit ratio = 35,000 / (14,600 + 35,000 + 3,000 + 1,000) = 35,000 / 53,600 = 65.3%.
export const usageChart = (page: Page, name: string) => page.evaluate((name) => {
  const chart = state.charts[name];
  return chart ? { labels: chart.data.labels, datasets: chart.data.datasets.map((d) => ({ label: d.label, data: [...d.data] })) } : null;
}, name);

// Cost by model's tick labels as the page lays them out, one array of lines per model: its name lines, then its money line last.
export const costByModelTicks = async (page: Page, models: number) => {
  await pickUsageSubview(page, 'Activity & Details');
  // scales.y.ticks is a real Chart.js member absent from the page's MountedChart (chart-payloads.d.ts).
  const read = () => page.evaluate(() => (state.charts.usageCostByModel as unknown as { scales: { y: { ticks: { label: string | string[] }[] } } })
    .scales.y.ticks.map((tick) => ([] as string[]).concat(tick.label)));
  // A chart drawn while its sub-view was hidden has no width until shown; its ticks are read once laid out at the visible width.
  await expect.poll(() => page.evaluate(() => state.charts.usageCostByModel!.width)).toBeGreaterThan(0);
  await expect.poll(async () => (await read()).length).toBe(models);
  return read();
};

export const allowanceHeading ='Weekly subscription allowance';
export const allowanceCard = (page: Page) => view(page).locator('.card').filter({
  has: page.getByRole('heading', { name: allowanceHeading, exact: true }),
});
export const allowanceHeader = '{"kind":"header","schema":2,"displayName":"Test Person"}';
export const allowanceReading = (timestamp: string, usedPercent: number, resetsAtSeconds: number | null): UsageAllowanceReading => ({
  kind: 'weeklyAllowance', runtime: 'codex', timestamp, usedPercent, resetsAtSeconds,
});

// The Chart.js subtitle lines a chart draws under its plot, which the copy button's image carries.
export const usageSubtitle = (page: Page, name: string) => page.evaluate((name) => {
  // The page's MountedChart options are untyped for plugins (chart-payloads.d.ts:MountOptions); Chart.js carries a subtitle there.
  const subtitle = (state.charts[name]! as unknown as { options: { plugins?: { subtitle?: { display: boolean; text: string | string[] } } } }).options.plugins?.subtitle;
  return subtitle ? { display: subtitle.display, text: ([] as string[]).concat(subtitle.text) } : null;
}, name);

// A table's body rows as cell text; a cost cell reads as its amount, without its marker.
export const tableRows = (page: Page, id: string) => page.locator(`#${id} tbody tr`).evaluateAll((trs) => trs.map((tr) => {
  const cells = Array.from(tr.children).map((cell) => (cell.classList.contains('usage-cost-figure') ? cell.querySelector('.usage-cost-amount')!.textContent : cell.textContent));
  return cells;
}));

export const usageChartKeys = (page: Page) => page.evaluate(() => Object.keys(state.charts).filter((key) => key.startsWith('usage')));

// The message beside each usage chart's hidden holder, null where no message stands in for the chart.
export const usageEmptyMessages = (page: Page) => page.evaluate(() => ['usageCostTrendChart', 'usageCostByModel']
  .map((id): [string, string | null] => [id, document.querySelector(`.chart-wrap:has(#${id}) + .card-empty`)?.textContent ?? null]));

export function expectCloseEach(actual: number[], expected: number[], what: string) {
  expect(actual.length, what).toBe(expected.length);
  actual.forEach((value, i) => expect(value, `${what}[${i}]`).toBeCloseTo(expected[i], 12));
}

// 30 days with `values` on the named day indexes and 0 elsewhere.
export const month30 = (values: Record<number, number>) => Array.from({ length: 30 }, (_, i) => values[i] ?? 0);
