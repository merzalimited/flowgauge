import { test, expect } from '@playwright/test';
import { axeFindings, labelInNameFindings, pickUsageRepo, pickUsageSubview, showUsageTab } from './_helpers';
import { fixture, handFile, load, sectionsPainted, view } from './_usage-view';

// THE NAMES OF THE USAGE VIEW'S FLOW BUTTONS AND TURN CHOICES: each contains the text the control shows (WCAG 2.5.3).
// Token flow: 100 tokens a Turn, both on main of acme/app, so Codex to main is 100, and Claude Code to main is 100 with
// its output not recorded, a lower bound shown as ≥100.
// Turns: basic.jsonl session 1 holds claude-opus-5 at 2026-09-10T10:00Z and claude-sonnet-5 at 12:00Z, which are 3:00 AM
// and 5:00 AM in Los Angeles, so the model changes at Turn 2.

test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

const [HEADER, TURN] = handFile(['shared', '2026-09-10T12:00:00-07:00', 'claude-opus-5', 100]).split('\n');
const FLOWS = `${[HEADER, ...[
  { turnId: 'claude', runtime: 'claude-code', outputRecorded: false },
  { turnId: 'codex', runtime: 'codex' },
].map((turn) => JSON.stringify({ ...JSON.parse(TURN), ...turn }))].join('\n')}\n`;
const ACME_APP = { id: 'R_app', installationId: 101, nameWithOwner: 'acme/app', isPrivate: true, isArchived: false, hasIssues: true };

// new behaviour
// Mutation: put a comma or "at least" between the route and the count in the button's name.
test('each Token flow button is named by the text it shows', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await load(page, {
    usage_extent: { store: FLOWS },
    github_session_status: { ok: { connected: true, login: 'octocat', expiresInS: 7200, expired: false } },
    github_repositories: { ok: [ACME_APP] },
    github_usage_pull_requests: { ok: { repository: ACME_APP, defaultBranch: 'main', readAt: '2026-09-14T18:00:00Z', pullRequests: [] } },
  });
  await showUsageTab(page);
  await sectionsPainted(page);
  await pickUsageRepo(page, 'github.com/acme/app');
  await pickUsageSubview(page, 'Delivery & PRs');
  await page.locator('#usagePrLoad').click();
  await expect(page.locator('#usagePrFreshness')).toHaveText('0 PRs synced');
  await pickUsageSubview(page, 'Overview');
  await sectionsPainted(page);
  const flows = page.locator('#usageTokenFlow .usage-flow-button');
  await expect(flows).toHaveCount(2);
  for (const [shown, name] of [
    ['Codex to Main / coordinator 100', 'Codex to Main / coordinator 100 recorded tokens. Filter to Codex'],
    ['Claude Code to Main / coordinator ≥100', 'Claude Code to Main / coordinator ≥100 recorded tokens, at least. Filter to Claude Code'],
  ]) {
    const button = flows.filter({ hasText: shown.slice(0, shown.indexOf(' to ')) });
    await expect(button).toBeVisible();
    await expect(button).toHaveText(shown, { useInnerText: true });
    await expect.soft(button).toHaveAccessibleName(name);
    await expect.soft(button).toHaveAccessibleName(new RegExp(shown));
    await expect(button).toHaveAccessibleDescription(/^Share of source: /);
  }
  expect.soft((await axeFindings(page, '#usageView')).filter(({ id }) => id === 'label-content-name-mismatch')).toEqual([]);
});

// new behaviour
// Mutation: keep the time and model inside the radio's name, or drop them from its description.
test('each Turn choice is named by the text it shows and described by its time and model', async ({ page }) => {
  await load(page, { usage_extent: { store: fixture('basic.jsonl') } });
  await showUsageTab(page);
  await sectionsPainted(page);
  await pickUsageSubview(page, 'Activity & Details');
  await sectionsPainted(page);
  // Session 00000001-0000-4000-8000-000000000001 is the only one that starts on Sep 10.
  await view(page).locator('#usageSessionTable tbody tr').filter({ hasText: 'Sep 10' }).locator('.usage-session-toggle').click();
  const radios = page.locator('#usageSessionTurns').getByRole('radio');
  await expect(radios).toHaveCount(2);
  await expect.soft(radios.nth(0)).toHaveAccessibleName('Turn 1');
  await expect.soft(radios.nth(1)).toHaveAccessibleName('Turn 2 Model change');
  await expect.soft(radios.nth(0)).toHaveAccessibleDescription('Sep 10, 2026, 3:00:00 AM, claude-opus-5');
  await expect.soft(radios.nth(1)).toHaveAccessibleDescription('Sep 10, 2026, 5:00:00 AM, claude-sonnet-5');
  expect.soft(await labelInNameFindings(page, '#usageView')).toEqual([]);
  await radios.nth(0).focus();
  await expect(radios.nth(0)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(radios.nth(1)).toBeChecked();
  await expect(radios.nth(1)).toBeFocused();
  await expect(page.locator('#usageSessionTurnReadout p')).toHaveText('Turn 2 · Sep 10, 2026, 5:00:00 AM · claude-sonnet-5');
});
