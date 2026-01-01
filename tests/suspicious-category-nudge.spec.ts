import { test, expect } from '@playwright/test';
import path from 'path';
import { figure, INDEX_HTML } from './_helpers';

// Guards workflow-category integrity: on import we
// WARN when a workflow status's current category plainly disagrees with its name, in
// either direction — a Done-bucket status named like in-flight work (over-counts done,
// hides WIP) or a To-Do-bucket status named like committed work (under-counts WIP).
// Detection reads state.statusCategoriesById LIVE, so re-categorising a flagged status
// in the override panel drops it from the notice on the next refresh() — the human
// owning the semantics IS the dismissal. The nudge surfaces in its own #pageWorkflowBanner
// slot (distinct from the data-shape #pageQualityBanner). It is a Tier-2 (bell-first)
// advisory — it starts tucked in the notifications bell, so the banner-rendering tests
// below expand it via showWorkflowNudge() first (the tiering itself is owned by
// notifications-tray.spec.ts); the pure-detector tests don't touch the banner.
// No-TiS snapshot with three GENUINELY-suspicious statuses and three clean controls:
//   Ready for QA (Done)        → done-but-inflight  ← flagged
//   Done Dev (Done)            → done-but-inflight  ← flagged
//   Ready for Release (To Do)  → todo-but-committed ← flagged
//   In Progress (In Progress)  → active, name reads in-flight but cat≠done → NOT flagged
//   Done (Done)                → done, name carries no in-flight token     → NOT flagged
//   Backlog (To Do)            → todo, name carries no committed token     → NOT flagged
const SUSPICIOUS_FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_suspicious_categories.csv');
// Transition import where the current status "Ready For Test" is filed under Jira's Done
// category (direction A) — exercises the format-agnostic detector on the transition path.
const TRANSITION_FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_done_override.csv');

