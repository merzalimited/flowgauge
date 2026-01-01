import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// 05a supplies formatScopeDate, which a finding's window is written with, 12a the aging card's sentence, and 20 plural. 07b loads a media query at its top level;
// nothing here renders, so the query is a stub.
const source = ['00-safe-html', '05a-chart-date-controls', '07b-coach', '12a-aging-results', '20-helpers'].map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { COACH_CARDS, coachMoveFor, coachSignalDetail } = vm.runInNewContext(
  `${source}\n;({ COACH_CARDS, coachMoveFor, coachSignalDetail })`,
  { window: { matchMedia: () => ({ addEventListener() {} }) } },
);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const plain = value => structuredClone(value);

// (browser wiring: tests/sync-seam-lockstep.spec.ts)
describe('COACH_CARDS / coachMoveFor / coachSignalDetail — coach-card lockstep', () => {
  // Minimal non-crashing signal shape per card, enough for each function's own
  // switch branch to run without throwing (same field names coach-cards.spec.ts
  // already proves against real coachSignalDetail output for these cards). A
  // card added to COACH_CARDS with no entry here throws when exercised below —
  // still a RED failure; it just means the new card's own fixture (+ its own
  // coachSignalDetail spec) needs adding alongside its coach.js branches.
  const CARD_SIGNAL = {
    multiModalLTD: { primary: 'bimodal', bimodal: { modeCount: 2 } },
    sleBreachRisk: { targetDays: 7, priorAttainment: 88, currAttainment: 79, targetPct: 85, period: 'week' },
    agingBeyondSle: { watch: 2, act: 1, p85: 14, p95: 28, oldest: 41 },
    agingBlockerCluster: { standingCount: 3, standingDays: 14, oldest: 41, clusterBy: 'label', rankBy: 'count', top: { key: 'dependency', count: 5 } },
    lowFlowEfficiency: { pct: 8.4, n: 23, healthy: 40 },
    failureDemandSpike: { priorShare: 12, currShare: 22, period: 'week' },
    wipCreep: { startWip: 4, endWip: 10, days: 42 },
    throughputInstability: { level: 'variable', pct: 38 },
    demandOverCapability: { arrivalRate: 4.25, throughputRate: 2.1, band: 'red', period: 'week' },
    postCommitAbandon: { count: 8, rate: 25, primary: 'composition', composition: { kind: 'type', key: 'Bug', share: 60 } },
    blockerClusteringCost: { episodeCount: 3, episodeDaysTotal: 35, window: { from: '2024-12-22T00:00:00Z', to: '2025-01-20T23:59:59Z' }, top: { key: 'dependency', count: 2, totalDays: 35, longest: 20 }, clusters: [{ key: 'dependency', totalDays: 35 }, { key: 'vendor', totalDays: 15 }] },
  };

  test('every COACH_CARDS id has a non-default coachMoveFor branch', () => {
    const ids = Object.keys(COACH_CARDS);
    // An id that isn't a real card falls through both functions' default arm —
    // this is the exact sentinel a forgotten branch would also fall through to.
    const fallback = plain(coachMoveFor({ cardId: '__not-a-real-card__', signal: {} }));
    const results = ids.map(id => ({
      id,
      move: plain(coachMoveFor({ cardId: id, signal: CARD_SIGNAL[id] || {} })),
    }));

    assert.ok(ids.length > 0);   // sanity: not a vacuous pass
    for (const r of results) {
      assert.notDeepEqual(r.move, fallback, `${r.id} must not fall through to coachMoveFor's default branch`);
    }
  });

  test('every COACH_CARDS id has a non-default coachSignalDetail branch', () => {
    const ids = Object.keys(COACH_CARDS);
    const fallback = coachSignalDetail('__not-a-real-card__', {});
    const results = ids.map(id => ({
      id,
      detail: coachSignalDetail(id, CARD_SIGNAL[id] || {}),
    }));

    assert.ok(ids.length > 0);
    for (const r of results) {
      assert.notEqual(r.detail, fallback, `${r.id} must not fall through to coachSignalDetail's default branch ('')`);
      assert.ok(r.detail.length > 0, `${r.id} detail line must be non-empty`);
    }
  });
});
