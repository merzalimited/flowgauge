import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { expectUsageScope, INDEX_HTML, installUsageStub, leaveUsageTab, pickUsageRange, pickUsageRepo, pickUsageSubview, pickUsageTool, releaseUsage, showUsageTab, usageCallsOf, type UsageScript } from './_helpers';
import { allowanceHeader, allowanceReading, handFile, load, openPricing, sectionsPainted, status, subviewButton, tile, TODAY, view } from './_usage-view';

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
//   Codex has no price for the shared Turn's claude-opus-5, so 30 days leave 2 of FIRST's 5 Turns unpriced and 4 of SECOND's 8.
//   NO_CODEX  Claude Code 08-20, 09-10, 09-12, 09-13. 30 days: 4.
//   EARLIER   FIRST, then Claude Code 08-18. All time: 5 + 1 = 6, over 08-18..09-14, where FIRST's starts at 08-20.
//   PR_FIRST  feature/seven 09-10; main 09-11. 30 days: 2, of which feature/seven, the head of pull request 7, 1.
//   PR_SECOND PR_FIRST, then feature/seven 09-12. 30 days: 3, of which feature/seven 2.
//   PR_ROUTES PR_FIRST, then main 09-12 and Codex on main 09-12. 100 tokens a Turn: Codex to main 100, and Claude Code to the
//             merged pull request 100 and to main 200, where PR_FIRST's Claude Code to main is 100. Codex is drawn first.
//   PR_NO_MAIN  feature/seven 09-10, 09-11, 09-12. 30 days: 3, so Claude Code to the merged pull request is the one flow left.
//   ONE_NAME  Codex in acme/app 09-10, 09-11. 30 days: 2.
//   MORE_NAMES  ONE_NAME, then Codex in acme/app 09-12; Claude Code in acme/app 09-12; Codex in acme/api 09-11, 09-12, 09-13.
//             Claude Code sorts before Codex, and acme/api before acme/app. 30 days: 3 + 1 + 3 = 7.
//             Codex 3 + 3 = 6, Claude Code 1. acme/app 3 + 1 = 4, acme/api 3.
//   READING_ONLY  one Codex allowance reading and no Turn. READING_AND_TURNS adds FIRST's Turns. 30 days: 5.
//   MILLIONS_FIRST   Claude Code 09-10, 09-11, 09-12, each of 100,000,000 input tokens at claude-opus-5's $5 per million.
//             30 days: 300,000,000 tokens, $1,500.
//   MILLIONS_SECOND  MILLIONS_FIRST, then the same on 09-13. 30 days: 400,000,000 tokens, $2,000.
//   BILLIONS_FIRST   MILLIONS_FIRST's days, each of 3,000,000,000 input tokens. 30 days: 9,000,000,000 tokens, $45,000, and
//             $45,000 / 30 = $1,500 a day.
//   BILLIONS_SECOND  BILLIONS_FIRST, then the same on 09-13. 30 days: $60,000, and $60,000 / 30 = $2,000 a day.
//   APP_FIRST Claude Code, each Turn 1,000,000 input tokens at claude-opus-5's $5 per million. Last 7 days against the 7 days
//             before, 09-01..09-07: acme/app 09-01 $5, then 09-10, 09-11, 09-12 $15, so +$10; acme/api 09-01 $5, then 09-10,
//             09-11 $10, so +$5. The comparison steps run from the largest increase down: acme/app, acme/api.
//   API_FIRST APP_FIRST, then acme/api 09-12, 09-13: $5, then $20, so +$15 against acme/app's +$10: acme/api, acme/app.
//   Saturday 09-12 alone: FIRST 1 Turn, THIRD Claude Code 1 + Codex 1 = 2.
//   DAY_FIRST   sessions 1 to 120, each one Turn on 09-12 of 1,000 input tokens times its number, so costliest first runs from
//             session 120's 120,000 down to session 1's 1,000. 30 days: 120. The day's list shows 100 of 120, 20 more.
//   DAY_SECOND  DAY_FIRST, then session 200 with 200,000, now the costliest. 30 days: 120 + 1 = 121. The day's list shows 100
//             of 121, 21 more.

const REFRESHING = 'Reading new usage in the background. These figures update when it finishes.';
const FINISHED = 'The usage file finished updating.';
const WAITING = 'The usage file is still updating. The figures will load here by themselves when it finishes. You can switch to another tab and come back.';
const NO_USAGE_FILE = 'There is no usage file. Regenerate it to read the Claude Code, Codex and Antigravity logs on this computer.';
const KEPT_CHANGING = 'The usage file kept changing while Usage was reading it. Try again.';
const CHANGED = { err: { kind: 'usage-changed' } };
const ioFailure = (error: string) => ({ err: { kind: 'io', error } });
const ioText = (error: string) => `Flowgauge couldn’t read or write a file (${error}). Check that the folders are readable and try again.`;
const readIoText = (error: string) => `Flowgauge couldn’t read the usage file (${error}). Check that the app’s data folder is readable, then try again.`;
const SAVED_DATA_BUSY = 'Another program is using the GitHub data saved on this device. Close any program that has desktop.sqlite3 open, then try again.';
const SAVED_DATA_UNREADABLE = 'Flowgauge couldn’t open the GitHub data saved on this device.';
const GITHUB_UNREACHABLE = 'Couldn’t reach GitHub. Check your connection and try again.';
const RAN = { folder: '/home/test/.claude', claudeFound: true, codexFolder: '/home/test/.codex', codexFound: true, antigravityFolder: '/home/test/.gemini/antigravity-cli', antigravityFound: true, antigravityWorkspaces: 'read', rows: 7, skipped: 0, unkeyed: 0, unattributed: 0, lastRun: TODAY.getTime() };
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

// A usage file of one Turn per row, each the fields that set it apart from the shared one.
const [HEADER, SHARED_TURN] = handFile(['shared', '2026-09-10T12:00:00-07:00', 'claude-opus-5', 100]).split('\n');
const storeOf = (turns: { runtime?: string; day?: string; branch?: string; repository?: string; inputTokens?: number; sessionId?: string }[], header = HEADER) => [header, ...turns.map(({ day = '09-10', ...turn }, i) =>
  JSON.stringify({ ...JSON.parse(SHARED_TURN), ...turn, turnId: `turn-${i}`, timestamp: `2026-${day}T12:00:00-07:00` }))].join('\n') + '\n';
