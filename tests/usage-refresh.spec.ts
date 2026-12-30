import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { expectUsageScope, INDEX_HTML, installUsageStub, leaveUsageTab, pickUsageRange, pickUsageRepo, pickUsageSubview, pickUsageTool, releaseUsage, showUsageTab, usageCallsOf, type UsageScript } from './_helpers';
import { handFile, load, openPricing, sectionsPainted, status, subviewButton, tile, TODAY, view } from './_usage-view';

// REFRESHING OVER SHOWN FIGURES, desktop only: a run that reads new usage while the Usage view holds figures leaves them
// usable, then replaces them in place (src/script/01c-usage-file.js, 01f-usage-view.js and 01g-usage-results.js). A held
// usage_regenerate answer is a run under way, and its `store` is what that run saves when it is released. Pinned against
// the plan's copy word for word and hand counts, never the page's own output.
//
// Turns oracle, today 2026-09-14 in America/Los_Angeles, every Turn at noon there. Last 30 days is 08-16..09-14 and last 7
// days 09-08..09-14.
//   FIRST   Claude Code 08-20, 09-10, 09-12; Codex 08-25, 09-11.
//           30 days: 3 + 2 = 5. 7 days: 2 + 1 = 3.
//   SECOND  FIRST, then Claude Code 09-13; Codex 08-26, 09-13.
//           30 days: 4 + 4 = 8, Codex alone 4.
//           7 days, both tools: Claude Code 09-10, 09-12, 09-13 = 3, Codex 09-11, 09-13 = 2, and 3 + 2 = 5.
//   THIRD   SECOND, then Codex 09-12, 09-13, 09-14.
//           30 days: 4 + 7 = 11. 7 days, Codex alone: 09-11, 09-13, 09-12, 09-13, 09-14 = 5.
//           7 days, both tools: Claude Code 09-10, 09-12, 09-13 = 3, and 3 + 5 = 8.
//   NO_CODEX  Claude Code 08-20, 09-10, 09-12, 09-13. 30 days: 4.
//   PR_FIRST  feature/seven 09-10; main 09-11. 30 days: 2, of which feature/seven, the head of pull request 7, 1.
//   PR_SECOND PR_FIRST, then feature/seven 09-12. 30 days: 3, of which feature/seven 2.

const REFRESHING = 'Reading new usage in the background. These figures update when it finishes.';
const FINISHED = 'The usage file finished updating.';
const WAITING = 'The usage file is still updating. The figures will load here by themselves when it finishes. You can switch to another tab and come back.';
const NO_USAGE_FILE = 'There is no usage file. Regenerate it to read the Claude Code, Codex and Antigravity logs on this computer.';
const KEPT_CHANGING = 'The usage file kept changing while Usage was reading it. Try again.';
const CHANGED = { err: { kind: 'usage-changed' } };
const ioFailure = (error: string) => ({ err: { kind: 'io', error } });
const ioText = (error: string) => `Flowgauge couldn’t read or write a file (${error}). Check that the folders are readable and try again.`;
const RAN = { folder: '/home/test/.claude', claudeFound: true, codexFolder: '/home/test/.codex', codexFound: true, antigravityFolder: '/home/test/.gemini/antigravity-cli', antigravityFound: true, antigravityWorkspaces: 'read', rows: 7, skipped: 0, unkeyed: 0, unattributed: 0, lastRun: TODAY.getTime() };
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

// A usage file of one Turn per row, each the fields that set it apart from the shared one.
const [HEADER, SHARED_TURN] = handFile(['shared', '2026-09-10T12:00:00-07:00', 'claude-opus-5', 100]).split('\n');
const storeOf = (turns: { runtime?: string; day?: string; branch?: string }[]) => [HEADER, ...turns.map(({ day = '09-10', ...turn }, i) =>
  JSON.stringify({ ...JSON.parse(SHARED_TURN), ...turn, turnId: `turn-${i}`, timestamp: `2026-${day}T12:00:00-07:00` }))].join('\n') + '\n';
