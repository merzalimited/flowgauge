import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';
import { figure } from './figure.mjs';

process.env.TZ = 'Europe/London';

// 05a supplies formatScopeDate, which a finding's window is written with, and 20 plural. 07b loads a media query at its top level;
// nothing here renders, so the query is a stub.
const source = pageSource(['00-safe-html', '05a-chart-date-controls', '07b-coach', '20-helpers']);
const { getCoachCard, COACH_GUIDES, coachSignalDetail } = loadPage(
  source, ['getCoachCard', 'COACH_GUIDES', 'coachSignalDetail'],
  { window: { matchMedia: () => ({ addEventListener() {} }) } },
).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const card = id => structuredClone(getCoachCard(id));

// The registry, glyph and remaining detail-line tests replace detector entry points by assignment, so each loads
// its own context holding every piece they reach. `state` is a plain object holding the trend window, at the
// dashboard's default, that the registry hands to sleBreachRisk.
const registrySource = pageSource(['00-safe-html', '02d-percentiles', '02l-duration-display', '04b-work-item-types', '05-filtering',
  '05a-chart-date-controls', '05b-throughput-pool', '06a-metric-results', '07b-coach', '08-mc-forecast-group',
  '12a-aging-results', '20-helpers']);

function load() {
  return loadPage(registrySource, [], { state: { trendWindowDays: 14 }, window: { matchMedia: () => ({ addEventListener() {} }) } }).context;
}

const detail = (cardId, signal) => load().coachSignalDetail(cardId, signal);

// ── AI Flow Coach — Layer 1 (registry) + Layer 2 (card pack), pure ────────────
// The deterministic insight panel turns the already-shipped flow detectors into
// canon-grounded coaching. This file proves the PURE half (no fixture, hand-built
// inputs, mutation-proven); browser wiring: tests/coach-panel.spec.ts.
//   • coachSignalDetail — each detail
//     line carries the SIGNAL's own numbers and nothing invented (user data stays raw here;
//     coachFindingHtml escapes it in renderCoachPane; trustedHtml on a text part → coach-panel.spec.ts RED).
//   • runCoachDetectors — the registry: fired-detector -> cardId mapping, severity
//     graded off the signal, the demand AND wip-creep "sustained" guard, alerts
//     ordered before warns, and the no-opts (frozen-baseline) sleBreachRisk call.
// The detectors themselves are validated in their own specs (multi-modal-ltd /
// failure-demand / sle-breach-risk / advisory-registry-contract / ...); here they are
// STUBBED so the registry's own logic is what is under test.

const CARD_IDS = ['multiModalLTD', 'sleBreachRisk', 'agingBeyondSle', 'agingBlockerCluster',
  'lowFlowEfficiency', 'failureDemandSpike', 'wipCreep', 'throughputInstability',
  'demandOverCapability', 'postCommitAbandon', 'blockerClusteringCost'];

// Each card's REQUIRED public-canon anchor (substring) — the IP firewall says cite
// only these. Changing a citation away from its public source turns the card test RED, naming the card.
const CARD_CANON = {
  multiModalLTD: 'Vacanti',
  sleBreachRisk: 'Kanban Guide',
  agingBeyondSle: 'Vacanti',
  agingBlockerCluster: 'Leopold',
  lowFlowEfficiency: 'Anderson',
  failureDemandSpike: 'Seddon',
  wipCreep: "Little's Law",
  throughputInstability: 'Wheeler',
  demandOverCapability: 'Reinertsen',
  postCommitAbandon: 'Vacanti',
  blockerClusteringCost: 'Leopold',
};

// Forbidden Kanban University marks / licensed-text markers — must appear in NO card.
const KU_MARK = /\bAKT\b|\bKCP\b|STATIK|\bKMM\b|Kanban University|Official Kanban Guide/i;
// KU-distinctive plain-language vocabulary the coach copy must avoid (PLAN-ai-flow-coach.md §1):
// legally free to use, but a voice / firewall-consistency rule. Reintroducing it into a card
// turns the card test RED. Scans ONLY the 5 card prose fields, so the product's legitimate
// "bug cadence" usage elsewhere is untouched.
const KU_VOCAB = /fitness for purpose|\bcadences?\b|General Practices?|classes? of service/i;

