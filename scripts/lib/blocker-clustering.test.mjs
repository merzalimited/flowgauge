import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

process.env.TZ = 'Europe/London';

// Pieces in the build's concatenation order: 01e supplies the Usage constants 03 reads, 02d the percentile the cluster ranges use, 02h supplies isGithubRow, 00a getBlockedTime, 03 the state the
// default arguments read and 07 the clustering. 03 also reads IS_DESKTOP, which 01-live-connect supplies; the sandbox stands in
// for the web build, where it is false. 05 supplies flaggedWipRows, which the detector spec stubs to
// identity (the items passed in ARE the flagged-WIP cohort), so it is stubbed the same way here.
const source = ['01e-usage-model', '02c-transition-flow', '02d-percentiles', '02f-date-calculations', '02g-workflow-classification', '02h-normalized-issues', '03b-settings-restoration',
  '00a-live-issue-mapping', '03-state', '07-breakdown'].map(name => readFileSync(resolve(`src/script/${name}.js`), 'utf8')).join('\n');
const sandbox = { window: {}, structuredClone, IS_DESKTOP: false };
const { clusterBlockedEpisodes, computeBlockerClustering, computeBlockerClusteringCost, computeBlockerClusters, latestBlockedEventMs } = vm.runInNewContext(
  `${source}\nfunction flaggedWipRows(rows) { return rows; }\n;({ clusterBlockedEpisodes, computeBlockerClustering, computeBlockerClusteringCost, computeBlockerClusters, latestBlockedEventMs })`,
  sandbox,
);

const DAY = 86_400_000;
// Fixed epoch base (2025-01-01T00:00:00Z); every date below is an offset in days from it.
const T0 = Date.UTC(2025, 0, 1);
const d = days => T0 + days * DAY;

// A row shaped like a live-pull row: labels, status, and the row.flow.blocked blob that
// jiraFlagsToBlockedIntervals attaches (only `intervals` and `currentlyFlagged` are read).
function row(key, opts = {}) {
  const flow = {};
  if (!opts.noHistory) {
    flow.blocked = { available: true, intervals: opts.intervals, currentlyFlagged: !!opts.currentlyFlagged };
    // The pull-time dependency read rides the blocked blob; absent means "links unavailable".
    if ('links' in opts) flow.blocked.links = opts.links;
  }
  return { key, labels: opts.labels || [], status: opts.status || 'In Progress', flow };
}

const toWindow = win => (win ? { from: win.from == null ? null : new Date(win.from), to: win.to == null ? null : new Date(win.to) } : null);

// Rows are replaced by their keys before the result is cloned into this realm; an episode that fans out to several
// clusters (or a blocker ranking) is visited more than once, so the strip must be idempotent.
const strip = e => { if (e.row && typeof e.row === 'object') e.row = e.row.key; };
function stripRows(out) {
  if (out && out.clusters) out.clusters.forEach(c => c.episodes.forEach(strip));
  if (out && out.blockers) out.blockers.forEach(b => b.episodes.forEach(strip));
  return structuredClone(out);
}

function cluster(rows, win, causeTags = {}) {
  const w = toWindow(win);
  return stripRows(w ? clusterBlockedEpisodes(rows, w, causeTags) : computeBlockerClustering(rows, null, causeTags));
}

function cost(rows, win) {
  return stripRows(computeBlockerClusteringCost(rows, toWindow(win)));
}

