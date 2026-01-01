import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Pure pins for swarmColumnPoints — the aging chart's deterministic bee-swarm
// (the centre-out fan's successor). Coincident/near ages in one stage column
// spread horizontally so every dot stays a distinct click target (one dot = one
// item, click-to-detail intact) WITHOUT an RNG: placement derives from a total
// sort order (age asc, key asc) + greedy first-free-slot search in PIXEL space,
// so identical inputs always produce identical points (live re-renders shift only
// because `now` ticks the ages — the determinism contract is pinned HERE, on the
// pure helper, not on live re-renders).
//
// Mutation-proof: introduce randomness into the offset → the deep-equal
// determinism assert fails; drop the pixel collision check → the pairwise
// no-overlap assert fails; let offsets escape the band → the ±0.38 bound fails;
// break the spill cycling → the bounded-multiplicity assert fails.

// Mirror of the swarm's geometry derivation, used to phrase the invariants in
// pixels (the space the collision contract is defined in).
const geomOf = (g: { plotW: number; plotH: number; nCols: number; radius: number }, yTop: number) => {
  const pxPerCol = g.plotW / g.nCols;
  const pxPerDay = g.plotH / yTop;
  const D = 2 * g.radius + 1;
  const step = D / pxPerCol;
  const kMax = Math.max(1, Math.floor(0.38 / step));
  return { pxPerCol, pxPerDay, D, step, slots: 2 * kMax + 1 };
};

test.describe('swarmColumnPoints — deterministic pixel-space bee-swarm', () => {
  test('no two dots overlap in pixel space, offsets stay inside the column, output is deterministic', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const GEOM = { plotW: 860, plotH: 300, nCols: 3, radius: 4 };
    const DENSE = { plotW: 860, plotH: 300, nCols: 3, radius: 3 };

    const r = await page.evaluate(({ GEOM, DENSE }) => {
      const item = (key: string, age: number) => ({
        key, age, row: { key }, estimated: false, includesLive: true, status: 'In Progress',
      });

      // (1) Five identical ages → all placed, distinct x, centred symmetrically.
      const five = { name: 'S', items: ['A', 'B', 'C', 'D', 'E'].map(k => item(k, 10)) } as AgingColumn;
      const fiveOut = swarmColumnPoints(five, 2, 100, GEOM);

      // (2) A realistic dense pile — 34 items bunched between 95 and 110 days
      // (the anonymised board's "In Progress (34)" shape) at the dense-column
      // radius. The failure mode: these overlap.
      const dense = { name: 'S', items: Array.from({ length: 34 }, (_, i) =>
        item(`K-${String(i).padStart(2, '0')}`, 95 + (i % 16))) } as AgingColumn;
      const denseOut = swarmColumnPoints(dense, 0, 130, DENSE);

      // (3) A same-age pile WIDER than the band's slot count → spill: bounded,
      // even reuse of slots rather than a crossed separator.
      const pile = { name: 'S', items: Array.from({ length: 60 }, (_, i) =>
        item(`P-${String(i).padStart(2, '0')}`, 7)) } as AgingColumn;
      const pileOut = swarmColumnPoints(pile, 1, 50, DENSE);

      // (4) Far-apart ages → no horizontal displacement at all.
      const far = { name: 'S', items: [item('A', 1), item('B', 60)] } as AgingColumn;
      const farOut = swarmColumnPoints(far, 1, 100, GEOM);

      // (6) Pathological column count: one dot-diameter exceeds the whole band
      // (step would be 9/(860/60) ≈ 0.63 unclamped). The pitch clamp must keep
      // every offset — including spill — inside ±0.38, or Math.round(p.x)
      // column recovery breaks.
      const many = { name: 'S', items: ['A', 'B', 'C', 'D', 'E'].map(k => item(k, 10)) } as AgingColumn;
      const manyOut = swarmColumnPoints(many, 5, 100, { plotW: 860, plotH: 300, nCols: 60, radius: 4 });

      // (5) Determinism: same inputs twice → byte-identical output.
      const again = swarmColumnPoints(five, 2, 100, GEOM);

      return {
        fiveOffsets: fiveOut.map((p: any) => p.x - 2),
        fiveYs: fiveOut.map((p: any) => p.y),
        fiveKeys: fiveOut.map((p: any) => p.key),
        densePts: denseOut.map((p: any) => ({ off: p.x - 0, y: p.y })),
        pileOffsets: pileOut.map((p: any) => p.x - 1),
        farOffsets: farOut.map((p: any) => p.x - 1),
        manyOffsets: manyOut.map((p: any) => p.x - 5),
        deterministic: JSON.stringify(fiveOut) === JSON.stringify(again),
      };
    }, { GEOM, DENSE });

    // (1) Five equal ages: distinct offsets, symmetric about the centre (the
    // centre-out slot order 0,+1,−1,+2,−2 sums to ~0), all in-band.
    expect(new Set(r.fiveOffsets.map((o: number) => o.toFixed(6))).size).toBe(5);
    expect(Math.abs(r.fiveOffsets.reduce((a: number, b: number) => a + b, 0))).toBeLessThan(1e-9);
    expect(r.fiveYs).toEqual([10, 10, 10, 10, 10]);
    // Equal ages tie-break on key — a total order, no RNG.
    expect(r.fiveKeys).toEqual(['A', 'B', 'C', 'D', 'E']);

    // (2) THE CONTRACT — pairwise pixel distance ≥ dot diameter for the
    // dense realistic pile: every dot is a reachable, un-occluded click target.
    const g = geomOf(DENSE, 130);
    for (let i = 0; i < r.densePts.length; i++) {
      for (let j = i + 1; j < r.densePts.length; j++) {
        const dx = (r.densePts[i].off - r.densePts[j].off) * g.pxPerCol;
        const dy = (r.densePts[i].y - r.densePts[j].y) * g.pxPerDay;
        expect(Math.sqrt(dx * dx + dy * dy)).toBeGreaterThanOrEqual(g.D - 1e-6);
      }
    }
    // …and the swarm never escapes the column band.
    r.densePts.forEach((p: any) => expect(Math.abs(p.off)).toBeLessThanOrEqual(0.38 + 1e-9));

    // (3) Spill stays in-band, uses every slot, and reuses them evenly
    // (multiplicity ≤ ceil(pile / slots)).
    const gp = geomOf(DENSE, 50);
    const counts = new Map<string, number>();
    r.pileOffsets.forEach((o: number) => {
      expect(Math.abs(o)).toBeLessThanOrEqual(0.38 + 1e-9);
      const k = o.toFixed(6);
      counts.set(k, (counts.get(k) || 0) + 1);
    });
    expect(counts.size).toBe(gp.slots);
    const maxMult = Math.max(...Array.from(counts.values()));
    expect(maxMult).toBeLessThanOrEqual(Math.ceil(60 / gp.slots));

    // (4) Far-apart ages don't move.
    expect(r.farOffsets).toEqual([0, 0]);

    // (6) Pitch clamp under a pathological column count: every offset in-band.
    r.manyOffsets.forEach((o: number) => expect(Math.abs(o)).toBeLessThanOrEqual(0.38 + 1e-9));

    // (5) Identical inputs → identical output, byte for byte.
    expect(r.deterministic).toBe(true);
  });
});