describe('getCoachCard — the IP-firewalled card pack', () => {
  test('every card: present, public-canon citation, no KU marks, no em dashes', () => {
    for (const id of CARD_IDS) {
      const c = card(id);
      assert.notEqual(c, null, `card ${id} must exist`);
      // Every prose field is populated.
      for (const f of ['title', 'whatItMeans', 'move', 'citation', 'requiredData']) {
        assert.ok(c[f].length > 0, `${id}.${f} non-empty`);
      }
      assert.ok(['alert', 'warn'].includes(c.severity), `${id} severity`);
      // Cites its public-canon anchor (mutation-proves the citation).
      assert.ok(c.citation.includes(CARD_CANON[id]), `${id} citation anchor`);
      // IP firewall: no KU marks anywhere in the card.
      const blob = [c.title, c.whatItMeans, c.move, c.citation, c.requiredData].join('  ');
      assert.doesNotMatch(blob, KU_MARK, `${id} carries a KU mark`);
      // Plain-language firewall: no KU-distinctive vocabulary.
      assert.doesNotMatch(blob, KU_VOCAB, `${id} uses KU-distinctive vocabulary`);
      assert.doesNotMatch(blob, /\bJira\b/, `${id} names Jira, but Coach cards show for every source`);
      // Copy rule: NO em dash (U+2014) anywhere, citation included.
      assert.equal(blob.includes('—'), false, `${id} contains an em dash`);
    }
  });

  test('an unknown id returns null (no throw)', () => {
    assert.equal(getCoachCard('nope'), null);
  });
});

// The Guides went through the same distill -> adversarial IP-strip -> accept pass as the
// cards (RESEARCH-ku-license-boundary.md §9); 07b-coach.js is the audited home for both.
// This keeps the verdict standing: add a KU mark, KU-distinctive vocabulary, or an em dash
// to ANY guide field -> the named guide's row turns RED.
describe('COACH_GUIDES — the IP-firewalled guide pack', () => {
  test('every guide: populated, no KU marks, no KU vocabulary, no em dashes', () => {
    const guides = structuredClone(COACH_GUIDES);
    assert.equal(guides.length, 19);
    for (const g of guides) {
      assert.ok(g.title.length > 0, `${g.id}.title non-empty`);
      assert.ok(g.summary.length > 0, `${g.id}.summary non-empty`);
      const blob = [g.title, g.summary,
        ...g.sections.flatMap(sec => [sec.heading, ...sec.paragraphs, ...(sec.jiraParagraphs || []), ...sec.bullets])].join('  ');
      assert.doesNotMatch(blob, KU_MARK, `${g.id} carries a KU mark`);
      assert.doesNotMatch(blob, KU_VOCAB, `${g.id} uses KU-distinctive vocabulary`);
      assert.equal(blob.includes('—'), false, `${g.id} contains an em dash`);
    }
  });
});

