import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

// collateBreakdownGroups must not colour each group by its LOCAL count-rank
// within whatever cohort the caller passed in. Callers pass DIFFERENT cohorts (strip legend
// = state.filtered; Lead scatter = completed-in-window; Cycle scatter = cycle-computable; MC
// picker = completed), so the SAME group (e.g. "Story") could draw a different colour on
// different charts, breaking the stable group-to-palette-slot invariant.
// Fixed by ranking the whole PAGE cohort (state.filtered) once (buildBreakdownColorMap) and
// giving every group key a fixed palette slot, so any subset cohort's local rank no longer
// decides its colour. This test pins the invariant directly on getBreakdownGroups (avoids
// brittle DOM-swatch selectors), constructed so the page cohort and a subset cohort rank
// the SAME two groups in OPPOSITE order — the exact condition the bug needed to fire.

const sources = pageSource([
  '02c-transition-flow', '02d-percentiles', '02e-completion-reopen', '02f-date-calculations',
  '02g-workflow-classification', '02h-normalized-issues', '02i-duration-calculations', '02l-duration-display',
  '04-csv-parsing', '04b-work-item-types', '05-filtering', '05b-throughput-pool', '06-metrics',
  '06a-metric-results', '06b-chart-theme', '07-breakdown',
]);

// The chart theme reads its tokens as it loads. Each token name gets its own triple, so no two palette
// slots share a colour.
function load() {
  const triples = new Map();
  const { context, page } = loadPage(sources, ['getBreakdownGroups', 'isCompleted', 'BREAKDOWN_PALETTE'], {
    state: { breakdownBy: 'type', statusCategoriesById: {} },
    document: { documentElement: {} },
    Chart: { defaults: {} },
    getComputedStyle: () => ({
      getPropertyValue: name => {
        if (!triples.has(name)) triples.set(name, `${triples.size} ${triples.size + 60} ${triples.size + 120}`);
        return triples.get(name);
      },
    }),
  });
  return { context, ...page };
}

test('a group key keeps the SAME colour on the page cohort and a differently-ranked subset cohort', () => {
  const { context: { state }, getBreakdownGroups, isCompleted, BREAKDOWN_PALETTE } = load();
  assert.strictEqual(new Set(BREAKDOWN_PALETTE.map(p => p.color)).size, BREAKDOWN_PALETTE.length);

  // 60 Story (40 WIP + 20 completed) and 50 Bug (20 WIP + 30 completed).
  //   Page cohort (all 110 rows):        Story 60 > Bug 50  -> Story ranks FIRST.
  //   Completed-only cohort (50 rows):   Bug 30 > Story 20  -> Bug ranks FIRST.
  const wip = (type, n) => Array.from({ length: n }, () => ({
    type, statusCategory: 'In Progress', status: 'In Progress', resolution: '', resolved: null,
  }));
  const done = (type, n) => Array.from({ length: n }, () => ({
    type, statusCategory: 'Done', status: 'Done', resolution: 'Done', resolved: new Date(2024, 0, 1),
  }));
  const rows = [
    ...wip('Story', 40), ...done('Story', 20),
    ...wip('Bug', 20), ...done('Bug', 30),
  ];

  state.breakdownBy = 'type';
  state.filtered = rows;

  const pageGroups = getBreakdownGroups(state.filtered);
  const pageStory = pageGroups.find(g => g.key === 'Story');

  const completed = state.filtered.filter(isCompleted);
  const completedGroups = getBreakdownGroups(completed);
  const compStory = completedGroups.find(g => g.key === 'Story');

  const r = structuredClone({
    pageStoryColor: pageStory.color,
    compStoryColor: compStory.color,
    // Non-vacuity guard: the two cohorts genuinely rank Story/Bug differently. Story
    // must be index 0 on the page cohort (60 > 50) and Bug must be index 0 on the
    // completed cohort (30 > 20) — otherwise this test proves nothing.
    pageOrder: pageGroups.map(g => g.key),
    completedOrder: completedGroups.map(g => g.key),
    completedCount: completed.length,
  });

  // Ground truth for the cohort split, independent of getBreakdownGroups' own colour logic.
  assert.strictEqual(r.completedCount, 50); // 20 Story + 30 Bug
  assert.strictEqual(r.pageOrder[0], 'Story'); // page cohort: Story (60) ranks above Bug (50)
  assert.strictEqual(r.completedOrder[0], 'Bug'); // completed cohort: Bug (30) ranks above Story (20)

  // THE invariant: Story keeps the SAME colour whether it's read off the page-cohort
  // groups or the completed-only (differently-ranked) groups.
  assert.strictEqual(r.pageStoryColor, r.compStoryColor);
});

// existing behaviour
test('breakdown groups carry distinct point shapes + legend glyphs: calculation', () => {
  const { BREAKDOWN_PALETTE } = load();
  // Palette: all six shapes and glyphs are distinct.
  const pal = {
    shapes: BREAKDOWN_PALETTE.map(p => p.shape),
    glyphs: BREAKDOWN_PALETTE.map(p => p.glyph),
  };
  assert.strictEqual(new Set(pal.shapes).size, pal.shapes.length);
  assert.strictEqual(new Set(pal.glyphs).size, pal.glyphs.length);
});
