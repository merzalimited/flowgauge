import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML, expectDrawnIcon, filledButtonIds, installUsageStub, stubDesktopRuntime, usageCallsOf as callsOf } from './_helpers';

// THE USAGE TAB: the third source of the storefront's Connect a source card, desktop only
// (src/script/01c-usage-file.js). Rust keeps a content-free usage file built from the user's own Claude
// Code transcripts (src-tauri/src/usage/store.rs); the page only drives the three commands and shows what they
// answer. Pinned here against the plan's command signatures and copy, not the page's own output:
//   - app launch runs usage_regenerate (src-tauri/src/usage/commands.rs) once with the stored folder override
//     and display name, asking Rust
//     to read nothing until the person has pressed Regenerate once (onlyIfStarted), and a `not-started`
//     answer is a quiet idle state, not an error;
//   - Regenerate and the Export icon invoke their commands and render what comes back;
//   - every error kind the files under src-tauri/src/usage/ return renders its remedy;
//   - localStorage gains exactly the three plain setting strings, never anything a command returned;
//   - a null invoke answer (a build without the commands) is an explicit unavailable state, never a
//     page error. Mutation: throw on a null answer and that test goes red.
// The web build's absence of the whole surface is pinned in desktop-seam.spec.ts.
// The Tauri-v2 runtime is stubbed before the page parses by the shared installUsageStub (_helpers.ts).

async function openUsageTab(page: Page) {
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.getByRole('tab', { name: 'Usage' }).click();
  await expect(page.locator('#connectSourceCard #usageFilePanel')).toBeVisible();
}

// 2026-09-23T05:05:00Z is 14:05 in Tokyo: the run time shows in the machine's local time, not UTC.
const LAST_RUN_MS = Date.UTC(2026, 8, 23, 5, 5, 0);
const STATUS = { folder: '/Users/me/.claude', claudeFound: true, codexFolder: '/Users/me/.codex', codexFound: true, antigravityFolder: '/Users/me/.gemini/antigravity-cli', antigravityFound: true, antigravityWorkspaces: 'read', rows: 1234, skipped: 3, unkeyed: 2, unattributed: 12, lastRun: LAST_RUN_MS };
const STATUS_LINE = /^Usage file: 1234 turns, 12 without a repository; 3 unreadable lines skipped, 2 not matched to a turn\. Last run Sep 23, 2026, 2:05\sPM\.$/;

const fileLine = (page: Page) => page.locator('#usageFileLine');
const status = (page: Page) => page.locator('#usageFileStatus');
const FOLDERS_MISSING = { kind: 'usage-folders-missing', claude: '/Users/me/.claude', codex: '/Users/me/.codex', antigravity: '/Users/me/.gemini/antigravity-cli' };

const LEAD = 'Folders are found automatically. Enter a folder below to use a different one.';

test.use({ locale: 'en-US', timezoneId: 'Asia/Tokyo' });

