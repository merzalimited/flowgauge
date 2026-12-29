import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { figure } from './figure.mjs';
import { loadPage } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

// Import notices, project mix, sub-task rollup, the advisory registry and the quality signals, read from the
// shipped functions after an upload or a Project load. Results cross the vm boundary, so an object or array is
// cloned into this realm before it is compared.

const uploadFixture = (name) => loadUploadedPage(readFileSync(`fixtures/${name}`, 'utf8'), name);
const ids = (page) => structuredClone(page.getActiveAdvisories().map(a => a.id));
// A top-level const of the page is not a context property.
const advisories = (page) => loadPage('', ['ADVISORIES'], page).page.ADVISORIES;

// ── cycle low-coverage caveat — pure helper ───────────────────────────────
// existing behaviour
describe('cycle low-coverage caveat — pure helper (cycleCoverageCaveat)', () => {
  const caveat = (...args) => loadUploadedPage(null).cycleCoverageCaveat(...args);

  test('coverage in [0.30, 0.60) → caveat string naming the share', () => {
    const s = caveat(0.45, 9, 20);
    assert.match(s, figure('45%'));
    assert.match(s, figure('9 of 20'));
    assert.ok(s.toLowerCase().includes('indicative'));
  });
  test('healthy coverage (≥0.60) → empty string', () => {
    assert.strictEqual(caveat(0.8, 16, 20), '');
  });
  test('below the gate (<0.30) → empty string (card is unavailable, not caveated)', () => {
    assert.strictEqual(caveat(0.2, 4, 20), '');
  });
});

// existing behaviour
describe('export-recency — wiring', () => {
  test('does not fire on a dateless (unrecognised) export', () => {
    assert.ok(!ids(uploadFixture('jira_localized_headers.csv')).includes('export-recency'));
  });
});

// existing behaviour
describe('left-censored — wiring (transition-only)', () => {
  test('a complete-history transition export stays silent through the real pipeline (false-positive guard)', () => {
    // jira_transitions.csv: every issue's earliest transition is from To Do, so the advisory must not fire.
    assert.ok(!ids(uploadFixture('jira_transitions.csv')).includes('left-censored'));
  });
});

// CSV PARSE-ERRORS advisory (16j): PapaParse's
// own results.errors were never read, so a truncated / column-shifted CSV silently
// computed every metric over a broken row set. The advisory surfaces that.
// existing behaviour
describe('CSV parse-errors advisory (16j)', () => {
  test('pure detectCsvParseErrors: flags structural codes, ignores benign, null on clean', () => {
    const page = loadUploadedPage(null);
    const detect = (errors) => structuredClone(page.detectCsvParseErrors(errors));
    // Clean / empty → null.
    assert.strictEqual(detect([]), null);
    assert.strictEqual(detect([{ type: 'Delimiter', code: 'UndetectableDelimiter' }]), null); // benign, ignored
    // Each flagged code fires in isolation (dropping any from FLAG_CODES makes that
    // iteration's detect return null → not.toBeNull goes red).
    for (const code of ['MissingQuotes', 'InvalidQuotes', 'TooManyFields', 'TooFewFields']) {
      const r = detect([{ type: 'x', code, row: 4 }]);
      assert.notStrictEqual(r, null, code);
      assert.strictEqual(r.count, 1, code);
      assert.strictEqual(r.firstRow, 5, code); // 0-based row 4 → 1-based 5
    }
    // Count + earliest row across several; benign mixed in is not counted.
    const multi = detect([
      { code: 'TooManyFields', row: 7 },
      { code: 'UndetectableDelimiter' },
      { code: 'TooFewFields', row: 2 },
    ]);
    assert.strictEqual(multi.count, 2);
    assert.strictEqual(multi.firstRow, 3); // min(7,2)=2 → 1-based 3
    // No row attached → firstRow null, still fires.
    const noRow = detect([{ code: 'MissingQuotes' }]);
    assert.strictEqual(noRow.count, 1);
    assert.strictEqual(noRow.firstRow, null);
  });
});

