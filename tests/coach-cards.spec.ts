import { test, expect } from '@playwright/test';
import { sharedPageDescribe, figure, INDEX_HTML } from './_helpers';

// ── AI Flow Coach — Layer 1 (registry) + Layer 2 (card pack), pure ────────────
// The deterministic insight panel turns the already-shipped flow detectors into
// canon-grounded coaching. This spec proves the PURE half (no fixture, hand-built
// inputs, mutation-proven). The IP firewall over getCoachCard and COACH_GUIDES (no
// Kanban University marks, no em dashes) runs in scripts/lib/coach-cards.test.mjs,
// with the wipCreep, blockerClusteringCost and failureDemandSpike detail lines:
//   • coachSignalDetail — each detail
//     line carries the SIGNAL's own numbers and nothing invented (user data stays raw here;
//     coachFindingHtml escapes it in renderCoachPane; trustedHtml on a text part → coach-panel.spec.ts RED).
//   • runCoachDetectors — the registry: fired-detector -> cardId mapping, severity
//     graded off the signal, the demand AND wip-creep "sustained" guard, alerts
//     ordered before warns, and the no-opts (frozen-baseline) sleBreachRisk call.
// The detectors themselves are validated in their own specs (multi-modal-ltd /
// failure-demand / sle-breach-risk / cfd-dysfunction-advisory / ...); here they are
// STUBBED so the registry's own logic is what is under test.

const CARD_IDS = ['multiModalLTD', 'sleBreachRisk', 'agingBeyondSle', 'agingBlockerCluster',
  'lowFlowEfficiency', 'failureDemandSpike', 'wipCreep', 'throughputInstability',
  'demandOverCapability', 'postCommitAbandon', 'blockerClusteringCost'];

const detail = (page: any, cardId: string, signal: any) =>
  page.evaluate(([c, s]: [string, any]) => coachSignalDetail(c, s), [cardId, signal]);

