import { test, expect } from '@playwright/test';
import { sharedPageDescribe, INDEX_HTML } from './_helpers';

// Blocker Clustering over a window: the pure core (clusterBlockedEpisodes) and the
// cost detector (computeBlockerClusteringCost), driven
// with hand-built rows at fixed ms epochs and explicit windows so nothing here depends on
// the wall clock. Every expected figure is hand-worked in the fixture comments; a value the
// code disagrees with is a code defect, not a reason to move the oracle.
//
// Moved to scripts/lib/blocker-clustering.test.mjs: the cohort, window-edge, cause, dependency,
// default-window, corrupt-interval and no-window tests, and the cause-sources golden master. The two tests
// that stay here, the per-cluster range golden master and the cost detector's 14-day line, keep identical
// Node copies there, so the same literals run in the browser and in Node.

const DAY = 86_400_000;
// Fixed epoch base (2025-01-01T00:00:00Z); every date below is an offset in days from it.
const T0 = Date.UTC(2025, 0, 1);
const d = (days: number) => T0 + days * DAY;

// A row shaped like a live-pull row: labels, and the row.flow.blocked blob that jiraFlagsToBlockedIntervals
// attaches (only `intervals` and `currentlyFlagged` are read; the kept rows are never flagged).
function row(key: string, opts: { labels?: string[]; intervals?: any; noHistory?: boolean } = {}) {
  const flow: any = {};
  if (!opts.noHistory) {
    flow.blocked = { available: true, intervals: opts.intervals, currentlyFlagged: false };
  }
  return { key, labels: opts.labels || [], status: 'In Progress', flow };
}

// causeTags is the empty map the page-side functions receive here.
async function cluster(page: any, rows: any[], win: { from: number; to: number }) {
  return page.evaluate(({ rows, win }: any) => {
    const w = { from: new Date(win.from), to: new Date(win.to) };
    const out = clusterBlockedEpisodes(rows, w, {});
    // Rows are not serialisable back across evaluate (cyclic); replace with keys. An episode
    // that fans out to several clusters (or a blocker ranking) is visited more than once, so
    // the strip must be idempotent.
    const strip = (e: any) => { if (e.row && typeof e.row === 'object') e.row = e.row.key; };
    if (out.clusters) out.clusters.forEach((c: any) => c.episodes.forEach(strip));
    if (out.blockers) out.blockers.forEach((b: any) => b.episodes.forEach(strip));
    return out;
  }, { rows, win });
}

