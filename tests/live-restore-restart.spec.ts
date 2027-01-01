import { test, expect, type Page } from '@playwright/test';
import { figure, INDEX_HTML, installScriptStub, restart, type Script } from './_helpers';
import {
  ADA, BETA, BETA_BOARD, CANNED, GITHUB_LOGIN, githubScript, JIRA_CONNECTED, JIRA_EMAIL, JIRA_NONE, JIRA_TOKEN, jiraScript, OTHER_REF,
  OTHER, PROJECT_TITLE, PROJECT_URL, REPOSITORY_NAME, REPOSITORY_READS, savedCopies, seedSavedCopy, signedIn, SITE, TEAM, TEAM_BOARD,
} from './_live-helpers';

// The choice of Jira board, GitHub Project and GitHub repository the desktop app remembers on the device: the one loaded last loads again after a restart, loading one source keeps the others' choices, Disconnect
// forgets its source's choice, a corrupt stored choice falls back to the chooser, and a stored choice holds
// identifiers only. A restart is `restart` from _helpers.ts: localStorage and IndexedDB kept, sessionStorage empty.
// The oracle is the card's acceptance criteria, the page before the restart and the stubs' own identifiers.
const KEYS = {
  jira: 'flowgauge.liveRestore.jira',
  project: 'flowgauge.liveRestore.githubProject',
  repository: 'flowgauge.liveRestore.githubRepository',
  last: 'flowgauge.liveRestore.last',
};

// The arguments of each call of `cmd` on this page, without its progress or status channel.
const argsOf = (page: Page, cmd: string): Promise<Record<string, unknown>[]> => page.evaluate(cmd =>
  (window as any).__TAURI_ARGS__.filter((call: any) => call.cmd === cmd).map((call: any) => {
    const { onProgress: _progress, onStatus: _status, ...rest } = call.args ?? {};
    return rest;
  }), cmd);
const callsOf = (page: Page, cmds: string[]): Promise<string[]> => page.evaluate(cmds =>
  (window as any).__TAURI_CALLS__.filter((cmd: string) => cmds.includes(cmd)), cmds);
const stored = (page: Page, key: string) => page.evaluate(key => localStorage.getItem(key), key);
const store = (page: Page, key: string, value: string) =>
  page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, value]);
const pickTab = (page: Page, name: 'Jira' | 'GitHub') => page.getByRole('tab', { name, exact: true }).click();
const fileStatus = (page: Page) => page.locator('#fileStatus');
const eject = (page: Page) => page.locator('.file-chip__eject').click();
const repositoryList = (page: Page) => page.getByRole('listbox', { name: 'Repositories', exact: true });

async function start(page: Page, script: Script) {
  await installScriptStub(page, script);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
}

// From the start screen with Jira signed in: choose `project`, then its one listed board (or the one with `boardId`), and load it.
async function loadJiraBoard(page: Page, project = 'TEAM', board = 'Team board', boardId?: number) {
  await pickTab(page, 'Jira');
  await expect(page.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
  await page.locator('#liveProjectSelect').selectOption(project);
  await page.click('#liveProjectChooserLoad');
  await expect(page.locator('#liveBoardChooser')).toBeVisible();
  if (boardId !== undefined) await page.locator('#liveBoardSelect').selectOption(String(boardId));
  await page.click('#liveBoardLoad');
  await expect(fileStatus(page)).toContainText(board, { timeout: 10_000 });
}

async function loadProject(page: Page) {
  await pickTab(page, 'GitHub');
  await page.locator('#githubProjectUrl').fill(PROJECT_URL);
  await page.locator('#githubProjectLoad').click();
  await expect(fileStatus(page)).toContainText(PROJECT_TITLE, { timeout: 10_000 });
}

async function chooseRepository(page: Page) {
  await pickTab(page, 'GitHub');
  await page.getByRole('button', { name: 'Choose repository', exact: true }).click();
  await expect(repositoryList(page)).toBeVisible();
}

// Load the repository through its second installation.
async function loadRepository(page: Page) {
  await chooseRepository(page);
  await repositoryList(page).selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Load repository', exact: true }).click();
  await expect(fileStatus(page)).toContainText(REPOSITORY_NAME, { timeout: 10_000 });
}

// Errors thrown on any page of this test's browser context, the pages after a restart included.
function pageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.context().on('weberror', error => errors.push(error.error().message));
  return errors;
}

test('A: after a restart with GitHub still connected, the last-loaded GitHub Project loads again with no picking', async ({ page }) => {
  await start(page, signedIn());
  await loadProject(page);
  const loaded = await argsOf(page, 'github_project_fetch');
  expect(loaded).toEqual([{ projectRef: expect.stringContaining('flowgauge-labs') }]);

  const next = await restart(page, signedIn());
  await expect.poll(() => argsOf(next, 'github_project_fetch'), { timeout: 10_000 }).toEqual(loaded);
  await expect(fileStatus(next)).toContainText(PROJECT_TITLE);
});