// The read-only cases share one loaded page; the multiModalLTD case overrides a global, so it
// keeps its own page below.
sharedPageDescribe('coachSignalDetail — live figures, nothing invented', async (page) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
}, (getPage) => {
  test('sleBreachRisk echoes target days, prior + current attainment, target percentile', async () => {
    const page = getPage();
    const t = await detail(page, 'sleBreachRisk',
      { targetDays: 7, priorAttainment: 88.4, currAttainment: 79.1, targetPct: 85, period: 'week' });
    expect(t).toMatch(figure('7 days'));
    expect(t).toMatch(figure('88%'));   // Math.round(88.4)
    expect(t).toMatch(figure('79%'));   // Math.round(79.1)
    expect(t).toMatch(figure('85%'));
  });

  test('agingBeyondSle echoes the past-p85 count, both band days, and the oldest age', async () => {
    const page = getPage();
    const t = await detail(page, 'agingBeyondSle',
      { watch: 2, act: 1, p85: 14, p95: 28, wipCount: 9, oldest: 41 });
    expect.soft(t).toMatch(figure('3 started and unfinished items'));   // watch + act
    expect(t).toMatch(figure('14 days'));               // p85
    expect(t).toMatch(figure('28 days'));               // p95 (mentioned because act>0)
    expect(t).toMatch(figure('41 days'));               // oldest
    expect(t).toContain('cycle time');
    // act=0 -> the 95th clause is omitted (no false "0 are past the 95th").
    const watchOnly = await detail(page, 'agingBeyondSle',
      { watch: 4, act: 0, p85: 10, p95: 20, wipCount: 6, oldest: 16 });
    expect.soft(watchOnly).toMatch(figure('4 started and unfinished items'));
    expect(watchOnly).toContain('cycle time');
    expect(watchOnly).not.toContain('95th');
  });

  test('agingBlockerCluster echoes the standing count, the worst cluster, and the oldest age', async () => {
    const page = getPage();
    // CSV / count path: names the count cluster, no days clause.
    const t = await detail(page, 'agingBlockerCluster',
      { standingCount: 3, standingDays: 14, oldest: 41, clusterBy: 'label', rankBy: 'count',
        top: { key: 'dependency', count: 5 } });
    expect(t).toMatch(figure('3 blocked items'));   // standingCount
    expect(t).toMatch(figure('14+ days'));          // standingDays threshold
    expect(t).toContain('dependency');        // top.key (cause cluster)
    expect(t).toMatch(figure('5 items'));           // top.count
    expect(t).toMatch(figure('41 days'));           // oldest
    expect(t).not.toContain('days blocked');  // count path omits the cumulative-days clause
    // Live / days-blocked path: adds the cumulative days and names a status cluster.
    const dt = await detail(page, 'agingBlockerCluster',
      { standingCount: 2, standingDays: 14, oldest: 30, clusterBy: 'status', rankBy: 'days-blocked',
        top: { key: 'In Review', count: 2, days: 18.6 } });
    expect(dt).toContain('In Review');
    expect(dt).toMatch(figure('19 days blocked'));  // Math.round(18.6)
  });

  test('lowFlowEfficiency echoes the FE %, the healthy anchor, and the item count', async () => {
    const page = getPage();
    const t = await detail(page, 'lowFlowEfficiency', { pct: 8.4, n: 23, healthy: 40 });
    expect(t).toMatch(figure('8%'));    // Math.round(8.4) — the live FE figure, from the signal
    expect(t).toMatch(figure('40%'));   // the healthy anchor (s.healthy), not invented
    expect(t).toMatch(figure('23 completed items'));
  });

  test('throughputInstability: variable names the swing; stalled says it cannot be forecast', async () => {
    const page = getPage();
    const v = await detail(page, 'throughputInstability', { level: 'variable', pct: 38 });
    expect(v).toMatch(figure('38%'));
    expect(v).toContain('variable');
    const s = await detail(page, 'throughputInstability', { level: 'stalled', pct: null });
    expect(s).toContain('cannot be forecast');
  });

  test('demandOverCapability echoes arrival + throughput rates', async () => {
    const page = getPage();
    const t = await detail(page, 'demandOverCapability',
      { arrivalRate: 4.25, throughputRate: 2.1, band: 'red', period: 'week' });
    expect(t).toMatch(figure('4.3'));   // toFixed(1)
    expect(t).toMatch(figure('2.1'));
    expect(t).toContain('recorded flow balance is climbing');
    expect(t).toContain('This balance includes backlog');
    expect(t).toContain('reopened work with old resolution dates');
    expect(t).toContain('other closed outcomes');
    expect(t).toContain('Check the current board before treating it as unfinished work.');
  });

  test('postCommitAbandon: composition / trend variants name the live figures', async () => {
    const page = getPage();
    const comp = await detail(page, 'postCommitAbandon',
      { count: 8, rate: 25, primary: 'composition', composition: { kind: 'type', key: 'Bug', share: 60 } });
    expect(comp).toMatch(figure('8'));
    expect(comp).toMatch(figure('25%'));
    expect(comp).toContain('Bug');
    expect(comp).toMatch(figure('60%'));
    // coachSignalDetail returns PLAIN TEXT (the raw key) — escaping happens at the render
    // boundary, proven in coach-panel.spec.ts ("renderCoachPane escapes user data...").
    const raw = await detail(page, 'postCommitAbandon',
      { count: 3, rate: null, primary: 'composition', composition: { kind: 'label', key: '<x>', share: 50 } });
    expect(raw).toContain('<x>');       // returned raw at THIS layer (not escaped here)
    expect(raw).toMatch(figure('3 items'));   // rate null -> the count fallback
    // The trend branch carries its own figure.
    const trend = await detail(page, 'postCommitAbandon', { count: 4, rate: 15, primary: 'trend', trend: { direction: 'up' } });
    expect(trend).toContain('rising');
  });
});

