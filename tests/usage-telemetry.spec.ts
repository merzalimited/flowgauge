import { openPricing } from './_usage-view';
import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML, expectDrawnIcon, iconTurn, installUsageStub, usageCallsOf, showUsageTab, leaveUsageTab, pickUsageRange, expectUsageScope, type UsageScript } from './_helpers';

// EXACT OUTPUT COUNTS FROM CLAUDE CODE TELEMETRY, in the Usage view (src/script/01f-usage-view.js),
// desktop only: built once with the view, above its figures, a disclosure that starts folded holds Claude
// Code's telemetry settings to copy (Flowgauge never writes them), their notes and the disclosure that
// the reports carry more than token counts (account ids, session id, prompt/reply lengths, tool names
// and, from Claude's desktop app, the folders a session ran in) and that whatever holds port 14318
// whenever Flowgauge is not listening (closed, usage file not started, a delete waiting for
// Regenerate, or the port taken first) receives them instead; outside it, always shown, a line fed by
// usage_telemetry_status and the unmatched-reports line. Pinned against the plan's copy and the stubbed status values:
//   - the line refreshes once when the view opens, then every 10 s of page clock time only while the view
//     is open and the page is visible; returning to the Usage tab never adds a second poll. Mutation: drop the poll and the
//     poll test goes red;
//   - a null answer (a build without the command) leaves the line as it was;
//   - the section survives a figures repaint and shows beside the no-usage-file notice.
// Mutation: drop the identity disclosure sentence and the section test goes red.

const BASIC = fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'usage-view', 'basic.jsonl'), 'utf8');
// 2026-09-23T05:05:00Z is 14:05 in Tokyo: the last report's time shows in the machine's local time.
const LAST_MS = Date.UTC(2026, 8, 23, 5, 5, 0);
const SNIPPET = [
  '"env": {',
  '  "CLAUDE_CODE_ENABLE_TELEMETRY": "1",',
  '  "OTEL_LOGS_EXPORTER": "otlp",',
  '  "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",',
  '  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:14318/v1/logs"',
  '}',
].join('\n');
const LISTENING = { listening: true, port: 14318, received: 42, rejected: 0, dropped: 0, lastReceived: LAST_MS, recovered: 7, unmatched: 0, reason: null };
const LISTENING_LINE = /^Listening for Claude Code on 127\.0\.0\.1:14318: 42 reports received, last at Sep 23, 2026, 2:05\sPM; 7 Turns recovered\.$/;
const REJECTED = (n: number) => `Reports skipped as unreadable: ${n}. Each lacked a usable request id or output count, so none of them can recover a Turn; if this keeps rising, update Claude Code.`;
const DROPPED = (n: number) => `Reports lost because Flowgauge was busy or could not add them to its telemetry file: ${n}. Any Turn they would have recovered stays unrecorded; press Regenerate to make room for later reports, and if this keeps rising, check the disk has free space.`;
const UNMATCHED = '3 reports had no matching Turn: Claude Code also reports requests that never appear in a transcript, such as the one that names a session. They are kept in case their Turn appears later; beyond the newest 5,000 they are discarded.';

test.use({ locale: 'en-US', timezoneId: 'Asia/Tokyo' });

const view = (page: Page) => page.locator('#usageView');
const section = (page: Page) => view(page).locator('#usageTelemetry');
const telemetryLine = (page: Page) => page.locator('#usageTelemetryLine');
const unmatchedLine = (page: Page) => page.locator('#usageTelemetryUnmatched');
const lostLine = (page: Page) => page.locator('#usageTelemetryLost');
const statusCalls = async (page: Page) => (await usageCallsOf(page, 'usage_telemetry_status')).length;

async function openView(page: Page, script: UsageScript) {
  await page.clock.install({ time: LAST_MS });
  await installUsageStub(page, { usage_extent: { store: BASIC }, ...script });
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await showUsageTab(page);
  await openPricing(page);
}