describe('coachSignalDetail — live figures, nothing invented', () => {
  test('wipCreep echoes startWip / endWip / days', () => {
    const t = coachSignalDetail('wipCreep', { startWip: 4, endWip: 10, days: 42 });
    // Anchored fragments so each field is pinned: a bare '4' would also match the '4' in '42'.
    assert.ok(t.includes('about 4 to 10 items'));
    assert.ok(t.includes('42 days'));
    assert.ok(t.includes('Recorded flow balance'));
    assert.ok(t.includes('This balance includes backlog. Old resolution dates can exclude reopened work, and other closed outcomes can also leave the balance. Check the current board before treating it as unfinished work.'));
  });

  test('blockerClusteringCost echoes the window, the costliest cause, its episode count, total and longest', () => {
    const t = coachSignalDetail('blockerClusteringCost', {
      episodeCount: 3, episodeDaysTotal: 35.4,
      window: { from: '2024-12-22T00:00:00Z', to: '2025-01-20T23:59:59Z' },
      top: { key: 'dependency', count: 2, totalDays: 35.4, longest: 20.2 },
      clusters: [],
    });
    assert.ok(t.includes('touched'));           // whole-episode wording, never "in the window"
    assert.ok(t.includes('Dec 24'));            // the window's own bounds, from the signal
    assert.ok(t.includes('Jan 25'));
    assert.ok(t.includes('35 days across 3 episodes'));
    assert.ok(t.includes('dependency'));        // top.key (the cause)
    assert.ok(t.includes('2 episodes'));        // top.count
    assert.ok(t.includes('35 days blocked'));   // top.totalDays
    assert.ok(t.includes('longest 20 days'));   // top.longest
    assert.ok(!t.includes('in the window'));
    // An open-bounded window (the explicit All time override) says so.
    const all = coachSignalDetail('blockerClusteringCost', {
      episodeCount: 1, episodeDaysTotal: 14, window: { from: null, to: null },
      top: { key: 'vendor', count: 1, totalDays: 14, longest: 14 }, clusters: [],
    });
    assert.ok(all.includes('touched all time'));
  });

  test('failureDemandSpike echoes prior + current share', () => {
    const t = coachSignalDetail('failureDemandSpike', { priorShare: 12, currShare: 22, period: 'week' });
    assert.ok(t.includes('12%'));
    assert.ok(t.includes('22%'));
  });

  test('sleBreachRisk echoes target days, prior + current attainment, target percentile', () => {
    const t = detail('sleBreachRisk',
      { targetDays: 7, priorAttainment: 88.4, currAttainment: 79.1, targetPct: 85, period: 'week' });
    assert.match(t, figure('7 days'));
    assert.match(t, figure('88%'));   // Math.round(88.4)
    assert.match(t, figure('79%'));   // Math.round(79.1)
    assert.match(t, figure('85%'));
  });

  test('agingBeyondSle echoes the past-p85 count, both band days, and the oldest age', () => {
    const softFailures = [];
    const t = detail('agingBeyondSle',
      { watch: 2, act: 1, p85: 14, p95: 28, wipCount: 9, oldest: 41 });
    if (!figure('3 started and unfinished items').test(t)) softFailures.push(t);   // watch + act
    assert.match(t, figure('14 days'));               // p85
    assert.match(t, figure('28 days'));               // p95 (mentioned because act>0)
    assert.match(t, figure('41 days'));               // oldest
    assert.ok(t.includes('cycle time'));
    // act=0 -> the 95th clause is omitted (no false "0 are past the 95th").
    const watchOnly = detail('agingBeyondSle',
      { watch: 4, act: 0, p85: 10, p95: 20, wipCount: 6, oldest: 16 });
    if (!figure('4 started and unfinished items').test(watchOnly)) softFailures.push(watchOnly);
    assert.ok(watchOnly.includes('cycle time'));
    assert.ok(!watchOnly.includes('95th'));
    assert.deepStrictEqual(softFailures, []);
  });

  test('agingBlockerCluster echoes the standing count, the worst cluster, and the oldest age', () => {
    // CSV / count path: names the count cluster, no days clause.
    const t = detail('agingBlockerCluster',
      { standingCount: 3, standingDays: 14, oldest: 41, clusterBy: 'label', rankBy: 'count',
        top: { key: 'dependency', count: 5 } });
    assert.match(t, figure('3 blocked items'));   // standingCount
    assert.match(t, figure('14+ days'));          // standingDays threshold
    assert.ok(t.includes('dependency'));        // top.key (cause cluster)
    assert.match(t, figure('5 items'));           // top.count
    assert.match(t, figure('41 days'));           // oldest
    assert.ok(!t.includes('days blocked'));  // count path omits the cumulative-days clause
    // Live / days-blocked path: adds the cumulative days and names a status cluster.
    const dt = detail('agingBlockerCluster',
      { standingCount: 2, standingDays: 14, oldest: 30, clusterBy: 'status', rankBy: 'days-blocked',
        top: { key: 'In Review', count: 2, days: 18.6 } });
    assert.ok(dt.includes('In Review'));
    assert.match(dt, figure('19 days blocked'));  // Math.round(18.6)
  });

  test('lowFlowEfficiency echoes the FE %, the healthy anchor, and the item count', () => {
    const t = detail('lowFlowEfficiency', { pct: 8.4, n: 23, healthy: 40 });
    assert.match(t, figure('8%'));    // Math.round(8.4) — the live FE figure, from the signal
    assert.match(t, figure('40%'));   // the healthy anchor (s.healthy), not invented
    assert.match(t, figure('23 completed items'));
  });

  test('throughputInstability: variable names the swing; stalled says it cannot be forecast', () => {
    const v = detail('throughputInstability', { level: 'variable', pct: 38 });
    assert.match(v, figure('38%'));
    assert.ok(v.includes('variable'));
    const s = detail('throughputInstability', { level: 'stalled', pct: null });
    assert.ok(s.includes('cannot be forecast'));
  });

  test('demandOverCapability echoes arrival + throughput rates', () => {
    const t = detail('demandOverCapability',
      { arrivalRate: 4.25, throughputRate: 2.1, band: 'red', period: 'week' });
    assert.match(t, figure('4.3'));   // toFixed(1)
    assert.match(t, figure('2.1'));
    assert.ok(t.includes('recorded flow balance is climbing'));
    assert.ok(t.includes('This balance includes backlog'));
    assert.ok(t.includes('reopened work with old resolution dates'));
    assert.ok(t.includes('other closed outcomes'));
    assert.ok(t.includes('Check the current board before treating it as unfinished work.'));
  });

  test('postCommitAbandon: composition / trend variants name the live figures', () => {
    const comp = detail('postCommitAbandon',
      { count: 8, rate: 25, primary: 'composition', composition: { kind: 'type', key: 'Bug', share: 60 } });
    assert.match(comp, figure('8'));
    assert.match(comp, figure('25%'));
    assert.ok(comp.includes('Bug'));
    assert.match(comp, figure('60%'));
    // coachSignalDetail returns PLAIN TEXT (the raw key) — escaping happens at the render
    // boundary, proven in coach-panel.spec.ts ("renderCoachPane escapes user data...").
    const raw = detail('postCommitAbandon',
      { count: 3, rate: null, primary: 'composition', composition: { kind: 'label', key: '<x>', share: 50 } });
    assert.ok(raw.includes('<x>'));       // returned raw at THIS layer (not escaped here)
    assert.match(raw, figure('3 items'));   // rate null -> the count fallback
    // The trend branch carries its own figure.
    const trend = detail('postCommitAbandon', { count: 4, rate: 15, primary: 'trend', trend: { direction: 'up' } });
    assert.ok(trend.includes('rising'));
  });

  test('multiModalLTD: bimodal names the group count; heavy-tail names the tail figures', () => {
    const context = load();
    const bi = context.coachSignalDetail('multiModalLTD', { primary: 'bimodal', bimodal: { modeCount: 2 } });
    assert.match(bi, figure('2 separate groups'));
    // A hand-built day-scale global Lead series (85th percentile 10 days), so the figures read days.
    context.getLeadTimeSeries = () => ({ series: [{ value: 10 }] });
    const ht = context.coachSignalDetail('multiModalLTD',
      { primary: 'heavy-tail', heavyTail: { tailRatio: 8.4, tailCount: 5 }, p50: 6, p95: 50 });
    assert.strictEqual(ht, 'About 5 items sit far out in the tail: the slowest finish around 50 days, roughly 8.4 times your median of 6 days.');
  });
});