test.describe('coachSignalDetail — live figures, nothing invented', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('multiModalLTD: bimodal names the group count; heavy-tail names the tail figures', async ({ page }) => {
    const bi = await detail(page, 'multiModalLTD', { primary: 'bimodal', bimodal: { modeCount: 2 } });
    expect(bi).toMatch(figure('2 separate groups'));
    // A hand-built day-scale global Lead series (85th percentile 10 days), so the figures read days.
    await page.evaluate(() => { (window as any).getLeadTimeSeries = () => ({ series: [{ value: 10 }] }); });
    const ht = await detail(page, 'multiModalLTD',
      { primary: 'heavy-tail', heavyTail: { tailRatio: 8.4, tailCount: 5 }, p50: 6, p95: 50 });
    expect(ht).toBe('About 5 items sit far out in the tail: the slowest finish around 50 days, roughly 8.4 times your median of 6 days.');
  });
});

// ── runCoachDetectors — the registry logic (detectors STUBBED) ────────────────
// Override the detector entry points on the global object, then call the real
// registry and read back its output (+ the options object sleBreachRisk was called with).
async function runRegistry(page: any, sc: any) {
  return page.evaluate((scenario: any) => {
    const w = window as any;
    state.filtered = [];
    state.rows = [];
    w.__sleOpts = undefined;
    w.computeMultiModalLTD = () => scenario.mm || null;
    w.computeSleBreachRisk = function (_rows: any, opts: any) { w.__sleOpts = opts; return scenario.sle || null; };
    w.computeAgingBeyondSle = () => scenario.aging || null;
    w.computeBlockerClusters = () => scenario.bc || null;
    w.computeFlowEfficiency = () => scenario.fe || null;
    w.computeFailureDemand = () => scenario.fd || null;
    w.computeAdvisory = (id: string) => id === 'cfd-dysfunction' ? (scenario.cfd || null) : null;   // { signals:[{kind:'wip-creep',...}], windowDays } | null
    w.computeWeeklyThroughputStability = () => scenario.stab || { level: null };
    w.computeDemandCapability = () => scenario.dc || null;
    w.computeAbandonedSignals = () => scenario.ab || null;
    w.computeBlockerClusteringCost = () => scenario.bcc || null;
    return { result: runCoachDetectors(), sleOpts: w.__sleOpts };
  }, sc);
}

const wipCreepCfd = { signals: [{ kind: 'wip-creep', startWip: 4, endWip: 10, growth: 6, days: 42 }], windowDays: 42 };