// ADVISORY REGISTRY CONTRACT: the invariants of the one ordered table, `ADVISORIES`
// (16z-advisory-registry.js), that read the table alone. Those that need the rendered page are in
// tests/advisory-registry-contract.spec.ts.
// existing behaviour
describe('advisory registry — contract', () => {
  test('ids are unique', () => {
    const table = advisories(loadUploadedPage(null));
    const tableIds = table.map(a => a.id);
    const report = { count: table.length, uniqueIds: new Set(tableIds).size };
    // Mutation guard: duplicate an id -> uniqueIds < count.
    // The id and tier shapes, and each entry's render and tray, are proven by the type check (npm run typecheck against scripts/lib/advisory-registry.d.ts).
    assert.strictEqual(report.uniqueIds, report.count);
  });

  // defineAdvisory DERIVES notifId/bannerId/stateKey from `id` instead of each
  // entry hand-typing all three — the exact bug this closes is a hand-typed notifId drifting
  // from id (cfd-dysfunction had already drifted its bannerId/stateKey from the id->camelCase
  // form before this fix, though its notifId happened to still match). This is an INDEPENDENT
  // frozen literal (transcribed from the pre-refactor source, NOT ADVISORIES.map(...), which
  // would pass no matter what the derivation produced) — it doubles as the DOM-id-preservation
  // proof: every bannerId/stateKey here is the exact pre-refactor DOM id, so a passing test means
  // the refactor moved no id. Mutation: hand-type a wrong notifId on a new/edited entry -> the
  // first assertion catches it; change bannerIdFromId's derivation, or drop the cfd-dysfunction /
  // off-board-statuses override -> the resolved bannerId/stateKey no longer match this literal.
  const EXPECTED_ADVISORY_KEYS = {
    'header-recognition': { bannerId: 'headerRecognitionBanner', stateKey: 'headerRecognitionBannerExpanded' },
    'csv-parse-errors': { bannerId: 'csvParseErrorsBanner', stateKey: 'csvParseErrorsBannerExpanded' },
    'charset': { bannerId: 'charsetBanner', stateKey: 'charsetBannerExpanded' },
    'date-parse': { bannerId: 'dateParseBanner', stateKey: 'dateParseBannerExpanded' },
    'unreadable-time-in-status': { bannerId: 'unreadableTimeInStatusBanner', stateKey: 'unreadableTimeInStatusBannerExpanded' },
    'negative-time-in-status': { bannerId: 'negativeTimeInStatusBanner', stateKey: 'negativeTimeInStatusBannerExpanded' },
    'contradictory-time-in-status': { bannerId: 'contradictoryTimeInStatusBanner', stateKey: 'contradictoryTimeInStatusBannerExpanded' },
    'completed-before-created': { bannerId: 'completedBeforeCreatedBanner', stateKey: 'completedBeforeCreatedBannerExpanded' },
    'timezone-shift': { bannerId: 'timezoneShiftBanner', stateKey: 'timezoneShiftBannerExpanded' },
    'partial-transition': { bannerId: 'partialTransitionBanner', stateKey: 'partialTransitionBannerExpanded' },
    'missing-data': { bannerId: 'missingDataBanner', stateKey: 'missingDataBannerExpanded' },
    'github-read-disclosure': { bannerId: 'githubReadDisclosureBanner', stateKey: 'githubReadDisclosureBannerExpanded' },
    'github-missing-fields': { bannerId: 'githubMissingFieldsBanner', stateKey: 'githubMissingFieldsBannerExpanded' },
    'multi-project': { bannerId: 'multiProjectBanner', stateKey: 'multiProjectBannerExpanded' },
    'scrum-board': { bannerId: 'scrumBoardBanner', stateKey: 'scrumBoardBannerExpanded' },
    'subtask-rollup': { bannerId: 'subtaskRollupBanner', stateKey: 'subtaskRollupBannerExpanded' },
    'container-exclusion': { bannerId: 'containerExclusionBanner', stateKey: 'containerExclusionBannerExpanded' },
    'workflow-config': { bannerId: 'workflowConfigBanner', stateKey: 'workflowConfigBannerExpanded' },
    // Predates the id->camelCase convention — the DOM id has always been 'offBoardBanner', not
    // the derived 'offBoardStatusesBanner'.
    'off-board-statuses': { bannerId: 'offBoardBanner', stateKey: 'offBoardBannerExpanded' },
    // Predates the id->camelCase convention — the DOM id has always been 'cfdAdvisoryBanner', not
    // the derived 'cfdDysfunctionBanner'.
    'cfd-dysfunction': { bannerId: 'cfdAdvisoryBanner', stateKey: 'cfdAdvisoryBannerExpanded' },
    'bulk-migration': { bannerId: 'bulkMigrationBanner', stateKey: 'bulkMigrationBannerExpanded' },
    'export-recency': { bannerId: 'exportRecencyBanner', stateKey: 'exportRecencyBannerExpanded' },
    'left-censored': { bannerId: 'leftCensoredBanner', stateKey: 'leftCensoredBannerExpanded' },
    'live-partial': { bannerId: 'livePartialBanner', stateKey: 'livePartialBannerExpanded' },
  };

  test('defineAdvisory entries: notifId === id, and bannerId/stateKey match the frozen pre-refactor DOM ids', () => {
    const entries = structuredClone(advisories(loadUploadedPage(null))
      .filter(a => a.notifId !== undefined) // board-disclosure is the one bespoke non-defineAdvisory entry
      .map(a => ({ id: a.id, notifId: a.notifId, bannerId: a.bannerId, stateKey: a.stateKey })));
    // Every defineAdvisory entry must exist in the frozen literal (a new advisory added here
    // without a matching literal entry would otherwise pass silently).
    assert.deepStrictEqual(entries.map(e => e.id).sort(), Object.keys(EXPECTED_ADVISORY_KEYS).sort());
    for (const e of entries) {
      assert.strictEqual(e.notifId, e.id);
      assert.deepStrictEqual({ bannerId: e.bannerId, stateKey: e.stateKey }, EXPECTED_ADVISORY_KEYS[e.id]);
    }
  });

  // A memoised detector's memoInputs MUST list every state slice it
  // reads, or the memo serves a STALE advisory after that slice changes without a re-parse. This is
  // the depth-1 STRUCTURAL guard that rule lacked: for each memoised entry, every state.<slice> the
  // RAW detector reads DIRECTLY must appear in its memoInputs — EXCEPT parse-atomic slices (all set
  // together in normalizeRows, so any one parse-atomic memo key busts them all) and the documented
  // lockstep allowlist. Mutation anchor: subtask-rollup reads state.childSplitExclusion directly
  // (flipped by the Filters checkbox with NO rows replacement) and declares it — drop it from that
  // entry's memoInputs and this reddens on a genuinely stale-prone key. It also flagged a
  // left-censored CONFORMANCE gap (read state.statusCategoriesById without declaring it), fixed in
  // the same change — that one wasn't runtime-stale (a transitions re-categorisation re-bakes via
  // normalizeRows and replaces state.rows), so declaring it is belt-and-braces, not a bug fix. Depth-1 limit
  // (acknowledged, not a gap this test claims): composite-key detectors (cfd, bulk-migration,
  // missing-data) read their extra slices INDIRECTLY via helpers, which a .toString() scan can't see.
  test('every state slice a memoised detector reads directly is declared in its memoInputs', () => {
    // Set together in normalizeRows on every load (or on the date-order re-parse), so a read of
    // any one is covered by a memoInputs listing any parse-atomic slice.
    const PARSE_ATOMIC = new Set(['rows', 'rawRows', 'csvParseErrors', 'columns', 'inputFormat', 'slashDateDetection', 'slashDateOrder']);
    // Documented lockstep exception — changes only alongside a state.rows replacement or a
    // dashboard teardown (liveApplyCredentialStatus, JIRA_SOURCE.backToChooser and
    // liveDisconnect in 01-live-connect.js; restoreLiveSnapshot in 23b-snapshot-exchange.js;
    // commitDataset/restoreDatasetStash in 03c-dataset-exchange.js),
    // so it can never leave the memo serving a stale banner.
    const LOCKSTEP = new Set(['liveActive']);
    const slicesIn = (fn) => {
      const out = new Set();
      const src = typeof fn === 'function' ? fn.toString() : '';
      for (const m of src.matchAll(/\bstate\.([A-Za-z_$][\w$]*)/g)) out.add(m[1]);
      return out;
    };
    const violations = [];
    for (const a of advisories(loadUploadedPage(null))) {
      if (typeof a.memoInputs !== 'function') continue; // unmemoised entries re-run each call by design
      const reads = slicesIn(a._rawDetect);
      const declared = slicesIn(a.memoInputs);
      for (const slice of reads) {
        if (PARSE_ATOMIC.has(slice) || LOCKSTEP.has(slice)) continue;
        if (!declared.has(slice)) violations.push(a.id + ': reads state.' + slice + ' but memoInputs omits it');
      }
    }
    // Green once left-censored declares statusCategoriesById (fixed this change). Reverting that
    // fix — or dropping subtask-rollup's childSplitExclusion — reddens this with the offending id.
    assert.deepStrictEqual(violations, []);
  });
});

