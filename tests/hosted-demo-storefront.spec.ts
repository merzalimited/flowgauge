import { test, expect } from '@playwright/test';
import { serveRepoOverHttp } from './_helpers';

const DEMO_ORIGIN = 'http://app.flowgauge.app';
const RETIRED_RELAY = 'https://flowgauge-waitlist.zain-gulel.workers.dev';

test('hosted demo explains desktop availability and opens sample data without signup', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serveRepoOverHttp(page, DEMO_ORIGIN);
  const relayRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).origin === RETIRED_RELAY) relayRequests.push(request.url());
  });
  await page.goto(DEMO_ORIGIN);

  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'Try the Flowgauge web demo with sample data or a Jira export. The free desktop app connects to Jira and GitHub and analyses local Claude Code, Codex and Antigravity usage.',
  );
  const start = page.locator('#emptyState');
  await expect(start.getByRole('heading', { name: 'See how your team’s work flows' })).toBeVisible();
  await expect(start.getByText('Your Jira data stays in your browser.', { exact: true })).toBeVisible();
  const desktopLink = start.getByRole('link', { name: 'Explore the free desktop app' });
  await expect(desktopLink).toBeInViewport();
  await expect(desktopLink).toHaveAttribute('href', 'https://flowgauge.app/#desktop-details');
  await expect(start.getByRole('list')).toHaveCount(0);
  await expect(start.locator('.empty-state-chart')).toBeHidden();
  await expect(start.getByRole('button', { name: 'Upload a Jira CSV' })).toBeVisible();

  await start.getByRole('button', { name: 'Load sample data' }).click();
  await expect(page.locator('#dashboardContent')).toBeVisible();
  await expect(page.locator('#fileStatus')).toContainText('sample-team-board.csv');
  await expect(page.locator('#waitlistToast, #waitlistForm')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /notify me|join the waitlist/i })).toHaveCount(0);
  expect(relayRequests).toEqual([]);
});
