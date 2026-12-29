import { openPricing } from './_usage-view';
import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML, filledButtonIds, installUsageStub, showUsageTab, stubDesktopRuntime, usageCallsOf as callsOf } from './_helpers';

// THE USAGE SETTINGS: the folders, the name, Regenerate and Pause tracking under Data & privacy in the desktop's
// Usage view (src/script/01c-usage-file.js). Rust keeps a content-free usage file built from the user's own Claude
// Code transcripts (src-tauri/src/usage/store.rs); the page only drives the commands and shows what they
// answer. Pinned here against the plan's command signatures and copy, not the page's own output:
//   - app launch runs usage_regenerate (src-tauri/src/usage/commands.rs) once with the stored folder override
//     and display name, asking Rust
//     to read nothing while no usage file exists (trigger 'launch'), and a `not-started`
//     answer is a quiet idle state, not an error;
//   - Regenerate invokes its command and the settings render what comes back, launch's answer included;
//   - every error kind the files under src-tauri/src/usage/ return renders its remedy;
//   - localStorage gains exactly the three plain setting strings, never anything a command returned;
//   - a null invoke answer (a build without the commands) is an explicit unavailable state, never a
//     page error. Mutation: throw on a null answer and that test goes red.
// Export is pinned in usage-tab.spec.ts. The web build's absence of the whole surface is pinned in desktop-seam.spec.ts.
// The Tauri-v2 runtime is stubbed before the page parses by the shared installUsageStub (_helpers.ts).

async function openUsageTab(page: Page) {
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await showUsageTab(page);
  await openPricing(page, '#usageSettings');
  await expect(page.locator('#usageDataPrivacy #usageSettings')).toBeVisible();
}

const BASIC = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'basic.jsonl'), 'utf8');

// 2026-09-23T05:05:00Z is 14:05 in Tokyo: the run time shows in the machine's local time, not UTC.
const LAST_RUN_MS = Date.UTC(2026, 8, 23, 5, 5, 0);
const STATUS = { folder: '/Users/me/.claude', claudeFound: true, codexFolder: '/Users/me/.codex', codexFound: true, antigravityFolder: '/Users/me/.gemini/antigravity-cli', antigravityFound: true, antigravityWorkspaces: 'read', rows: 1234, skipped: 3, unkeyed: 2, unattributed: 12, lastRun: LAST_RUN_MS };
const STATUS_LINE = /^Usage file: 1234 turns, 12 without a repository; 3 unreadable lines skipped, 2 not matched to a turn\. Last run Sep 23, 2026, 2:05\sPM\.$/;

const fileLine = (page: Page) => page.locator('#usageFileLine');
const status = (page: Page) => page.locator('#usageFileStatus');
const regenerate = (page: Page) => page.locator('#usageRegenerateBtn');
const release = (page: Page) => page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
const FOLDERS_MISSING = { kind: 'usage-folders-missing', claude: '/Users/me/.claude', codex: '/Users/me/.codex', antigravity: '/Users/me/.gemini/antigravity-cli' };

const LEAD = 'Folders are found automatically. Enter a folder below to use a different one.';

test.use({ locale: 'en-US', timezoneId: 'Asia/Tokyo' });