// ── AI Flow Coach — Layer-1 detector `computeBlockerClusters`, the days-blocked ranking. flaggedWipRows and
// getBlockedTime are stubbed; the rest of the detector's cases are in scripts/lib/blocker-clustering.test.mjs.

// Each input Item becomes a row with no labels, so it clusters by status. flaggedWipRows is stubbed to identity
// (items passed in ARE the flagged-WIP cohort), getBlockedTime returns a stored blocked record only when blockedDays
// is given. created is set ageDays before now; the detector computes age = (now - created)/day internally.
function detectBlockerClusters(items) {
  const page = loadUploadedPage(null);
  page.flaggedWipRows = (rows) => rows;
  page.getBlockedTime = (r) => r.__blocked || null;
  page.state.filtered = items.map((it) => ({
    created: it.ageDays != null ? new Date(Date.now() - it.ageDays * 86400000) : null,
    labels: [],
    status: it.status || 'In Progress',
    __blocked: it.blockedDays != null
      ? { totalBlockedMs: it.blockedDays * 86400000, totalBlockedDays: it.blockedDays, timesBlocked: 1 }
      : null,
  }));
  return page.computeBlockerClusters(page.state.filtered);
}

// existing behaviour
test('ranks by cumulative days-blocked when live data exists, re-ordering vs raw count', () => {
  // 'Review' has MORE items (3) but little blocked time (3d total); 'Deploy' has FEWER items (2)
  // but far more blocked time (20d total). With blocked-time present the worst cluster is Deploy.
  const sig = detectBlockerClusters([
    { ageDays: 20, status: 'Review', blockedDays: 1 },
    { ageDays: 20, status: 'Review', blockedDays: 1 },
    { ageDays: 20, status: 'Review', blockedDays: 1 },
    { ageDays: 20, status: 'Deploy', blockedDays: 10 },
    { ageDays: 20, status: 'Deploy', blockedDays: 10 },
  ]);
  assert.strictEqual(sig.rankBy, 'days-blocked');       // getBlockedTime returned data -> rank by days
  assert.strictEqual(sig.blockedTimeAvailable, true);
  // MUTATION: sort by days, not count -> Deploy (20d) leads despite Review's higher item count.
  assert.strictEqual(sig.top.key, 'Deploy');
  assert.strictEqual(sig.top.days, 20);
  assert.strictEqual(sig.top.count, 2);
  // Review still present, ranked second, carrying its summed days.
  const review = sig.clusters.find((c) => c.key === 'Review');
  assert.strictEqual(review.days, 3);
});

