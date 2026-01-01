import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML, installUsageStub, usageCallsOf, showUsageTab, leaveUsageTab, pickUsageSubview, type UsageAnswer, type UsageScript } from './_helpers';

// THE DELETE USAGE DATA CONTROL, desktop only: Data & privacy at the foot of Activity & Details in the Usage view
// (src/script/01c-usage-file.js and 01f-usage-view.js) asks first, then calls usage_delete once, keeps one request
// across leaving the Usage tab and returning to it, shows the backup's state and names a failed file without ever
// reporting it deleted. Pinned against the plan's copy word for word, never the page's own output. The command's
// answers are scripted per test.

const BASIC = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'basic.jsonl'), 'utf8');
const TODAY = new Date('2026-09-14T12:00:00-07:00');
const BACKUP = '/home/test/.local/share/app.flowgauge.desktop/usage.jsonl';
const STEP_PARAGRAPHS = [
  'Deletes usage.sqlite3, usage.sqlite3-wal and usage.sqlite3-shm, the usage file, and usage-telemetry.jsonl, the telemetry spool, from the app data folder.',
  'Keeps usage.jsonl, your backup from before the upgrade, because it can hold history whose logs are gone; Flowgauge shows where it is once the delete is done. Every other file, and any export you saved, is left alone.',
  'Recording stops and the listener closes. Nothing is read again until you press Regenerate usage file, which reads the logs still on disk.',
];
const FLOOR = 'Flowgauge couldn’t confirm the usage data was deleted. Some of it may still be on this computer. Try again.';
const MIDDLE = 'Close any program using the app data folder, then try again. The telemetry listener is closed now. A successful Regenerate, setting Recording to On, or restarting Flowgauge with Recording On opens it again.';
const NO_USAGE_FILE = 'There is no usage file yet. Nothing is read until you press Regenerate.';
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

const view = (page: Page) => page.locator('#usageView');
const opener = (page: Page) => view(page).getByRole('button', { name: 'Delete usage data', exact: true });
const step = (page: Page) => page.locator('#usageDeleteStep');
const confirm = (page: Page) => page.locator('#usageDeleteConfirm');
const cancel = (page: Page) => page.locator('#usageDeleteCancel');
const deleteStatus = (page: Page) => page.locator('#usageDeleteStatus');
const reads = async (page: Page) => (await usageCallsOf(page, 'usage_extent')).length;
const release = (page: Page) => page.evaluate(() => (window as unknown as { __usageRelease: () => void }).__usageRelease());

async function load(page: Page, script: UsageScript) {
  await installUsageStub(page, { usage_extent: { store: BASIC }, ...script });
  await page.clock.setFixedTime(TODAY);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
}

async function openView(page: Page) {
  await showUsageTab(page);
  await pickUsageSubview(page, 'Activity & Details');
}

async function deleteAndConfirm(page: Page) {
  await opener(page).click();
  await confirm(page).click();
}