const claude = (day: string) => ({ runtime: 'claude-code', day });
const codex = (day: string) => ({ runtime: 'codex', day });
const FIRST_TURNS = [claude('08-20'), claude('09-10'), claude('09-12'), codex('08-25'), codex('09-11')];
const SECOND_TURNS = [...FIRST_TURNS, claude('09-13'), codex('08-26'), codex('09-13')];
const FIRST = storeOf(FIRST_TURNS);
const SECOND = storeOf(SECOND_TURNS);
const NO_CODEX = storeOf([claude('08-20'), claude('09-10'), claude('09-12'), claude('09-13')]);
const NO_TURNS = storeOf([]);
const THIRD = storeOf([...SECOND_TURNS, codex('09-12'), codex('09-13'), codex('09-14')]);

// The pull requests of the shared Turn's repository, github.com/acme/app: number 7, merged 09-13 from feature/seven.
const PR_FIRST_TURNS = [{ day: '09-10', branch: 'feature/seven' }, { day: '09-11', branch: 'main' }];
const PR_FIRST = storeOf(PR_FIRST_TURNS);
const PR_SECOND = storeOf([...PR_FIRST_TURNS, { day: '09-12', branch: 'feature/seven' }]);
const ACME_APP = { id: 'R_app', installationId: 101, nameWithOwner: 'acme/app', isPrivate: true, isArchived: false, hasIssues: true };
const PULL_REQUESTS = {
  repository: ACME_APP, defaultBranch: 'main', readAt: '2026-09-14T18:00:00Z',
  pullRequests: [{ id: 'PR_seven', number: 7, title: 'Add the seventh view', state: 'MERGED', isDraft: false, createdAt: '2026-09-10T12:00:00Z',
    closedAt: '2026-09-13T20:00:00Z', mergedAt: '2026-09-13T20:00:00Z', headRefName: 'feature/seven', headRepository: { id: 'R_app', nameWithOwner: 'acme/app' } }],
};

// The branch list pages by 100. The earlier file holds branch-011 to branch-130, and the refresh adds branch-001 to
// branch-010 before them, so its second page starts 10 names earlier than the earlier file's.
const branchNames = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `branch-${String(from + i).padStart(3, '0')}`);
const branchStore = (names: string[]) => storeOf(names.map((branch) => ({ branch })));
const FEWER_BRANCHES = branchStore(branchNames(11, 130));
const MORE_BRANCHES = branchStore(branchNames(1, 130));

test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

const turns = (page: Page) => tile(page, 'Turns').locator('.kpi-value');
const spinner = (page: Page) => page.locator('#usageSpinner');
const branchOptions = (page: Page) => page.locator('#usageBranchList').getByRole('option', { includeHidden: true });
const branchMore = (page: Page) => page.locator('#usageBranchPanel .usage-more');
const branchMoreStatus = (page: Page) => branchMore(page).locator('.usage-view-sub');
const callCount = async (page: Page, cmd: string) => (await usageCallsOf(page, cmd)).length;
const rescript = (page: Page, updates: UsageScript) => page.evaluate((updates) => (window as unknown as { __desktop: { script: (u: unknown) => void } }).__desktop.script(updates), updates);

// Two frames, by which time an answer already released has reached the page.
const framesPainted = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// Opens Usage over `store` with the launch run held at index 0; its release saves `next`.
async function openDuringRun(page: Page, store: string, next: string, script: UsageScript = {}, errors: string[] = []) {
  await load(page, { usage_extent: { store }, usage_regenerate: { ok: RAN, store: next, hold: true }, ...script }, errors);
  await showUsageTab(page);
  await sectionsPainted(page);
}

// Loads the page on a clock the test can run forward, for a read that pauses between its attempts.
async function loadOnPageClock(page: Page, script: UsageScript) {
  await installUsageStub(page, script);
  await page.clock.install({ time: TODAY });
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
}

async function pressRegenerate(page: Page) {
  await openPricing(page, '#usageRegenerateBtn');
  await page.locator('#usageRegenerateBtn').click();
  await page.locator('#usagePricingBtn').click();
  await expect(page.locator('#usagePricingPop')).toBeHidden();
}