const claude = (day: string) => ({ runtime: 'claude-code', day });
const codex = (day: string) => ({ runtime: 'codex', day });
const FIRST_TURNS = [claude('08-20'), claude('09-10'), claude('09-12'), codex('08-25'), codex('09-11')];
const SECOND_TURNS = [...FIRST_TURNS, claude('09-13'), codex('08-26'), codex('09-13')];
const FIRST = storeOf(FIRST_TURNS);
const SECOND = storeOf(SECOND_TURNS);
const NO_CODEX = storeOf([claude('08-20'), claude('09-10'), claude('09-12'), claude('09-13')]);
const EARLIER = storeOf([...FIRST_TURNS, claude('08-18')]);
const NO_TURNS = storeOf([]);
const THIRD = storeOf([...SECOND_TURNS, codex('09-12'), codex('09-13'), codex('09-14')]);

// Totals of 1,000 or more, which the top figures round into a button named by the figure.
const heavyStore = (inputTokens: number, days: string[]) => storeOf(days.map((day) => ({ ...claude(day), inputTokens })));
const MILLIONS_FIRST = heavyStore(100_000_000, ['09-10', '09-11', '09-12']);
const MILLIONS_SECOND = heavyStore(100_000_000, ['09-10', '09-11', '09-12', '09-13']);
const BILLIONS_FIRST = heavyStore(3_000_000_000, ['09-10', '09-11', '09-12']);
const BILLIONS_SECOND = heavyStore(3_000_000_000, ['09-10', '09-11', '09-12', '09-13']);

// The refresh adds a tool and a repository that each sort before the only one the earlier file holds.
const APP = 'github.com/acme/app';
const API = 'github.com/acme/api';
const ONE_NAME_TURNS = [codex('09-10'), codex('09-11')];
const ONE_NAME = storeOf(ONE_NAME_TURNS);
const MORE_NAMES = storeOf([...ONE_NAME_TURNS, codex('09-12'), claude('09-12'), ...['09-11', '09-12', '09-13'].map((day) => ({ ...codex(day), repository: API }))]);

// The refresh raises acme/api's cost change past acme/app's, so the two comparison steps trade places.
const pricedTurns = (repository: string, days: string[]) => days.map((day) => ({ ...claude(day), repository, inputTokens: 1_000_000 }));
const APP_FIRST_TURNS = [...pricedTurns(APP, ['09-01', '09-10', '09-11', '09-12']), ...pricedTurns(API, ['09-01', '09-10', '09-11'])];
const APP_FIRST = storeOf(APP_FIRST_TURNS);
const API_FIRST = storeOf([...APP_FIRST_TURNS, ...pricedTurns(API, ['09-12', '09-13'])]);

const namedStore = (displayName: string | null) => storeOf(FIRST_TURNS, JSON.stringify({ ...JSON.parse(HEADER), displayName }));
const READING = JSON.stringify(allowanceReading('2026-09-10T12:00:00-07:00', 40, null));
const READING_ONLY = storeOf([], `${allowanceHeader}\n${READING}`);
const READING_AND_TURNS = storeOf(FIRST_TURNS, `${allowanceHeader}\n${READING}`);

// The pull requests of the shared Turn's repository, github.com/acme/app: number 7, merged 09-13 from feature/seven.
const PR_FIRST_TURNS = [{ day: '09-10', branch: 'feature/seven' }, { day: '09-11', branch: 'main' }];
const PR_FIRST = storeOf(PR_FIRST_TURNS);
const PR_SECOND = storeOf([...PR_FIRST_TURNS, { day: '09-12', branch: 'feature/seven' }]);
const PR_ROUTES = storeOf([...PR_FIRST_TURNS, { day: '09-12', branch: 'main' }, { ...codex('09-12'), branch: 'main' }]);
const PR_NO_MAIN = storeOf(['09-10', '09-11', '09-12'].map((day) => ({ day, branch: 'feature/seven' })));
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

// A Cost trend day's sessions page by 100, and the refresh adds the costliest one above them.
const daySession = (n: number) => ({ ...claude('09-12'), sessionId: `00000010-0000-4000-8000-${String(n).padStart(12, '0')}`, inputTokens: n * 1_000 });
const DAY_FIRST_TURNS = Array.from({ length: 120 }, (_, i) => daySession(i + 1));
const DAY_FIRST = storeOf(DAY_FIRST_TURNS);
const DAY_SECOND = storeOf([...DAY_FIRST_TURNS, daySession(200)]);

test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

const turns = (page: Page) => tile(page, 'Turns').locator('.kpi-value');
const spinner = (page: Page) => page.locator('#usageSpinner');
// The ring's animations as the browser times them. `endTime` is in milliseconds, Infinity when the turning never ends.
const ringAnimations = (page: Page) => spinner(page).evaluate((el) => el.getAnimations().map((animation) =>
  ({ name: (animation as CSSAnimation).animationName, playState: animation.playState, endTime: Number(animation.effect!.getComputedTiming().endTime) })));
const branchOptions = (page: Page) => page.locator('#usageBranchList').getByRole('option', { includeHidden: true });
const branchMore = (page: Page) => page.locator('#usageBranchPanel .usage-more');
const branchMoreStatus = (page: Page) => branchMore(page).locator('.usage-view-sub');
const dayMore = (page: Page) => page.locator('#usageSessionResult .usage-more');
const dayMoreStatus = (page: Page) => dayMore(page).locator('.usage-view-sub');
const sessionRows = (page: Page) => page.locator('#usageSessionTable tbody tr');
// The recorded tokens of the first session, after Work items, Tool, Repository and Turns.
const topSessionTokens = (page: Page) => sessionRows(page).first().locator('td').nth(4);
const turnsDetails = (page: Page) => page.locator('#usageViewFigures').getByRole('button', { name: 'Turns & sessions details', exact: true });
const dataQuality = (page: Page) => page.locator('#usageQuality');
const costReasons = (page: Page) => page.locator('#usageCostReasons > details > summary');
const toolPills = (page: Page) => page.locator('#usageToolPills button');
const repoRows = (page: Page) => page.locator('#usageRepoPanel button');
const comparisonSteps = (page: Page) => page.locator('#usageCostWaterfall .usage-waterfall-step');
const comparisonStep = (page: Page, repository: string) => comparisonSteps(page).filter({ hasText: repository });
const comparisonOrder = (page: Page) => comparisonSteps(page).locator('.usage-waterfall-name');
const openComparisonSteps = (page: Page) => page.locator('#usageCostWaterfall .usage-waterfall-step[open] .usage-waterfall-name');
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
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