// existing behaviour
describe('multi-project — wiring', () => {
  test('is suppressed while partial transition is active — inflated counts', () => {
    const page = uploadFixture('jira_multi_project.csv');   // any load to init the app
    const { state } = page;
    // Simulate a partial-transition export that ALSO spans projects: a transition
    // signal in the header (→ the partial-transition advisory is active, no .date) + inflated one-row-per-change rows.
    state.columns = ['Status Transition', 'Status Transition.from', 'Status Transition.to', 'Key', 'Status'];
    state.rows = [
      ...Array.from({ length: 9 }, (_, i) => ({ key: `TEAM-${(i % 3) + 1}` })),    // 3 issues × 3 change-rows
      ...Array.from({ length: 8 }, (_, i) => ({ key: `OTHER-${(i % 2) + 1}` })),   // 2 issues × 4 change-rows
    ];
    const probe = {
      f1: !!page.computeAdvisory('partial-transition'),
      rawWouldFire: !!page.detectMultiProject(state.rows),   // the RAW detector fires on the inflated rows…
      gated: page.computeAdvisory('multi-project'),          // …but the wrapper suppresses it while the partial-transition advisory is active
    };
    assert.strictEqual(probe.f1, true);
    assert.strictEqual(probe.rawWouldFire, true);   // proves it's the GATE, not absent data
    assert.strictEqual(probe.gated, null);          // suppressed — mutation-proof for the partial-transition gate
  });
});