// ── runCoachDetectors — the registry logic (detectors STUBBED) ────────────────
// Override the detector entry points on the global object, then call the real
// registry and read back its output (+ the options object sleBreachRisk was called with).
function runRegistry(context, scenario) {
  context.state.filtered = [];
  context.state.rows = [];
  let sleOpts;
  context.computeMultiModalLTD = () => scenario.mm || null;
  context.computeSleBreachRisk = (_rows, opts) => { sleOpts = opts; return scenario.sle || null; };
  context.computeAgingBeyondSle = () => scenario.aging || null;
  context.computeBlockerClusters = () => scenario.bc || null;
  context.computeFlowEfficiency = () => scenario.fe || null;
  context.computeFailureDemand = () => scenario.fd || null;
  context.computeAdvisory = (id) => id === 'cfd-dysfunction' ? (scenario.cfd || null) : null;   // { signals:[{kind:'wip-creep',...}], windowDays } | null
  context.computeWeeklyThroughputStability = () => scenario.stab || { level: null };
  context.computeDemandCapability = () => scenario.dc || null;
  context.computeAbandonedSignals = () => scenario.ab || null;
  context.computeBlockerClusteringCost = () => scenario.bcc || null;
  const result = context.runCoachDetectors();
  return structuredClone({ result, sleOpts });
}

