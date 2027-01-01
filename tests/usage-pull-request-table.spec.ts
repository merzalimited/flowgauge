import { test, expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { goLight, pickUsageRepo, pickUsageSubview, settled, showUsageTab } from './_helpers';
import { AL, handFile, load, sectionsPainted } from './_usage-view';

// THE MERGED PULL REQUESTS TABLE on the desktop (src/script/01g-usage-results.js): the bar under each priced row's
// Equivalent cost, as wide as its share of the costliest row shown.
//
// Cost oracle, claude-opus-5's list price of $5 per million input tokens, each pull request merged from its own branch:
//   #21  2,000,000 input tokens = $10.
//   #22  1,000,000 input tokens = $5, plus one Codex Turn, which has no price: at least $5.
//   #23    500,000 input tokens = $2.50.
//   #24          0 input tokens = $0.
//   #25  one Codex Turn alone: Unpriced.
//   85th percentile of the priced 0, 2.5, 5 and 10: 5 + 0.55 x 5 = 7.75, so #21 alone is above it.
//   Bar widths of $10: 100%, 50% and 25%. With #21 searched away, of $5: 100% and 50%.

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

const [HEADER, SHARED_TURN] = handFile(['shared', '2026-09-10T12:00:00-07:00', 'claude-opus-5', 100]).split('\n');
const STORE = [HEADER, ...[
  { branch: 'feature/p21', inputTokens: 2_000_000 },
  { branch: 'feature/p22', inputTokens: 1_000_000 },
  { branch: 'feature/p22', runtime: 'codex' },
  { branch: 'feature/p23', inputTokens: 500_000 },
  { branch: 'feature/p24', inputTokens: 0 },
  { branch: 'feature/p25', runtime: 'codex' },
].map((turn, i) => JSON.stringify({ ...JSON.parse(SHARED_TURN), ...turn, turnId: `turn-${i}` }))].join('\n') + '\n';

const ACME_APP = { id: 'R_app', installationId: 101, nameWithOwner: 'acme/app', isPrivate: true, isArchived: false, hasIssues: true };
// A search for "tidy" hides #21 alone.
const TITLES: [number, string][] = [[21, 'Rewrite the importer'], [22, 'Tidy the header'], [23, 'Tidy the footer'], [24, 'Tidy the notes'], [25, 'Tidy the labels']];
const PULL_REQUESTS = {
  repository: ACME_APP, defaultBranch: 'main', readAt: '2026-09-14T18:00:00Z',
  pullRequests: TITLES.map(([number, title]) => ({ id: `PR_${number}`, number, title, state: 'MERGED', isDraft: false, createdAt: '2026-09-10T12:00:00Z',
    closedAt: '2026-09-13T20:00:00Z', mergedAt: '2026-09-13T20:00:00Z', headRefName: `feature/p${number}`, headRepository: { id: 'R_app', nameWithOwner: 'acme/app' } })),
};

test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

const table = (page: Page) => page.locator('#usagePullRequestTable');
const rows = (page: Page) => table(page).locator('tr[data-usage-pr-row]');
const row = (page: Page, number: number) => table(page).locator(`tr[data-usage-pr-row="${number}"]`);
const costCell = (page: Page, number: number) => row(page, number).locator('td').last();
const track = (page: Page, number: number) => costCell(page, number).locator('.usage-pr-cost-track');
const fill = (page: Page, number: number) => costCell(page, number).locator('.usage-pr-cost-fill');
const label = (page: Page, number: number) => row(page, number).getByText('Above 85th percentile');

async function openTable(page: Page) {
  await load(page, {
    usage_extent: { store: STORE },
    github_session_status: { ok: { connected: true, login: 'octocat', expiresInS: 7200, expired: false } },
    github_repositories: { ok: [ACME_APP] },
    github_usage_pull_requests: { ok: PULL_REQUESTS },
  });
  await showUsageTab(page);
  await sectionsPainted(page);
  await pickUsageRepo(page, 'github.com/acme/app');
  await pickUsageSubview(page, 'Delivery & PRs');
  await page.locator('#usagePrLoad').click();
  await expect(rows(page)).toHaveCount(5);
}

// Each named row draws a bar whose drawn fill is that share of its track, under the figure.
async function expectBars(page: Page, shares: Record<number, number>) {
  for (const [number, share] of Object.entries(shares)) {
    await expect(fill(page, Number(number)), `#${number} fill`).toBeVisible();
    const drawn = await costCell(page, Number(number)).evaluate((cell) => {
      const box = (selector: string) => cell.querySelector(selector)!.getBoundingClientRect();
      const bar = box('.usage-pr-cost-fill');
      return { share: bar.width / box('.usage-pr-cost-track').width, below: bar.top - box('.usage-cost-amount').bottom };
    });
    expect(Math.abs(drawn.share - share), `#${number} draws ${drawn.share} of its track, not ${share}`).toBeLessThanOrEqual(0.02);
    expect(drawn.below, `#${number} bar sits below its figure`).toBeGreaterThanOrEqual(0);
  }
}

async function expectNoBar(page: Page, ...numbers: number[]) {
  for (const number of numbers) {
    await expect(row(page, number)).toHaveCount(1);
    await expect(track(page, number)).toHaveCount(0);
    await expect(fill(page, number)).toHaveCount(0);
  }
}

// new behaviour
// Mutations: scale to every row rather than the shown ones; draw a bar for a zero cost.
test('each priced pull request shows a cost bar scaled to the costliest one shown', async ({ page }) => {
  await openTable(page);
  for (const [number, text] of [[21, '$10.00'], [22, `${AL}$5.00`], [23, '$2.50'], [24, '$0.00'], [25, 'Unpriced']] as const) {
    await expect(costCell(page, number)).toHaveText(text);
    await expect(label(page, number)).toHaveCount(number === 21 ? 1 : 0);
  }

  await expectBars(page, { 21: 1, 22: 0.5, 23: 0.25 });
  await expectNoBar(page, 24, 25);
  for (const number of [21, 22, 23]) await expect(track(page, number)).toHaveAttribute('aria-hidden', 'true');
  for (const number of [21, 22, 23, 24, 25]) {
    await expect(row(page, number).getByRole('rowheader')).toHaveCount(1);
    await expect(row(page, number).getByRole('cell')).toHaveCount(6);
  }
  const results = await new AxeBuilder({ page }).include('#usagePullRequestTable').withTags(AXE_TAGS).analyze();
  expect(results.violations).toEqual([]);

  await page.locator('#usagePrSearch').fill('tidy');
  await expect(rows(page)).toHaveCount(4);
  await expectBars(page, { 22: 1, 23: 0.5 });
  await expectNoBar(page, 24, 25);

  await page.locator('#usagePrSearch').fill('');
  await page.getByRole('button', { name: 'Show above 85th percentile', exact: true }).click();
  await expect(rows(page)).toHaveCount(1);
  await expectBars(page, { 21: 1 });
});

// The fill's contrast against its track and against the row's background, as drawn. The canvas paints each background
// over the ones behind it, so translucent layers composite as on screen.
function barContrast(bar: Locator) {
  return bar.evaluate((node) => {
    const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
      .getContext('2d', { willReadFrequently: true })!;
    // WCAG 2.x relative luminance of the pixel left by painting the colours over one another.
    const luminance = (colours: string[]) => {
      for (const colour of colours) {
        context.fillStyle = colour;
        context.fillRect(0, 0, 1, 1);
      }
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(channel => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const background = (element: Element) => getComputedStyle(element).backgroundColor;
    const behind: string[] = [];
    for (let element = node.closest('td'); element; element = element.parentElement as HTMLTableCellElement | null) {
      behind.unshift(background(element));
    }
    const track = [...behind, background(node.closest('.usage-pr-cost-track')!)];
    const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const drawn = luminance([...track, background(node)]);
    return { track: ratio(drawn, luminance(track)), row: ratio(drawn, luminance(behind)) };
  });
}

// WCAG 1.4.11: a graphic needs 3:1 against what it is drawn beside.
async function expectBarContrast(page: Page, what: string) {
  // A background still fading would read as the earlier state.
  await settled(page);
  for (const number of [21, 22, 23]) {
    const contrast = await barContrast(fill(page, number));
    expect.soft(contrast.track, `${what} #${number} fill against its track`).toBeGreaterThanOrEqual(3);
    expect.soft(contrast.row, `${what} #${number} fill against its row`).toBeGreaterThanOrEqual(3);
  }
}

// new behaviour
// Mutations: ignore the percentile flag in the fill's tone; give the fill the track's colour; give the ordinary fill
// another readable colour.
test('a cost bar is amber above the 85th percentile and clears contrast in every appearance', async ({ page }) => {
  await openTable(page);
  const html = page.locator('html');
  const fillColour = (number: number) => fill(page, number).evaluate((node) => getComputedStyle(node).backgroundColor);
  for (const [theme, palette] of [['dark', 'standard'], ['light', 'standard'], ['dark', 'colour-blind'], ['light', 'colour-blind']] as const) {
    if (theme === 'light') await goLight(page);
    else {
      const button = page.locator('#appearanceBtn');
      if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
      await page.locator('#themeToggle button[data-theme-val="dark"]').click();
    }
    await page.locator('#cvdPaletteToggle').setChecked(palette === 'colour-blind');
    await page.keyboard.press('Escape');
    if (theme === 'light') await expect(html).toHaveAttribute('data-theme', 'light');
    else await expect(html).not.toHaveAttribute('data-theme');
    if (palette === 'colour-blind') await expect(html).toHaveAttribute('data-cvd', 'on');
    else await expect(html).not.toHaveAttribute('data-cvd');
    for (const number of [21, 22, 23]) await expect(fill(page, number)).toHaveCount(1);
    await settled(page);

    const appearance = `${theme} ${palette}`;
    const amber = await label(page, 21).evaluate((node) => getComputedStyle(node).color);
    const blue = await fillColour(22);
    expect.soft(await fillColour(21), `${appearance} #21 fill matches its label`).toBe(amber);
    expect.soft(await fillColour(23), `${appearance} #23 fill matches #22's`).toBe(blue);
    expect.soft(blue, `${appearance} #22 fill differs from #21's`).not.toBe(amber);
    expect.soft(blue, `${appearance} #22 fill is data blue`).toBe(theme === 'light' ? 'rgb(37, 99, 235)' : 'rgb(91, 156, 246)');

    await page.mouse.move(0, 0);
    await expectBarContrast(page, `${appearance}, at rest,`);
    for (const number of [21, 22, 23]) {
      await row(page, number).focus();
      await expect(row(page, number)).toBeFocused();
      await expectBarContrast(page, `${appearance}, row #${number} focused,`);
      await row(page, number).blur();

      await row(page, number).getByRole('button', { name: `Inspect #${number}` }).click();
      await expect(row(page, number)).toHaveClass(/\busage-pr-selected\b/);
      await page.mouse.move(0, 0);
      await expectBarContrast(page, `${appearance}, row #${number} selected,`);
      await page.keyboard.press('Escape');
      await expect(row(page, number)).not.toHaveClass(/\busage-pr-selected\b/);
    }
  }
});