// Mutation: call githubPaintConnected at the startup caller.
test('B: after a restart, the last-loaded GitHub repository loads again from the installation it was loaded through', async ({ page }) => {
  await start(page, signedIn());
  await loadRepository(page);
  expect(await argsOf(page, 'github_repository_fetch')).toEqual([OTHER_REF]);

  const next = await restart(page, { ...signedIn(),
    github_session_status: { ok: { connected: true, login: GITHUB_LOGIN, saved: 'remembered', savedDataKept: true } } });
  await expect.poll(() => argsOf(next, 'github_repository_fetch'), { timeout: 10_000 }).toEqual([OTHER_REF]);
  await expect(fileStatus(next)).toContainText(REPOSITORY_NAME);
  // The restored sign-in could not clear another login's rows, and the page says so over the loaded repository.
  const banner = next.getByRole('alert').locator('.error-banner-message');
  await expect(banner).toBeVisible();
  await expect(banner).toHaveText('Could not clear CI results and pull requests another GitHub account may have saved on this device. Any left stay hidden while you are signed in; Disconnect tries to delete them.');
});

test('C: after a restart with Jira still connected, the last-loaded Jira board loads again', async ({ page }) => {
  await start(page, signedIn());
  await loadJiraBoard(page);
  const loaded = await argsOf(page, 'jira_fetch');
  expect(loaded).toEqual([expect.objectContaining({ site: SITE, project: 'TEAM', boardId: 11 })]);
  await expect.poll(() => savedCopies(page)).toEqual([
    expect.objectContaining({ id: `jira|${SITE}|board:${TEAM_BOARD.id}`, account: `${ADA.name} on ${SITE}`, live: expect.any(Object) }),
  ]);

  const next = await restart(page, { ...signedIn(), jira_fetch: { ok: CANNED, hold: true } });
  await expect.poll(() => argsOf(next, 'jira_fetch'), { timeout: 10_000 }).toEqual(loaded);
  await expect(next.locator('#boardSwitcherCount')).toHaveText('1');
  await expect(next.locator('#githubConnectedLine')).toContainText(GITHUB_LOGIN);
  // Let the saved-board listing and sign-in checks settle before the replay releases local recovery.
  await next.evaluate(async () => {
    (window as any).__release('jira_fetch');
    await Promise.all([jiraRehydrated, githubStart]);
  });
  await next.waitForFunction(() => !state.liveLoading);

  await expect(fileStatus(next)).toContainText(TEAM_BOARD.name);
  await expect(fileStatus(next)).not.toContainText('Offline:');
  await expect(next.locator('#liveBoardBtn')).toBeVisible();
});

test('D: loading a repository after a Project keeps the Project remembered: the repository loads after a restart and the Project address is filled in', async ({ page }) => {
  await start(page, signedIn());
  await loadProject(page);
  await eject(page);
  await loadRepository(page);

  const next = await restart(page, signedIn());
  await expect.poll(() => argsOf(next, 'github_repository_fetch'), { timeout: 10_000 }).toEqual([OTHER_REF]);
  await expect(fileStatus(next)).toContainText(REPOSITORY_NAME);
  await expect(next.locator('#githubProjectUrl')).toHaveValue(PROJECT_URL);
  expect(await argsOf(next, 'github_project_fetch')).toEqual([]);
});

test('D: loading a Project after a repository keeps the repository remembered: the Project loads after a restart and the repository is already selected in its picker', async ({ page }) => {
  await start(page, signedIn());
  await loadRepository(page);
  await eject(page);
  await loadProject(page);
  const loaded = await argsOf(page, 'github_project_fetch');

  const next = await restart(page, signedIn());
  await expect.poll(() => argsOf(next, 'github_project_fetch'), { timeout: 10_000 }).toEqual(loaded);
  await expect(fileStatus(next)).toContainText(PROJECT_TITLE);
  expect(await callsOf(next, REPOSITORY_READS)).toEqual([]);

  await eject(next);
  await chooseRepository(next);
  await expect(repositoryList(next)).toHaveValues(['1']);
  await expect(next.getByRole('button', { name: 'Load repository', exact: true })).toBeEnabled();
});