const wipCreepCfd = { signals: [{ kind: 'wip-creep', startWip: 4, endWip: 10, growth: 6, days: 42 }], windowDays: 42 };
const entry = (run, cardId) => run.result.find(r => r.cardId === cardId);

describe('runCoachDetectors — mapping, severity, ordering, guards', () => {
  test('every fired detector maps to its card id', () => {
    const { result } = runRegistry(load(), {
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
    assert.deepStrictEqual(new Set(result.map(r => r.cardId)), new Set(CARD_IDS));
    // Pin the one entry the registry transforms: wipCreep carries the extracted wip-creep
    // signal fields coachSignalDetail renders (the find() result), not an empty/wrong payload.
    const w = result.find(r => r.cardId === 'wipCreep');
    assert.strictEqual(w.signal.startWip, 4);
    assert.strictEqual(w.signal.endWip, 10);
    assert.strictEqual(w.signal.days, 42);
  });

  test('a detector that returns null / not-fired is omitted', () => {
    const { result } = runRegistry(load(), {
      mm: null,
      sle: { fires: false },          // computed but below the breach threshold
      fd: { fires: false },
      cfd: null,
      stab: { level: 'stable', pct: 10 },
      dc: { band: 'green' },
      ab: { primary: 'none' },
    });
    assert.deepStrictEqual(result, []);
  });

  test('severity is graded off the signal level/band, not a fixed card value', () => {
    const context = load();
    const variable = runRegistry(context, { stab: { level: 'variable', pct: 30 } });
    assert.strictEqual(entry(variable, 'throughputInstability').severity, 'warn');
    const unstable = runRegistry(context, { stab: { level: 'unstable', pct: 70 } });
    assert.strictEqual(entry(unstable, 'throughputInstability').severity, 'alert');
    const amber = runRegistry(context, { cfd: wipCreepCfd, dc: { band: 'amber' } });
    assert.strictEqual(entry(amber, 'demandOverCapability').severity, 'warn');
    const red = runRegistry(context, { cfd: wipCreepCfd, dc: { band: 'red' } });
    assert.strictEqual(entry(red, 'demandOverCapability').severity, 'alert');
  });

  test('agingBeyondSle grades to alert when any item crossed p95, else warn', () => {
    // act>0 -> alert (an item WILL breach unless finished now); act=0 (watch only) -> warn.
    const context = load();
    const act = runRegistry(context, { aging: { fires: true, act: 1, watch: 0 } });
    assert.strictEqual(entry(act, 'agingBeyondSle').severity, 'alert');
    const watchOnly = runRegistry(context, { aging: { fires: true, act: 0, watch: 3 } });
    assert.strictEqual(entry(watchOnly, 'agingBeyondSle').severity, 'warn');
  });

  test('lowFlowEfficiency grades to alert below 10% (Act), else warn (Watch)', () => {
    // level 'act' (FE < 10%) -> alert; level 'watch' (10 to <15%) -> warn. The registry grades
    // off signal.level, not the card's static severity (which is 'warn').
    const context = load();
    const act = runRegistry(context, { fe: { fires: true, pct: 8, n: 12, level: 'act' } });
    assert.strictEqual(entry(act, 'lowFlowEfficiency').severity, 'alert');
    const watch = runRegistry(context, { fe: { fires: true, pct: 12, n: 12, level: 'watch' } });
    assert.strictEqual(entry(watch, 'lowFlowEfficiency').severity, 'warn');
  });

  test('demandOverCapability needs a CONCURRENT wip-creep (the sustained AND guard)', () => {
    // band red but NO wip-creep signal -> NOT sustained -> omitted.
    const context = load();
    const alone = runRegistry(context, { cfd: null, dc: { band: 'red' } });
    assert.strictEqual(entry(alone, 'demandOverCapability'), undefined);
    // band red WITH wip-creep -> fires.
    const sustained = runRegistry(context, { cfd: wipCreepCfd, dc: { band: 'red' } });
    assert.ok(entry(sustained, 'demandOverCapability'));
  });

  test('alerts are ordered before warns', () => {
    // multiModal fires as a WARN and is pushed FIRST; sle fires as an ALERT, pushed later.
    // Without the alerts-first sort the warn would lead — so result[0] proves the sort.
    const { result } = runRegistry(load(), {
      mm: { fires: true, primary: 'bimodal', bimodal: { modeCount: 2 } },
      sle: { fires: true },
    });
    assert.strictEqual(result[0].severity, 'alert');
    assert.strictEqual(result[0].cardId, 'sleBreachRisk');
    assert.strictEqual(result[result.length - 1].severity, 'warn');
  });

  test('sleBreachRisk is called with only the trend window (frozen data-derived baseline contract)', () => {
    const context = load();
    const { sleOpts } = runRegistry(context, { sle: { fires: true } });
    // Exactly { windowDays }: any target or confidence option would couple the gate to state.sleConfidence.
    assert.deepStrictEqual(sleOpts, { windowDays: context.state.trendWindowDays });
  });
});

// ── coachVizFor — the per-card glyph never collapses to invisible bars ─────────
// REGRESSION: throughputInstability fed coachVizBars its FULL weeks history
// uncapped; coachVizBars splits a fixed 52px across the bars, so 18+ weeks drove
// the per-bar width NEGATIVE and the glyph rendered as empty rects ("delivery
// rate swings a lot" had no icon on a long-history board). The cap keeps every
// bar positive. Revert the .slice(-COACH_BARS_MAX) -> a negative width reappears -> RED.
describe('coachVizFor — long-history glyphs stay visible', () => {
  test('throughputInstability viz has no non-positive-width bars on a 42-week board', () => {
    // 42 real-shaped weekly counts (the anonymised board's span) — uncapped, the
    // bug yields width="-1.7" rects.
    const weeks = Array.from({ length: 42 }, (_, i) => (i % 5) + 1);
    const svg = String(load().coachVizFor({ cardId: 'throughputInstability', signal: { level: 'unstable', pct: 55, weeks } }));
    assert.ok(svg.includes('<rect'), 'a fired card must draw a glyph, never an empty cell');
    // The defect signature: any negative-width bar. None may survive the cap.
    const widths = [...svg.matchAll(/width="(-?[\d.]+)"/g)].map((m) => parseFloat(m[1]));
    assert.ok(widths.length > 0, 'bars are drawn');
    assert.ok(Math.min(...widths) > 0, 'every bar width is positive');
  });
});

// The postCommitAbandon donut must draw the figure the DETAIL LINE names,
// not whichever number happens to be present. `composition` is populated whenever there
// are >=4 abandoned items, even when `primary` is 'trend' (its share fell below the
// concentration threshold) -- so the donut must gate on primary, mirroring the detail-line
// renderer's own guard (coachSignalDetail, `s.primary === 'composition'`).
// Mutation-proof: revert the primary gate -> the donut reads composition.share (40) instead
// of s.rate (15) -> the extracted pct below reads 40 -> RED.
describe('coachVizFor — postCommitAbandon donut matches the named figure', () => {
  test('primary "trend" draws the rate donut, not composition.share', () => {
    const signal = {
      count: 4, rate: 15, primary: 'trend', trend: { direction: 'up' },
      composition: { kind: 'type', key: 'Bug', share: 40 },   // present but NOT primary
    };
    const svg = String(load().coachVizFor({ cardId: 'postCommitAbandon', signal }));
    // Precondition: a donut is actually drawn (a fired card must never fall back to '').
    const m = svg.match(/stroke-dasharray="([\d.]+) ([\d.]+)"/);
    assert.notStrictEqual(m, null, 'signal has count+rate -> a donut arc must render');
    const [, dashStr, restStr] = m;
    const pct = (100 * parseFloat(dashStr)) / (parseFloat(dashStr) + parseFloat(restStr));
    // Detail line for primary:'trend' quotes `s.rate` (the case in coachSignalDetail) -- the
    // donut must match it, not the unrelated composition.share sitting on the same signal.
    assert.strictEqual(Math.round(pct), 15, 'donut arc must reflect s.rate (15), not composition.share (40)');
  });
});