test.describe('Delete usage data (desktop)', () => {
  // Mutation: Confirm runs on the opener click, so usage_delete is called without the step, and the call list is no longer empty.
  // Mutation: Cancel or Escape leaves the step open or lands focus elsewhere.
  test('Delete usage data asks first, names what goes and what stays, and Cancel, Escape or leaving the Usage tab deletes nothing', async ({ page }) => {
    await load(page, {});
    await openView(page);
    await expect(page.locator('#usageDeleteLine')).toHaveText('Delete usage data removes the usage file and the telemetry spool from this computer. Your usage.jsonl backup stays.');
    await expect(step(page)).toBeHidden();
    await opener(page).click();
    await expect(step(page)).toBeVisible();
    await expect(page.locator('#usageDeleteStepTitle')).toHaveText('Delete your saved usage from this computer?');
    await expect(step(page).locator('.usage-view-sub')).toHaveText(STEP_PARAGRAPHS);
    await expect(cancel(page)).toBeFocused();
    const results = await new AxeBuilder({ page }).include('#usageDelete').withTags(AXE_TAGS).analyze();
    expect(results.violations).toEqual([]);
    await cancel(page).click();
    await expect(step(page)).toBeHidden();
    await expect(opener(page)).toBeFocused();
    await opener(page).click();
    await expect(step(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(step(page)).toBeHidden();
    await expect(opener(page)).toBeFocused();
    await opener(page).click();
    await expect(step(page)).toBeVisible();
    await leaveUsageTab(page);
    await openView(page);
    await expect(step(page)).toBeHidden();
    await expect(opener(page)).toBeVisible();
    expect(await usageCallsOf(page, 'usage_delete')).toEqual([]);
  });

  // Mutation: omit the backup sentence from the success text.
  // Mutation: drop the focus guard, so focus moves to the opener although it was outside #usageDelete.
  // Mutation: drop the in-flight check on reopen, so the step shows idle and a second request can start.
  test('confirming Delete usage data deletes through usage_delete once, survives leaving the Usage tab, shows the kept backup’s path and leaves the view empty', async ({ page }) => {
    const removed = ['usage.sqlite3', 'usage.sqlite3-wal', 'usage.sqlite3-shm', 'usage-telemetry.jsonl'];
    const status = { listening: true, port: 14318, received: 4, rejected: 0, dropped: 0, lastReceived: Date.UTC(2026, 8, 14, 18, 0, 0), recovered: 1 };
    await load(page, {
      // The reopen refreshes the line too, so the third answer is the one the settled delete reads.
      usage_telemetry_status: [{ ok: { ...status, unmatched: 2, reason: null } }, { ok: { ...status, unmatched: 2, reason: null } }, { ok: { ...status, listening: false, unmatched: 0, reason: 'usage-file-off' } }],
      usage_delete: { ok: { removed, backup: { state: 'kept', path: BACKUP } }, hold: true },
      usage_extent: [{ store: BASIC }, { store: BASIC }, { err: { kind: 'no-usage-file' } }],
    });
    await openView(page);
    await expect(view(page).locator('#usageViewFigures .kpi')).toHaveCount(4);
    await expect(page.locator('#usageTelemetryUnmatched')).toBeVisible();
    await deleteAndConfirm(page);
    await expect(confirm(page)).toHaveAttribute('aria-disabled', 'true');
    await expect(deleteStatus(page)).toHaveText('Deleting the usage data…');
    await leaveUsageTab(page);
    await openView(page);
    await expect(step(page)).toBeVisible();
    await expect(confirm(page)).toHaveAttribute('aria-disabled', 'true');
    await expect(cancel(page)).toHaveAttribute('aria-disabled', 'true');
    await expect(deleteStatus(page)).toHaveText('Deleting the usage data…');
    await confirm(page).click({ force: true });
    expect(await usageCallsOf(page, 'usage_delete')).toEqual([null]);
    await release(page);
    await expect(deleteStatus(page)).toHaveText(`Deleted ${removed.join(', ')}. Kept your backup at ${BACKUP}.`);
    await expect(deleteStatus(page)).not.toHaveClass(/live-connect-error/);
    await expect(step(page)).toBeHidden();
    await expect(opener(page)).toBeVisible();
    await expect(opener(page)).not.toBeFocused();
    await expect(page.locator('#usageViewStatus')).toHaveText(NO_USAGE_FILE);
    await expect(view(page).locator('#usageViewFigures .kpi')).toHaveCount(0);
    await expect(page.locator('#usageTelemetryUnmatched')).toBeHidden();
    expect(await usageCallsOf(page, 'usage_delete')).toEqual([null]);
  });

  // Mutations, one per safeguard: (1) accept a removed name outside the four, (2) accept a failed file outside the four,
  // (3) accept a failed file also listed as removed, (4) accept a backup state outside kept, missing and unconfirmed;
  // and refresh the figures after the migration refusal.
  test('a delete that fails, is refused, answers malformed or cannot confirm the backup names what is still on this computer and never reports it deleted', async ({ page }) => {
    const refusal = { kind: 'usage-migration-pending' };
    const answers: { answer: UsageAnswer; text: string; error: boolean }[] = [
      { answer: { err: { kind: 'usage-delete-failed', file: 'usage.sqlite3-wal', error: 'PermissionDenied', removed: ['usage.sqlite3'] } },
        text: `Couldn’t delete usage.sqlite3-wal (PermissionDenied), so it is still on this computer. Deleted before it: usage.sqlite3. ${MIDDLE}`, error: true },
      { answer: { err: { kind: 'usage-delete-failed', file: '<img src=x onerror=alert(1)>', error: 'PermissionDenied', removed: [] } }, text: FLOOR, error: true },
      { answer: { err: { kind: 'usage-delete-failed', file: 'usage.sqlite3', error: 'PermissionDenied', removed: ['usage.sqlite3'] } }, text: FLOOR, error: true },
      { answer: { ok: { removed: ['../usage.jsonl'], backup: { state: 'missing' } } }, text: FLOOR, error: true },
      { answer: { ok: { removed: ['usage.sqlite3'], backup: { state: 'kept' } } }, text: FLOOR, error: true },
      { answer: { ok: { removed: [], backup: { state: 'mystery' } } }, text: FLOOR, error: true },
      { answer: { ok: { removed: ['usage.sqlite3'], backup: { state: 'unconfirmed', path: '/data/<b>x</b>/usage.jsonl' } } },
        text: 'Deleted usage.sqlite3. Left /data/<b>x</b>/usage.jsonl alone, but it is not a plain file or could not be checked, so Flowgauge cannot confirm it holds your backup.', error: false },
      { answer: { ok: { removed: ['usage.sqlite3', 'usage.sqlite3'], backup: { state: 'missing' } } }, text: FLOOR, error: true },
      { answer: { ok: { removed: ['usage.sqlite3'], backup: { state: 'kept', path: '' } } }, text: FLOOR, error: true },
      { answer: { err: { kind: 'usage-delete-failed', file: 'usage.sqlite3-shm', error: 'PermissionDenied', removed: ['usage.sqlite3', 'usage.sqlite3'] } }, text: FLOOR, error: true },
      { answer: { err: refusal },
        text: 'Nothing was deleted: Flowgauge has no record that usage.jsonl was moved into the usage file, so deleting now would let a later read bring it back. If a usage-migrated.json.tmp is in the app data folder, move it out and open this view again; otherwise move usage.jsonl out of the app data folder. Then delete again.', error: true },
    ];
    await load(page, { usage_delete: answers.map(({ answer }) => answer) });
    await openView(page);
    await expect(view(page).locator('#usageViewFigures .kpi')).toHaveCount(4);
    for (const [i, { text, error }] of answers.entries()) {
      const last = i === answers.length - 1;
      if (last) {
        // Let the refresh after the previous answer finish, so the count below is the one before the refusal.
        let seen = -1;
        await expect.poll(async () => { const now = await reads(page); const same = now === seen; seen = now; return same; }, { intervals: [150, 150, 150] }).toBe(true);
      }
      const before = await reads(page);
      await deleteAndConfirm(page);
      await expect(deleteStatus(page)).toHaveText(text);
      if (error) await expect(deleteStatus(page)).toHaveClass(/live-connect-error/);
      else await expect(deleteStatus(page)).not.toHaveClass(/live-connect-error/);
      await expect(step(page)).toBeHidden();
      await expect(page.locator('#usageDelete img')).toHaveCount(0);
      if (text.includes('<b>')) await expect(page.locator('#usageDelete b')).toHaveCount(0);
      if (i === 0) await expect(page.locator('#usageFileLine')).toHaveText('Usage file: partly deleted. Delete usage data again to remove the rest.');
      if (last) expect(await reads(page)).toBe(before);
    }
    expect((await usageCallsOf(page, 'usage_delete')).length).toBe(answers.length);
  });
});
