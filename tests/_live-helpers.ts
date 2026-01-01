import type { Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { githubProjectScript, githubRepositoryStages, type Script } from './_helpers';

// Shared scaffolding for the live-Jira (desktop Tauri) specs: a compact board-config
// builder, canned two-issue fixtures, and the connect→load-board driver. These were
// duplicated near-verbatim across live-board-control/-progress/-board-config-refresh/
// -load-guard/-connect/-snapshot-persistence.spec.ts plus the live-board halves of
// board-disclosure/off-board-statuses-advisory.spec.ts — extracted so the eight specs
// can't silently diverge. stubTauri is deliberately NOT here: its per-file knobs (hold,
// fetchSequence, cancelDoesNotReject, __TAURI_CALLS__ tracking) differ per spec and
// don't belong behind one shared shape.

const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();

// Compact board-config builder → the raw {configuration, statuses} jira_board_config
// returns. cols = [columnName, [[statusName, jiraCatKey], ...]] in board order; one
// issue-type group holds all statuses (jira_board_config flattens groups by id).
export type ColSpec = [string, [string, string][]];
export function boardConfig(cols: ColSpec[]) {
  let next = 1;
  const idOf: Record<string, string> = {};
  const allStatuses: { id: string; name: string; statusCategory: { key: string } }[] = [];
  const columns = cols.map(([name, sts]) => ({
    name,
    statuses: sts.map(([sname, key]) => {
      if (!idOf[sname]) {
        idOf[sname] = String(next++);
        allStatuses.push({ id: idOf[sname], name: sname, statusCategory: { key } });
      }
      return { id: idOf[sname] };
    }),
  }));
  return { configuration: { columnConfig: { columns } }, statuses: [{ id: '100', name: 'Story', statuses: allStatuses }] };
}

// The simple 3-column board most specs stub against (To Do / In Progress / Done, one
// status per column) — where CANNED's issues land.
export const SIMPLE_CONFIG = boardConfig([
  ['To Do', [['To Do', 'new']]],
  ['In Progress', [['In Progress', 'indeterminate']]],
  ['Done', [['Done', 'done']]],
]);

// One listable board a stubbed jira_boards can return. `name` defaults to the plain
// 'TEAM board' every spec but the chip-label test uses; `projectKey` covers the
// project-fallback-origin specs that vary it.
export const oneBoard = (name = 'TEAM board', projectKey = 'TEAM') =>
  ({ values: [{ id: 7, name, type: 'kanban', location: { projectKey, projectName: 'Team Project' } }] });

// Two issues so a real dashboard renders (one resolved, one WIP) — the base fixture.
// Specs needing richer issues (priority/assignee/labels, a Flagged changelog for
// blocked-time) keep their own local CANNED rather than force it through this shape;
// a spec needing only a SUBSET (one issue) spreads over this one instead.
export const CANNED = {
  partial: false,
  errors: [],
  issues: [
    {
      key: 'TEAM-1',
      fields: { summary: 'Build it', issuetype: 'Story', status: 'Done', statusCategory: 'Done', created: D(1, 1), resolutiondate: D(1, 20), flagged: false },
      changelog: { histories: [
        { created: D(1, 5), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: D(1, 20), items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    },
    {
      key: 'TEAM-2',
      fields: { summary: 'Stuck', issuetype: 'Story', status: 'In Progress', statusCategory: 'In Progress', created: D(1, 2), flagged: false },
      changelog: { histories: [
        { created: D(1, 3), items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
      ] },
    },
  ],
};

// Drive the full board-first flow: connect → wait for the chooser → load the board.
// Specs whose local variant genuinely differs (an extra post-load dashboardContent
// wait, or a split connect()-then-load because `connect` alone is also exercised
// standalone) keep their own copy rather than force-unify through this one.
export async function connectAndLoadBoard(page: Page) {
  await page.fill('#liveConnectSite', 'team.atlassian.net');
  await page.fill('#liveConnectEmail', 'me@team.com');
  await page.fill('#liveConnectToken', 'secret-token');
  await page.click('#liveConnectSubmit');
  await page.waitForSelector('#liveBoardSelect option', { timeout: 10_000 });
  await page.click('#liveBoardLoad');
}

// Jira and GitHub signed in together in the desktop app, answering through installScriptStub: the accounts, the Jira
// projects and boards, the GitHub Project, and the repository read through its second installation.
export const SITE = 'team.atlassian.net';
export const JIRA_EMAIL = 'ada@team.example';
export const JIRA_TOKEN = 'jira-api-token-1';
export const ADA = { id: 'acc-ada', name: 'Ada Lovelace' };
export const GITHUB_LOGIN = 'octocat';
const credentials = { remembered: true, issue: null, savePending: false, cleanupPending: false, restorePending: false };
export const JIRA_CONNECTED = { connected: true, site: SITE, method: 'basic', account: ADA, credentials };
export const JIRA_NONE = { connected: false, site: null, credentials: { ...credentials, remembered: false } };
export const TEAM = { id: '1', key: 'TEAM', name: 'Team Project' };
export const BETA = { id: '2', key: 'BETA', name: 'Beta Project' };
export const TEAM_BOARD = { id: 11, name: 'Team board', location: { projectKey: 'TEAM' } };
export const BETA_BOARD = { id: 22, name: 'Beta board', location: { projectKey: 'BETA' } };

export const fixture = (name: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', name), 'utf8'));
export const PROJECT_READ = fixture('github-projects-current.json').expected;
export const PROJECT_URL = 'https://github.com/orgs/flowgauge-labs/projects/7';
export const PROJECT_TITLE = PROJECT_READ.title;
export const REPOSITORY_READ = fixture('github-repository-current.json').metricRead;
// The second of two installations granting the same repository: a restore that picks the first listed is told apart.
export const OTHER = { ...REPOSITORY_READ.repository, installationId: 202 };
export const OTHER_STAGES = githubRepositoryStages({ ...REPOSITORY_READ, repository: OTHER });
export const OTHER_REF = { installationId: 202, repositoryId: 'R_REPOSITORY' };
export const REPOSITORY_NAME = 'GitHub repository · octo-team/flow';
export const SMALL = { issues: 40, mergedPullRequests: 20, repositories: 1, probeRequests: 3, stageOneRequests: 3, fits: true, big: false,
  firstSeconds: { low: 3, high: 8 }, seconds: { low: 9, high: 179 },
  core: { low: 4, high: 205, remaining: 5000, reset: 1893456000 }, graphql: { low: 3, high: 26, remaining: 5000, reset: 1893456000 } };
export const REPOSITORY_READS = ['github_repository_estimate', 'github_repository_fetch', 'github_repositories_fetch'];

export const jiraScript = (status: unknown, projects = [TEAM], boards = [TEAM_BOARD]): Script => ({
  jira_session_status: { ok: status },
  jira_connect: { ok: { displayName: ADA.name } },
  jira_fields: { ok: [] },
  jira_projects: { ok: { values: projects } },
  jira_boards: { ok: { values: boards } },
  jira_board_config: { ok: null },
  jira_fetch: { ok: CANNED },
  jira_disconnect: { ok: JIRA_NONE },
});
export const githubScript = (): Script => ({
  github_session_status: { ok: { connected: true, login: GITHUB_LOGIN, saved: 'remembered' } },
  ...githubProjectScript(PROJECT_READ),
  github_project_cancel: { ok: null },
  github_repositories: { ok: [REPOSITORY_READ.repository, OTHER] },
  github_repository_estimate: { ok: SMALL },
  github_repository_fetch: { ok: OTHER_STAGES.stageOne },
  github_repository_merged_fetch: { ok: OTHER_STAGES.merged },
  github_engineering_flow_fetch: { ok: fixture('github-engineering-flow.json').answer },
  github_disconnect: { ok: { saved: 'forgotten', unremoved: [] } },
});
// Jira and GitHub both signed in; `jira` swaps the Jira half.
export const signedIn = (jira: Script = jiraScript(JIRA_CONNECTED)): Script => ({ ...jira, ...githubScript() });

// One board copy saved on the device: its summary row with its data row's `live` payload joined in.
export type SavedCopy = {
  id: string; source: string; format: unknown; identity: string; account: string; accountKey: string; pulledAt: string;
  name: string; datasetName: string | null; partial: unknown; restore: any; repositories: string[]; live: any;
};

// Every board copy saved on the device, sorted by id.
export const savedCopies = (page: Page): Promise<SavedCopy[]> => page.evaluate(async () => {
  const db = snapshotsDB as any;
  const summaries: SavedCopy[] = await db.boardCopies.toArray();
  const data: { id: string; live: unknown }[] = await db.boardCopyData.toArray();
  const live = new Map(data.map(row => [row.id, row.live]));
  return summaries.map(summary => ({ ...summary, live: live.get(summary.id) })).sort((a, b) => (a.id < b.id ? -1 : 1));
});

// Save `summary` and a data row holding `live` on the device in one transaction, as the app saves a copy.
export const seedSavedCopy = (page: Page, summary: Omit<SavedCopy, 'live'>, live: unknown) =>
  page.evaluate(async ({ summary, live }) => {
    const db = snapshotsDB as any;
    await db.transaction('rw', db.boardCopies, db.boardCopyData, async () => {
      await db.boardCopies.put(summary);
      await db.boardCopyData.put({ id: summary.id, live });
    });
  }, { summary, live });

// Change summary fields of the saved copy `id`, leaving its data row as it is; throws when no copy has that id.
export const patchSavedCopy = (page: Page, id: string, fields: Partial<Omit<SavedCopy, 'id' | 'live'>>) =>
  page.evaluate(async ({ id, fields }) => {
    if (await (snapshotsDB as any).boardCopies.update(id, fields) !== 1) throw new Error(`No saved copy ${id} to patch.`);
  }, { id, fields });

// Defines window.holdBoardCopy(method) on the page: the next read of a copy's summary ('get'), the next deletion of one
// copy ('delete', which is one transaction, so it is held before it starts) or the next deletion of another account's
// copies ('cleanup') stops at the device until the returned release() is called, and reached resolves once the page
// has made that call. 'cleanup' holds the next deletion of another account's copies, before its transaction starts.
export const installHoldBoardCopy = (page: Page) => page.evaluate(() => {
  (window as any).holdBoardCopy = (method: 'get' | 'delete' | 'cleanup') => {
    const [target, name] = method === 'get' ? [(snapshotsDB as any).boardCopies, 'get']
      : [window as any, method === 'delete' ? 'deleteBoardCopy' : 'deleteBoardCopiesOfOtherAccount'];
    const original = target[name];
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>(resolve => { reach = resolve; });
    target[name] = async (...args: unknown[]) => {
      target[name] = original;
      reach();
      await released;
      return original.apply(target, args);
    };
    return { reached, release };
  };
});