// existing behaviour
describe('notifications tray', () => {
  const hasResolvedFallback = (page) =>
    (page.computeAdvisory('missing-data')?.fallbacks ?? []).some(f => String(f.message).includes('Resolved'));

  test('L5. missing-data limits Throughput and Lead Time only through a date fallback', () => {
    // Findings with no date fallback limit no figure through missing-data.
    let page = uploadFixture('jira_suspicious_categories.csv');
    const v = page.computeAdvisory('missing-data');
    assert.deepStrictEqual({
      active: page.getActiveAdvisories().some(a => a.id === 'missing-data'),
      hasFinding: (v?.findings.length ?? 0) >= 1,
      fallbacks: v?.fallbacks.length,
    }, { active: true, hasFinding: true, fallbacks: 0 });
    assert.deepStrictEqual(structuredClone(page.advisoryById('missing-data').limits()), []);

    // The Resolved fallback limits exactly Throughput and Lead Time.
    page = uploadFixture('jira_sparse_resolved.csv');
    assert.strictEqual(page.getActiveAdvisories().some(a => a.id === 'missing-data'), true);
    assert.strictEqual(hasResolvedFallback(page), true);
    assert.deepStrictEqual(structuredClone(page.advisoryById('missing-data').limits()), ['throughput', 'lead-time']);
    // MUTATION: ignore the fallback condition (limit both measures whenever missing-data fires) → red.
  });
});