test('E: Jira Disconnect forgets the remembered Jira board: after a restart signed in again nothing loads and the project is not preselected', async ({ page }) => {
  const jira = jiraScript(JIRA_CONNECTED, [TEAM, BETA], [BETA_BOARD]);
  await start(page, signedIn(jira));
  await loadJiraBoard(page, 'BETA', 'Beta board');
  expect(await stored(page, KEYS.jira), 'the board is remembered before Disconnect').not.toBeNull();

  await page.click('#liveBoardBtn');
  await page.click('#liveDisconnectBtn');
  await expect(page.locator('#liveConnectStatus')).toContainText('Disconnected.');
  expect(await stored(page, KEYS.jira)).toBeNull();

  const next = await restart(page, signedIn(jira));
  await pickTab(next, 'Jira');
  await expect(next.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
  await expect(next.locator('#liveProjectSelect')).toHaveValue('TEAM');
  expect(await argsOf(next, 'jira_fetch')).toEqual([]);
});

test('E: GitHub Disconnect forgets the remembered Project and repository: after a restart signed in again nothing loads, the address is empty and no repository is preselected', async ({ page }) => {
  await start(page, signedIn());
  await loadProject(page);
  await eject(page);
  await loadRepository(page);
  expect(await stored(page, KEYS.project), 'the Project is remembered before Disconnect').not.toBeNull();
  expect(await stored(page, KEYS.repository), 'the repository is remembered before Disconnect').not.toBeNull();

  await eject(page);
  await page.locator('#githubDisconnectBtn').click();
  await expect(page.locator('#githubConnectStatus')).toContainText('Disconnected.');
  expect(await stored(page, KEYS.project)).toBeNull();
  expect(await stored(page, KEYS.repository)).toBeNull();

  const next = await restart(page, signedIn());
  await chooseRepository(next);
  await expect(repositoryList(next)).toHaveValues([]);
  await expect(next.locator('#githubProjectUrl')).toHaveValue('');
  expect(await callsOf(next, ['github_project_fetch', ...REPOSITORY_READS])).toEqual([]);
});

// Seed the legacy marker and its bad choice without any readable saved copy for fallback.
async function expectCorruptChoiceFallsBack(page: Page, bad: Record<'jira' | 'project' | 'repository', string>) {
  const errors = pageErrors(page);
  await start(page, signedIn());
  const sources = [
    { key: KEYS.jira, value: bad.jira, source: 'jira', reads: ['jira_fetch'] },
    { key: KEYS.project, value: bad.project, source: 'github-project', reads: ['github_project_fetch'] },
    { key: KEYS.repository, value: bad.repository, source: 'github-repository', reads: REPOSITORY_READS },
  ];
  let current = page;
  for (const { key, value, source, reads } of sources) {
    await store(current, KEYS.last, source);
    await store(current, key, value);
    current = await restart(current, signedIn());
    await pickTab(current, 'Jira');
    await expect(current.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
    await chooseRepository(current);
    await expect(current.locator('#emptyState'), key).toBeVisible();
    expect(await callsOf(current, reads), key).toEqual([]);
  }
  expect(errors).toEqual([]);
}

test('F: a stored choice cut off mid-write falls back to the chooser with no read and no page error', async ({ page }) => {
  await expectCorruptChoiceFallsBack(page, {
    jira: '{"site":"team.atlassian.net","flagField":"customfield_10021","lastPull":{"proj',
    project: '{"source":"github-project","projectRef":"https://github.com/orgs/flowgauge-la',
    repository: '{"repositories":[{"installationId":202,"repositoryId":"R_REPOS',
  });
});

test('F: a stored choice of the wrong types falls back to the chooser with no read and no page error', async ({ page }) => {
  await expectCorruptChoiceFallsBack(page, {
    jira: JSON.stringify({ site: 42, flagField: [], lastPull: 'TEAM', boards: 'Team board', projects: null }),
    project: JSON.stringify({ source: 'github-project', projectRef: 7 }),
    repository: JSON.stringify({ repositories: [{ installationId: '202', repositoryId: 5, nameWithOwner: null }] }),
  });
});

test('F: a stored repository choice of more than 100 repositories falls back to the chooser with no read and no page error', async ({ page }) => {
  const errors = pageErrors(page);
  await start(page, signedIn());
  await store(page, KEYS.last, 'github-repository');
  const tooMany = Array.from({ length: 101 }, (_, i) =>
    ({ installationId: 202, repositoryId: `R_REPOSITORY_${i}`, nameWithOwner: `octo-team/flow-${i}` }));
  await store(page, KEYS.repository, JSON.stringify({ repositories: tooMany }));

  const next = await restart(page, signedIn());
  await chooseRepository(next);
  await expect(next.locator('#emptyState')).toBeVisible();
  expect(await callsOf(next, REPOSITORY_READS)).toEqual([]);
  expect(errors).toEqual([]);
});

// Privacy anti-regression test: the remembered choices hold identifiers only, never a token or a login.
test('G: the remembered Jira board, GitHub Project and repository hold identifiers only, never a token or a login', async ({ page }) => {
  const enrichedProject = { ...TEAM, self: `https://${SITE}/rest/api/3/project/1`, avatarUrls: { '48x48': `https://${SITE}/avatar.png` } };
  const personBoard = { ...TEAM_BOARD, type: 'kanban', self: `https://${SITE}/rest/agile/1.0/board/11`,
    location: { projectKey: 'TEAM', projectName: 'Team Project', displayName: ADA.name, userAccountId: ADA.id, avatarURI: `https://${SITE}/avatar.png` } };
  await start(page, { ...jiraScript(JIRA_NONE, [enrichedProject], [personBoard]), ...githubScript() });
  await pickTab(page, 'Jira');
  await page.fill('#liveConnectSite', SITE);
  await page.fill('#liveConnectEmail', JIRA_EMAIL);
  await page.fill('#liveConnectToken', JIRA_TOKEN);
  await page.click('#liveConnectSubmit');
  await expect(page.locator('#liveBoardSelect option')).toHaveCount(1, { timeout: 10_000 });
  await page.click('#liveBoardLoad');
  await expect(fileStatus(page)).toContainText('Team board', { timeout: 10_000 });
  await eject(page);
  await loadProject(page);
  const [{ projectRef }] = await argsOf(page, 'github_project_fetch');
  await eject(page);
  await loadRepository(page);

  const values = await page.evaluate(keys => Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)])), Object.values(KEYS));
  for (const key of Object.values(KEYS)) expect(values[key], `${key} is stored`).not.toBeNull();
  const parsed = (key: string) => JSON.parse(values[key] as string);
  const jira = parsed(KEYS.jira);
  expect(Object.keys(jira).sort()).toEqual(['boards', 'flagField', 'lastPull', 'projects', 'site']);
  expect(jira.site).toBe(SITE);
  expect(jira.projects.map((entry: object) => Object.keys(entry).sort())).toEqual([['id', 'key', 'name']]);
  expect(jira.boards.map((entry: object) => Object.keys(entry).sort())).toEqual([['id', 'location', 'name', 'type']]);
  expect(jira.boards.map((entry: { location: object }) => Object.keys(entry.location).sort())).toEqual([['projectKey', 'projectName']]);
  expect(Object.keys(jira.lastPull).sort()).toEqual(['boardId', 'boardLabel', 'boardShape', 'project']);
  expect(jira.lastPull).toMatchObject({ project: 'TEAM', boardId: 11 });
  expect(parsed(KEYS.project)).toEqual({ source: 'github-project', projectRef });
  expect(parsed(KEYS.repository)).toEqual({ repositories: [{ ...OTHER_REF, nameWithOwner: 'octo-team/flow' }] });
  expect(values[KEYS.last]).toBe('github-repository');

  for (const [key, value] of Object.entries(values)) {
    for (const secret of [JIRA_TOKEN, JIRA_EMAIL, ADA.id, ADA.name, GITHUB_LOGIN]) expect(value ?? '', `${key} holds ${secret}`).not.toContain(secret);
  }
  const everything = await page.evaluate(() => Object.keys(localStorage).map(key => localStorage.getItem(key) ?? ''));
  for (const value of everything) expect(value).not.toContain(JIRA_TOKEN);
});

