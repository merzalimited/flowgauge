import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// 05a supplies formatScopeDate, which a finding's window is written with, and 20 plural. 07b loads a media query at its top level;
// nothing here renders, so the query is a stub.
const source = ['00-safe-html', '05a-chart-date-controls', '07b-coach', '20-helpers'].map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const { getCoachCard, COACH_GUIDES, coachSignalDetail } = vm.runInNewContext(
  `${source}\n;({ getCoachCard, COACH_GUIDES, coachSignalDetail })`,
  { window: { matchMedia: () => ({ addEventListener() {} }) } },
);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const card = id => structuredClone(getCoachCard(id));

// ── AI Flow Coach — Layer 2 (card pack), pure ─────────────────────────────────
// (browser wiring and the registry: tests/coach-cards.spec.ts)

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
});