// existing behaviour
describe('Suspicious-category nudge (workflow-category integrity)', () => {
  // DECISIVE detector test: both flag directions fire, and the category gate keeps the
  // three clean controls out. Kills a one-direction regression (drop either branch →
  // count 2 not 3) and an inverted category check (e.g. cat==='todo' on the done arm).
  test('flags exactly the mis-categorised statuses, in both directions', () => {
    const page = uploadFixture('jira_suspicious_categories.csv');

    const flagged = structuredClone(
      page.computeSuspiciousStatusCategories().map(f => ({ name: f.name, category: f.category, kind: f.kind })));

    assert.strictEqual(flagged.length, 4);
    const byName = Object.fromEntries(flagged.map(f => [f.name, f]));
    const facts = (name) => ({ category: byName[name]?.category, kind: byName[name]?.kind });

    // Direction A — in-flight names sitting in the Done bucket.
    assert.deepStrictEqual(facts('Ready for QA'), { category: 'done', kind: 'done-but-inflight' });
    assert.deepStrictEqual(facts('Done Dev'), { category: 'done', kind: 'done-but-inflight' });
    // 'Tested' is reachable ONLY by substring stemming ('test' inside 'tested') — a
    // \b-anchored regex would miss it. This makes the deliberate substring-matching
    // design choice load-bearing in the suite: re-anchoring the regex fails here.
    assert.deepStrictEqual(facts('Tested'), { category: 'done', kind: 'done-but-inflight' });
    // Direction B — a committed name sitting in the To Do bucket.
    assert.deepStrictEqual(facts('Ready for Release'), { category: 'todo', kind: 'todo-but-committed' });

    // Clean controls must NOT be flagged: 'In Progress' reads in-flight but is 'active'
    // (the done-arm category gate excludes it); 'Done' and 'Backlog' carry no token.
    assert.strictEqual(byName['In Progress'], undefined);
    assert.strictEqual(byName['Done'], undefined);
    assert.strictEqual(byName['Backlog'], undefined);
    // NEGATIVE CONTROL for the deliberate pre-commitment exclusion: 'Ready for Dev' is a
    // genuine To-Do state (work hasn't started) and the committed-name regex omits 'dev'
    // on purpose. If a regression added 'dev' to the downstream-stage list (or loosened
    // the "for" connector), this would flip — real boards use 'Ready for Dev', so
    // that false positive would fire on exactly the boards this tool serves.
    assert.strictEqual(byName['Ready for Dev'], undefined);
  });

  // The counterpart on the rendered banner, including clearing on re-categorise, is in
  // tests/workflow-statuses.spec.ts.
  test('fires on a transition import and clears on re-categorise (live read, both formats): calculation', () => {
    const page = uploadFixture('jira_transitions_done_override.csv');
    const before = {
      inputFormat: page.state.inputFormat,
      flagged: structuredClone(page.computeSuspiciousStatusCategories().map(f => `${f.name}:${f.kind}`)),
    };
    assert.strictEqual(before.inputFormat, 'transitions');
    assert.ok(before.flagged.includes('Ready For Test:done-but-inflight'));
  });
});

const H = 'Key,Issue Type,Status,Resolution,Status Transition.date,Status Transition.from,Status Transition.to,Status Category Changed,Status Category,Resolved,Created';
const stamp = (month, day) => `${month}/${day}/2026 9:00:00`;
const transition = (key, from, to, date, opts = {}) => [
  key, opts.type || 'Feature', 'Done', 'Done', date, from, to, '', 'Done', opts.delivered === undefined ? stamp(9, 20) : opts.delivered,
  opts.created === undefined ? stamp(8, 1) : opts.created,
].join(',');
const history = (key, moves, opts = {}) => moves.map(([from, to, date]) => transition(key, from, to, date, opts));
const clean = (key, opts = {}) => history(key, [['To Do', 'Build', stamp(8, 2)], ['Build', 'Review', stamp(8, 5)], ['Review', 'Done', stamp(9, 20)]], opts);

const PROJECT_READ = JSON.parse(readFileSync('fixtures/github-projects-current.json', 'utf8')).expected;
function qualityProject(branch) {
  const read = JSON.parse(JSON.stringify(PROJECT_READ));
  const original = read.items.find((item) => item.id === 'PVTI_reopen');
  const make = (id, number, type, day) => {
    const item = JSON.parse(JSON.stringify(original));
    item.id = id;
    item.createdAt = '2026-09-01T09:00:00Z';
    item.issue.id = `I_${id}`;
    item.issue.number = number;
    item.issue.title = `Quality item ${number}`;
    item.issue.issueType = type;
    item.issue.createdAt = '2026-09-01T08:00:00Z';
    item.issue.closedAt = `2026-09-${day}T16:00:00Z`;
    item.issue.updatedAt = `2026-09-${day}T16:00:00Z`;
    item.issue.statusEvents = [
      { createdAt: '2026-09-03T09:00:00Z', previousStatus: 'Ready', status: 'Building', wasAutomated: false },
      { createdAt: `2026-09-${day}T15:00:00Z`, previousStatus: 'Building', status: 'Shipped', wasAutomated: false },
    ];
    item.issue.closingPrs = { mergedAt: null, capped: false, reviews: [] };
    return item;
  };
  const bug = make('PVTI_quality_bug', 1601, 'Bug', 10);
  const feature = make('PVTI_quality_feature', 1602, 'Feature', 12);
  const missing = make('PVTI_quality_missing', 1603, 'Feature', 15);
  missing.issue.closedAt = null;
  missing.issue.statusEvents.pop();
  missing.unrecordedStatus = true;
  missing.issue.state = branch;
  missing.issue.stateReason = branch === 'CLOSED' ? 'COMPLETED' : null;
  read.items = [bug, feature, missing];
  read.foreignProjectEvents = 0;
  read.unreadableClosingPrs = 0;
  read.closingPrsCapped = 0;
  return read;
}