// H: a remembered choice whose sign-in is missing is named on its connect panel (never a silent blank). The records
// are seeded in localStorage on a first page, then the app restarts with both sign-ins reported not connected.
const SIGNED_OUT = (): Script => ({
  ...jiraScript(JIRA_NONE), ...githubScript(), github_session_status: { ok: { connected: false, login: null, saved: 'none' } },
});
const JIRA_RECORD = JSON.stringify({ site: SITE, flagField: 'customfield_10021', boards: [TEAM_BOARD], projects: [TEAM],
  lastPull: { project: 'TEAM', boardId: 11, boardShape: null, boardLabel: 'Team board' } });
const PROJECT_RECORD = JSON.stringify({ source: 'github-project', projectRef: PROJECT_URL });
const repositoryRecord = (...names: string[]) => JSON.stringify({
  repositories: names.map((nameWithOwner, i) => ({ installationId: 101 + i, repositoryId: `R_${i}`, nameWithOwner })),
});
const JIRA_SENTENCE = `Your last Jira board was Team board on ${SITE}. Connect to Jira again to load it.`;
const PROJECT_SENTENCE = `Your last GitHub Project was ${PROJECT_URL}. Sign in to GitHub again to load it.`;
const REPOSITORY_SENTENCE = 'Your last GitHub repository was octo-team/flow. Sign in to GitHub again to load it.';
const jiraStatus = (page: Page) => page.locator('#liveConnectStatus');
const githubStatus = (page: Page) => page.locator('#githubConnectStatus');

// Seed `records` (key to value) on a first page, restart signed out and return the new page.
async function restartSignedOut(page: Page, records: Record<string, string>): Promise<Page> {
  await start(page, SIGNED_OUT());
  for (const [key, value] of Object.entries(records)) await store(page, key, value);
  return restart(page, SIGNED_OUT());
}

test('H: a remembered Jira board with no sign-in shows the Jira panel naming it', async ({ page }) => {
  const next = await restartSignedOut(page, { [KEYS.jira]: JIRA_RECORD, [KEYS.last]: 'jira' });
  await expect(next.locator('#liveConnectPanel')).toBeVisible();
  await expect(jiraStatus(next)).toHaveText(JIRA_SENTENCE);
});

test('H: a remembered GitHub Project with no sign-in shows the GitHub panel naming it and prefills the address', async ({ page }) => {
  const next = await restartSignedOut(page, { [KEYS.project]: PROJECT_RECORD, [KEYS.last]: 'github-project' });
  await expect(next.locator('#githubConnectPanel')).toBeVisible();
  await expect(githubStatus(next)).toHaveText(PROJECT_SENTENCE);
  await expect(next.locator('#githubProjectUrl')).toHaveValue(PROJECT_URL);
});

test('H: one remembered GitHub repository with no sign-in is named in the singular', async ({ page }) => {
  const next = await restartSignedOut(page, { [KEYS.repository]: repositoryRecord('octo-team/flow'), [KEYS.last]: 'github-repository' });
  await expect(next.locator('#githubConnectPanel')).toBeVisible();
  await expect(githubStatus(next)).toHaveText(REPOSITORY_SENTENCE);
});