// Opens Usage over APP_FIRST with last 7 days compared with the 7 before, and the run that saves API_FIRST held.
async function openComparison(page: Page) {
  await openDuringRun(page, APP_FIRST, API_FIRST);
  await pickUsageRange(page, '7d');
  await page.locator('#usageCompare').selectOption('previous');
  await expect(comparisonOrder(page)).toHaveText([APP, API]);
  await expect(comparisonStep(page, API).locator('.usage-waterfall-delta')).toHaveText('+$5.00');
  await sectionsPainted(page);
}

// The refresh keeps the chart's `data-scope`, its read, dates and filters, so what differs is the order of the steps.
async function refreshComparison(page: Page) {
  const scope = await page.locator('#usageCostWaterfall').getAttribute('data-scope');
  expect(scope, 'the chart names its scope').toBeTruthy();
  await releaseUsage(page, 0);
  await expect(comparisonOrder(page)).toHaveText([API, APP]);
  await expect(comparisonStep(page, API).locator('.usage-waterfall-delta')).toHaveText('+$15.00');
  await expect(page.locator('#usageCostWaterfall')).toHaveAttribute('data-scope', scope!);
  await sectionsPainted(page);
}

// Loads the page on a clock the test can run forward, for a read that pauses between its attempts.
async function loadOnPageClock(page: Page, script: UsageScript) {
  await installUsageStub(page, script);
  await page.clock.install({ time: TODAY });
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
}

// Opens Usage with no usage file and the first scan held at index 0, then leaves and reopens it, so it waits on that scan.
async function openOnNewMachine(page: Page) {
  await loadOnPageClock(page, {
    usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: RAN, store: FIRST, hold: true }],
    usage_extent: [{ err: { kind: 'no-usage-file' } }, { err: { kind: 'busy' } }],
  });
  await showUsageTab(page);
  await expect(status(page)).toHaveText('Regenerating the usage file…');
  await leaveUsageTab(page);
  await showUsageTab(page);
  await expect(status(page)).toHaveText(WAITING);
}

async function openDataQuality(page: Page) {
  await openPricing(page);
  await dataQuality(page).locator('> summary').click();
  await page.locator('#usagePricingBtn').click();
  await expect(page.locator('#usagePricingPop')).toBeHidden();
}

// Opens Usage over FIRST with the reader on a top figure's details button, and data quality open when asked, then starts the
// repaint over SECOND and stops the page's clock before the first section below the top figures, so what the reader does next
// lands inside the repaint.
async function pauseInsideRepaint(page: Page, qualityOpen = false) {
  await loadOnPageClock(page, { usage_extent: { store: FIRST }, usage_regenerate: { ok: RAN, store: SECOND, hold: true } });
  await showUsageTab(page);
  await expect(turns(page)).toHaveText('5');
  await sectionsPainted(page);
  if (qualityOpen) await openDataQuality(page);
  await turnsDetails(page).focus();
  await page.clock.pauseAt(new Date(TODAY.getTime() + 60 * 60 * 1000));
  await releaseUsage(page, 0);
  await expect(turns(page)).toHaveText('8');
  await expect(view(page)).toHaveAttribute('aria-busy', 'true');
}