function reviewProject(repository = 'team/repo') {
  const read = qualityProject('CLOSED');
  const first = read.items[0];
  const second = read.items[1];
  const shared = { id: 'PR_shared', number: 73, repository, mergedAt: '2026-09-05T12:00:00Z', review: { kind: 'recorded', rounds: 7 } };
  const missing = { id: 'PR_missing', number: 74, repository, mergedAt: '2026-09-11T12:00:00Z', review: { kind: 'missing' } };
  first.issue.closingPrs = { mergedAt: shared.mergedAt, capped: false, reviews: [shared] };
  second.issue.closingPrs = { mergedAt: shared.mergedAt, capped: false, reviews: [shared, missing] };
  first.issue.closedAt = '2026-10-10T16:00:00Z';
  first.issue.updatedAt = '2026-10-10T16:00:00Z';
  first.issue.statusEvents[1].createdAt = '2026-10-10T15:00:00Z';
  return read;
}

const projectRounds = (repository = 'team/repo') => `Unavailable: Its repository ${repository} holds no item on this Project, so its reviews were not read. Add a review line to count it.`;

// Commits the Project read as the page's own load does, without the desktop transport.
function loadProject(read) {
  const page = loadUploadedPage(null);
  const snapshot = page.githubProjectToSnapshot(read);
  assert.strictEqual(snapshot.outcome, 'ok', snapshot.reason);
  page.commitDataset({
    rawRows: snapshot.rawRows, columns: snapshot.columns, liveBoardConfig: null, githubProject: snapshot.githubProject,
    liveActive: false, csvParseErrors: [], currentCsvText: null, currentCsvName: 'quality', fresh: true,
  });
  page.applyFilters();
  return page;
}

// existing behaviour
test('A malformed non-first transition makes Returned unavailable: calculation', () => {
  const bad = history('BAD', [['To Do', 'Build', stamp(8, 2)], ['Build', 'Review', stamp(8, 5)], ['Review', 'Build', 'not-a-date'], ['Build', 'Done', stamp(9, 20)]]);
  const dateOnly = ['DATE-ONLY', 'Feature', 'Build', '', 'not-a-date', '', '', '', 'In Progress', '', stamp(8, 1)].join(',');
  const blank = ['BLANK', 'Feature', 'Build', '', '', '', '', '', 'In Progress', '', stamp(8, 1)].join(',');
  const { state } = loadUploadedPage([H, ...bad, ...clean('CONTROL'), dateOnly, blank].join('\n'), 'quality.csv');
  const row = state.rows.find((r) => r.key === 'BAD');
  const diagnostics = { invalid: row.invalidTransitionRows, accepted: row.transitions.length, dateOnly: state.rows.find((r) => r.key === 'DATE-ONLY').invalidTransitionRows, blank: state.rows.find((r) => r.key === 'BLANK').invalidTransitionRows };
  assert.deepStrictEqual(diagnostics, { invalid: 1, accepted: 3, dateOnly: 1, blank: 0 });
});

// existing behaviour
for (const branch of ['CLOSED', 'OPEN']) {
  test(`GitHub delivery candidate ${branch} with no completion date makes quality rates unavailable: calculation`, () => {
    const page = loadProject(qualityProject(branch));
    const row = page.state.rows.find((r) => r.key.endsWith('#1603'));
    const gap = { completion: page.getCompletionDate(row), completed: page.isCompleted(row), missing: page.qualityDeliveryContext(page.getFilteredRowsIgnoringDate('type'), page.state.dateRange, {
      completedRowsOf: page.getCompleted, isCompleted: page.isCompleted, isCancelled: page.isCancelled, completionDateOf: page.getCompletionDate, statusCategoryOf: page.effectiveStatusCategory,
    }).missingCompletionCount };
    assert.deepStrictEqual(gap, { completion: null, completed: false, missing: 1 });
  });
}