test.describe('runCoachDetectors — mapping, severity, ordering, guards', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('every fired detector maps to its card id', async ({ page }) => {
    const { result } = await runRegistry(page, {
      mm: { fires: true, primary: 'bimodal', bimodal: { modeCount: 2 } },
      sle: { fires: true },
      aging: { fires: true, act: 1, watch: 2 },
      bc: { fires: true, standingCount: 2, clusterBy: 'label', rankBy: 'count', top: { key: 'dep', count: 2 } },
      fe: { fires: true, pct: 8, n: 10, level: 'act' },
      fd: { fires: true },
      cfd: wipCreepCfd,
      stab: { level: 'unstable', pct: 60 },
      dc: { band: 'red' },
      ab: { count: 5, primary: 'composition' },   // count>0 — the gate needs a real cancellation count
      bcc: { fires: true, episodeCount: 3, episodeDaysTotal: 35, window: { from: null, to: null }, top: { key: 'dependency', count: 2, totalDays: 35, longest: 20 }, clusters: [] },
    });
    expect(new Set(result.map((r: any) => r.cardId))).toEqual(new Set(CARD_IDS));
    // Pin the one entry the registry transforms: wipCreep carries the extracted wip-creep
    // signal fields coachSignalDetail renders (the find() result), not an empty/wrong payload.
    const w = result.find((r: any) => r.cardId === 'wipCreep');
    expect(w.signal).toMatchObject({ startWip: 4, endWip: 10, days: 42 });
  });

  test('a detector that returns null / not-fired is omitted', async ({ page }) => {
    const { result } = await runRegistry(page, {
      mm: null,
      sle: { fires: false },          // computed but below the breach threshold
      fd: { fires: false },
      cfd: null,
      stab: { level: 'stable', pct: 10 },
      dc: { band: 'green' },
      ab: { primary: 'none' },
    });
    expect(result).toEqual([]);
  });

  test('severity is graded off the signal level/band, not a fixed card value', async ({ page }) => {
    const variable = await runRegistry(page, { stab: { level: 'variable', pct: 30 } });
    expect(variable.result.find((r: any) => r.cardId === 'throughputInstability').severity).toBe('warn');
    const unstable = await runRegistry(page, { stab: { level: 'unstable', pct: 70 } });
    expect(unstable.result.find((r: any) => r.cardId === 'throughputInstability').severity).toBe('alert');
    const amber = await runRegistry(page, { cfd: wipCreepCfd, dc: { band: 'amber' } });
    expect(amber.result.find((r: any) => r.cardId === 'demandOverCapability').severity).toBe('warn');
    const red = await runRegistry(page, { cfd: wipCreepCfd, dc: { band: 'red' } });
    expect(red.result.find((r: any) => r.cardId === 'demandOverCapability').severity).toBe('alert');
  });

  test('agingBeyondSle grades to alert when any item crossed p95, else warn', async ({ page }) => {
    // act>0 -> alert (an item WILL breach unless finished now); act=0 (watch only) -> warn.
    const act = await runRegistry(page, { aging: { fires: true, act: 1, watch: 0 } });
    expect(act.result.find((r: any) => r.cardId === 'agingBeyondSle').severity).toBe('alert');
    const watchOnly = await runRegistry(page, { aging: { fires: true, act: 0, watch: 3 } });
    expect(watchOnly.result.find((r: any) => r.cardId === 'agingBeyondSle').severity).toBe('warn');
  });

  test('lowFlowEfficiency grades to alert below 10% (Act), else warn (Watch)', async ({ page }) => {
    // level 'act' (FE < 10%) -> alert; level 'watch' (10 to <15%) -> warn. The registry grades
    // off signal.level, not the card's static severity (which is 'warn').
    const act = await runRegistry(page, { fe: { fires: true, pct: 8, n: 12, level: 'act' } });
    expect(act.result.find((r: any) => r.cardId === 'lowFlowEfficiency').severity).toBe('alert');
    const watch = await runRegistry(page, { fe: { fires: true, pct: 12, n: 12, level: 'watch' } });
    expect(watch.result.find((r: any) => r.cardId === 'lowFlowEfficiency').severity).toBe('warn');
  });

  test('demandOverCapability needs a CONCURRENT wip-creep (the sustained AND guard)', async ({ page }) => {
    // band red but NO wip-creep signal -> NOT sustained -> omitted.
    const alone = await runRegistry(page, { cfd: null, dc: { band: 'red' } });
    expect(alone.result.find((r: any) => r.cardId === 'demandOverCapability')).toBeUndefined();
    // band red WITH wip-creep -> fires.
    const sustained = await runRegistry(page, { cfd: wipCreepCfd, dc: { band: 'red' } });
    expect(sustained.result.find((r: any) => r.cardId === 'demandOverCapability')).toBeTruthy();
  });

  test('alerts are ordered before warns', async ({ page }) => {
    // multiModal fires as a WARN and is pushed FIRST; sle fires as an ALERT, pushed later.
    // Without the alerts-first sort the warn would lead — so result[0] proves the sort.
    const { result } = await runRegistry(page, {
      mm: { fires: true, primary: 'bimodal', bimodal: { modeCount: 2 } },
      sle: { fires: true },
    });
    expect(result[0].severity).toBe('alert');
    expect(result[0].cardId).toBe('sleBreachRisk');
    expect(result[result.length - 1].severity).toBe('warn');
  });

  test('sleBreachRisk is called with only the trend window (frozen data-derived baseline contract)', async ({ page }) => {
    const { sleOpts } = await runRegistry(page, { sle: { fires: true } });
    const trendWindowDays = await page.evaluate(() => state.trendWindowDays);
    // Exactly { windowDays }: any target or confidence option would couple the gate to state.sleConfidence.
    expect(sleOpts).toStrictEqual({ windowDays: trendWindowDays });
  });
});