// Wipe any persisted overrides for every workflow so detection starts from the raw
// Jira "Status Category" column, then load the fixture.
async function loadFresh(page: any) {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
  await page.evaluate(() => {
    try {
      Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
        .forEach(k => localStorage.removeItem(k));
    } catch (_) { /* ignore */ }
  });
  await page.locator('#fileInput').setInputFiles(SUSPICIOUS_FIXTURE);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

// workflow-config is a Tier-2 (bell-first) advisory: it starts in the notifications
// bell, not inline. Expand it via the bell's "Show" so the inline banner renders.
async function showWorkflowNudge(page: any) {
  await page.locator('#notifBell').click();
  await page.locator('.notif-restore[data-notif-id="workflow-config"]').click();
}

// Drive the REAL override-grid select for a status (snapshot keys data-id by NAME):
// set .value + dispatch 'change', which persists the override and calls refresh().
async function recategorise(page: any, statusName: string, category: string) {
  await page.evaluate(() => (window as any).openStageEditorModal());
  // Re-categorise via the stage editor: each status seeds its own stage (id
  // `stage_<statusKey>`), so changing that stage's category re-categorises the status.
  const sel = page.locator(`#overrideGrid .stage-cat[data-stage="stage_${statusName}"]`);
  await expect(sel).toHaveCount(1);
  await page.evaluate(({ name, cat }: { name: string; cat: string }) => {
    const el = document.querySelector(`#overrideGrid .stage-cat[data-stage="stage_${name}"]`) as HTMLSelectElement | null;
    if (!el) throw new Error(`stage category select not found for ${name}`);
    el.value = cat;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, { name: statusName, cat: category });
}

test.describe('Suspicious-category nudge (workflow-category integrity)', () => {
  // DECISIVE detector test: both flag directions fire, and the category gate keeps the
  // three clean controls out. Kills a one-direction regression (drop either branch →
  // count 2 not 3) and an inverted category check (e.g. cat==='todo' on the done arm).
  test('flags exactly the mis-categorised statuses, in both directions', async ({ page }) => {
    await loadFresh(page);

    const flagged = await page.evaluate(() =>
      computeSuspiciousStatusCategories().map(f => ({ name: f.name, category: f.category, kind: f.kind })));

    expect(flagged).toHaveLength(4);
    const byName = Object.fromEntries(flagged.map(f => [f.name, f]));

    // Direction A — in-flight names sitting in the Done bucket.
    expect(byName['Ready for QA']).toMatchObject({ category: 'done', kind: 'done-but-inflight' });
    expect(byName['Done Dev']).toMatchObject({ category: 'done', kind: 'done-but-inflight' });
    // 'Tested' is reachable ONLY by substring stemming ('test' inside 'tested') — a
    // \b-anchored regex would miss it. This makes the deliberate substring-matching
    // design choice load-bearing in the suite: re-anchoring the regex fails here.
    expect(byName['Tested']).toMatchObject({ category: 'done', kind: 'done-but-inflight' });
    // Direction B — a committed name sitting in the To Do bucket.
    expect(byName['Ready for Release']).toMatchObject({ category: 'todo', kind: 'todo-but-committed' });

    // Clean controls must NOT be flagged: 'In Progress' reads in-flight but is 'active'
    // (the done-arm category gate excludes it); 'Done' and 'Backlog' carry no token.
    expect(byName['In Progress']).toBeUndefined();
    expect(byName['Done']).toBeUndefined();
    expect(byName['Backlog']).toBeUndefined();
    // NEGATIVE CONTROL for the deliberate pre-commitment exclusion: 'Ready for Dev' is a
    // genuine To-Do state (work hasn't started) and the committed-name regex omits 'dev'
    // on purpose. If a regression added 'dev' to the downstream-stage list (or loosened
    // the "for" connector), this would flip — real boards use 'Ready for Dev', so
    // that false positive would fire on exactly the boards this tool serves.
    expect(byName['Ready for Dev']).toBeUndefined();
  });

  // The banner renders into its own slot with the count and the flagged names, split by
  // direction. Pins that the nudge actually surfaces (not just the pure function). Tier-2:
  // it's bell-first, so expand it before asserting the inline content.
  test('renders the nudge banner with the count and flagged names', async ({ page }) => {
    await loadFresh(page);
    await expect(page.locator('#pageWorkflowBanner')).toBeEmpty(); // bell-first, not inline
    await showWorkflowNudge(page);

    const banner = page.locator('#pageWorkflowBanner #workflowConfigBanner');
    await expect(banner).toHaveCount(1);
    const text = await page.locator('#pageWorkflowBanner').innerText();
    expect(text).toMatch(figure('4 workflow statuses may be mis-categorised'));
    expect(text).toContain('Ready for QA');
    expect(text).toContain('Done Dev');
    expect(text).toContain('Tested');
    expect(text).toContain('Ready for Release');
    // Collapsed: the why/how detail is display:none, and the only place a clean status
    // name could leak is that detail — so 'Backlog' (never named in any copy) must be absent.
    expect(text).not.toContain('Backlog');

    // The data-shape banner is a SEPARATE slot — this no-TiS snapshot legitimately
    // shows it too; the nudge must not render into the data-shape slot.
    expect(await page.locator('#pageQualityBanner #workflowConfigBanner').count()).toBe(0);
  });

  // INTERACTION + live-state proof: re-categorising a flagged status through the real
  // override grid drops it from the nudge on the next refresh, and fixing all three
  // clears the banner entirely. Mutation target: if the detector read the seeded
  // (pre-override) category instead of state.statusCategoriesById, the count would
  // never fall and the banner would never clear.
  test('re-categorising a flagged status removes it from the nudge; fixing all clears the banner', async ({ page }) => {
    await loadFresh(page);
    await showWorkflowNudge(page); // Tier-2: expand the bell-first nudge to assert inline
    await expect(page.locator('#pageWorkflowBanner')).toContainText(figure('4 workflow statuses'));

    // Fix the first done-but-inflight status → 4 drops to 3 and its name disappears.
    await recategorise(page, 'Ready for QA', 'active');
    await expect(page.locator('#pageWorkflowBanner')).toContainText(figure('3 workflow statuses'));
    await expect(page.locator('#pageWorkflowBanner')).not.toContainText('Ready for QA');
    await expect(page.locator('#pageWorkflowBanner')).toContainText('Done Dev');

    // Fix the rest → the banner empties out (slot cleared, no banner element).
    await recategorise(page, 'Done Dev', 'active');
    await recategorise(page, 'Tested', 'active');
    await recategorise(page, 'Ready for Release', 'active');
    await expect(page.locator('#pageWorkflowBanner #workflowConfigBanner')).toHaveCount(0);
    expect((await page.locator('#pageWorkflowBanner').innerHTML()).trim()).toBe('');

    // And the detector agrees nothing remains flagged.
    const remaining = await page.evaluate(() => computeSuspiciousStatusCategories().length);
    expect(remaining).toBe(0);
  });

  // The "Why?" toggle reveals the why/how detail (mirrors the missing-data banner's
  // expand wiring; guards the re-render path that toggles state.workflowConfigBannerExpanded).
  test('the Why? toggle expands the explanation', async ({ page }) => {
    await loadFresh(page);
    await showWorkflowNudge(page); // Tier-2: expand the bell-first nudge to assert inline

    const banner = page.locator('#workflowConfigBanner');
    await expect(banner).not.toHaveClass(/expanded/);
    await page.locator('#workflowConfigExpand').click();
    await expect(banner).toHaveClass(/expanded/);
    const detail = await page.locator('#pageWorkflowBanner').innerText();
    expect(detail).toContain('Why this matters');
    expect(detail).toContain('How to fix');
    // Snapshot honesty: this fixture is a NAME-KEYED no-TiS snapshot
    // (no [CHART] Time in Status column, so statusCategoriesById is keyed by status
    // NAME) — effectiveStatusCategory honours the override directly (05-filtering.js),
    // so re-categorising through the panel moves live WIP/throughput immediately, same
    // as a transition import. Only a NUMERIC-ID TiS snapshot is editor-limited (see the
    // sibling test below), so the honest copy here is "Numbers update immediately", not
    // the re-export copy.
    expect(detail).toContain('Numbers update immediately');
    expect(detail).not.toContain('re-export');
  });

  // The counterpart to the test above: a NUMERIC-ID TiS snapshot (statusCategoriesKeyedByName
  // false) is the one case the override editor can't reach live — effectiveStatusCategory
  // can't link a current status to its time-in-status ID (the §9 linkage gap), which is why
  // 12-status-override-panel.js's tisSnapshotCatLimited note only shows there. Forcing that
  // flag off on this same loaded fixture and re-rendering the banner proves the discriminator
  // still routes to the re-export copy for that case. Mutation target: reverting the
  // discriminator back to `state.inputFormat === 'transitions'` would give this case the live
  // copy too, since inputFormat stays 'snapshot' either way — this test would go red.
  test('a numeric-id TiS snapshot still gets the re-export copy', async ({ page }) => {
    await loadFresh(page);
    await showWorkflowNudge(page);
    await page.locator('#workflowConfigExpand').click();

    await page.evaluate(() => {
      state.statusCategoriesKeyedByName = false;
      (window as any).renderAdvisoryBanners();
    });

    const detail = await page.locator('#pageWorkflowBanner').innerText();
    expect(detail).toContain('re-export');
    expect(detail).not.toContain('Numbers update immediately');
  });

  // The detector is format-agnostic (reads state.statusCategoriesById, populated on both
  // paths). This pins the TRANSITION path end-to-end: it flags a board-"Done" review
  // status, renders the banner with the TRANSITION copy (panel fix IS live here), and the
  // flag clears when re-categorised through the real grid — proving the live read works on
  // transitions, not just snapshot. A regression in transition normalisation that stopped
  // surfacing the status would go uncaught by the snapshot-only tests above.
  test('fires on a transition import and clears on re-categorise (live read, both formats)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
    await page.evaluate(() => {
      try {
        Object.keys(localStorage).filter(k => k.startsWith('flowDash.statusCategoryOverrides'))
          .forEach(k => localStorage.removeItem(k));
      } catch (_) { /* ignore */ }
    });
    await page.locator('#fileInput').setInputFiles(TRANSITION_FIXTURE);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const before = await page.evaluate(() => ({
      inputFormat: state.inputFormat,
      flagged: computeSuspiciousStatusCategories().map(f => `${f.name}:${f.kind}`),
    }));
    expect(before.inputFormat).toBe('transitions');
    expect(before.flagged).toContain('Ready For Test:done-but-inflight');
    await showWorkflowNudge(page); // Tier-2: expand the bell-first nudge to assert inline
    await expect(page.locator('#pageWorkflowBanner')).toContainText('Ready For Test');
    // Transition copy: the panel fix IS live here, so the "numbers update immediately"
    // wording is correct on this path (the converse of the snapshot test above).
    await page.locator('#workflowConfigExpand').click();
    await expect(page.locator('#pageWorkflowBanner')).toContainText('Numbers update immediately');

    // Re-categorise through the real grid → the detector re-reads live state and clears it.
    await recategorise(page, 'Ready For Test', 'wait');
    await expect(page.locator('#pageWorkflowBanner')).not.toContainText('Ready For Test');
    const stillFlagged = await page.evaluate(() =>
      computeSuspiciousStatusCategories().some(f => f.name === 'Ready For Test'));
    expect(stillFlagged).toBe(false);
  });
});