test.describe('Usage tab on the Connect a source card (desktop)', () => {
  test('the Usage tab shows the folder line, the two settings, Regenerate, and a small Export icon on the file line', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } });
    await openUsageTab(page);
    await expect(page.locator('#connectSourceTabUsage')).toContainText('Your Claude Code, Codex and Antigravity token usage, read from this machine');
    const panel = page.locator('#usageFilePanel');
    await expect(panel.getByRole('heading', { name: 'Your Claude Code, Codex and Antigravity usage' })).toBeVisible();
    await expect(panel.getByText('Flowgauge reads local Claude Code transcripts, Codex session logs and Antigravity conversation logs. The file keeps tokens, model, time, folder path, branch, repository and recorded start type. Conversation text stays out.', { exact: true })).toBeVisible();
    await expect(panel.getByText('The file keeps the Codex work item or Unattributed.', { exact: true })).toBeVisible();
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: /Users/me/.claude');
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText('Antigravity folder: /Users/me/.gemini/antigravity-cli');
    await expect(panel.getByLabel('Claude Code folder')).toBeVisible();
    await expect(panel.getByLabel('Your name in the usage file (optional)')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Regenerate usage file' })).toBeVisible();
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    // Design rule: Export is a utility icon beside the file line it acts on, never a full-size
    // labelled button.
    const exportBtn = fileLine(page).locator('xpath=..').getByRole('button', { name: 'Export usage file' });
    await expect(exportBtn).toBeVisible();
    await expect(exportBtn).toHaveAttribute('title', 'Export usage file');
    await expectDrawnIcon(exportBtn, 'download', { label: 'Export usage file' });
    expect((await exportBtn.boundingBox())!.width).toBeLessThanOrEqual(32);
    await expect(panel.getByText('Export includes Codex weekly allowance percentages, observation times and any reported reset times.', { exact: true })).toBeVisible();
  });

  test('the Usage tab says folders are found automatically and the fields only override them, with the folders read shown below Regenerate', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS }] });
    await openUsageTab(page);
    const panel = page.locator('#usageFilePanel');
    const lead = panel.getByText(LEAD, { exact: true });
    await expect(lead).toBeVisible();
    const [leadBox, fieldBox] = await Promise.all([lead.boundingBox(), panel.getByLabel('Claude Code folder').boundingBox()]);
    expect(leadBox!.y + leadBox!.height, 'the lead sits above the folder field').toBeLessThanOrEqual(fieldBox!.y);
    await expect(page.locator('#usageFolderLine')).toBeHidden();
    await expect(page.locator('#usageCodexFolderLine')).toBeHidden();
    await expect(panel).not.toContainText('found automatically when the file is regenerated');
    await expect.poll(() => filledButtonIds(page, '#usageFilePanel')).toEqual(['usageRegenerateBtn']);
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: /Users/me/.claude');
    const [lineBox, buttonBox] = await Promise.all([page.locator('#usageFolderLine').boundingBox(), page.locator('#usageRegenerateBtn').boundingBox()]);
    expect(lineBox!.y, 'the folders read show below Regenerate').toBeGreaterThanOrEqual(buttonBox!.y + buttonBox!.height);
  });

  test('launch runs usage_regenerate once, only if started, with the stored folder override and display name', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } },
      { 'flowgauge.usageClaudeDir': '/Volumes/work/claude', 'flowgauge.usageDisplayName': 'Ada' });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    expect(await callsOf(page, 'usage_regenerate')).toEqual([{ claudeDir: '/Volumes/work/claude', codexDir: null, displayName: 'Ada', onlyIfStarted: true }]);
    await expect(page.getByLabel('Claude Code folder')).toHaveValue('/Volumes/work/claude');
    await expect(page.getByLabel('Your name in the usage file (optional)')).toHaveValue('Ada');
  });

  test('launch with nothing stored sends no override and no name', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    expect(await callsOf(page, 'usage_regenerate')).toEqual([{ claudeDir: null, codexDir: null, displayName: null, onlyIfStarted: true }]);
  });

  test('Regenerate sends the typed settings, not only-if-started, and renders the status it returns', async ({ page }) => {
    const later = { ...STATUS, folder: '/Volumes/work/claude', rows: 1300, skipped: 0, unkeyed: 0, unattributed: 0, allowanceSkipped: 4, lastRun: LAST_RUN_MS + 60_000, antigravityWorkspaces: 'unreadable' };
    await installUsageStub(page, { usage_regenerate: [{ ok: STATUS }, { ok: later }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await page.getByLabel('Claude Code folder').fill('/Volumes/work/claude');
    await page.getByLabel('Your name in the usage file (optional)').fill('  Ada  ');
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(fileLine(page)).toHaveText(/^Usage file: 1300 turns, 0 without a repository; 0 unreadable lines skipped, 0 not matched to a turn\. Last run Sep 23, 2026, 2:06\sPM\.$/);
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText('Antigravity folder: /Users/me/.gemini/antigravity-cli; conversation list could not be read, so Antigravity Turns without a saved folder show as Unattributed');
    await expect(page.locator('#usageFolderLine')).toHaveText('Claude Code folder: /Volumes/work/claude');
    expect(await callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, onlyIfStarted: true },
      { claudeDir: '/Volumes/work/claude', codexDir: null, displayName: 'Ada', onlyIfStarted: false },
    ]);
    await expect(status(page)).toHaveText('4 weekly allowance readings skipped because their values could not be read.');
    await expect(status(page)).toBeVisible();
  });

  test('the Export icon runs usage_export and names where the file was saved, or that the save was cancelled', async ({ page }) => {
    await installUsageStub(page, {
      usage_regenerate: { ok: STATUS },
      usage_export: [{ ok: '/Users/me/Desktop/flowgauge-usage.jsonl' }, { err: { kind: 'cancelled' } }],
    });
    await openUsageTab(page);
    const exportBtn = page.getByRole('button', { name: 'Export usage file' });
    await exportBtn.click();
    await expect(status(page)).toHaveText('Saved a copy of the usage file to /Users/me/Desktop/flowgauge-usage.jsonl.');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await exportBtn.click();
    await expect(status(page)).toHaveText('Export cancelled.');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    expect(await callsOf(page, 'usage_export')).toEqual([null, null]);
  });

  test('before the first Regenerate, launch answers not-started and the panel invites Regenerate without an error', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started. Nothing is read until you press Regenerate.');
    await expect(status(page)).toHaveText('');
    await expect(status(page)).not.toHaveClass(/live-connect-error/);
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    expect(await callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, onlyIfStarted: true },
      { claudeDir: null, codexDir: null, displayName: null, onlyIfStarted: false },
    ]);
  });

  // Launch may read nothing (not-started), so while its answer is pending the panel must not claim a read.
  test('while the launch run is pending the panel shows no progress text, then the idle line once it answers', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { err: { kind: 'not-started' }, hold: true } });
    await openUsageTab(page);
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toHaveLength(1);
    await expect(page.locator('#usageFilePanel')).not.toContainText('Regenerating');
    await expect(fileLine(page)).toHaveText('Usage file: not run this session.');
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await expect(fileLine(page)).toHaveText('Usage file: not started. Nothing is read until you press Regenerate.');
    await expect(page.locator('#usageFilePanel')).not.toContainText('Regenerating');
  });

  test('a Regenerate run shows its progress text while pending', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS, hold: true }] });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started. Nothing is read until you press Regenerate.');
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(status(page)).toHaveText('Regenerating the usage file…');
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(status(page)).toHaveText('');
  });

  // Rust's usage_export answers `busy` while a regenerate holds the lock, so the Export icon is disabled for
  // the whole run, whichever started it, and enabled again once the run settles.
  test('the Export icon is disabled while a Regenerate run is pending, and enabled once it settles', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: [{ err: { kind: 'not-started' } }, { ok: STATUS, hold: true }] });
    await openUsageTab(page);
    const exportBtn = page.getByRole('button', { name: 'Export usage file' });
    await expect(fileLine(page)).toHaveText('Usage file: not started. Nothing is read until you press Regenerate.');
    await expect(exportBtn).toBeEnabled();
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(status(page)).toHaveText('Regenerating the usage file…');
    await expect(exportBtn).toBeDisabled();
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(exportBtn).toBeEnabled();
  });

  test('the Export icon is disabled while the launch run is pending, and enabled once it settles', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS, hold: true } });
    await openUsageTab(page);
    const exportBtn = page.getByRole('button', { name: 'Export usage file' });
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([{ claudeDir: null, codexDir: null, displayName: null, onlyIfStarted: true }]);
    await expect(exportBtn).toBeDisabled();
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await expect(fileLine(page)).toHaveText(STATUS_LINE);
    await expect(exportBtn).toBeEnabled();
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
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(status(page)).toHaveText('Recording is paused. Set Recording to On to read new usage.');
    await expect(status(page)).toHaveClass(/live-connect-error/);
  });

  // The launch run answers recording-paused: the person paused Recording, so nothing is read and saved usage
  // stays viewable. The answer is idle, like not-started, and a View usage already waiting on it shows the figures.
  test('a launch refresh answered recording-paused shows no failure and leaves View usage to show saved usage', async ({ page }) => {
    const saved = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'basic.jsonl'), 'utf8');
    await installUsageStub(page, {
      usage_regenerate: { err: { kind: 'recording-paused' }, hold: true },
      usage_recording: { ok: { recording: 'paused' } },
      usage_extent: { store: saved, hold: true },
    });
    await openUsageTab(page);
    await page.getByRole('button', { name: 'View usage' }).click();
    await expect.poll(() => callsOf(page, 'usage_extent')).toHaveLength(1);
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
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

  test('Recording control shows the stored state and switches it by pointer and keyboard', async ({ page }) => {
    const ON_NOTE = 'Flowgauge reads new turns each time it starts and when you press Regenerate.';
    const PAUSED_NOTE = 'Paused: Flowgauge reads no logs and does not listen on port 14318. Your saved usage stays viewable and exportable.';
    await installUsageStub(page, {
      usage_regenerate: { ok: STATUS },
      usage_recording: { ok: { recording: 'on' } },
      usage_set_recording: [{ ok: { recording: 'paused' } }, { ok: { recording: 'on' } }],
    });
    await openUsageTab(page);
    const group = page.getByRole('group', { name: 'Recording' });
    await expect(group).toBeVisible();
    const on = group.getByRole('button', { name: 'On', exact: true });
    const paused = group.getByRole('button', { name: 'Paused', exact: true });
    const note = page.locator('#usageRecordingNote');
    await expect(on).toHaveAttribute('aria-pressed', 'true');
    await expect(on).toHaveClass(/\bactive\b/);
    await expect(paused).toHaveAttribute('aria-pressed', 'false');
    await expect(paused).not.toHaveClass(/\bactive\b/);
    await expect(note).toHaveText(ON_NOTE);
    // Keyboard: Tab from On reaches Paused, and Enter switches it.
    await on.focus();
    await page.keyboard.press('Tab');
    await expect(paused).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(paused).toHaveAttribute('aria-pressed', 'true');
    await expect(paused).toHaveClass(/\bactive\b/);
    await expect(on).toHaveAttribute('aria-pressed', 'false');
    await expect(on).not.toHaveClass(/\bactive\b/);
    await expect(note).toHaveText(PAUSED_NOTE);
    expect(await callsOf(page, 'usage_set_recording')).toEqual([{ on: false }]);
    // Pointer: clicking On switches it back.
    await on.click();
    await expect(on).toHaveAttribute('aria-pressed', 'true');
    await expect(on).toHaveClass(/\bactive\b/);
    await expect(paused).toHaveAttribute('aria-pressed', 'false');
    await expect(paused).not.toHaveClass(/\bactive\b/);
    await expect(note).toHaveText(ON_NOTE);
    expect(await callsOf(page, 'usage_set_recording')).toEqual([{ on: false }, { on: true }]);
  });

  test('Recording control stays hidden before the usage file is started', async ({ page }) => {
    await installUsageStub(page, {
      usage_regenerate: { err: { kind: 'not-started' } },
      usage_recording: { ok: { recording: 'not-started' } },
    });
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file: not started. Nothing is read until you press Regenerate.');
    // The control is queried once and left hidden: the element is present with the hidden attribute.
    await expect(page.locator('#usageRecording')).toHaveAttribute('hidden', '');
    await expect(page.getByRole('group', { name: 'Recording' })).toHaveCount(0);
    expect(await callsOf(page, 'usage_recording')).toEqual([null]);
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
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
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
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(codexLine).toHaveText('Codex folder: /Volumes/work/codex');
  });

  test('a typed Codex folder is sent as codexDir and remembered across reload', async ({ page }) => {
    await installUsageStub(page, { usage_regenerate: { ok: STATUS } });
    await openUsageTab(page);
    await expect(page.locator('#usageCodexFolderLine')).toHaveText('Codex folder: /Users/me/.codex');
    const codexField = page.getByLabel('Codex folder');
    await expect(codexField).toHaveAttribute('placeholder', '~/.codex');
    await codexField.fill('  /Volumes/work/codex  ');
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: null, displayName: null, onlyIfStarted: true },
      { claudeDir: null, codexDir: '/Volumes/work/codex', displayName: null, onlyIfStarted: false },
    ]);
    await page.reload({ waitUntil: 'load' });
    await page.getByRole('tab', { name: 'Usage' }).click();
    await expect(page.getByLabel('Codex folder')).toHaveValue('  /Volumes/work/codex  ');
    await expect.poll(() => callsOf(page, 'usage_regenerate')).toEqual([
      { claudeDir: null, codexDir: '/Volumes/work/codex', displayName: null, onlyIfStarted: true },
    ]);
  });

  const EXPORT_REMEDIES: [{ kind: string; [field: string]: unknown }, string][] = [
    [{ kind: 'no-usage-file' }, 'There is no usage file yet. Regenerate it first.'],
    [{ kind: 'io', error: 'NotFound' }, 'Flowgauge couldn’t read or write a file (NotFound). Check that the folders are readable and try again.'],
    [{ kind: 'busy' }, 'A usage run is already in progress. Wait for it to finish, then try again.'],
    [{ kind: 'export-target-reserved' }, 'That file belongs to Flowgauge. Choose another name or folder for the export.'],
  ];
  for (const [failure, remedy] of EXPORT_REMEDIES) {
    test(`usage_export failing with ${failure.kind} renders its remedy`, async ({ page }) => {
      await installUsageStub(page, { usage_regenerate: { ok: STATUS }, usage_export: { err: failure } });
      await openUsageTab(page);
      await page.getByRole('button', { name: 'Export usage file' }).click();
      await expect(status(page)).toHaveText(remedy);
      await expect(status(page)).toHaveClass(/live-connect-error/);
    });
  }

  test('localStorage gains exactly the three setting strings, and nothing a command returned', async ({ page }) => {
    const answered = { ...STATUS, folder: '/Users/SENTINEL-FOLDER/.claude' };
    await installUsageStub(page, {
      usage_regenerate: { ok: answered },
      usage_export: { ok: '/Users/SENTINEL-PATH/flowgauge-usage.jsonl' },
    });
    await openUsageTab(page);
    await expect(page.locator('#usageFolderLine')).toContainText('SENTINEL-FOLDER');
    const dump = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)])));
    const before = await dump();
    await page.getByLabel('Claude Code folder').fill('/Volumes/work/claude');
    await page.getByLabel('Codex folder').fill('/Volumes/work/codex');
    await page.getByLabel('Your name in the usage file (optional)').fill('Ada');
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await page.getByRole('button', { name: 'Export usage file' }).click();
    await expect(status(page)).toContainText('SENTINEL-PATH');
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
    });
    await openUsageTab(page);
    const title = await page.title();
    await page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());
    await expect(page.locator('#usageFolderLine')).toHaveText(`Claude Code folder: ${folder}`);
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(page.locator('#usageFolderLine')).toHaveText(`Claude Code folder: none at ${missing}; nothing read from Claude Code`);
    await expect(page.locator('#usageAntigravityFolderLine')).toHaveText(`Antigravity folder: none at ${antigravity}; nothing read from Antigravity`);
    await expect(status(page)).toHaveText(`No Claude Code folder at ${missing}, no Codex folder at ${codex} and no Antigravity folder at ${antigravity}. Type the folder that holds your Claude Code projects or your Codex sessions above, or use Claude Code, Codex or Antigravity once so its folder exists, then Regenerate.`);
    await page.getByRole('button', { name: 'Export usage file' }).click();
    await expect(status(page)).toHaveText(`Saved a copy of the usage file to ${saved}.`);
    await expect(page.locator('#usageFilePanel img, #inj, #inj2, #inj3')).toHaveCount(0);
    expect(await page.title()).toBe(title);
  });

  test('a null invoke answer shows the unavailable state, on launch and on Regenerate, without a page error', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await stubDesktopRuntime(page);
    await openUsageTab(page);
    await expect(fileLine(page)).toHaveText('Usage file unavailable in this build.');
    await page.getByRole('button', { name: 'Regenerate usage file' }).click();
    await expect(fileLine(page)).toHaveText('Usage file unavailable in this build.');
    await page.getByRole('button', { name: 'Export usage file' }).click();
    await expect(fileLine(page)).toHaveText('Usage file unavailable in this build.');
    expect(pageErrors, `uncaught page error(s):\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