test.describe('Usage view: exact output counts from Claude Code telemetry (desktop)', () => {
  test('the folded section holds the settings to copy, its notes and the identity disclosure, and Copy puts the settings on the clipboard', async ({ page }) => {
    // The real clipboard is permission-gated in headless Chromium, so writeText is a capturing stub.
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__clipboard = [];
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t: string) => { (w.__clipboard as string[]).push(t); return Promise.resolve(); } } });
    });
    await openView(page, { usage_telemetry_status: { ok: LISTENING } });
    const setup = section(page).locator('details');
    await expect(setup).not.toHaveAttribute('open');
    await expect(page.locator('#usageTelemetrySnippet')).toBeHidden();
    await expect(telemetryLine(page)).toBeVisible();
    const summary = setup.locator('summary', { hasText: 'Exact output counts from Claude Code telemetry' });
    await expectDrawnIcon(summary, 'chevron-right', { text: 'Exact output counts from Claude Code telemetry' });
    expect(await iconTurn(summary)).toBe(0);
    await summary.click();
    await expect(setup).toHaveAttribute('open');
    await expect.poll(() => iconTurn(summary)).toBe(90);
    await expect(page.locator('#usageTelemetrySnippet')).toHaveText(SNIPPET, { useInnerText: true });
    await expect(section(page)).toContainText('Add these four lines to the "env" section of your Claude Code settings (~/.claude/settings.json) and keep whatever is already in it; if there is no "env" section yet, add the whole block:');
    const notes = page.locator('#usageTelemetryNotes');
    await expect(notes).toContainText('Needs Claude Code 2.1.212 or newer; restart Claude Code after saving. If Claude Code already sends telemetry somewhere else, this replaces that destination. Leave OTEL_EXPORTER_OTLP_COMPRESSION unset.');
    await expect(notes).toContainText('Claude Code’s telemetry reports carry more than token counts: your email, account ids and session id, prompt and reply lengths, which tools ran and, from Claude’s desktop app, the folders a session ran in, but not your prompt text unless you turn that on in Claude Code. Flowgauge discards all of it. Whenever Flowgauge is not listening (it is closed, its usage file is not started, Delete usage data is waiting for you to press Regenerate, Recording is paused, or another program took port 14318 first), whatever program holds port 14318 receives those reports instead.');
    await section(page).getByRole('button', { name: 'Copy the telemetry settings' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __clipboard: string[] }).__clipboard)).toEqual([SNIPPET]);
    await expect(page.locator('#usageTelemetryCopyFeedback')).toHaveText('Copied');
  });

  test('listening: the line names the reports received, the last one’s time and the Turns recovered, and no unmatched line at 0', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: LISTENING } });
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    await expect(unmatchedLine(page)).toBeHidden();
  });

  test('listening with no report yet says so, without a last time', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, received: 0, lastReceived: null, recovered: 0 } } });
    await expect(telemetryLine(page)).toHaveText('Listening for Claude Code on 127.0.0.1:14318: no reports received yet; 0 Turns recovered.');
  });

  test('unmatched reports get their own line when there are any', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, unmatched: 3 } } });
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    await expect(unmatchedLine(page)).toBeVisible();
    await expect(unmatchedLine(page)).toHaveText(UNMATCHED);
  });

  test('no skipped or lost reports: the skipped-or-lost line stays hidden', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: LISTENING } });
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    await expect(lostLine(page)).toBeHidden();
  });

  test('reports skipped as unreadable get a line saying none of them can recover a Turn and to update Claude Code', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, rejected: 2 } } });
    await expect(lostLine(page)).toBeVisible();
    await expect(lostLine(page)).toHaveText(REJECTED(2));
  });

  test('reports lost while writing get a line saying any recoverable Turn stays unrecorded, to press Regenerate to make room for later reports, and to check disk space', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, dropped: 1 } } });
    await expect(lostLine(page)).toBeVisible();
    await expect(lostLine(page)).toHaveText(DROPPED(1));
  });

  test('skipped and lost reports both show, skipped first, even while not listening', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, listening: false, received: 0, lastReceived: null, recovered: 0, rejected: 3, dropped: 4, reason: 'usage-file-off' } } });
    await expect(telemetryLine(page)).toHaveText('Not listening: the usage file is off; press Regenerate.');
    await expect(lostLine(page)).toBeVisible();
    await expect(lostLine(page)).toHaveText(`${REJECTED(3)} ${DROPPED(4)}`);
  });

  test('a count of one reads in the singular: 1 report received, 1 Turn recovered, 1 report had no matching Turn', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, received: 1, recovered: 1, unmatched: 1 } } });
    await expect(telemetryLine(page)).toHaveText(/^Listening for Claude Code on 127\.0\.0\.1:14318: 1 report received, last at Sep 23, 2026, 2:05\sPM; 1 Turn recovered\.$/);
    await expect(unmatchedLine(page)).toHaveText(UNMATCHED.replace('3 reports had', '1 report had'));
  });

  const NOT_LISTENING: [string, string][] = [
    ['usage-file-off', 'Not listening: the usage file is off; press Regenerate.'],
    ['port-in-use', 'Not listening: another program holds port 14318; close it, then press Regenerate.'],
  ];
  for (const [reason, line] of NOT_LISTENING) {
    test(`not listening because ${reason} says why and what to do`, async ({ page }) => {
      await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, listening: false, received: 0, lastReceived: null, recovered: 0, reason } } });
      await expect(telemetryLine(page)).toHaveText(line);
    });
  }

  test('recording-paused shows not listening because Recording is paused', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: { ...LISTENING, listening: false, received: 0, lastReceived: null, recovered: 0, reason: 'recording-paused' } } });
    await expect(telemetryLine(page)).toHaveText('Not listening: Recording is paused.');
  });

  test('the line follows the status every 10 s while the view is open', async ({ page }) => {
    await openView(page, { usage_telemetry_status: [{ ok: LISTENING }, { ok: { ...LISTENING, received: 43, recovered: 8 } }] });
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    await page.clock.runFor(10_000);
    await expect(telemetryLine(page)).toHaveText(/^Listening for Claude Code on 127\.0\.0\.1:14318: 43 reports received, last at Sep 23, 2026, 2:05\sPM; 8 Turns recovered\.$/);
  });

  test('one refresh when the view opens, and no poll before it opens, after it closes or while the page is not visible', async ({ page }) => {
    await page.clock.install({ time: LAST_MS });
    await installUsageStub(page, { usage_extent: { store: BASIC }, usage_telemetry_status: { ok: LISTENING } });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.clock.runFor(30_000);
    expect(await statusCalls(page), 'no call before the view opens').toBe(0);
    await showUsageTab(page);
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    expect(await statusCalls(page), 'one refresh when the view opens').toBe(1);
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
    await page.clock.runFor(30_000);
    expect(await statusCalls(page), 'no call while the page is not visible').toBe(1);
    await page.evaluate(() => delete (document as unknown as Record<string, unknown>).visibilityState);
    await leaveUsageTab(page);
    await page.clock.runFor(30_000);
    expect(await statusCalls(page), 'no call once the view is closed').toBe(1);
  });

  test('returning to the Usage tab, or clicking it again while shown, never doubles the poll', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: LISTENING } });
    await expect.poll(() => statusCalls(page)).toBe(1);
    await leaveUsageTab(page);
    await showUsageTab(page);
    await expect.poll(() => statusCalls(page)).toBe(2);
    await page.locator('#tabStrip').getByRole('button', { name: 'Usage', exact: true }).click();
    expect(await statusCalls(page), 'clicking Usage while it is shown refreshes nothing').toBe(2);
    await page.clock.runFor(10_000);
    await expect.poll(() => statusCalls(page), { message: 'one poll tick, not one per showing' }).toBe(3);
  });

  test('the section survives a figures repaint with its disclosure open and its line intact', async ({ page }) => {
    await openView(page, { usage_telemetry_status: { ok: LISTENING } });
    const setup = section(page).locator('details');
    await setup.locator('summary').click();
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    await page.keyboard.press('Escape');
    await pickUsageRange(page, 'All time');
    await openPricing(page);
    await expectUsageScope(page, { range: 'All time' });
    await expect(setup).toHaveAttribute('open');
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
  });

  test('the section shows beside the no-usage-file notice', async ({ page }) => {
    await openView(page, { usage_extent: { err: { kind: 'no-usage-file' } }, usage_regenerate: [{ err: { kind: 'not-started' } }, { err: { kind: 'not-started' } }], usage_telemetry_status: { ok: { ...LISTENING, listening: false, received: 0, lastReceived: null, recovered: 0, reason: 'usage-file-off' } } });
    await expect(page.locator('#usageViewStatus')).toHaveText('There is no usage file. Regenerate it to read the Claude Code, Codex and Antigravity logs on this computer.');
    await expect(section(page)).toBeVisible();
    await expect(telemetryLine(page)).toHaveText('Not listening: the usage file is off; press Regenerate.');
  });

  test('a null status answer leaves the line unchanged', async ({ page }) => {
    await openView(page, { usage_telemetry_status: [{ ok: LISTENING }, { ok: null }] });
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
    await page.clock.runFor(10_000);
    await expect.poll(() => statusCalls(page)).toBe(2);
    await expect(telemetryLine(page)).toHaveText(LISTENING_LINE);
  });
});

test('the web build shows no telemetry section', async ({ page }) => {
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await expect(page.locator('#emptyState')).toBeVisible();
  await expect(page.locator('#tabStrip [data-tab="usage"]')).toHaveCount(0);
  await expect(page.locator('.usage-telemetry, #usageTelemetryLine')).toHaveCount(0);
});