test('H: several remembered GitHub repositories with no sign-in are named in the plural', async ({ page }) => {
  const next = await restartSignedOut(page, {
    [KEYS.repository]: repositoryRecord('octo-team/flow', 'octo-team/api'), [KEYS.last]: 'github-repository',
  });
  await expect(next.locator('#githubConnectPanel')).toBeVisible();
  await expect(githubStatus(next)).toHaveText(
    'Your last GitHub repositories were octo-team/flow, octo-team/api. Sign in to GitHub again to load them.');
});

const BOTH_GITHUB = { [KEYS.project]: PROJECT_RECORD, [KEYS.repository]: repositoryRecord('octo-team/flow') };

test('H: with both GitHub choices remembered and the repository loaded last, it is named first and the Project address is prefilled', async ({ page }) => {
  const next = await restartSignedOut(page, { ...BOTH_GITHUB, [KEYS.last]: 'github-repository' });
  await expect(githubStatus(next)).toHaveText(`${REPOSITORY_SENTENCE} ${PROJECT_SENTENCE}`);
  await expect(next.locator('#githubProjectUrl')).toHaveValue(PROJECT_URL);
});

test('H: with both GitHub choices remembered and the Project loaded last, it is named first and the Project address is prefilled', async ({ page }) => {
  const next = await restartSignedOut(page, { ...BOTH_GITHUB, [KEYS.last]: 'github-project' });
  await expect(githubStatus(next)).toHaveText(`${PROJECT_SENTENCE} ${REPOSITORY_SENTENCE}`);
  await expect(next.locator('#githubProjectUrl')).toHaveValue(PROJECT_URL);
});

test('H: the connect panel of the source loaded last is the one shown', async ({ page }) => {
  const next = await restartSignedOut(page, { [KEYS.jira]: JIRA_RECORD, [KEYS.project]: PROJECT_RECORD, [KEYS.last]: 'github-project' });
  await expect(next.locator('#githubConnectPanel')).toBeVisible();
  await expect(next.locator('#liveConnectPanel')).toBeHidden();
  await expect(jiraStatus(next)).toHaveText(JIRA_SENTENCE);
  await expect(githubStatus(next)).toHaveText(PROJECT_SENTENCE);
});

test('H: with no remembered choice no sign-in sentence is shown', async ({ page }) => {
  const errors = pageErrors(page);
  const next = await restartSignedOut(page, {});
  await expect(next.locator('#emptyState')).toBeVisible();
  await expect(jiraStatus(next)).not.toContainText('Your last');
  await expect(githubStatus(next)).not.toContainText('Your last');
  expect(errors).toEqual([]);
});

test('H: a corrupt remembered choice with no sign-in shows no sentence and no page error', async ({ page }) => {
  const errors = pageErrors(page);
  // Each case is seeded and restarted on its own; the second replaces every key the first set.
  const cases: [string, Record<string, string>][] = [
    ['cut off mid-write', {
      [KEYS.jira]: '{"site":"team.atlassian.net","lastPull":{"proj',
      [KEYS.project]: '{"source":"github-project","projectRef":"https://github.com/orgs/flowgauge-la',
      [KEYS.repository]: '{"repositories":[{"installationId":202,"repositoryId":"R_REPOS',
    }],
    ['wrong types', {
      [KEYS.jira]: JSON.stringify({ site: 42, lastPull: { project: 7, boardLabel: [] } }),
      [KEYS.project]: JSON.stringify({ source: 'github-project', projectRef: 7 }),
      [KEYS.repository]: JSON.stringify({ repositories: [{ installationId: '202', repositoryId: 5, nameWithOwner: null }] }),
    }],
  ];
  let next = page;
  for (const [name, records] of cases) {
    next = await restartSignedOut(next, { ...records, [KEYS.last]: 'github-repository' });
    await expect(next.locator('#emptyState'), name).toBeVisible();
    await expect(jiraStatus(next), name).not.toContainText('Your last');
    await expect(githubStatus(next), name).not.toContainText('Your last');
  }
  expect(errors).toEqual([]);
});

// A remembered choice is read, written and preselected correctly.
test('H: a stored repository entry whose id is an object is not named, while the valid Project beside it is, with no page error', async ({ page }) => {
  const errors = pageErrors(page);
  const hostile = JSON.stringify({ repositories: [{ installationId: 202, repositoryId: { toString: null }, nameWithOwner: 'octo-team/flow' }] });
  const next = await restartSignedOut(page, { [KEYS.project]: PROJECT_RECORD, [KEYS.repository]: hostile, [KEYS.last]: 'github-project' });
  await expect(next.locator('#githubConnectPanel')).toBeVisible();
  await expect(githubStatus(next)).toHaveText(PROJECT_SENTENCE);
  await expect(next.locator('#githubProjectUrl')).toHaveValue(PROJECT_URL);
  expect(errors).toEqual([]);
});