test.describe('Usage settings in the Usage tab (desktop)', () => {
  test('the settings show the folder lines, the three fields, Regenerate and what the usage file keeps', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } });
    await openUsageTab(page);
    const panel = page.locator('#usageSettings');
    await expect(panel.getByText('Flowgauge reads local Claude Code transcripts, Codex session logs and Antigravity conversation logs. The file keeps tokens, model, time, folder path, branch, repository and recorded start type. Conversation text stays out.', { exact: true })).toBeVisible();
    await expect(panel.getByText('The file keeps the Codex work item or Unattributed.', { exact: true })).toBeVisible();
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: /Users/me/.claude');
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText('Antigravity folder: /Users/me/.gemini/antigravity-cli');
    await expect(panel.getByLabel('Claude Code folder')).toBeVisible();
    await expect(panel.getByLabel('Codex folder')).toBeVisible();
    await expect(panel.getByLabel('Your name in the usage file (optional)')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Regenerate usage file' })).toBeVisible();
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(panel.getByText('Export includes Codex weekly allowance percentages, observation times and any reported reset times.', { exact: true })).toBeVisible();
  });

  test('the settings say folders are found automatically and the fields only override them, with the folders read shown below Regenerate', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS }] });
    await openUsageTab(page);
    const panel = page.locator('#usageSettings');
    const lead = panel.getByText(LEAD, { exact: true });
    await expect(lead).toBeVisible();
    const [leadBox, fieldBox] = await Promise.all([lead.boundingBox(), panel.getByLabel('Claude Code folder').boundingBox()]);
    expect(leadBox!.y + leadBox!.height, 'the lead sits above the folder field').toBeLessThanOrEqual(fieldBox!.y);
    await expect(page.locator('#usageFolderLine')).toBeHidden();
    await expect(page.locator('#usageCodexFolderLine')).toBeHidden();
    await expect(panel).not.toContainText('found automatically when the file is regenerated');
    await expect.poll(() => filledButtonIds(page, '#usageSettings')).toEqual([]);
    await regenerate(page).click();
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: /Users/me/.claude');
    const [lineBox, buttonBox] = await Promise.all([page.locator('#usageFolderLine').boundingBox(), page.locator('#usageRegenerateBtn').boundingBox()]);
    expect(lineBox!.y, 'the folders read show below Regenerate').toBeGreaterThanOrEqual(buttonBox!.y + buttonBox!.height);
  });

  test('launch runs usage_regenerate once, only if started, with the stored folder override and display name', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } },
      { 'flowgauge.usageClaudeDir': '/Volumes/work/claude', 'flowgauge.usageDisplayName': 'Ada' });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    expect(await callsOf(page, 'usage_regenerate')).toEqual([{ claudeDir: '/Volumes/work/claude', codexDir: null, displayName: 'Ada', trigger: 'launch' }]);
    await expect(page.getByLabel('Claude Code folder')).toHaveValue('/Volumes/work/claude');
    await expect(page.getByLabel('Your name in the usage file (optional)')).toHaveValue('Ada');
  });

  test('launch with nothing stored sends no override and no name', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    expect(await callsOf(page, 'usage_regenerate')).toEqual([{ claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' }]);
  });

  test('Regenerate sends the typed settings, not only-if-started, and renders the status it returns', async ({ page }) => {
    const later = { ...STATUS, folder: '/Volumes/work/claude', rows: 1300, skipped: 0, unkeyed: 0, unattributed: 0, allowanceSkipped: 4, lastRun: LAST_RUN_MS + 60_000, antigravityWorkspaces: 'unreadable' };
    await installUsageStub(page, { usage_regenerate: [{ ok: STATUS }, { ok: later }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await page.getByLabel('Claude Code folder').fill('/Volumes/work/claude');
    await page.getByLabel('Your name in the usage file (optional)').fill('  Ada  ');
    await regenerate(page).click();
    await expect(fileLine(page)).toHaveText(/^Usage file: 1300 turns, 0 without a repository; 0 unreadable lines skipped, 0 not matched to a turn\. Last run Sep 23, 2026, 2:06\sPM\.$/);
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText('Antigravity folder: /Users/me/.gemini/antigravity-cli; conversation list could not be read, so Antigravity Turns without a saved folder show as Unattributed');
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: /Volumes/work/claude');
    expect(await callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' },
      { claudeDir: '/Volumes/work/claude', codexDir: null, displayName: 'Ada', trigger: 'press' },
    ]);
    await expect(status(page)).toHaveText('4 weekly allowance readings skipped because their values could not be read.');
    await expect(status(page)).toBeVisible();
  });

  test('before the first read, launch answers not-started and the settings say so without an error', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started.');
    await expect(status(page)).toHaveText('');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await regenerate(page).click();
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    expect(await callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' },
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'press' },
    ]);
  });

  // new behaviour: a launch refused while a delete is in force is idle, and its line says why nothing new is read.
  // Mutation: delete-in-force is not an idle answer, so the launch is reported as a failure.
  test('a launch refused while a delete is in force says nothing new is read, without an error', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'delete-in-force' } }, { ok: STATUS }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: on hold because Delete usage data was used. Nothing new is read until you press Regenerate usage file.');
    await expect(status(page)).toHaveText('');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await regenerate(page).click();
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
  });

  // Launch may read nothing (not-started), so while its answer is pending the settings must not claim a read.
  test('while the launch run is pending the settings show no progress text, then the idle line once it answers', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { err: { kind: 'not-started' }, hold: true } });
    await openUsageTab(page);
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toHaveLength(1);
    await expect(page.locator('#usageSettings')).not.toContainText('Regenerating');
    await expect(fileLine(page)).toHaveText('Usage file: not run this session.');
    await release(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started.');
    await expect(page.locator('#usageSettings')).not.toContainText('Regenerating');
  });

  test('a Regenerate run shows its progress text while pending', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS, hold: true }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started.');
    await regenerate(page).click();
    await expect(status(page)).toHaveText('Regenerating the usage file…');
    await release(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(status(page)).toHaveText('');
  });

  // Rust answers `busy` to a second run, so Regenerate is unavailable for the whole run, whichever started it. It stays
  // focusable, so the keyboard keeps its place.
  test('Regenerate is unavailable while its run is pending, ignores a second press, and returns once it settles', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS, hold: true }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started.');
    await expect(regenerate(page)).not.toHaveAttribute('aria-disabled');
    await regenerate(page).focus();
    await page.keyboard.press('Enter');
    await expect(status(page)).toHaveText('Regenerating the usage file…');
    await expect(regenerate(page)).toHaveAttribute('aria-disabled', 'true');
    await expect(regenerate(page)).toBeFocused();
    await page.keyboard.press('Enter');
    expect(await callsOf(page, 'usage_regenerate')).toHaveLength(2);
    await release(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(regenerate(page)).not.toHaveAttribute('aria-disabled');
    await expect(regenerate(page)).toBeFocused();
    expect(await callsOf(page, 'usage_regenerate')).toHaveLength(2);
  });

  test('Regenerate is unavailable while the launch run is pending, and returns once it settles', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS, hold: true } });
    await openUsageTab(page);
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([{ claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' }]);
    await expect(regenerate(page)).toHaveAttribute('aria-disabled', 'true');
    await release(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(regenerate(page)).not.toHaveAttribute('aria-disabled');
  });

  // Mutation: do not paint the held run when the view builds, and the settings open blank.
  test('a launch refresh that failed before Usage opened is still shown under Data & privacy', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { err: FOLDERS_MISSING } });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toHaveLength(1);
    await expect.poll(() => page.evaluate(() => state.usage.regenerating), 'the launch run has settled').toBe(false);
    await expect(page.locator('#usageView')).toHaveCount(0);
    await showUsageTab(page);
    await openPricing(page, '#usageSettings');
    await expect(status(page)).toBeVisible();
    await expect(status(page)).toContainText('No Claude Code folder at /Users/me/.claude');
    await expect(status(page)).toHaveClass(/live-connect-error/);
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: none at /Users/me/.claude; nothing read from Claude Code');
    await expect(regenerate(page)).not.toHaveAttribute('aria-disabled');
  });

  const REGENERATE_REMEDIES: [{ kind: string; [field: string]: unknown }, string][] = [
    [FOLDERS_MISSING, 'No Claude Code folder at /Users/me/.claude, no Codex folder at /Users/me/.codex and no Antigravity folder at /Users/me/.gemini/antigravity-cli. Type the folder that holds your Claude Code projects or your Codex sessions above, or use Claude Code, Codex or Antigravity once so its folder exists, then Regenerate.'],
    [{ kind: 'usage-file-corrupt' }, 'The old usage file could not be read, so nothing was changed. Move usage.jsonl out of the app data folder to keep it, then press Regenerate usage file.'],
    [{ kind: 'usage-file-schema', schema: 3 }, 'The old usage file was written by a newer Flowgauge. Update Flowgauge, then press Regenerate usage file.'],
    [{ kind: 'usage-store-corrupt' }, 'The usage file could not be read, so nothing was changed. Close Flowgauge, move usage.sqlite3 and its -wal and -shm files out of the app data folder, then press Regenerate usage file to rebuild from the logs still on disk.'],
    [{ kind: 'usage-store-schema', schema: 2 }, 'The usage file was written by a newer Flowgauge. Update Flowgauge to read it.'],
    [{ kind: 'usage-migration-mismatch', check: 'cost' }, 'Moving your usage history into the new usage file did not check out (cost), so nothing was changed and usage.jsonl is untouched. Press Regenerate usage file to try again.'],
    [{ kind: 'busy' }, 'A usage run is already in progress. Wait for it to finish, then try again.'],
    [{ kind: 'io', error: 'PermissionDenied' }, 'Flowgauge couldn’t read or write a file (PermissionDenied). Check that the folders are readable and try again.'],
  ];
  for (const [failure, remedy] of REGENERATE_REMEDIES) {
    test(`usage_regenerate failing with ${failure.kind} renders its remedy`, async ({ page }) => {
      await installUsageStub(page, { usage_regenerate: { err: failure } });
      await openUsageTab(page);
      await expect(status(page)).toHaveText(remedy);
      await expect(status(page)).toHaveClass(/live-connect-error/);
    });
  }

  test('usage_regenerate refused while paused shows the paused wording', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { err: { kind: 'recording-paused' } }] });
    await openUsageTab(page);
    await regenerate(page).click();
    await expect(status(page)).toHaveText('Recording is paused. Turn off Pause tracking under Pricing & data, then Data & privacy to read new usage.');
    await expect(status(page)).toHaveClass(/live-connect-error/);
  });

  // The launch run answers recording-paused: the person paused Recording, so nothing is read and saved usage
  // stays viewable. The answer is idle, like not-started, and a Usage view already waiting on it shows the figures.
  test('a launch refresh answered recording-paused shows no failure and leaves Usage to show saved usage', async ({ page }) => {
    await installUsageStub(page, {
      usage_regenerate: { err: { kind: 'recording-paused' }, hold: true },
      usage_recording: { ok: { recording: 'paused' } },
      usage_extent: { store: BASIC, hold: true },
    });
    await openUsageTab(page);
    await expect.poll(() => callsOf(page, 'usage_extent')).toHaveLength(1);
    await release(page);
    await expect(status(page)).toHaveText('');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await expect(page.locator('#usageView #usageViewControls')).toBeVisible();
    await expect(page.locator('#usageViewStatus')).not.toHaveClass(/live-connect-error/);
  });

  test('a migration marker left unwritten is reported in the status line', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: { ...STATUS, migrationMarker: 'unwritten' } } });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(status(page)).toHaveText('Your usage history moved into the new usage file, but Flowgauge could not record that it did. It tries again each time it starts; if this stays, move any usage-migrated.json.tmp out of the app data folder.');
  });

  test('Pause tracking stays hidden before the usage file is started', async ({ page }) => {
    await installUsageStub(page, {
      usage_regenerate: { err: { kind: 'not-started' } },
      usage_recording: { ok: { recording: 'not-started' } },
    });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started.');
    // Recording is asked for once and the switch is left hidden.
    await expect.poll(() => callsOf(page, 'usage_recording')).toEqual([null]);
    await expect(page.locator('#usagePauseTracking')).toHaveAttribute('hidden', '');
    expect(await callsOf(page, 'usage_set_recording')).toEqual([]);
  });

  test('with no folder found, every folder line names the path it looked at', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { err: FOLDERS_MISSING } });
    await openUsageTab(page);
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: none at /Users/me/.claude; nothing read from Claude Code');
    await expect(page.locator('#usageCodexFolderLine')).toHaveText('Codex folder: none at /Users/me/.codex; nothing read from Codex');
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText('Antigravity folder: none at /Users/me/.gemini/antigravity-cli; nothing read from Antigravity');
    await expect(fileLine(page)).toHaveText('Usage file: not run this session.');
  });

  test('the Claude Code folder line says when no Claude Code folder was found', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [
      { ok: { ...STATUS, folder: '/Users/me/.claude', claudeFound: false } },
      { ok: { ...STATUS, folder: '/Volumes/work/claude', claudeFound: true } },
    ] });
    await openUsageTab(page);
    const claudeLine = page.locator('#usageFolderLine');
    await expect(claudeLine).toHaveText('Claude Code folder: none at /Users/me/.claude; nothing read from Claude Code');
    await regenerate(page).click();
    await expect(claudeLine).toHaveText('Claude Code folder: /Volumes/work/claude');
  });

  test('the Codex folder line says when no Codex folder was found', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [
      { ok: { ...STATUS, codexFolder: '/Users/me/.codex', codexFound: false } },
      { ok: { ...STATUS, codexFolder: '/Volumes/work/codex', codexFound: true } },
    ] });
    await openUsageTab(page);
    const codexLine = page.locator('#usageCodexFolderLine');
    await expect(codexLine).toHaveText('Codex folder: none at /Users/me/.codex; nothing read from Codex');
    await regenerate(page).click();
    await expect(codexLine).toHaveText('Codex folder: /Volumes/work/codex');
  });

  test('a typed Codex folder is sent as codexDir and remembered across reload', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } });
    await openUsageTab(page);
    await expect(page.locator('#usageCodexFolderLine')).toHaveText('Codex folder: /Users/me/.codex');
    const codexField = page.getByLabel('Codex folder');
    await expect(codexField).toHaveAttribute('placeholder', '~/.codex');
    await codexField.fill('  /Volumes/work/codex  ');
    await regenerate(page).click();
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' },
      { claudeDir: null, codexDir: '/Volumes/work/codex', displayName: null, trigger: 'press' },
    ]);
    await page.reload({ waitUntil: 'load' });
    await showUsageTab(page);
    await openPricing(page, '#usageSettings');
    await expect(page.getByLabel('Codex folder')).toHaveValue('  /Volumes/work/codex  ');
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: '/Volumes/work/codex', displayName: null, trigger: 'launch' },
    ]);
  });

  // new behaviour: a first read that fails leaves the settings on the page, so the reader can point at another folder.
  // Mutation: a failed first read leaves the folder settings collapsed.
  test('a first read that finds no folder keeps the folder fields in reach, and the repair keeps focus', async ({ page }) => {
    await installUsageStub(page, {
      usage_regenerate: [{ err: { kind: 'not-started' } }, { err: FOLDERS_MISSING }, { ok: STATUS }],
      usage_extent: [{ err: { kind: 'no-usage-file' } }, { store: BASIC }],
    });
    await openUsageTab(page);
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' },
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'open' },
    ]);
    await expect(status(page)).toContainText('No Claude Code folder at /Users/me/.claude');
    await expect(page.getByLabel('Claude Code folder')).toBeVisible();
    const codexField = page.getByLabel('Codex folder');
    await expect(codexField).toBeVisible();
    await codexField.fill('/Volumes/work/codex');
    await regenerate(page).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#usageView #usageViewControls')).toBeVisible();
    await expect(regenerate(page)).toBeFocused();
    expect(await callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'launch' },
      { claudeDir: null, codexDir: null, displayName: null, trigger: 'open' },
      { claudeDir: null, codexDir: '/Volumes/work/codex', displayName: null, trigger: 'press' },
    ]);
    await page.reload({ waitUntil: 'load' });
    await showUsageTab(page);
    await openPricing(page, '#usageSettings');
    await expect(page.getByLabel('Codex folder')).toHaveValue('/Volumes/work/codex');
  });

  test('localStorage gains exactly the three setting strings, and nothing a command returned', async ({ page }) => {
    const answered = { ...STATUS, folder: '/Users/SENTINEL-FOLDER/.claude' };
    await installUsageStub(page, {
      usage_regenerate: { ok: answered },
      usage_export: { ok: '/Users/SENTINEL-PATH/flowgauge-usage.jsonl' },
      usage_extent: { store: BASIC },
    });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await showUsageTab(page);
    await openPricing(page, '#usageSettings');
    await openPricing(page, '#usageExportJsonl');
    await expect(page.locator('#usageFolderLine')).toContainText('SENTINEL-FOLDER');
    const dump = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)])));
    const before = await dump();
    await page.getByLabel('Claude Code folder').fill('/Volumes/work/claude');
    await page.getByLabel('Codex folder').fill('/Volumes/work/codex');
    await page.getByLabel('Your name in the usage file (optional)').fill('Ada');
    await regenerate(page).click();
    await expect.poll(() => callsOf(page, 'usage_extent')).toHaveLength(2);
    await page.locator('#usageExportJsonl').click();
    await expect(page.locator('#usageDataStatus')).toContainText('SENTINEL-PATH');
    const after = await dump();
    const added = Object.fromEntries(Object.entries(after).filter(([k]) => !(k in before)));
    expect(added).toEqual({ 'flowgauge.usageClaudeDir': '/Volumes/work/claude', 'flowgauge.usageCodexDir': '/Volumes/work/codex', 'flowgauge.usageDisplayName': 'Ada' });
    expect(JSON.stringify(after)).not.toContain('SENTINEL');
    expect(JSON.stringify(await page.evaluate(() => Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k))))).not.toContain('SENTINEL');
  });

  // Every command answer reaches the DOM through textContent: markup in a folder, an error kind or an export
  // path renders as the literal text. Mutation: switch the folder lines to innerHTML and this goes red.
  test('a command answer carrying markup renders as literal text, never as elements', async ({ page }) => {
    const folder = '/Users/<img src=x onerror="document.title=\'pwned\'">/.claude';
    const missing = '/Users/me/<b id="inj">x</b>';
    const codex = '/Users/me/.codex';
    const antigravity = '/Users/me/<u id="inj3">z</u>/.gemini/antigravity-cli';
    const saved = '/Users/me/<i id="inj2">y</i>.jsonl';
    await installUsageStub(page, {
      usage_regenerate: [{ ok: { ...STATUS, folder }, hold: true }, { err: { kind: 'usage-folders-missing', claude: missing, codex, antigravity } }],
      usage_export: { ok: saved },
      usage_extent: { store: BASIC },
    });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await showUsageTab(page);
    await openPricing(page, '#usageSettings');
    await openPricing(page, '#usageExportJsonl');
    const title = await page.title();
    await release(page);
    await expect(page.locator('#usageFolderLine')).toHaveText(`Claude Code folder: ${folder}`);
    await page.locator('#usageExportJsonl').click();
    await expect(page.locator('#usageDataStatus')).toHaveText(`Saved a copy of the usage file to ${saved}.`);
    await expect(page.locator('#inj2')).toHaveCount(0);
    await regenerate(page).click();
    await expect(page.locator('#usageFolderLine')).toHaveText(`Claude Code folder: none at ${missing}; nothing read from Claude Code`);
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText(`Antigravity folder: none at ${antigravity}; nothing read from Antigravity`);
    await expect(status(page)).toHaveText(`No Claude Code folder at ${missing}, no Codex folder at ${codex} and no Antigravity folder at ${antigravity}. Type the folder that holds your Claude Code projects or your Codex sessions above, or use Claude Code, Codex or Antigravity once so its folder exists, then Regenerate.`);
    await expect(page.locator('#usageView img, #inj, #inj3')).toHaveCount(0);
    expect(await page.title()).toBe(title);
  });

  test('a null invoke answer shows the unavailable state, on launch and on Regenerate, without a page error', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await stubDesktopRuntime(page);
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file unavailable in this build.');
    await regenerate(page).click();
    await expect(fileLine(page)).toHaveText('Usage file unavailable in this build.');
    expect(pageErrors, `uncaught page error(s):\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