sharedPageDescribe('clusterBlockedEpisodes — the Blocker Clustering core', async (page) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
}, (getPage) => {
  test('golden master: per-cluster range and median', async () => {
    const page = getPage();
    // Cluster A lengths [1, 2, 3, 10] days: shortest 1, median 2.5 (linear interpolation
    // between the two middle values), longest 10, total 16.
    // Cluster B lengths [4, 4, 4]: shortest 4, median 4, longest 4, total 12.
    // Cluster C a single 7-day episode: all three figures 7.
    // Cluster D five half-day episodes: the MOST episodes but the fewest days (2.5), so it
    // ranks last; ranking by count would put it first.
    // Ranking by total days: A (16), B (12), C (7), D (2.5).
    const rows = [
      row('a1', { labels: ['A'], intervals: [{ start: d(0), end: d(1) }] }),
      row('a2', { labels: ['A'], intervals: [{ start: d(0), end: d(2) }] }),
      row('a3', { labels: ['A'], intervals: [{ start: d(0), end: d(3) }] }),
      row('a4', { labels: ['A'], intervals: [{ start: d(0), end: d(10) }] }),
      row('b1', { labels: ['B'], intervals: [{ start: d(0), end: d(4) }] }),
      row('b2', { labels: ['B'], intervals: [{ start: d(0), end: d(4) }] }),
      row('b3', { labels: ['B'], intervals: [{ start: d(0), end: d(4) }] }),
      row('c1', { labels: ['C'], intervals: [{ start: d(0), end: d(7) }] }),
      row('d1', { labels: ['D'], intervals: [1, 2, 3, 4, 5].map(n => ({ start: d(n), end: d(n) + DAY / 2 })) }),
    ];
    const out = await cluster(page, rows, { from: d(0), to: d(30) });
    expect(out.clusters.map((c: any) => c.key)).toEqual(['A', 'B', 'C', 'D']);
    const [A, B, C, D] = out.clusters;
    expect(D.count).toBe(5);
    expect(D.totalDays).toBeCloseTo(2.5, 6);
    expect(A.count).toBe(4);
    expect(A.shortest).toBeCloseTo(1, 6);
    expect(A.median).toBeCloseTo(2.5, 6);
    expect(A.longest).toBeCloseTo(10, 6);
    expect(A.totalDays).toBeCloseTo(16, 6);
    expect(B.median).toBeCloseTo(4, 6);
    expect(B.totalDays).toBeCloseTo(12, 6);
    expect(C.shortest).toBeCloseTo(7, 6);
    expect(C.median).toBeCloseTo(7, 6);
    expect(C.longest).toBeCloseTo(7, 6);
    expect(out.episodeDaysTotal).toBeCloseTo(37.5, 6);

    // A tie on total days is broken by count, then by key.
    const tie = await cluster(page, [
      row('p', { labels: ['P'], intervals: [{ start: d(0), end: d(6) }] }),
      row('q1', { labels: ['Q'], intervals: [{ start: d(0), end: d(3) }] }),
      row('q2', { labels: ['Q'], intervals: [{ start: d(0), end: d(3) }] }),
      row('r', { labels: ['R'], intervals: [{ start: d(0), end: d(6) }] }),
    ], { from: d(0), to: d(30) });
    expect(tie.clusters.map((c: any) => c.key)).toEqual(['Q', 'P', 'R']);
  });
});

test.describe('computeBlockerClusteringCost — the coach detector', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();
  });

  async function cost(page: any, rows: any[], win: { from: number | null; to: number | null } | null) {
    return page.evaluate(({ rows, win }: any) => {
      const w = win ? { from: win.from == null ? null : new Date(win.from), to: win.to == null ? null : new Date(win.to) } : null;
      const out = computeBlockerClusteringCost(rows, w);
      if (out && out.clusters) out.clusters.forEach((c: any) => c.episodes.forEach((e: any) => { e.row = e.row.key; }));
      return out;
    }, { rows, win });
  }

  test('cost detector: null when unavailable, null with no cluster, null at 13.9 days, fires at 14 with top equal to clusters[0]', async ({ page }) => {
    const win = { from: d(0), to: d(30) };
    expect(await cost(page, [row('csv', { noHistory: true })], win)).toBeNull();
    expect(await cost(page, [row('a', { intervals: [{ start: d(0), end: d(3) }] })], null)).toBeNull();
    // Available but no episode touches the window: a clean live board must not throw.
    expect(await cost(page, [row('quiet', { labels: ['x'], intervals: [{ start: d(40), end: d(42) }] })], win)).toBeNull();
    // 13.9 days on the costliest cause: below the house line.
    expect(await cost(page, [row('almost', { labels: ['x'], intervals: [{ start: d(0), end: d(0) + 13.9 * DAY }] })], win)).toBeNull();
    // Exactly 14: fires, and top is the costliest cluster.
    const fired = await cost(page, [
      row('big', { labels: ['dependency'], intervals: [{ start: d(0), end: d(14) }] }),
      row('small', { labels: ['vendor'], intervals: [{ start: d(0), end: d(2) }] }),
    ], win);
    expect(fired.fires).toBe(true);
    expect(fired.top.key).toBe('dependency');
    expect(fired.top).toEqual(fired.clusters[0]);
    expect(fired.top.totalDays).toBeCloseTo(14, 6);
  });
});