test('F: a stored Jira board id of the wrong type loads nothing and shows the project chooser, never the whole project', async ({ page }) => {
  const errors = pageErrors(page);
  await start(page, signedIn());
  const wrongType = JSON.stringify({ site: SITE, flagField: 'customfield_10021', boards: [TEAM_BOARD], projects: [TEAM],
    lastPull: { project: 'TEAM', boardId: '11', boardShape: null, boardLabel: 'Team board' } });
  await store(page, KEYS.jira, wrongType);
  await store(page, KEYS.last, 'jira');

  const next = await restart(page, signedIn());
  await pickTab(next, 'Jira');
  await expect(next.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
  await expect(next.locator('#emptyState')).toBeVisible();
  expect(await callsOf(next, ['jira_fetch'])).toEqual([]);
  expect(errors).toEqual([]);
});

test('F: a choice that cannot be saved leaves no older source marked as loaded last', async ({ page }) => {
  const errors = pageErrors(page);
  await start(page, signedIn());
  await loadRepository(page);
  await expect.poll(async () => (await savedCopies(page)).length).toBe(1);

  // Signed out, the repository opens from disk before the reader chooses Jira.
  const signedOutGitHub = (): Script => ({ ...signedIn(), github_session_status: { ok: { connected: false, login: null, saved: 'none' } } });
  const out = await restart(page, signedOutGitHub());
  expect(await stored(out, KEYS.last)).toBe('github-repository');
  expect(await callsOf(out, REPOSITORY_READS)).toEqual([]);
  await expect(fileStatus(out)).toContainText(OTHER.nameWithOwner);
  await eject(out);

  // The Jira board loads while its own choice cannot be written.
  await out.evaluate(jiraKey => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === jiraKey) throw new DOMException('full', 'QuotaExceededError');
      return set.call(this, key, value);
    };
  }, KEYS.jira);
  await loadJiraBoard(out);
  await expect(fileStatus(out)).toContainText('Team board');
  await expect.poll(async () => (await savedCopies(out)).length).toBe(2);

  const next = await restart(out, signedIn());
  await expect(fileStatus(next)).toContainText(/Offline:.*Team board|Team board.*Offline:/);
  expect(await stored(next, KEYS.last)).toBeNull();
  expect(await callsOf(next, REPOSITORY_READS)).toEqual([]);
  expect(errors).toEqual([]);
});

test('C: the Jira board picker preselects the remembered board', async ({ page }) => {
  const second = { id: 22, name: 'Second board', location: { projectKey: 'TEAM' } };
  const script = () => signedIn(jiraScript(JIRA_CONNECTED, [TEAM], [TEAM_BOARD, second]));
  await start(page, script());
  await store(page, KEYS.jira, JSON.stringify({ site: SITE, flagField: 'customfield_10021', boards: [TEAM_BOARD, second], projects: [TEAM],
    lastPull: { project: 'TEAM', boardId: 22, boardShape: null, boardLabel: 'Second board' } }));

  const next = await restart(page, script());
  await pickTab(next, 'Jira');
  await expect(next.locator('#liveProjectChooser')).toBeVisible({ timeout: 10_000 });
  await next.click('#liveProjectChooserLoad');
  await expect(next.locator('#liveBoardChooser')).toBeVisible();
  await expect(next.locator('#liveBoardSelect')).toHaveValue('22');
});

// The board switched to in Boards: its saved copy opens, is remembered, and the next start reopens it. The
// oracle is the board the stubs are asked for, or shown, after the restart.
const twoJiraBoards = (status: unknown = JIRA_CONNECTED): Script => signedIn(jiraScript(status, [TEAM, BETA], [TEAM_BOARD, BETA_BOARD]));
const JIRA_UNREACHABLE = { ...JIRA_NONE, method: 'basic', credentials: { ...JIRA_NONE.credentials, remembered: true, issue: 'network' } };

test('Desktop reopens the saved Jira board when its startup refresh fails', async ({ page }) => {
  const pulledAt = '2026-03-10T14:32:00.000Z';
  await page.clock.setFixedTime(new Date(pulledAt));
  await start(page, signedIn());
  await loadJiraBoard(page);
  await expect.poll(async () => (await savedCopies(page)).map(copy => [copy.name, copy.pulledAt]))
    .toEqual([[expect.stringContaining(TEAM_BOARD.name), pulledAt]]);
  const saved = await savedCopies(page);

  await page.clock.setFixedTime(new Date('2026-03-10T15:00:00.000Z'));
  const next = await restart(page, { ...signedIn(), jira_fetch: { err: { kind: 'bad-json', endpoint: '/rest/api/3/search/jql' } } });
  await expect.poll(() => argsOf(next, 'jira_fetch'), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ site: SITE, project: TEAM.key, boardId: TEAM_BOARD.id })]);
  await expect(next.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  await expect(fileStatus(next)).toContainText(TEAM_BOARD.name);
  await expect(fileStatus(next)).toContainText(figure('2:32 PM'));
  await expect(fileStatus(next)).toContainText(`${ADA.name} on ${SITE} · 2 issues`);
  expect(await callsOf(next, ['jira_fetch'])).toEqual(['jira_fetch']);
  expect(await savedCopies(next)).toEqual(saved);
});