// ── coachVizFor — the per-card glyph never collapses to invisible bars ─────────
// REGRESSION: throughputInstability fed coachVizBars its FULL weeks history
// uncapped; coachVizBars splits a fixed 52px across the bars, so 18+ weeks drove
// the per-bar width NEGATIVE and the glyph rendered as empty rects ("delivery
// rate swings a lot" had no icon on a long-history board). The cap keeps every
// bar positive. Revert the .slice(-COACH_BARS_MAX) -> a negative width reappears -> RED.
test.describe('coachVizFor — long-history glyphs stay visible', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('throughputInstability viz has no non-positive-width bars on a 42-week board', async ({ page }) => {
    // 42 real-shaped weekly counts (the anonymised board's span) — uncapped, the
    // bug yields width="-1.7" rects.
    const weeks = Array.from({ length: 42 }, (_, i) => (i % 5) + 1);
    const svg = await page.evaluate((w) =>
      String(coachVizFor({ cardId: 'throughputInstability', signal: { level: 'unstable', pct: 55, weeks: w } } as CoachEntry)),
      weeks);
    expect(svg, 'a fired card must draw a glyph, never an empty cell').toContain('<rect');
    // The defect signature: any negative-width bar. None may survive the cap.
    const widths = [...svg.matchAll(/width="(-?[\d.]+)"/g)].map((m) => parseFloat(m[1]));
    expect(widths.length, 'bars are drawn').toBeGreaterThan(0);
    expect(Math.min(...widths), 'every bar width is positive').toBeGreaterThan(0);
  });
});

// The postCommitAbandon donut must draw the figure the DETAIL LINE names,
// not whichever number happens to be present. `composition` is populated whenever there
// are >=4 abandoned items, even when `primary` is 'trend' (its share fell below the
// concentration threshold) -- so the donut must gate on primary, mirroring the detail-line
// renderer's own guard (coachSignalDetail, `s.primary === 'composition'`).
// Mutation-proof: revert the primary gate -> the donut reads composition.share (40) instead
// of s.rate (15) -> the extracted pct below reads 40 -> RED.
test.describe('coachVizFor — postCommitAbandon donut matches the named figure', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  test('primary "trend" draws the rate donut, not composition.share', async ({ page }) => {
    const signal = {
      count: 4, rate: 15, primary: 'trend', trend: { direction: 'up' },
      composition: { kind: 'type', key: 'Bug', share: 40 },   // present but NOT primary
    };
    const svg = await page.evaluate((s) => String(coachVizFor({ cardId: 'postCommitAbandon', signal: s } as CoachEntry)), signal);
    // Precondition: a donut is actually drawn (a fired card must never fall back to '').
    const m = svg.match(/stroke-dasharray="([\d.]+) ([\d.]+)"/);
    expect(m, 'signal has count+rate -> a donut arc must render').not.toBeNull();
    const [, dashStr, restStr] = m!;
    const pct = (100 * parseFloat(dashStr)) / (parseFloat(dashStr) + parseFloat(restStr));
    // Detail line for primary:'trend' quotes `s.rate` (the case in coachSignalDetail) -- the
    // donut must match it, not the unrelated composition.share sitting on the same signal.
    expect(Math.round(pct), 'donut arc must reflect s.rate (15), not composition.share (40)').toBe(15);
  });
});