// Oracle: the approved plan's entry copy, word for word; the two engineering gaps are the Review response card's own.
// existing behaviour
test('Review rounds entries say where each count came from or why it is missing', () => {
  const page = loadUploadedPage(null);
  const unread = { repository: 'team/repo', reason: 'budget', reset: '2026-09-20T14:00:00Z' };
  const gaps = structuredClone({ notRead: page.engineeringNotReadGap('pull request reviews'), unavailable: page.reviewResponseGap(unread) });
  const gapText = ({ lead, next }) => `Unavailable: ${lead} ${next}`;
  const github = (rounds, reviewed = true, lineIgnored = false) => ({ source: 'github', rounds, reviewed, lineIgnored });
  const line = (unit, rounds) => ({ source: 'line', unit, rounds });
  const gap = (name) => ({ source: null, gap: name });
  const cases = [
    [github(1), '1 round, from GitHub reviews'],
    [github(2), '2 rounds, from GitHub reviews'],
    [github(0, false), '0 rounds, from GitHub reviews: no person other than its author reviewed it'],
    [github(2, true, true), '2 rounds, from GitHub reviews; its review line is not in the documented form'],
    [line('rounds', 1), '1 round, from its review line'],
    [line('rounds', 3), '3 rounds, from its review line'],
    [line('passes', 1), '1 reviewer pass, from its review line'],
    [line('passes', 7), '7 reviewer passes, from its review line'],
    [gap('invalid-line'), 'Unavailable: Its review line is not in the documented form. Correct it and reload the repository.'],
    [gap('other-repository'), 'Unavailable: Its repository team/repo was not loaded. Add it in Choose repository and load again, or add a review line.'],
    [gap('not-read'), gapText(gaps.notRead)],
    [{ ...gap('reviews-unavailable'), ...unread }, gapText(gaps.unavailable)],
    [gap('beyond-read'), 'Unavailable: It is older than the newest 200 pull requests the review read covers. Add a review line to count it.'],
    [gap('not-in-read'), 'Unavailable: The review read did not include it. Load the repository again.'],
    [gap('reviews-capped'), 'Unavailable: It has more reviews than the read covers. Add a review line to count it.'],
    [gap('author-unknown'), "Unavailable: Its author's account could not be identified, so their own reviews cannot be left out. Add a review line to count it."],
    [gap('rounds-not-read'), 'Unavailable: This Snapshot was saved before review rounds were counted from GitHub reviews. Load the repository again.'],
  ];
  assert.ok(gaps.unavailable.lead.includes('team/repo'), 'the reviews-unavailable gap names its repository');
  const texts = cases.map(([result]) => page.reviewRoundsEntryText(result, 'repository', 'team/repo'));
  assert.deepStrictEqual(texts, cases.map(([, text]) => text));
});

// Oracle: the approved plan's entry copy for a Project load, which reads the repositories its items live in.
// existing behaviour
test('Review rounds entries on a Project name the Project as what to load again', () => {
  const page = loadProject(reviewProject());
  const gap = (name) => ({ source: null, gap: name });
  const cases = [
    [gap('invalid-line'), 'Unavailable: Its review line is not in the documented form. Correct it and reload the Project.'],
    [gap('other-repository'), projectRounds()],
    [gap('not-in-read'), 'Unavailable: The review read did not include it. Load the Project again.'],
    [gap('rounds-not-read'), 'Unavailable: This Snapshot was saved before review rounds were counted from GitHub reviews. Load the Project again.'],
  ];
  const texts = cases.map(([result]) => page.reviewRoundsEntryText(result, 'Project', 'team/repo'));
  assert.deepStrictEqual(texts, cases.map(([, text]) => text));
});