test('Desktop keeps the project list when Jira is unreachable during a connected restart', async ({ page }) => {
  const script = twoJiraBoards();
  await start(page, script);
  await loadJiraBoard(page);
  await expect.poll(() => savedCopies(page)).toEqual([
    expect.objectContaining({ restore: expect.objectContaining({ projects: [TEAM, BETA] }), live: expect.any(Object) }),
  ]);
  const persistedProjects = async (view: Page) => JSON.parse((await stored(view, KEYS.jira)) ?? 'null')?.projects;
  expect(await persistedProjects(page)).toEqual([TEAM, BETA]);

  const unreachable = { err: { kind: 'network-error' } };
  const next = await restart(page, { ...script, jira_fetch: unreachable, jira_fields: unreachable, jira_projects: unreachable });
  await expect(next.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  await expect(fileStatus(next)).toContainText(TEAM_BOARD.name);
  await expect(fileStatus(next)).toContainText('Offline:');
  await expect(next.locator('#liveBoardBtn')).toBeVisible();

  expect({
    projects: await persistedProjects(next),
    pickerCalls: await callsOf(next, ['jira_fields', 'jira_projects']),
  }).toEqual({ projects: [TEAM, BETA], pickerCalls: [] });
});

test('Desktop skips an unreadable newest saved board on launch', async ({ page }) => {
  await start(page, twoJiraBoards());
  await loadJiraBoard(page);
  await eject(page);
  await loadJiraBoard(page, BETA.key, BETA_BOARD.name, BETA_BOARD.id);
  await expect.poll(async () => (await savedCopies(page)).map(copy => copy.id)).toEqual([
    `jira|${SITE}|board:${TEAM_BOARD.id}`,
    `jira|${SITE}|board:${BETA_BOARD.id}`,
  ]);
  const [teamCopy, { live: betaPayload, ...betaSummary }] = await savedCopies(page);
  expect(Date.parse(betaSummary.pulledAt)).toBeGreaterThan(Date.parse(teamCopy.pulledAt));
  expect(betaPayload).toBeTruthy();
  await page.evaluate(keys => keys.forEach(key => localStorage.removeItem(key)), [KEYS.last, 'flowgauge.liveRestore.lastBoard']);
  await seedSavedCopy(page, betaSummary, null);
  expect(await savedCopies(page)).toContainEqual({ ...betaSummary, live: null });

  const next = await restart(page, {
    ...jiraScript(JIRA_NONE),
    github_session_status: { ok: { connected: false, login: null, saved: 'none' } },
  });
  await expect(next.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
  await expect(fileStatus(next)).toContainText(TEAM_BOARD.name);
  await expect(fileStatus(next)).toContainText(`${ADA.name} on ${SITE} · 2 issues`);
  expect(await next.evaluate(id => loadBoardCopy(id), betaSummary.id)).toMatchObject({ kind: 'invalid' });
  expect(await savedCopies(next)).toEqual([teamCopy, { ...betaSummary, live: null }]);
});

async function pickBoard(page: Page, name: string) {
  await page.locator('#boardSwitcherBtn').click();
  await page.locator('#boardSwitcherPanel li.board-switcher-row').filter({ hasText: name }).locator('button.board-switcher-pick').click();
}

// Load TEAM then BETA, restart with no Jira sign-in and open TEAM's saved copy from Boards, leaving TEAM remembered.
async function switchToTeam(page: Page): Promise<Page> {
  await start(page, twoJiraBoards());
  await loadJiraBoard(page);
  await eject(page);
  await loadJiraBoard(page, 'BETA', BETA_BOARD.name, BETA_BOARD.id);
  // Each copy is saved after its board is shown, so a restart before the second save would lose BETA's.
  await expect.poll(() => page.evaluate(() => (snapshotsDB as any).boardCopies.count())).toBe(2);
  const next = await restart(page, twoJiraBoards(JIRA_NONE));
  await pickBoard(next, TEAM_BOARD.name);
  await expect(fileStatus(next)).toContainText('Offline:', { timeout: 10_000 });
  await expect(fileStatus(next)).toContainText(TEAM_BOARD.name);
  return next;
}

test('T1: a board opened from its saved copy in Boards loads again after a restart that can reach Jira', async ({ page }) => {
  const next = await switchToTeam(page);

  const online = await restart(next, twoJiraBoards());
  await expect.poll(() => argsOf(online, 'jira_fetch'), { timeout: 10_000 }).toEqual([expect.objectContaining({ boardId: TEAM_BOARD.id })]);
  await expect(fileStatus(online)).toContainText(TEAM_BOARD.name);
});

test('T2: a restart that cannot reach Jira shows the saved copy of the board switched to, not the newest', async ({ page }) => {
  const next = await switchToTeam(page);

  const offline = await restart(next, twoJiraBoards(JIRA_UNREACHABLE));
  await expect(fileStatus(offline)).toContainText('Offline:', { timeout: 10_000 });
  await expect(fileStatus(offline)).toContainText(TEAM_BOARD.name);

  // A legacy choice that names no board leaves the newest copy.
  await offline.evaluate(() => localStorage.removeItem('flowgauge.liveRestore.lastBoard'));
  await store(offline, KEYS.jira, JSON.stringify({ site: 7 }));
  const hostile = await restart(offline, twoJiraBoards(JIRA_UNREACHABLE));
  await expect(fileStatus(hostile)).toContainText('Offline:', { timeout: 10_000 });
  await expect(fileStatus(hostile)).toContainText(BETA_BOARD.name);
});

test('T3: a restart that cannot reach GitHub shows the saved repository switched to, not the newer Project', async ({ page }) => {
  await start(page, signedIn());
  await loadRepository(page);
  await expect.poll(async () => (await savedCopies(page)).map(copy => copy.source)).toEqual(['github-repository']);
  await eject(page);
  await loadProject(page);
  await expect.poll(async () => (await savedCopies(page)).map(copy => copy.source)).toEqual(['github-project', 'github-repository']);
  const signedOut = (saved: string): Script => ({ ...signedIn(jiraScript(JIRA_NONE)), github_session_status: { ok: { connected: false, login: null, saved } } });
  const next = await restart(page, signedOut('none'));
  await pickBoard(next, OTHER.nameWithOwner);
  await expect(fileStatus(next)).toContainText('Offline:', { timeout: 10_000 });
  await expect(fileStatus(next)).toContainText(OTHER.nameWithOwner);

  const offline = await restart(next, signedOut('unchecked'));
  await expect(fileStatus(offline)).toContainText('Offline:', { timeout: 10_000 });
  await expect(fileStatus(offline)).toContainText(OTHER.nameWithOwner);
  await expect(fileStatus(offline)).not.toContainText(PROJECT_TITLE);
});

// The Connect panel names the saved board whose address it holds, above the field and as the field's description.
const projectAddress = (page: Page) => page.locator('#githubProjectUrl');
const projectName = (page: Page) => page.locator('#githubProjectName');

async function expectBoardNamed(page: Page) {
  await expect(projectName(page)).toBeVisible();
  await expect(projectName(page)).toHaveText(`Board: ${PROJECT_TITLE}`);
  await expect(projectAddress(page)).toHaveAccessibleDescription(`Board: ${PROJECT_TITLE}`);
}

async function expectNoBoardNamed(page: Page) {
  await expect(projectName(page)).toBeHidden();
  await expect(projectAddress(page)).toHaveAccessibleDescription('');
}

test('a remembered Project address shows its board name until the address is changed', async ({ page }) => {
  await start(page, signedIn());
  await loadProject(page);
  await eject(page);
  await loadRepository(page);
  // Each copy is saved after its board is shown, so a restart before both saves could lose one.
  await expect.poll(async () => (await savedCopies(page)).length).toBe(2);
  // A second board of the same account, its name one unbroken word far wider than the panel.
  const longUrl = 'https://github.com/orgs/flowgauge-labs/projects/9';
  const longName = 'W'.repeat(100);
  const { live, ...own } = (await savedCopies(page)).find(copy => copy.id.startsWith('github-project|'))!;
  await seedSavedCopy(page, { ...own, id: `github-project|${longUrl}`, identity: longUrl, name: longName,
    restore: { ...own.restore, projectRef: longUrl } }, live);

  const next = await restart(page, signedIn());
  await expect(fileStatus(next)).toContainText(REPOSITORY_NAME, { timeout: 10_000 });
  await eject(next);
  await pickTab(next, 'GitHub');
  await expect(next.getByText('Paste a Project board address', { exact: true })).toBeVisible();
  await expect(next.getByRole('textbox', { name: 'Paste a Project board address', exact: true })).toHaveValue(PROJECT_URL);
  await expectBoardNamed(next);

  await projectAddress(next).fill(`${PROJECT_URL}0`);
  await expectNoBoardNamed(next);

  await projectAddress(next).fill(` ${PROJECT_URL} `);
  await expectBoardNamed(next);

  await projectAddress(next).fill(longUrl);
  await expect(projectName(next)).toHaveText(`Board: ${longName}`);
  const { scrollWidth, clientWidth } = await projectName(next).evaluate(line =>
    ({ scrollWidth: line.scrollWidth, clientWidth: line.clientWidth }));
  expect(scrollWidth, 'the long name wraps inside its line').toBeLessThanOrEqual(clientWidth);
});

// Privacy anti-regression test: another account's board name is never shown.
test('a Project board saved under another account is never named beside its address', async ({ page }) => {
  const otherUrl = 'https://github.com/orgs/flowgauge-labs/projects/8';
  const otherId = `github-project|${otherUrl}`;
  await start(page, signedIn());
  await loadProject(page);
  await expect.poll(async () => (await savedCopies(page)).length).toBe(1);
  const [{ live, ...own }] = await savedCopies(page);
  // The verified GitHub ID keeps this copy on the device while the signed-in session has none to match it.
  const other = { ...own, id: otherId, identity: otherUrl, name: 'Another account board', account: '@hubot', accountKey: 'hubot',
    githubUserId: '2', restore: { ...own.restore, projectRef: otherUrl } };
  await seedSavedCopy(page, other, live);

  const next = await restart(page, signedIn());
  await expect(fileStatus(next)).toContainText(PROJECT_TITLE, { timeout: 10_000 });
  await eject(next);
  await pickTab(next, 'GitHub');
  expect((await savedCopies(next)).map(copy => copy.id)).toContain(otherId);
  await projectAddress(next).fill(PROJECT_URL);
  await expectBoardNamed(next);

  await projectAddress(next).fill(otherUrl);
  await expectNoBoardNamed(next);
});