test.describe('Refreshing over shown figures (desktop)', () => {
  // Mutation: show the ring only while the view itself is reading.
  test('figures stay usable and the status names the background read', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    await expect(turns(page)).toHaveText('5');
    await expect(status(page)).toHaveText(REFRESHING);
    await expect(spinner(page)).toBeVisible();
    await expect(page.locator('#usageView[aria-busy="true"], #usageView [aria-busy="true"]')).toHaveCount(0);
    await pickUsageRange(page, '7d');
    await expect(turns(page)).toHaveText('3');
    await expect(status(page)).toHaveText(REFRESHING);
    await expect(spinner(page)).toBeVisible();
  });

  // Mutation: reload the view with usageLoad when the run finishes, which builds the controls again.
  test('a finished refresh replaces the figures in place', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    await expect(turns(page)).toHaveText('5');
    const control = await page.locator('#usageRangePills').elementHandle();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).toHaveText(FINISHED);
    await expect(spinner(page)).toBeHidden();
    expect(await control!.evaluate((el) => el === document.getElementById('usageRangePills')), 'the range control is the same element').toBe(true);
  });

  // Mutation: drop the revision check, so every finished run asks for a summary.
  test('a refresh that changed nothing asks for no summary', async ({ page }) => {
    await openDuringRun(page, FIRST, FIRST);
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect(status(page)).toHaveText(FINISHED);
    expect(await callCount(page, 'usage_extent')).toBe(2);
    expect(await callCount(page, 'usage_summary')).toBe(1);
    await expect(turns(page)).toHaveText('5');
  });

  // Mutation: hand the failure to usageShowFailure, which drops the figures.
  test('a failed refresh keeps the figures and says why', async ({ page }) => {
    await openDuringRun(page, FIRST, FIRST, { usage_regenerate: [{ ...ioFailure('PermissionDenied'), hold: true }, ioFailure('TimedOut')] });
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect(status(page)).toHaveText(ioText('PermissionDenied'));
    await expect(status(page)).toHaveClass(/live-connect-error/);
    await expect(turns(page)).toHaveText('5');
    await pressRegenerate(page);
    await expect(status(page)).toHaveText(ioText('TimedOut'));
    await expect(status(page)).toHaveClass(/live-connect-error/);
    await expect(turns(page)).toHaveText('5');
  });

  // Mutation: commit the refresh's reply whatever the view now selects.
  test('a filter or tool picked during a refresh lands on the new figures', async ({ page }) => {
    const heldSummary: UsageScript = { usage_summary: [{ hold: true }, { repeat: true }] };
    await openDuringRun(page, FIRST, SECOND, { usage_regenerate: [{ ok: RAN, store: SECOND, hold: true }, { ok: RAN, store: THIRD }] });
    await expect(turns(page)).toHaveText('5');
    await rescript(page, heldSummary);
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_summary'), 'the finished run asks for the new figures').toBe(2);
    await pickUsageTool(page, 'Codex');
    await releaseUsage(page, 1);
    await expect(turns(page)).toHaveText('4');
    await expect(status(page)).toHaveText(FINISHED);

    await rescript(page, heldSummary);
    const before = await callCount(page, 'usage_summary');
    await pressRegenerate(page);
    await expect.poll(() => callCount(page, 'usage_summary'), 'the pressed run asks for the new figures').toBe(before + 1);
    await pickUsageRange(page, '7d');
    await releaseUsage(page, 2);
    await expect(status(page)).toHaveText(FINISHED);
    await expect(turns(page)).toHaveText('5');
  });

  // Mutation: omit `revision` from the usage_page call.
  test('Show more after a refresh continues the new list', async ({ page }) => {
    await openDuringRun(page, FEWER_BRANCHES, MORE_BRANCHES);
    await expect(branchMoreStatus(page)).toHaveText('Showing 100 of 120 branches.');
    await releaseUsage(page, 0);
    await expect(branchMoreStatus(page)).toHaveText('Showing 100 of 130 branches.');
    await page.locator('#usageBranch').click();
    await branchMore(page).getByRole('button', { name: 'Show 30 more', exact: true }).click();
    await expect(branchMoreStatus(page)).toHaveText('All 130 branches shown.');
    await expect(branchOptions(page)).toHaveText(['All branches', ...branchNames(1, 130)]);
    // The first store is revision 1, so the one the run saved is revision 2.
    expect(await usageCallsOf(page, 'usage_page')).toEqual([expect.objectContaining({ list: { kind: 'branches', search: '' }, offset: 100, revision: 2 })]);
  });

  // Mutation: treat `usage-changed` as a failure of the page.
  test('Show more refused as changed refreshes without an error', async ({ page }) => {
    await load(page, {
      usage_extent: [{ store: FEWER_BRANCHES }, { store: MORE_BRANCHES, hold: true }],
      usage_page: CHANGED,
    });
    await showUsageTab(page);
    await expect(branchMoreStatus(page)).toHaveText('Showing 100 of 120 branches.');
    await page.locator('#usageBranch').click();
    await branchMore(page).getByRole('button', { name: 'Show 20 more', exact: true }).click();
    await expect.poll(() => callCount(page, 'usage_extent'), 'the refused page starts a refresh').toBe(2);
    await expect(branchMoreStatus(page)).not.toHaveClass(/live-connect-error/);
    await releaseUsage(page, 0);
    await expect(branchMoreStatus(page)).toHaveText('Showing 100 of 130 branches.');
    await expect(branchMoreStatus(page)).not.toHaveClass(/live-connect-error/);
    await expect(branchOptions(page)).toHaveText(['All branches', ...branchNames(1, 100)]);
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
  });

  // Mutation: skip the check that Usage is still open when the refresh's extent answers.
  test('leaving Usage during a refresh drops it', async ({ page }) => {
    const errors: string[] = [];
    await openDuringRun(page, FIRST, SECOND, { usage_extent: [{ store: FIRST }, { store: SECOND, hold: true }, { store: SECOND }] }, errors);
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_extent'), 'the finished run asks for the new extent').toBe(2);
    await leaveUsageTab(page);
    await releaseUsage(page, 1);
    await framesPainted(page);
    // Leaving empties the status line, and a dropped refresh writes nothing to it.
    await expect(status(page)).toHaveText('');
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('8');
    await sectionsPainted(page);
    // One summary for each opening, and none for the refresh.
    expect(await callCount(page, 'usage_summary')).toBe(2);
    expect(errors).toEqual([]);
  });

  // existing behaviour: with no usage file yet, a read answers `busy` for as long as the first scan runs.
  // Mutation: show the no-file notice on `busy`.
  test('a new machine keeps its loading state until the first scan commits', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: RAN, store: FIRST, hold: true }],
      usage_extent: [{ err: { kind: 'no-usage-file' } }, { err: { kind: 'busy' } }],
    });
    await showUsageTab(page);
    await expect(status(page)).toHaveText('Regenerating the usage file…');
    await leaveUsageTab(page);
    await showUsageTab(page);
    await expect(status(page)).toHaveText(WAITING);
    await expect(spinner(page)).toBeVisible();
    await expect(view(page).locator('#usageViewFigures .kpi')).toHaveCount(0);
    await rescript(page, { usage_extent: { store: FIRST } });
    await releaseUsage(page, 0);
    await page.clock.runFor(2_000);
    await expect(turns(page)).toHaveText('5');
  });

  // Mutation: remove the status line's role, so the sentence is never announced.
  test('the background status passes the accessibility audit and stays still under reduced motion', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    await expect(view(page).getByRole('status').filter({ hasText: REFRESHING })).toBeVisible();
    await expect(spinner(page)).toBeVisible();
    const results = await new AxeBuilder({ page }).include('#usageView').withTags(AXE_TAGS).analyze();
    expect(results.violations).toEqual([]);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(spinner(page)).toHaveCSS('animation-name', 'usageSpin');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(spinner(page)).toHaveCSS('animation-name', 'none');
  });

  // Mutation: ignore a run that ends during the opening read.
  test('a run that ends while Usage is opening refreshes the figures once they show', async ({ page }) => {
    await load(page, {
      usage_extent: { store: FIRST },
      usage_regenerate: { ok: RAN, store: SECOND, hold: true },
      usage_summary: [{ hold: true }, { repeat: true }],
    });
    await showUsageTab(page);
    // The opening summary is worked out over FIRST before the run saves, so it answers FIRST's figures when released.
    await expect.poll(() => callCount(page, 'usage_summary')).toBe(1);
    await releaseUsage(page, 0);
    await releaseUsage(page, 1);
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).toHaveText(FINISHED);
  });

  // Mutation: treat `usage-changed` as a read failure.
  test('an opening read whose store changed is read again from the extent', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_extent: [{ store: FIRST }, { store: SECOND }],
      usage_summary: [CHANGED, { repeat: true }],
    });
    await showUsageTab(page);
    await expect.poll(() => callCount(page, 'usage_summary')).toBe(1);
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await page.clock.runFor(2_000);
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    expect(await callCount(page, 'usage_extent')).toBe(2);

    // A store that never settles spends the whole budget: 150 pauses of 2 seconds.
    await leaveUsageTab(page);
    await rescript(page, { usage_summary: { ...CHANGED, repeat: true } });
    await showUsageTab(page);
    await expect.poll(() => callCount(page, 'usage_summary')).toBeGreaterThan(2);
    await page.clock.runFor(300_000);
    await expect(status(page)).toHaveText(KEPT_CHANGING);
  });

  // Mutation: show the refusal as a failure.
  test('a filter refused as changed lands on the new figures', async ({ page }) => {
    await load(page, {
      usage_extent: [{ store: FIRST }, { store: THIRD }],
      usage_summary: [{}, CHANGED, { repeat: true }],
    });
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('5');
    await pickUsageRange(page, '7d');
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await expectUsageScope(page, { range: '7d' });
  });

  // Mutation: show the empty notice while the run is under way.
  test('an empty store during a run waits and then shows the first figures', async ({ page }) => {
    await load(page, { usage_extent: { store: NO_TURNS }, usage_regenerate: { ok: RAN, store: FIRST, hold: true } });
    await showUsageTab(page);
    await expect(status(page)).toHaveText(WAITING);
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('5');
  });

  // Mutation: replace the figures with the failure.
  test('a refresh that failed before Usage opened leaves the saved figures readable', async ({ page }) => {
    await load(page, { usage_extent: { store: FIRST }, usage_regenerate: ioFailure('PermissionDenied') });
    await expect.poll(() => callCount(page, 'usage_regenerate')).toBe(1);
    await expect.poll(() => page.evaluate(() => state.usage.regenerating), 'the launch run has settled').toBe(false);
    await expect(view(page)).toHaveCount(0);
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('5');
    await expect(status(page)).toHaveText(ioText('PermissionDenied'));
    await expect(status(page)).toHaveClass(/live-connect-error/);
  });

  // A read puts a remembered tool the store no longer holds back to All tools (usageKeepFilters in 01f-usage-view.js).
  // Mutation: refresh in place with the missing tool still selected.
  test('a refresh that finds the picked tool gone reads the view again', async ({ page }) => {
    await openDuringRun(page, FIRST, NO_CODEX);
    await pickUsageTool(page, 'Codex');
    await expect(turns(page)).toHaveText('2');
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('4');
    await expectUsageScope(page, { tool: 'All tools' });
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
  });

  // Mutation: check only that Usage is open when the extent answers, not which opening asked.
  test('a refresh answered after Usage reopened is dropped', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND, { usage_extent: [{ store: FIRST }, { store: SECOND, hold: true }, { store: THIRD }] });
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_extent'), 'the finished run asks for the new extent').toBe(2);
    await leaveUsageTab(page);
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('11');
    await releaseUsage(page, 1);
    await pickUsageRange(page, '7d');
    await expect(turns(page)).toHaveText('8');
    // One summary for each opening and one for the range, and none for the late extent.
    expect(await callCount(page, 'usage_summary')).toBe(3);
  });

  // existing behaviour
  // Mutation: judge the refresh only by its own sequence and Usage being open, not by the read it started under.
  test('a delete during a refresh is not undone by its late answer', async ({ page }) => {
    const errors: string[] = [];
    await openDuringRun(page, FIRST, SECOND, {
      usage_extent: [{ store: FIRST }, { store: SECOND }, { err: { kind: 'no-usage-file' } }],
      usage_summary: [{}, { hold: true }],
      usage_delete: { ok: { removed: ['usage.sqlite3'], backup: { state: 'missing' } } },
    }, errors);
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_summary'), 'the finished run asks for the new figures').toBe(2);
    await openPricing(page, '#usageDeleteOpen');
    await page.locator('#usageDeleteOpen').click();
    await page.locator('#usageDeleteConfirm').click();
    await expect(page.locator('#usageDeleteStatus')).toHaveText('Deleted usage.sqlite3. There was no usage.jsonl backup to keep.');
    await expect(status(page)).toHaveText(NO_USAGE_FILE);
    await expect(view(page).locator('#usageViewFigures')).toHaveCount(0);
    await releaseUsage(page, 1);
    await framesPainted(page);
    await expect(status(page)).toHaveText(NO_USAGE_FILE);
    await expect(spinner(page)).toBeHidden();
    await expect(view(page).locator('#usageViewFigures')).toHaveCount(0);
    expect(await callCount(page, 'usage_summary')).toBe(2);
    expect(errors).toEqual([]);
  });

  // existing behaviour
  // Mutation: drop the sequence check, so an older refresh commits after a newer one.
  test('a newer refresh wins over an older one still on its way', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND, {
      usage_regenerate: [{ ok: RAN, store: SECOND, hold: true }, { ok: RAN, store: THIRD }],
      usage_summary: [{}, { hold: true }, { repeat: true }],
    });
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_summary'), 'the finished run asks for the new figures').toBe(2);
    await pressRegenerate(page);
    await expect(turns(page)).toHaveText('11');
    await expect(status(page)).toHaveText(FINISHED);
    await releaseUsage(page, 1);
    await framesPainted(page);
    await expect(turns(page)).toHaveText('11');
    await pickUsageRange(page, '7d');
    await expect(turns(page)).toHaveText('8');
    // The opening, the two refreshes and the range. The range asked at the older revision would be refused and asked again.
    expect(await callCount(page, 'usage_summary')).toBe(4);
  });

  // existing behaviour
  // Mutation: start the refresh with usageBeginRead, which interrupts the pull request read.
  test('a pull request read in flight survives a refresh', async ({ page }) => {
    await openDuringRun(page, PR_FIRST, PR_SECOND, {
      github_session_status: { ok: { connected: true, login: 'octocat', expiresInS: 7200, expired: false } },
      github_repositories: { ok: [ACME_APP] },
      github_usage_pull_requests: { ok: PULL_REQUESTS, hold: true },
    });
    await pickUsageRepo(page, 'github.com/acme/app');
    await pickUsageSubview(page, 'Delivery & PRs');
    await expect(turns(page)).toHaveText('2');
    await page.locator('#usagePrLoad').click();
    await expect.poll(() => callCount(page, 'github_usage_pull_requests'), 'the pull requests are being read').toBe(1);
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('3');
    await expect(status(page)).toHaveText(FINISHED);
    await expect(page.locator('#usagePrStatus')).toHaveText('Reading pull requests…');
    await releaseUsage(page, 1);
    await expect(page.locator('#usagePrFreshness')).toHaveText('1 PR synced');
    const row = page.locator('#usagePullRequestTable tr[data-usage-pr-row]');
    await expect(row).toHaveCount(1);
    await expect(row.getByRole('rowheader')).toContainText('Add the seventh view');
    // The Turns column, after Merged, Tools and Cycle time.
    await expect(row.locator('td').nth(3)).toHaveText('2');
    expect(await callCount(page, 'github_usage_pull_requests')).toBe(1);
  });

  // existing behaviour
  // Mutation: read again from the extent without counting the pauses.
  test('a store that keeps changing under a refresh keeps the figures and says why', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_extent: { store: FIRST },
      usage_regenerate: { ok: RAN, store: SECOND, hold: true },
      usage_summary: [{}, { ...CHANGED, repeat: true }],
    });
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_summary'), 'the finished run asks for the new figures').toBeGreaterThan(1);
    await expect(status(page)).toHaveText(REFRESHING);
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    // The whole budget: 150 pauses of 2 seconds.
    await page.clock.runFor(300_000);
    await expect(status(page)).toHaveText(KEPT_CHANGING);
    await expect(status(page)).toHaveClass(/live-connect-error/);
    await expect(spinner(page)).toBeHidden();
    await expect(turns(page)).toHaveText('5');
  });

  // existing behaviour
  // Mutation: set the Activity & Details sub-view on every press.
  test('Regenerate over shown figures keeps the sub-view the reader is on', async ({ page }) => {
    await load(page, { usage_extent: { store: FIRST }, usage_regenerate: [{ ok: RAN, store: FIRST }, { ok: RAN, store: SECOND }] });
    const expectDelivery = async () => {
      await expect(subviewButton(page, 'Delivery & PRs')).toHaveAttribute('aria-pressed', 'true');
      await expect(subviewButton(page, 'Activity & Details')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator('#usagePrCostCard')).toBeVisible();
      await expect(page.locator('#usageSessionCard')).toBeHidden();
    };
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('5');
    await pickUsageSubview(page, 'Delivery & PRs');
    await pressRegenerate(page);
    await expect(turns(page)).toHaveText('8');
    await expectDelivery();
    // A refresh in place does not mount the sub-views again, so the one the press left kept shows on the next opening.
    await leaveUsageTab(page);
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('8');
    await expectDelivery();
  });
});