async function finishRepaint(page: Page) {
  await page.clock.resume();
  await sectionsPainted(page);
  await framesPainted(page);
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

  // Mutations: reload the view with usageLoad when the run finishes, which builds the controls again; rebuild the pills and
  // the rows on every refresh.
  test('a finished refresh replaces the figures in place', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    await expect(turns(page)).toHaveText('5');
    await expect(toolPills(page)).toHaveText(['All tools', 'Claude Code', 'Codex']);
    await expect(repoRows(page)).toHaveText(['All repositories', APP]);
    const options = await page.evaluateHandle(() => [...document.querySelectorAll('#usageToolPills button, #usageRepoPanel button')]);
    const control = await page.locator('#usageRangePills').elementHandle();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).toHaveText(FINISHED);
    await expect(spinner(page)).toBeHidden();
    expect(await control!.evaluate((el) => el === document.getElementById('usageRangePills')), 'the range control is the same element').toBe(true);
    await sectionsPainted(page);
    expect(await options.evaluate((before) => {
      const now = [...document.querySelectorAll('#usageToolPills button, #usageRepoPanel button')];
      return before.map((option, i) => option === now[i]);
    }), 'each option is the same element').toEqual([true, true, true, true, true]);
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

  // Mutation: refresh only after a run that answered with a status.
  test('a run that saved and then failed refreshes the figures and says why', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND, { usage_regenerate: [{ ...ioFailure('PermissionDenied'), store: SECOND, hold: true }, { ok: RAN, store: SECOND }] });
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).toHaveText(ioText('PermissionDenied'));
    await expect(status(page)).toHaveClass(/live-connect-error/);
    await expect(spinner(page)).toBeHidden();
    await pressRegenerate(page);
    await expect(status(page)).toHaveText(FINISHED);
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
  });

  // Mutation: keep the run's failure held when the refresh fails, so the next pick shows it.
  test('a failed refresh after a failed run says only its own reason', async ({ page }) => {
    await openDuringRun(page, FIRST, FIRST, {
      usage_extent: [{ store: FIRST }, ioFailure('TimedOut')],
      usage_regenerate: { ...ioFailure('PermissionDenied'), hold: true },
    });
    await expect(turns(page)).toHaveText('5');
    await releaseUsage(page, 0);
    await expect(status(page)).toHaveText(readIoText('TimedOut'));
    await expect(status(page)).toHaveClass(/live-connect-error/);
    await expect(turns(page)).toHaveText('5');
    await pickUsageRange(page, '7d');
    await expect(turns(page)).toHaveText('3');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
  });

  // existing behaviour
  // Mutation: refresh after every run.
  test('a launch that read nothing refreshes nothing', async ({ page }) => {
    await openDuringRun(page, FIRST, FIRST, { usage_regenerate: { err: { kind: 'recording-paused' }, hold: true } });
    await expect(status(page)).toHaveText(REFRESHING);
    await releaseUsage(page, 0);
    await expect(status(page)).toHaveText('');
    await expect(spinner(page)).toBeHidden();
    await expect(turns(page)).toHaveText('5');
    expect(await callCount(page, 'usage_extent')).toBe(1);
  });

  // new behaviour
  // Mutations: send no `selection` with a changed selection; send one with the refresh's read.
  test('a tool picked while a range is still read replaces it, and the stopped read shows nothing', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND, { usage_summary: [{}, { hold: true }, { hold: true }, { repeat: true }] });
    await expect(turns(page)).toHaveText('5');
    await pickUsageRange(page, '7d');
    await pickUsageTool(page, 'Codex');
    await expect.poll(() => callCount(page, 'usage_summary'), 'the range and the tool are asked for').toBe(3);
    const [opened, range, tool] = (await usageCallsOf(page, 'usage_summary')) as { selection?: number }[];
    expect(opened).not.toHaveProperty('selection');
    expect([range, tool].map((call) => Number.isInteger(call.selection)), 'the range and tool reads carry an integer selection').toEqual([true, true]);
    expect(tool.selection).toBeGreaterThan(range.selection!);

    // The run is held at index 0, the range at 1 and the tool at 2.
    await page.evaluate(() => (window as unknown as { __desktop: { release: (index: number, err: unknown) => void } }).__desktop.release(1, { kind: 'cancelled' }));
    await framesPainted(page);
    await expect(turns(page)).toHaveText('5');
    await expect(status(page)).toHaveText('Updating the figures…');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await expect(page.locator('#usageViewFigures')).toHaveAttribute('aria-busy', 'true');
    await releaseUsage(page, 2);
    await expect(turns(page)).toHaveText('1');
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('2');
    const calls = await usageCallsOf(page, 'usage_summary');
    expect(calls).toHaveLength(4);
    expect(calls[3]).not.toHaveProperty('selection');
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

  // Mutation: leave the earlier figures' lists registered while the new ones paint.
  test('Show more clicked inside the repaint leaves the new list alone', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_extent: { store: DAY_FIRST },
      usage_regenerate: { ok: RAN, store: DAY_SECOND, hold: true },
      usage_page: { hold: true },
    });
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('120');
    await sectionsPainted(page);
    await page.locator('#usageCostData > summary').click();
    await page.locator('#usagePeriodTable').getByRole('button', { name: 'View sessions on Sat, Sep 12, 2026', exact: true }).click();
    await expect(dayMoreStatus(page)).toHaveText('Showing 100 of 120 sessions.');
    await expect(topSessionTokens(page)).toHaveText('120,000');
    await sectionsPainted(page);
    await page.clock.pauseAt(new Date(TODAY.getTime() + 60 * 60 * 1000));
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('121');
    await expect(view(page)).toHaveAttribute('aria-busy', 'true');
    await expect(dayMoreStatus(page)).toHaveText('Showing 100 of 120 sessions.');
    await dayMore(page).getByRole('button', { name: 'Show 20 more', exact: true }).click();
    await finishRepaint(page);
    // Any page that click asked for lands on the repainted list.
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await framesPainted(page);
    await expect(dayMoreStatus(page)).toHaveText('Showing 100 of 121 sessions.');
    await expect(sessionRows(page)).toHaveCount(100);
    await expect(topSessionTokens(page)).toHaveText('200,000');
    await rescript(page, { usage_page: {} });
    await dayMore(page).getByRole('button', { name: 'Show 21 more', exact: true }).click();
    await expect(dayMoreStatus(page)).toHaveText('All 121 sessions shown.');
    await expect(sessionRows(page)).toHaveCount(121);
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

  // Mutation: leave the sessions card's header as it was when the figures are cleared.
  test('leaving Usage with a Cost trend day open leaves nothing naming that day', async ({ page }) => {
    const errors: string[] = [];
    const title = page.locator('#usageSessionTitle');
    const back = page.locator('#usageBackToCostTrend');
    const openDay = async () => {
      await page.locator('#usageCostData > summary').click();
      await page.locator('#usagePeriodTable').getByRole('button', { name: 'View sessions on Sat, Sep 12, 2026', exact: true }).click();
      await expect(title).toHaveText('Sessions on Sat, Sep 12, 2026');
      await sectionsPainted(page);
    };
    await load(page, { usage_extent: { store: FIRST } }, errors);
    await showUsageTab(page);
    await sectionsPainted(page);
    await openDay();
    expect(await view(page).evaluate((el) => el.outerHTML)).toContain('Sep 12');
    // Clicked and read in one call, so nothing asynchronous runs between them.
    const left = await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('#tabStrip button[data-tab="now"]')!.click();
      return document.getElementById('usageView')!.outerHTML;
    });
    expect(left).not.toContain('Sep 12');
    await expect(view(page)).toBeHidden();
    await showUsageTab(page);
    await sectionsPainted(page);
    await expect(title).toHaveText('Largest sessions');
    await expect(page.locator('#usageSessionSubtitle')).toHaveText('Each session’s Turns in the picked range and filters');
    await expect(back).toBeHidden();
    await pickUsageSubview(page, 'Overview');
    await openDay();
    await expect(back).toBeVisible();
    expect(errors).toEqual([]);
  });

  // existing behaviour: with no usage file yet, a read answers `busy` for as long as the first scan runs.
  // Mutations: show the no-file notice on `busy`; stop the ring while the view has no figures.
  test('a new machine keeps its loading state until the first scan commits', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openOnNewMachine(page);
    await expect(spinner(page)).toBeVisible();
    expect(await ringAnimations(page)).toEqual([expect.objectContaining({ name: 'usageSpin', endTime: Infinity })]);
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

  // Mutation: turn without end behind figures.
  test('the ring stops turning within five seconds behind shown figures', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openDuringRun(page, FIRST, SECOND);
    await expect(turns(page)).toHaveText('5');
    await expect(spinner(page)).toBeVisible();
    const turning = await ringAnimations(page);
    expect(turning.map(({ name }) => name)).toEqual(['usageSpin']);
    // WCAG 2.2.2: motion beside other content for more than five seconds needs a way to stop it.
    expect(turning[0].endTime).toBeLessThanOrEqual(5000);
    await spinner(page).evaluate((el) => el.getAnimations().forEach((animation) => animation.finish()));
    await expect(spinner(page)).toBeVisible();
    await expect(status(page)).toHaveText(REFRESHING);
    expect((await ringAnimations(page)).filter(({ playState }) => playState === 'running')).toEqual([]);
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

  // Mutation: note a run that ends during the opening read only when it answered with a status.
  test('a run that saved and then failed while Usage is opening refreshes the figures once they show', async ({ page }) => {
    await load(page, {
      usage_extent: { store: FIRST },
      usage_regenerate: { ...ioFailure('PermissionDenied'), store: SECOND, hold: true },
      usage_summary: [{ hold: true }, { repeat: true }],
    });
    await showUsageTab(page);
    // The opening summary is worked out over FIRST before the run saves, so it answers FIRST's figures when released.
    await expect.poll(() => callCount(page, 'usage_summary')).toBe(1);
    await releaseUsage(page, 0);
    await releaseUsage(page, 1);
    await expect(turns(page)).toHaveText('8');
    await expect(status(page)).toHaveText(ioText('PermissionDenied'));
    await expect(status(page)).toHaveClass(/live-connect-error/);
  });

  // Mutation: treat `usage-changed` as a read failure.
  test('an opening read whose store changed is read again from the extent', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_extent: [{ store: FIRST }, { store: SECOND }],
      usage_summary: [CHANGED, { repeat: true }],
    });
    await showUsageTab(page);
    await expect.poll(() => callCount(page, 'usage_summary')).toBe(2);
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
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

  // Mutation: pause before the first new attempt.
  // Mutation: never pause.
  test('an opening read whose store changed is read again at once, and pauses only when it changes again', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_extent: [{ store: FIRST }, { store: SECOND }],
      usage_summary: [CHANGED, { repeat: true }],
    });
    // The installed clock runs with real time, which would end a pause by itself.
    await page.clock.pauseAt(new Date(TODAY.getTime() + 60 * 60 * 1000));
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('8');
    expect(await callCount(page, 'usage_summary')).toBe(2);
    expect(await callCount(page, 'usage_extent')).toBe(2);

    await leaveUsageTab(page);
    await rescript(page, { usage_summary: [CHANGED, CHANGED, { repeat: true }] });
    await showUsageTab(page);
    await expect.poll(() => callCount(page, 'usage_summary')).toBe(4);
    // 1 ms short of the 2-second pause.
    await page.clock.runFor(1_999);
    expect(await callCount(page, 'usage_summary')).toBe(4);
    await expect(turns(page)).toBeHidden();
    await page.clock.runFor(1);
    await expect(turns(page)).toHaveText('8');
    expect(await callCount(page, 'usage_summary')).toBe(5);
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

  // Mutation: send the export without the revision of the figures, or show its refusal as a failure.
  test('a filtered export of figures the store has moved past is refused and refreshes them', async ({ page }) => {
    await load(page, {
      usage_extent: [{ store: FIRST }, { store: SECOND }],
      usage_export_turns: [CHANGED, { ok: '/home/test/turns.csv' }],
    });
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('5');
    await openPricing(page, '#usageExportTurns');
    const exportTurns = page.getByRole('button', { name: 'Export filtered Turns (CSV)', exact: true });
    const dataStatus = page.locator('#usageDataStatus');
    await exportTurns.click();
    await expect(dataStatus).toHaveText('The figures are still updating. Export once they show the current filters.');
    await expect(dataStatus).not.toHaveClass(/live-connect-error/);
    await expect(turns(page)).toHaveText('8');
    await exportTurns.click();
    await expect(dataStatus).toHaveText('Saved the filtered Turns as CSV to /home/test/turns.csv.');
    // The first store is revision 1, and the one the refusal's refresh read is revision 2.
    expect(await usageCallsOf(page, 'usage_export_turns')).toEqual([{ query: expect.any(Object), revision: 1 }, { query: expect.any(Object), revision: 2 }]);
  });

  // Mutation: show the empty notice while the run is under way.
  test('an empty store during a run waits and then shows the first figures', async ({ page }) => {
    await load(page, { usage_extent: { store: NO_TURNS }, usage_regenerate: { ok: RAN, store: FIRST, hold: true } });
    await showUsageTab(page);
    await expect(status(page)).toHaveText(WAITING);
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('5');
  });

  // Mutation: show the empty notice though a run ended while the extent was on its way.
  test('an empty store read before the run finished is read again', async ({ page }) => {
    await load(page, {
      usage_extent: [{ store: NO_TURNS, hold: true }, { store: FIRST }],
      usage_regenerate: { ok: RAN, store: FIRST, hold: true },
    });
    await showUsageTab(page);
    // The opening extent is worked out before the run saves, so it answers an empty store when released.
    await expect.poll(() => callCount(page, 'usage_extent')).toBe(1);
    await releaseUsage(page, 0);
    await expect.poll(() => page.evaluate(() => state.usage.regenerating), 'the launch run has settled').toBe(false);
    await releaseUsage(page, 1);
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

  // Mutation: drop the kind's GITHUB_ERRORS entry.
  test('a saved list that cannot be opened is named while offline', async ({ page }) => {
    await openDuringRun(page, PR_FIRST, PR_FIRST, {
      github_session_status: { ok: { connected: false, login: null, saved: 'unchecked' } },
      github_usage_saved_pull_requests: { err: { kind: 'saved-data-unreadable' } },
    });
    await pickUsageRepo(page, 'github.com/acme/app');
    await pickUsageSubview(page, 'Delivery & PRs');
    await page.locator('#usagePrLoad').click();
    await expect(page.locator('#usagePrStatus')).toContainText(SAVED_DATA_UNREADABLE);
  });

  // Mutations: catch only one of the two kinds, each in turn; drop the database reason; drop the busy GITHUB_ERRORS entry.
  test('a saved list that cannot be opened does not stop a connected refresh', async ({ page }) => {
    await openDuringRun(page, PR_FIRST, PR_FIRST, {
      github_session_status: { ok: { connected: true, login: 'octocat', saved: 'remembered' } },
      github_usage_saved_pull_requests: [{ err: { kind: 'saved-data-unreadable' } }, { err: { kind: 'saved-data-busy' } }],
      github_repositories: [{ ok: [ACME_APP] }, { err: { kind: 'network-error' } }],
      github_usage_pull_requests: { ok: PULL_REQUESTS },
    });
    await pickUsageRepo(page, 'github.com/acme/app');
    await pickUsageSubview(page, 'Delivery & PRs');
    await page.locator('#usagePrLoad').click();
    await expect(page.locator('#usagePrFreshness')).toHaveText('1 PR synced');

    // The list is still held, and now GitHub cannot be reached either: both reasons are named.
    await page.locator('#usagePrLoad').click();
    await expect(page.locator('#usagePrStatus')).toContainText(SAVED_DATA_BUSY);
    await expect(page.locator('#usagePrStatus')).toContainText(GITHUB_UNREACHABLE);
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

  // Mutation: remove the restore after the last section paints.
  test('a refresh keeps focus, open details and scroll position', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    await openPricing(page);
    await page.locator('#usageQuality > summary').click();
    await page.locator('#usagePricingBtn').click();
    await expect(page.locator('#usagePricingPop')).toBeHidden();
    await costReasons(page).click();
    await turnsDetails(page).focus();
    await page.evaluate(() => window.scrollTo(0, 900));
    // Off screen, so handing focus back must not scroll to it.
    await expect(turnsDetails(page)).not.toBeInViewport();
    const place = () => page.evaluate(() => ({
      focus: document.activeElement!.getAttribute('aria-label'),
      dataQualityOpen: document.querySelector<HTMLDetailsElement>('#usageQuality')!.open,
      costReasonsOpen: document.querySelector<HTMLDetailsElement>('#usageCostReasons > details')!.open,
      scrollY: window.scrollY,
    }));
    const kept = { focus: 'Turns & sessions details', dataQualityOpen: true, costReasonsOpen: true, scrollY: 900 };
    expect(await place()).toEqual(kept);
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('8');
    await sectionsPainted(page);
    await framesPainted(page);
    expect(await place()).toEqual(kept);
  });

  // Every Turn of NO_CODEX is priced, so the cost trend no longer explains an incomplete figure.
  // Mutation: leave focus on the page body when its control is gone.
  test('a refresh that drops the focused control moves focus to the view title', async ({ page }) => {
    await openDuringRun(page, FIRST, NO_CODEX);
    await costReasons(page).focus();
    await expect(costReasons(page)).toBeFocused();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('4');
    await sectionsPainted(page);
    await expect(costReasons(page)).toHaveCount(0);
    await expect(page.locator('#usageViewTitle')).toBeFocused();
  });

  // The cost trend's View data lists every day of All time, oldest first, so an earlier Turn adds days above the focused one.
  // Mutation: hand focus back by position, which is now Aug 18.
  test('focus stays on the same row when a refresh inserts one above it', async ({ page }) => {
    await openDuringRun(page, FIRST, EARLIER);
    await pickUsageRange(page, 'All time');
    await expectUsageScope(page, { range: 'All time' });
    await expect(status(page)).toHaveText(REFRESHING);
    await sectionsPainted(page);
    await page.locator('#usageCostData > summary').click();
    const days = page.locator('#usagePeriodTable').getByRole('button', { name: /^View sessions on / });
    await expect(days.nth(0)).toHaveText('Thu, Aug 20, 2026');
    const row = page.locator('#usagePeriodTable').getByRole('button', { name: 'View sessions on Thu, Aug 20, 2026', exact: true });
    await row.focus();
    await expect(row).toBeFocused();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('6');
    await sectionsPainted(page);
    await expect(days.nth(0)).toHaveText('Tue, Aug 18, 2026');
    await expect(days.nth(2)).toHaveText('Thu, Aug 20, 2026');
    await expect(row).toBeFocused();
  });

  // existing behaviour
  // Mutation: restore focus unconditionally.
  test('a refresh does not take focus the reader has moved', async ({ page }) => {
    await pauseInsideRepaint(page);
    // The range in force, so the press moves focus and asks for nothing.
    const range = page.locator('#usageRangePills').getByRole('button', { name: '30d', exact: true });
    await range.click();
    await expect(range).toBeFocused();
    await finishRepaint(page);
    await expect(range).toBeFocused();
  });

  // Mutation: restore the scroll position unconditionally, or skip the focus because the page scrolled.
  test('a refresh does not scroll back a page the reader has scrolled', async ({ page }) => {
    await pauseInsideRepaint(page);
    await page.locator('#usageViewTitle').hover();
    const before = await scrollY(page);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => scrollY(page)).toBe(before + 200);
    await finishRepaint(page);
    expect(await scrollY(page)).toBe(before + 200);
    await expect(turnsDetails(page)).toBeFocused();
  });

  // Mutation: read the pills from the extent of the mount.
  test('a tool first seen in a refresh can be picked', async ({ page }) => {
    await openDuringRun(page, ONE_NAME, MORE_NAMES);
    await expect(toolPills(page)).toHaveText(['All tools', 'Codex']);
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('7');
    await expect(toolPills(page)).toHaveText(['All tools', 'Claude Code', 'Codex']);
    await pickUsageTool(page, 'Claude Code');
    await expect(turns(page)).toHaveText('1');
    await expectUsageScope(page, { tool: 'Claude Code' });
    await pickUsageTool(page, 'Codex');
    await expect(turns(page)).toHaveText('6');
    await expectUsageScope(page, { tool: 'Codex' });
  });

  // Mutation: read the rows from the extent of the mount.
  test('a repository first seen in a refresh can be picked', async ({ page }) => {
    await openDuringRun(page, ONE_NAME, MORE_NAMES);
    await expect(repoRows(page)).toHaveText(['All repositories', APP]);
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('7');
    await expect(repoRows(page)).toHaveText(['All repositories', API, APP]);
    await pickUsageRepo(page, API);
    await expect(turns(page)).toHaveText('3');
    await expectUsageScope(page, { repo: API });
    await pickUsageRepo(page, APP);
    await expect(turns(page)).toHaveText('4');
    await expectUsageScope(page, { repo: APP });
  });

  // Mutation: hand focus back by position, which is now Claude Code.
  test('focus stays on the picked tool when a refresh adds one before it', async ({ page }) => {
    await openDuringRun(page, ONE_NAME, MORE_NAMES);
    await pickUsageTool(page, 'Codex');
    await expect(turns(page)).toHaveText('2');
    await sectionsPainted(page);
    const pill = page.locator('#usageToolPills').getByRole('button', { name: 'Codex', exact: true });
    await expect(pill).toBeFocused();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('6');
    await expect(toolPills(page)).toHaveText(['All tools', 'Claude Code', 'Codex']);
    await sectionsPainted(page);
    await expect(pill).toBeFocused();
    await expectUsageScope(page, { tool: 'Codex' });
    await expect(page.locator('#usageRepoPanel')).toBeHidden();
  });

  // Mutation: hand focus back by position, which is now acme/api, or close the panel when its rows rebuild.
  test('focus stays on the repository of the same name in the open panel when a refresh adds one before it', async ({ page }) => {
    await openDuringRun(page, ONE_NAME, MORE_NAMES);
    await page.locator('#usageRepo').click();
    await page.keyboard.press('ArrowDown');
    const row = page.locator('#usageRepoPanel').getByRole('button', { name: APP, exact: true });
    await expect(row).toBeFocused();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('7');
    await expect(repoRows(page)).toHaveText(['All repositories', API, APP]);
    await sectionsPainted(page);
    await expect(page.locator('#usageRepoPanel')).toBeVisible();
    await expect(row).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(turns(page)).toHaveText('4');
  });

  // Mutation: move focus to the rebuilt row with the panel closed.
  test('focus stays on the Repository button when a refresh adds one with the panel closed', async ({ page }) => {
    await openDuringRun(page, ONE_NAME, MORE_NAMES);
    await pickUsageRepo(page, APP);
    await expect(turns(page)).toHaveText('2');
    await sectionsPainted(page);
    await page.locator('#usageRepo').focus();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('4');
    await expect(repoRows(page)).toHaveText(['All repositories', API, APP]);
    await sectionsPainted(page);
    await expect(page.locator('#usageRepo')).toBeFocused();
    await expect(page.locator('#usageRepoPanel')).toBeHidden();
    await expect(page.locator('#usageRepoPanel [aria-current="true"]')).toHaveText(APP);
    await expectUsageScope(page, { repo: APP });
  });

  // Mutation: skip the sync of the owner line.
  test('a refresh syncs the owner line of the usage file', async ({ page }) => {
    const ownerLine = page.locator('#usageViewContent > .usage-view-sub');
    await openDuringRun(page, namedStore(null), namedStore('First Person'), {
      usage_regenerate: [{ ok: RAN, store: namedStore('First Person'), hold: true }, { ok: RAN, store: namedStore('Second Person') }, { ok: RAN, store: namedStore(null) }],
    });
    await expect(ownerLine).toHaveCount(0);
    await releaseUsage(page, 0);
    await expect(ownerLine).toHaveText('Usage file for First Person');
    await pressRegenerate(page);
    await expect(ownerLine).toHaveText('Usage file for Second Person');
    await pressRegenerate(page);
    await expect(ownerLine).toHaveCount(0);
  });

  // Compare is off limits until the store holds a Turn, which allowance readings alone are not.
  // Mutation: skip the sync of Compare.
  test('a refresh that brings the first Turns makes Compare available', async ({ page }) => {
    await openDuringRun(page, READING_ONLY, READING_AND_TURNS);
    const compare = page.locator('#usageCompare');
    await expect(compare).toBeDisabled();
    await expect(compare.locator('option').first()).toHaveText('Unavailable until Turns are recorded');
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('5');
    await expect(compare).toBeEnabled();
    await expect(compare.locator('option').first()).toHaveText('Off');
    await expect(page.locator('#usageCompareValue')).toHaveText('Off');
  });

  // The Equivalent cost tile, the first, holds such a button too.
  // Mutation: find the control by its name only.
  test('focus stays on a rounded top figure when a refresh changes it', async ({ page }) => {
    await openDuringRun(page, MILLIONS_FIRST, MILLIONS_SECOND);
    const rounded = (label: string, name: string) => tile(page, label).getByRole('button', { name, exact: true });
    await expect(rounded('Equivalent cost', '$1.5K, exactly $1,500.00')).toBeVisible();
    await rounded('Recorded tokens', '300 million, exactly 300,000,000').focus();
    await expect(rounded('Recorded tokens', '300 million, exactly 300,000,000')).toBeFocused();
    await releaseUsage(page, 0);
    await expect(rounded('Recorded tokens', '400 million, exactly 400,000,000')).toBeVisible();
    await expect(rounded('Equivalent cost', '$2K, exactly $2,000.00')).toBeVisible();
    await sectionsPainted(page);
    await expect(rounded('Recorded tokens', '400 million, exactly 400,000,000')).toBeFocused();
  });

  // Mutation: take the first rounded button of the card, which is the total.
  test('focus stays on the average cost per day when a refresh changes it', async ({ page }) => {
    await openDuringRun(page, BILLIONS_FIRST, BILLIONS_SECOND);
    const rounded = (name: string) => tile(page, 'Equivalent cost').getByRole('button', { name, exact: true });
    await expect(rounded('$45K, exactly $45,000.00')).toBeVisible();
    await rounded('$1.5K, exactly $1,500.00').focus();
    await expect(rounded('$1.5K, exactly $1,500.00')).toBeFocused();
    await releaseUsage(page, 0);
    await expect(rounded('$60K, exactly $60,000.00')).toBeVisible();
    await expect(rounded('$2K, exactly $2,000.00')).toBeVisible();
    await sectionsPainted(page);
    await expect(rounded('$2K, exactly $2,000.00')).toBeFocused();
  });

  // The refresh also draws a Codex flow to the same destination ahead of the focused one.
  // Mutation: match the flow by its whole name.
  test('focus stays on a Token flow when a refresh changes its tokens', async ({ page }) => {
    await openDuringRun(page, PR_FIRST, PR_ROUTES, {
      github_session_status: { ok: { connected: true, login: 'octocat', expiresInS: 7200, expired: false } },
      github_repositories: { ok: [ACME_APP] },
      github_usage_pull_requests: { ok: PULL_REQUESTS },
    });
    await pickUsageRepo(page, APP);
    await pickUsageSubview(page, 'Delivery & PRs');
    await page.locator('#usagePrLoad').click();
    await expect(page.locator('#usagePrFreshness')).toHaveText('1 PR synced');
    await pickUsageSubview(page, 'Overview');
    await sectionsPainted(page);
    const flows = page.locator('#usageTokenFlow .usage-flow-button');
    const flow = (name: string) => page.locator('#usageTokenFlow').getByRole('button', { name, exact: true });
    await expect(flows).toHaveCount(2);
    await expect(flows.nth(1)).toHaveAccessibleName('Claude Code to Main / coordinator 100 recorded tokens. Filter to Claude Code');
    await flows.nth(1).focus();
    await expect(flows.nth(1)).toBeFocused();
    await releaseUsage(page, 0);
    await expect(flow('Codex to Main / coordinator 100 recorded tokens. Filter to Codex')).toBeVisible();
    await expect(flow('Claude Code to Main / coordinator 200 recorded tokens. Filter to Claude Code')).toBeVisible();
    await sectionsPainted(page);
    await expect(flow('Claude Code to Main / coordinator 200 recorded tokens. Filter to Claude Code')).toBeFocused();
  });

  // existing behaviour
  // Mutation: fall back to the Token flow title.
  test('a refresh that drops the focused Token flow moves focus to the view title', async ({ page }) => {
    await openDuringRun(page, PR_FIRST, PR_NO_MAIN, {
      github_session_status: { ok: { connected: true, login: 'octocat', expiresInS: 7200, expired: false } },
      github_repositories: { ok: [ACME_APP] },
      github_usage_pull_requests: { ok: PULL_REQUESTS },
    });
    await pickUsageRepo(page, APP);
    await pickUsageSubview(page, 'Delivery & PRs');
    await page.locator('#usagePrLoad').click();
    await expect(page.locator('#usagePrFreshness')).toHaveText('1 PR synced');
    await pickUsageSubview(page, 'Overview');
    await sectionsPainted(page);
    const flows = page.locator('#usageTokenFlow .usage-flow-button');
    const toMain = page.locator('#usageTokenFlow').getByRole('button', { name: 'Claude Code to Main / coordinator 100 recorded tokens. Filter to Claude Code', exact: true });
    await expect(flows).toHaveCount(2);
    await toMain.focus();
    await expect(toMain).toBeFocused();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('3');
    await sectionsPainted(page);
    await expect(flows).toHaveCount(1);
    await expect(toMain).toHaveCount(0);
    await expect(page.locator('#usageTokenFlowTitle')).toBeVisible();
    await expect(page.locator('#usageViewTitle')).toBeFocused();
  });

  // Mutation: restore the open steps by position.
  test('an opened comparison step stays with its repository when a refresh reorders the steps', async ({ page }) => {
    await openComparison(page);
    const step = comparisonStep(page, API);
    const period = (name: string) => step.getByRole('group', { name, exact: true });
    await step.locator('> summary').click();
    await expect(openComparisonSteps(page)).toHaveText([API]);
    await expect(period('Comparison period')).toHaveText('Comparison period $5.00');
    await expect(period('Selected period')).toHaveText('Selected period $10.00');
    await refreshComparison(page);
    await expect(openComparisonSteps(page)).toHaveText([API]);
    await expect(period('Comparison period')).toHaveText('Comparison period $5.00');
    await expect(period('Selected period')).toHaveText('Selected period $20.00');
  });

  // Mutation: restore focus by position.
  test('focus stays on a comparison step when a refresh reorders the steps', async ({ page }) => {
    await openComparison(page);
    const summary = comparisonStep(page, API).locator('> summary');
    await summary.focus();
    await expect(summary).toBeFocused();
    await refreshComparison(page);
    await expect(summary).toBeFocused();
    await expect(openComparisonSteps(page)).toHaveCount(0);
  });

  // Mutation: match the row by its whole text.
  test('focus stays on a clicked table row when a refresh changes its figures', async ({ page }) => {
    await openDuringRun(page, FIRST, THIRD);
    await page.locator('#usageCostData > summary').click();
    const row = page.locator('#usagePeriodTable tbody tr').filter({ has: page.getByRole('button', { name: 'View sessions on Sat, Sep 12, 2026', exact: true }) });
    const rowTurns = row.locator('td').first();
    await expect(rowTurns).toHaveText('1');
    await rowTurns.click();
    await expect(row).toBeFocused();
    await releaseUsage(page, 0);
    await expect(rowTurns).toHaveText('2');
    await sectionsPainted(page);
    await expect(row).toBeFocused();
  });

  // Mutation: find the control by its name only.
  test('focus stays on the data quality line in the open Pricing & data panel when a refresh rewords it', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    await openPricing(page);
    const line = dataQuality(page).locator('> summary');
    await expect(line).toHaveText('2 of 5 Turns unpriced; 0 missing output.');
    await line.focus();
    await expect(line).toBeFocused();
    await releaseUsage(page, 0);
    await expect(line).toHaveText('4 of 8 Turns unpriced; 0 missing output.');
    await sectionsPainted(page);
    await expect(line).toBeFocused();
    await expect(page.locator('#usagePricingPop')).toBeVisible();
  });

  // existing behaviour
  // Mutation: drop the held place when a new paint starts.
  test('a second refresh inside the repaint keeps the reader\'s place', async ({ page }) => {
    await loadOnPageClock(page, {
      usage_extent: { store: FIRST },
      usage_regenerate: [{ ok: RAN, store: SECOND, hold: true }, { ok: RAN, store: THIRD, hold: true }],
      usage_summary: [{}, { hold: true }, { repeat: true }],
    });
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('5');
    await sectionsPainted(page);
    // The second run starts while the first one's figures are on their way, so it can end inside their repaint.
    await releaseUsage(page, 0);
    await expect.poll(() => callCount(page, 'usage_summary'), 'the finished run asks for the new figures').toBe(2);
    await pressRegenerate(page);
    await openDataQuality(page);
    await turnsDetails(page).focus();
    await page.evaluate(() => window.scrollTo(0, 700));
    expect(await scrollY(page)).toBe(700);
    await page.clock.pauseAt(new Date(TODAY.getTime() + 60 * 60 * 1000));
    await releaseUsage(page, 1);
    await expect(turns(page)).toHaveText('8');
    await expect(view(page)).toHaveAttribute('aria-busy', 'true');
    await expect(dataQuality(page)).toHaveJSProperty('open', false);
    await expect(turnsDetails(page)).not.toBeFocused();
    await releaseUsage(page, 2);
    await expect(turns(page)).toHaveText('11');
    await finishRepaint(page);
    await expect(turnsDetails(page)).toBeFocused();
    await expect(dataQuality(page)).toHaveJSProperty('open', true);
    expect(await scrollY(page)).toBe(700);
  });

  // existing behaviour
  // Mutation: keep the held place whatever selection is painted.
  test('a filter picked inside the repaint keeps the reader\'s own focus and drops the held place', async ({ page }) => {
    await pauseInsideRepaint(page, true);
    const range = page.locator('#usageRangePills').getByRole('button', { name: '7d', exact: true });
    await range.click();
    await expect(turns(page)).toHaveText('5');
    await finishRepaint(page);
    await expect(range).toBeFocused();
    await expect(dataQuality(page)).toHaveJSProperty('open', false);
  });

  // existing behaviour
  // Mutation: keep the held place when the figures are cleared.
  test('leaving Usage inside the repaint drops the held place', async ({ page }) => {
    await pauseInsideRepaint(page, true);
    await leaveUsageTab(page);
    await page.clock.resume();
    await showUsageTab(page);
    await expect(turns(page)).toHaveText('8');
    await sectionsPainted(page);
    await framesPainted(page);
    await expect(dataQuality(page)).toHaveJSProperty('open', false);
    await expect(page.locator('#tabStrip').getByRole('button', { name: 'Usage', exact: true })).toBeFocused();
  });

  // existing behaviour
  // Mutation: hand focus back without opening the breakdown first.
  test('focus inside a top figure\'s breakdown stays there through a refresh', async ({ page }) => {
    await openDuringRun(page, FIRST, SECOND);
    const breakdown = page.locator('#usageViewFigures').getByRole('region', { name: 'Turns & sessions breakdown', exact: true });
    await turnsDetails(page).focus();
    await page.keyboard.press('Tab');
    await expect(breakdown).toBeFocused();
    await releaseUsage(page, 0);
    await expect(turns(page)).toHaveText('8');
    await sectionsPainted(page);
    await expect(breakdown).toBeFocused();
    await expect(breakdown).toBeVisible();
  });
});