// Same tolerance as toBeCloseTo(expected, digits): half a unit in the last digit.
function closeTo(actual, expected, digits) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} should be close to ${expected}`);
}

// Browser wiring: tests/blocker-clustering-episodes.spec.ts keeps its own copies of the golden master and the cost
// detector's 14-day line, so the same literals run in the browser as well as here.
describe('clusterBlockedEpisodes — the Blocker Clustering core', () => {
  test('open is read from the interval mark, with the last-interval fallback only for unmarked snapshots', () => {
    const rows = [
      // Marked by the reconstruction: the open interval carries open:true.
      row('twice', { labels: ['x'], intervals: [{ start: d(0), end: d(2) }, { start: d(5), end: d(9), open: true }], currentlyFlagged: true }),
      // Re-flagged AFTER completion: currentlyFlagged is true but the only recorded interval was
      // closed by a flag remove (open:false); position must not make it "still blocked".
      row('reflagged', { labels: ['x'], intervals: [{ start: d(1), end: d(3), open: false }], currentlyFlagged: true }),
      // Unmarked (a snapshot saved before the mark existed): fall back to last-of-flagged.
      row('legacy', { labels: ['x'], intervals: [{ start: d(4), end: d(6) }, { start: d(7), end: d(8) }], currentlyFlagged: true }),
      row('cleared', { labels: ['x'], intervals: [{ start: d(1), end: d(3) }], currentlyFlagged: false }),
    ];
    const out = cluster(rows, { from: d(0), to: d(30) });
    const eps = out.clusters[0].episodes;
    const opens = key => eps.filter(e => e.row === key).map(e => e.open).sort();
    assert.deepEqual(opens('twice'), [false, true]);
    assert.deepEqual(opens('reflagged'), [false]);
    assert.deepEqual(opens('legacy'), [false, true]);
    assert.deepEqual(opens('cleared'), [false]);
    assert.equal(out.openCount, 2);
  });

  test('no rows: computeBlockerClustering reports reason no-rows, never the CSV explanation', () => {
    const out = structuredClone(computeBlockerClustering([], { from: new Date(0), to: new Date(1) }));
    assert.equal(out.available, false);
    assert.equal(out.reason, 'no-rows');
  });

  test('cohort: delivered, cleared, open and in-flight episodes all count; rows without flag history contribute nothing; available is false when no row has any', () => {
    const rows = [
      // Delivered item, one cleared episode day 2 to day 5 (3 days).
      row('A', { labels: ['dependency'], status: 'Done', intervals: [{ start: d(2), end: d(5) }] }),
      // In-flight item, still flagged: episode day 10 to the pull-time cap day 14 (4 days).
      row('B', { labels: ['dependency'], intervals: [{ start: d(10), end: d(14) }], currentlyFlagged: true }),
      // In-flight item, flag cleared: day 1 to day 3 (2 days).
      row('C', { labels: ['vendor'], intervals: [{ start: d(1), end: d(3) }] }),
      // A row with no blocked-time blob at all (CSV shape) contributes nothing.
      row('D', { labels: ['dependency'], noHistory: true }),
      // A row with history but never flagged: no episode, but it proves availability.
      row('E', { labels: ['dependency'], intervals: [] }),
    ];
    const out = cluster(rows, { from: d(0), to: d(30) });
    assert.strictEqual(out.available, true);
    assert.strictEqual(out.episodeCount, 3);
    assert.strictEqual(out.itemCount, 3);
    assert.strictEqual(out.openCount, 1);
    assert.strictEqual(out.malformed, 0);
    assert.deepStrictEqual(out.clusters.map(c => c.key), ['dependency', 'vendor']);
    assert.deepStrictEqual(out.clusters[0].episodes.map(e => e.row).sort(), ['A', 'B']);

    const none = cluster([row('D', { noHistory: true })], { from: d(0), to: d(30) });
    assert.strictEqual(none.available, false);
    assert.deepStrictEqual(none.clusters, []);
  });

  test('window edges: overlap is inclusive at both bounds, a null bound is open, and an episode is measured in full', () => {
    const rows = [
      row('endsAtFrom', { labels: ['x'], intervals: [{ start: d(5), end: d(10) }] }),        // end === from: counts
      row('startsAtTo', { labels: ['x'], intervals: [{ start: d(40), end: d(45) }] }),        // start === to: counts
      row('endsBefore', { labels: ['x'], intervals: [{ start: d(5), end: d(10) - 1 }] }),     // 1 ms before from: out
      row('startsAfter', { labels: ['x'], intervals: [{ start: d(40) + 1, end: d(45) }] }),   // 1 ms after to: out
      row('long', { labels: ['long'], intervals: [{ start: d(0), end: d(40) }] }),            // 40 days, began before
    ];
    const out = cluster(rows, { from: d(10), to: d(40) });
    const x = out.clusters.find(c => c.key === 'x');
    assert.deepStrictEqual(x.episodes.map(e => e.row).sort(), ['endsAtFrom', 'startsAtTo']);
    const long = out.clusters.find(c => c.key === 'long');
    closeTo(long.totalDays, 40, 6);          // whole episode, never clipped to the window
    assert.strictEqual(long.episodes[0].beganBeforeWindow, true);
    assert.strictEqual(out.beganBeforeCount, 2);               // 'long' and 'endsAtFrom' both began before day 10
    assert.strictEqual(out.episodeCount, 3);

    // A null bound is open on that side: from only.
    const fromOnly = cluster(rows, { from: d(41), to: null });
    assert.strictEqual(fromOnly.episodeCount, 2);              // startsAtTo (ends 45) and startsAfter (ends 45)
    // Both bounds null: everything.
    const all = cluster(rows, { from: null, to: null });
    assert.strictEqual(all.episodeCount, 5);
  });

  test('golden master: per-cluster range and median', () => {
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
    const out = cluster(rows, { from: d(0), to: d(30) });
    assert.deepStrictEqual(out.clusters.map(c => c.key), ['A', 'B', 'C', 'D']);
    const [A, B, C, D] = out.clusters;
    assert.strictEqual(D.count, 5);
    closeTo(D.totalDays, 2.5, 6);
    assert.strictEqual(A.count, 4);
    closeTo(A.shortest, 1, 6);
    closeTo(A.median, 2.5, 6);
    closeTo(A.longest, 10, 6);
    closeTo(A.totalDays, 16, 6);
    closeTo(B.median, 4, 6);
    closeTo(B.totalDays, 12, 6);
    closeTo(C.shortest, 7, 6);
    closeTo(C.median, 7, 6);
    closeTo(C.longest, 7, 6);
    closeTo(out.episodeDaysTotal, 37.5, 6);

    // A tie on total days is broken by count, then by key.
    const tie = cluster([
      row('p', { labels: ['P'], intervals: [{ start: d(0), end: d(6) }] }),
      row('q1', { labels: ['Q'], intervals: [{ start: d(0), end: d(3) }] }),
      row('q2', { labels: ['Q'], intervals: [{ start: d(0), end: d(3) }] }),
      row('r', { labels: ['R'], intervals: [{ start: d(0), end: d(6) }] }),
    ], { from: d(0), to: d(30) });
    assert.deepStrictEqual(tie.clusters.map(c => c.key), ['Q', 'P', 'R']);
  });

  test('cause: labels fan out many-to-many and unlabelled episodes form the no-cause cluster, never a status key', () => {
    const rows = [
      row('multi', { labels: ['dependency', 'vendor'], intervals: [{ start: d(0), end: d(4) }] }),
      row('bare', { labels: [], status: 'Blocked', intervals: [{ start: d(0), end: d(2) }] }),
    ];
    const out = cluster(rows, { from: d(0), to: d(30) });
    const keys = out.clusters.map(c => c.key);
    assert.ok(keys.includes('dependency'));
    assert.ok(keys.includes('vendor'));
    assert.ok(keys.includes('(no cause recorded)'));
    assert.ok(!keys.includes('Blocked'));
    closeTo(out.clusters.find(c => c.key === 'dependency').totalDays, 4, 6);
    closeTo(out.clusters.find(c => c.key === 'vendor').totalDays, 4, 6);
    // Each episode is counted once in the headline figures however many labels it carries.
    assert.strictEqual(out.episodeCount, 2);
    assert.strictEqual(out.itemCount, 2);
    closeTo(out.episodeDaysTotal, 6, 6);
  });

  test('the default window is anchored on the later of the latest flow event and the latest blocked timestamp', () => {
    // A pure helper: the latest interval end across rows, ignoring rows without history.
    const rows = [
      row('a', { labels: ['x'], intervals: [{ start: d(0), end: d(3) }] }),
      row('b', { labels: ['x'], intervals: [{ start: d(10), end: d(40), open: true }] }),
      row('c', { noHistory: true }),
      // A corrupt persisted interval the clustering skips must not move the anchor either.
      row('corrupt', { labels: ['x'], intervals: [{ start: NaN, end: d(4000) }, { start: d(50), end: d(45) }] }),
    ];
    assert.strictEqual(latestBlockedEventMs(rows), d(40));
    assert.strictEqual(latestBlockedEventMs([]), null);
  });

  test('corrupt persisted intervals are skipped and counted', () => {
    const rows = [
      row('missing', { labels: ['x'], intervals: undefined }),
      row('notArray', { labels: ['x'], intervals: 'nope' }),
      row('nan', { labels: ['x'], intervals: [{ start: NaN, end: d(3) }, { start: d(0), end: d(1) }] }),
      row('reversed', { labels: ['x'], intervals: [{ start: d(5), end: d(2) }] }),
    ];
    const out = cluster(rows, { from: d(0), to: d(30) });
    assert.strictEqual(out.malformed, 4);                      // missing, notArray, the NaN interval, the reversed one
    assert.strictEqual(out.episodeCount, 1);                   // only the 1-day interval on 'nan' survives
    assert.strictEqual(Number.isFinite(out.clusters[0].totalDays), true);
    closeTo(out.clusters[0].totalDays, 1, 6);
  });

  test('no window: computeBlockerClustering reports reason no-window and never clusters', () => {
    const rows = [row('a', { labels: ['x'], intervals: [{ start: d(0), end: d(3) }] })];
    const out = cluster(rows, null);
    assert.strictEqual(out.available, false);
    assert.strictEqual(out.reason, 'no-window');
    assert.strictEqual(out.clusters, undefined);

    // And no flag history reports its own reason through the same function.
    const none = structuredClone(computeBlockerClustering([row('csv', { noHistory: true })], { from: new Date(0), to: new Date(1) }));
    assert.strictEqual(none.available, false);
    assert.strictEqual(none.reason, 'no-flag-history');
  });
});

describe('clusterBlockedEpisodes — cause tags and dependencies', () => {
  test('links availability distinguishes unavailable, none, and corrupt', () => {
    const win = { from: d(0), to: d(30) };
    // No row carries a links field: unavailable, nothing fabricated.
    const none = cluster([row('a', { labels: [], intervals: [{ start: d(0), end: d(1) }] })], win);
    assert.deepEqual(none.links, { available: false, itemsWithLinks: 0, itemsUnavailable: 1 });
    assert.deepEqual(none.blockers, []);
    assert.equal(none.malformedLinks, 0);
    // A null links field is the same as absent.
    const nul = cluster([row('a', { labels: [], intervals: [{ start: d(0), end: d(1) }], links: null })], win);
    assert.equal(nul.links.available, false);
    // Links were returned but the item has none: available, zero items with links.
    const empty = cluster([row('a', { labels: [], intervals: [{ start: d(0), end: d(1) }], links: { count: 0, dependsOn: [] } })], win);
    assert.deepEqual(empty.links, { available: true, itemsWithLinks: 0, itemsUnavailable: 0 });
    assert.deepEqual(empty.blockers, []);
    // Corrupt persisted blobs are skipped and counted; a dependsOn entry without a key is skipped
    // without counting the whole row as malformed.
    const corrupt = cluster([
      row('badCount', { labels: [], intervals: [{ start: d(0), end: d(1) }], links: { count: 'x', dependsOn: [] } }),
      row('badList', { labels: [], intervals: [{ start: d(0), end: d(1) }], links: { count: 1, dependsOn: 'nope' } }),
      row('badEntry', { labels: [], intervals: [{ start: d(0), end: d(2) }], links: { count: 2, dependsOn: [{ summary: 'no key' }, { key: 'Z', summary: 'ok' }] } }),
    ], win);
    assert.equal(corrupt.malformedLinks, 2);
    assert.deepEqual(corrupt.links, { available: true, itemsWithLinks: 1, itemsUnavailable: 0 });   // malformed is not "no field"
    assert.deepEqual(corrupt.blockers.map(b => b.key), ['Z']);
    assert.deepEqual(corrupt.clusters.find(c => c.key === '(dependency)').episodes.map(e => e.row), ['badEntry']);
    assert.equal(corrupt.clusters.find(c => c.key === '(no cause recorded)').count, 2);
  });

  test('cause: tags keyed by item key and flag start fan out beside labels and merge with an equal label', () => {
    // 'lab' (2 days, label vendor) is also tagged vendor and legal: ONE vendor cluster with both
    // sources, and a legal cluster. 'bare' (5 days, no label) tagged legal only: legal has 2
    // episodes, 7 days; it leaves the no-cause cluster. 'none' (1 day) has neither: no cause.
    // A tag on the wrong start ('bare@' + d(9)) and a non-array value are ignored.
    const rows = [
      row('lab', { labels: ['vendor'], intervals: [{ start: d(0), end: d(2) }] }),
      row('bare', { labels: [], intervals: [{ start: d(3), end: d(8) }] }),
      row('none', { labels: [], intervals: [{ start: d(4), end: d(5) }] }),
    ];
    const tags = {
      [`lab@${d(0)}`]: ['vendor', 'legal'],
      [`bare@${d(3)}`]: ['legal'],
      [`bare@${d(9)}`]: ['wrong-start'],
      [`none@${d(4)}`]: 'not-an-array',
    };
    const out = cluster(rows, { from: d(0), to: d(30) }, tags);
    const byKey = k => out.clusters.find(c => c.key === k);
    assert.deepStrictEqual(out.clusters.map(c => c.key), ['legal', 'vendor', '(no cause recorded)']);
    assert.strictEqual(byKey('legal').count, 2);
    closeTo(byKey('legal').totalDays, 7, 6);
    assert.deepStrictEqual(byKey('legal').sources, ['tag']);
    assert.strictEqual(byKey('vendor').count, 1);
    assert.deepStrictEqual(byKey('vendor').sources, ['label', 'tag']);
    assert.deepStrictEqual(byKey('(no cause recorded)').episodes.map(e => e.row), ['none']);
    assert.ok(!out.clusters.map(c => c.key).includes('wrong-start'));
    // Each episode carries its id and its tags for the drill-in.
    const labEp = byKey('vendor').episodes[0];
    assert.strictEqual(labEp.id, `lab@${d(0)}`);
    assert.deepStrictEqual(labEp.tags, ['vendor', 'legal']);
    assert.deepStrictEqual(byKey('(no cause recorded)').episodes[0].tags, []);
    // Headline figures count each episode once however many causes it carries.
    assert.strictEqual(out.episodeCount, 3);
    closeTo(out.episodeDaysTotal, 8, 6);
    // No tags at all: the labels-only reading, where no-cause (bare 5d + none 1d = 6 days)
    // outranks vendor (2 days).
    const plain = cluster(rows, { from: d(0), to: d(30) });
    assert.deepStrictEqual(plain.clusters.map(c => c.key), ['(no cause recorded)', 'vendor']);
    assert.strictEqual(plain.clusters[0].count, 2);
  });

  test('dependency: a blocked-by link clusters under (dependency), names the ticket on the episode, and ranks blocking tickets by days caused', () => {
    // A (4 days) waits on X. B (3 days) waits on X and Y. So X: 7 days over 2 episodes on 2
    // items; Y: 3 days over 1. The (dependency) cluster holds both episodes (7 days, source
    // dependency). C carries a link that is not a dependency: no cause. D has no links field
    // at all (unavailable for that row) but the pull as a whole still reports links available.
    const rows = [
      row('A', { labels: [], intervals: [{ start: d(0), end: d(4) }], links: { count: 1, dependsOn: [{ key: 'X', summary: 'Platform upgrade' }] } }),
      row('B', { labels: ['vendor'], intervals: [{ start: d(1), end: d(4) }], links: { count: 2, dependsOn: [{ key: 'X', summary: 'Platform upgrade' }, { key: 'Y', summary: 'Legal review' }] } }),
      row('C', { labels: [], intervals: [{ start: d(0), end: d(1) }], links: { count: 1, dependsOn: [] } }),
      row('D', { labels: [], intervals: [{ start: d(0), end: d(1) }] }),
    ];
    const out = cluster(rows, { from: d(0), to: d(30) }, {});
    assert.deepStrictEqual(out.links, { available: true, itemsWithLinks: 3, itemsUnavailable: 1 });   // D returned no links field
    const dep = out.clusters.find(c => c.key === '(dependency)');
    assert.strictEqual(dep.count, 2);
    closeTo(dep.totalDays, 7, 6);
    assert.deepStrictEqual(dep.sources, ['dependency']);
    assert.deepStrictEqual(dep.episodes.map(e => e.row).sort(), ['A', 'B']);
    assert.deepStrictEqual(dep.episodes.find(e => e.row === 'B').dependsOn.map(x => x.key), ['X', 'Y']);
    // B still clusters under its label too; C and D are no-cause.
    assert.strictEqual(out.clusters.find(c => c.key === 'vendor').count, 1);
    assert.deepStrictEqual(out.clusters.find(c => c.key === '(no cause recorded)').episodes.map(e => e.row).sort(), ['C', 'D']);
    assert.deepStrictEqual(out.clusters.find(c => c.key === '(no cause recorded)').episodes[0].dependsOn, []);
    // The blocking-tickets ranking: X first (7 days, 2 episodes, 2 items), then Y.
    assert.deepStrictEqual(out.blockers.map(b => [b.key, b.summary, b.count, b.itemCount]), [['X', 'Platform upgrade', 2, 2], ['Y', 'Legal review', 1, 1]]);
    closeTo(out.blockers[0].totalDays, 7, 6);
    closeTo(out.blockers[1].totalDays, 3, 6);
    assert.deepStrictEqual(out.blockers[0].episodes.map(e => e.row).sort(), ['A', 'B']);
    // The episode-level figures still count each episode once.
    assert.strictEqual(out.episodeCount, 4);
    closeTo(out.episodeDaysTotal, 9, 6);
  });
});

describe('cause keys and partial link coverage', () => {
  test('a Jira label equal to the dependency key merges into that cluster with both sources, the same rule as a tag equal to a label', () => {
    // Jira labels cannot contain spaces, so "(no cause recorded)" can never be a label; "(dependency)"
    // can, and it means what the cluster means: the team called it a dependency. Disclosed via sources.
    const rows = [
      row('labelled', { labels: ['(dependency)'], intervals: [{ start: d(0), end: d(2) }], links: { count: 0, dependsOn: [] } }),
      row('linked', { labels: [], intervals: [{ start: d(0), end: d(3) }], links: { count: 1, dependsOn: [{ key: 'X', summary: 'x' }] } }),
    ];
    const out = cluster(rows, { from: d(0), to: d(30) });
    const dep = out.clusters.find(c => c.key === '(dependency)');
    assert.equal(dep.count, 2);
    assert.deepEqual(dep.sources, ['dependency', 'label']);
    assert.deepEqual(out.blockers.map(b => [b.key, b.count]), [['X', 1]]);   // only the linked episode names a ticket
  });

  test('in-window items that returned no links field are counted as unavailable even when the pull as a whole has links', () => {
    const rows = [
      row('has', { labels: [], intervals: [{ start: d(0), end: d(2) }], links: { count: 1, dependsOn: [{ key: 'X', summary: 'x' }] } }),
      row('nofield', { labels: [], intervals: [{ start: d(0), end: d(2) }] }),
      row('nullfield', { labels: [], intervals: [{ start: d(0), end: d(2) }], links: null }),
      row('outside', { labels: [], intervals: [{ start: d(40), end: d(42) }] }),   // not in view, not counted
    ];
    const out = cluster(rows, { from: d(0), to: d(30) });
    assert.deepEqual(out.links, { available: true, itemsWithLinks: 1, itemsUnavailable: 2 });
  });
});

describe('golden master: cause sources and the blockers ranking (validate-math)', () => {
  test('hand-worked fractional days: merged label and tag, dependency cluster range, blockers ranking with a duplicated link, window overlap', () => {
    // Window day 0 to day 11.
    //   A 1.5 days (0 to 1.5), waits on X, X again (a duplicated persisted entry), Y
    //   B 2.25 days (2 to 4.25), waits on X
    //   C 0.5 days (1 to 1.5), waits on Y, label legal AND tag legal (one cluster, two sources)
    //   D 2 days (10 to 12): starts inside the window, ends after it, counted in full; no cause
    //   E 1 day (20 to 21): starts after the window, excluded
    // Blockers: X = A + B = 3.75 days, 2 episodes, 2 items; Y = A + C = 2.0 days, 2 episodes, 2 items.
    //   A's duplicated X entry must count A once under X.
    // (dependency) = A, B, C: lengths [0.5, 1.5, 2.25] -> total 4.25, shortest 0.5, median 1.5, longest 2.25.
    // legal = C: 0.5 days, sources label + tag. (no cause recorded) = D: 2 days.
    // Cluster ranking by total days: (dependency) 4.25, (no cause recorded) 2, legal 0.5.
    // Headline: 4 episodes, 4 items, 6.25 days.
    const rows = [
      row('A', { labels: [], intervals: [{ start: d(0), end: d(0) + 1.5 * DAY }], links: { count: 3, dependsOn: [{ key: 'X', summary: 'x' }, { key: 'X', summary: 'x' }, { key: 'Y', summary: 'y' }] } }),
      row('B', { labels: [], intervals: [{ start: d(2), end: d(2) + 2.25 * DAY }], links: { count: 1, dependsOn: [{ key: 'X', summary: 'x' }] } }),
      row('C', { labels: ['legal'], intervals: [{ start: d(1), end: d(1) + 0.5 * DAY }], links: { count: 1, dependsOn: [{ key: 'Y', summary: 'y' }] } }),
      row('D', { labels: [], intervals: [{ start: d(10), end: d(12) }], links: { count: 0, dependsOn: [] } }),
      row('E', { labels: [], intervals: [{ start: d(20), end: d(21) }], links: { count: 0, dependsOn: [] } }),
    ];
    const out = cluster(rows, { from: d(0), to: d(11) }, { [`C@${d(1)}`]: ['legal'] });
    assert.strictEqual(out.episodeCount, 4);
    assert.strictEqual(out.itemCount, 4);
    closeTo(out.episodeDaysTotal, 6.25, 9);
    assert.deepStrictEqual(out.clusters.map(c => c.key), ['(dependency)', '(no cause recorded)', 'legal']);
    const [dep, none, legal] = out.clusters;
    assert.strictEqual(dep.count, 3);
    closeTo(dep.totalDays, 4.25, 9);
    closeTo(dep.shortest, 0.5, 9);
    closeTo(dep.median, 1.5, 9);
    closeTo(dep.longest, 2.25, 9);
    closeTo(none.totalDays, 2, 9);
    assert.strictEqual(legal.count, 1);
    assert.deepStrictEqual(legal.sources, ['label', 'tag']);
    closeTo(legal.totalDays, 0.5, 9);
    assert.deepStrictEqual(out.blockers.map(b => [b.key, b.count, b.itemCount]), [['X', 2, 2], ['Y', 2, 2]]);
    closeTo(out.blockers[0].totalDays, 3.75, 9);
    closeTo(out.blockers[1].totalDays, 2, 9);
    assert.deepStrictEqual(out.blockers[0].episodes.map(e => e.row), ['A', 'B']);
    assert.deepStrictEqual(out.clusters[0].episodes.find(e => e.row === 'A').dependsOn.map(x => x.key), ['X', 'Y']);
  });
});

describe('computeBlockerClusteringCost — the coach detector', () => {
  test('cost detector: the rows and window arguments are honoured', () => {
    const rows = [
      row('early', { labels: ['early-cause'], intervals: [{ start: d(0), end: d(20) }] }),
      row('late', { labels: ['late-cause'], intervals: [{ start: d(60), end: d(90) }] }),
    ];
    const first = cost(rows, { from: d(0), to: d(30) });
    const second = cost(rows, { from: d(60), to: d(90) });
    assert.equal(first.top.key, 'early-cause');
    assert.equal(second.top.key, 'late-cause');
    // A different rows argument over the same window changes the answer too.
    const only = cost(rows.slice(1), { from: d(0), to: d(90) });
    assert.equal(only.top.key, 'late-cause');
  });

  // The browser keeps its copy of this test (tests/blocker-clustering-episodes.spec.ts) with the same literals.
  test('cost detector: null when unavailable, null with no cluster, null at 13.9 days, fires at 14 with top equal to clusters[0]', () => {
    const win = { from: d(0), to: d(30) };
    assert.strictEqual(cost([row('csv', { noHistory: true })], win), null);
    assert.strictEqual(cost([row('a', { intervals: [{ start: d(0), end: d(3) }] })], null), null);
    // Available but no episode touches the window: a clean live board must not throw.
    assert.strictEqual(cost([row('quiet', { labels: ['x'], intervals: [{ start: d(40), end: d(42) }] })], win), null);
    // 13.9 days on the costliest cause: below the house line.
    assert.strictEqual(cost([row('almost', { labels: ['x'], intervals: [{ start: d(0), end: d(0) + 13.9 * DAY }] })], win), null);
    // Exactly 14: fires, and top is the costliest cluster.
    const fired = cost([
      row('big', { labels: ['dependency'], intervals: [{ start: d(0), end: d(14) }] }),
      row('small', { labels: ['vendor'], intervals: [{ start: d(0), end: d(2) }] }),
    ], win);
    assert.strictEqual(fired.fires, true);
    assert.strictEqual(fired.top.key, 'dependency');
    assert.deepStrictEqual(fired.top, fired.clusters[0]);
    closeTo(fired.top.totalDays, 14, 6);
  });
});

// Browser wiring: tests/blocker-clusters-detector.spec.ts keeps the days-blocked ranking test and the by-age
// reconciliation; the rest of the detector's cases are here.
// created is set ageDays before now; the detector computes age = (now - created)/day internally.
// The browser stubs getBlockedTime per page (r.__blocked || null); the stub is restored after each call so the
// clustering tests keep the real accessor.
const realGetBlockedTime = sandbox.getBlockedTime;
function detect(items) {
  sandbox.getBlockedTime = r => r.__blocked || null;
  try {
    return structuredClone(computeBlockerClusters(items.map(it => ({
      created: it.ageDays != null ? new Date(Date.now() - it.ageDays * DAY) : null,
      labels: it.labels || [],
      status: it.status || 'In Progress',
      __blocked: it.blocked
        ?? (it.blockedDays != null
          ? { totalBlockedMs: it.blockedDays * DAY, totalBlockedDays: it.blockedDays, timesBlocked: 1 }
          : null),
    }))));
  } finally {
    sandbox.getBlockedTime = realGetBlockedTime;
  }
}

describe('computeBlockerClusters — the coach detector', () => {
  test('a multi-label item lands in BOTH label clusters (many-to-many)', () => {
    const sig = detect([
      { ageDays: 20, labels: ['dependency', 'waiting-on-vendor'] },
      { ageDays: 20, labels: ['dependency'] },
    ]);
    // 'dependency' = both items (2), 'waiting-on-vendor' = the multi-label one (1). Group totals
    // exceed the 2 unique items -> proves the many-to-many fan-out, not a one-label-per-item map.
    const dep = sig.clusters.find(c => c.key === 'dependency');
    const vendor = sig.clusters.find(c => c.key === 'waiting-on-vendor');
    assert.equal(dep.count, 2);
    assert.equal(vendor.count, 1);
    assert.equal(sig.top.key, 'dependency');
  });

  test('clusters by current status when no item carries a label', () => {
    const sig = detect([
      { ageDays: 20, status: 'In Review' },
      { ageDays: 20, status: 'In Review' },
      { ageDays: 20, status: 'Blocked' },
    ]);
    assert.equal(sig.clusterBy, 'status');         // no labels -> fall back to status
    assert.equal(sig.top.key, 'In Review');
    assert.equal(sig.top.count, 2);
  });

  test('returns null when the flagged-WIP cohort is empty', () => {
    assert.equal(detect([]), null);
  });

  test('fires, clusters by label and ranks by count on the CSV path (no blocked-time)', () => {
    const sig = detect([
      { ageDays: 20, labels: ['dependency'] },
      { ageDays: 20, labels: ['dependency'] },
      { ageDays: 20, labels: ['dependency'] },
      { ageDays: 20, labels: ['waiting-on-vendor'] },
    ]);
    assert.notStrictEqual(sig, null);
    assert.strictEqual(sig.fires, true);
    assert.strictEqual(sig.flaggedCount, 4);
    assert.strictEqual(sig.standingCount, 4);
    assert.strictEqual(sig.standingDays, 14);            // the const value flows to the signal
    assert.strictEqual(sig.clusterBy, 'label');          // labels present -> cluster by label
    assert.strictEqual(sig.rankBy, 'count');             // no blocked-time -> rank by item count
    assert.strictEqual(sig.blockedTimeAvailable, false);
    // MUTATION: rank by count -> the 3-item 'dependency' cluster is top, not the 1-item one.
    assert.strictEqual(sig.top.key, 'dependency');
    assert.strictEqual(sig.top.count, 3);
    assert.strictEqual(sig.top.days, undefined);         // count path carries no days field
    assert.strictEqual(Math.round(sig.oldest), 20);
  });

  test('a damaged stored blocked record ranks standing clusters by count, never by invented days', () => {
    // The second item's record has no totalBlockedDays and no usable pairing, so no days can be read from it.
    // MUTATION: sum the healthy item's days and treat the damaged one as 0 -> rankBy becomes 'days-blocked'.
    const sig = detect([
      { ageDays: 20, status: 'Review', blockedDays: 3 },
      { ageDays: 20, status: 'Deploy', blocked: { totalBlockedMs: 86400000, timesBlocked: 1 } },
    ]);
    assert.strictEqual(sig.rankBy, 'count');
    assert.strictEqual(sig.blockedTimeAvailable, false);
    assert.strictEqual(sig.top.days, undefined);
  });

  test('does not fire when flagged items exist but none has been standing 14 days', () => {
    // MUTATION: drop the `if (standing.length === 0) return null` guard -> returns fires:true here.
    const sig = detect([{ ageDays: 2, labels: ['x'] }, { ageDays: 5, labels: ['x'] }]);
    assert.strictEqual(sig, null);
  });

  test('the standing threshold sits at 14 days: 13 is not standing, 15 is', () => {
    // Age is computed from created and is always a hair ABOVE the integer day count, so 13 -> ~13.0
    // (below) and 15 -> ~15.0 (above). A flagged-but-fresh item still counts in flaggedCount.
    const sig = detect([{ ageDays: 13, labels: ['x'] }, { ageDays: 15, labels: ['x'] }]);
    assert.strictEqual(sig.flaggedCount, 2);
    // MUTATION: raise standingDays (e.g. to 30) -> standingCount drops to 0 and the detector returns
    // null; lower it (e.g. to 7) -> the 13-day item joins and standingCount becomes 2.
    assert.strictEqual(sig.standingCount, 1);
    assert.strictEqual(Math.round(sig.oldest), 15);
  });

  test('clusters over the STANDING cohort only, so a cluster count never exceeds standingCount', () => {
    // 3 flagged items in status 'Review': 2 standing (20d) + 1 fresh (5d). The 'Review' cluster
    // must count only the 2 standing items — clustering all flagged would make top.count (3) exceed
    // standingCount (2), which reads as contradictory in the detail sentence.
    const sig = detect([
      { ageDays: 20, status: 'Review' },
      { ageDays: 20, status: 'Review' },
      { ageDays: 5, status: 'Review' },
    ]);
    assert.strictEqual(sig.flaggedCount, 3);
    assert.strictEqual(sig.standingCount, 2);
    // MUTATION: cluster over `flagged` rather than `standing` -> top.count becomes 3 (> standingCount).
    assert.strictEqual(sig.top.key, 'Review');
    assert.strictEqual(sig.top.count, 2);
    assert.ok(sig.top.count <= sig.standingCount);
  });

  test('an undateable flagged item (no created) is not counted as standing', () => {
    // MUTATION: treat a null age as standing -> standingCount would be 2. It must count in
    // flaggedCount (it IS flagged WIP) but never claim an age we do not have.
    const sig = detect([{ ageDays: null, labels: ['x'] }, { ageDays: 20, labels: ['x'] }]);
    assert.strictEqual(sig.flaggedCount, 2);
    assert.strictEqual(sig.standingCount, 1);
  });
});
