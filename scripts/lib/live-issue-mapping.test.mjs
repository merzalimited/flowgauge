import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';

process.env.TZ = 'Europe/London';

// Pieces in the build's concatenation order: 02c supplies _toMs, 02g and 03b the workflow checks the board seed is held to,
// 02h isGithubRow, 03c the import route and 07 the blocked episode id.
const source = pageSource([
  '02c-transition-flow', '02f-date-calculations', '02g-workflow-classification', '02h-normalized-issues',
  '03b-settings-restoration', '03c-dataset-exchange', '00a-live-issue-mapping', '07-breakdown',
]);
// detectInputFormat reads the page's `state` global; a test that needs it sets its own on this sandbox.
const sandbox = {};
const { jiraFlagsToBlockedIntervals, jiraIsFlagItem, jiraLinksToDependencies, blockedEpisodeId, jiraChangelogToTransitions,
  jiraIssueToCsvRow, getBlockedTime, jiraResolveFlagFieldId, jiraBoardConfigToShape, deriveBoardWorkflowDefinition,
  validateWorkflowDefinition, deriveStatusCategoriesFromStages, detectInputFormat, JIRA_LIVE_COLUMNS } = loadPage(source, [
  'jiraFlagsToBlockedIntervals', 'jiraIsFlagItem', 'jiraLinksToDependencies', 'blockedEpisodeId',
  'jiraChangelogToTransitions', 'jiraIssueToCsvRow', 'getBlockedTime', 'jiraResolveFlagFieldId',
  'jiraBoardConfigToShape', 'deriveBoardWorkflowDefinition', 'validateWorkflowDefinition',
  'deriveStatusCategoriesFromStages', 'detectInputFormat', 'JIRA_LIVE_COLUMNS',
], sandbox).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.

const fixtureJson = name => JSON.parse(readFileSync(resolve('fixtures', name), 'utf8'));

// Live-pull PURE adapters (00a-live-issue-mapping.js). The Flag
// shape used here is the one Jira returns
// (fixtures/jira_flag_changelog_shape.json): fieldId 'customfield_10021', label
// 'Flagged' (NOT 'Flag'), toString 'Impediment' (on) / '' (off).
describe('Live-connect pure adapters', () => {
  // --- jiraFlagsToBlockedIntervals ------------------------------------------

  // Create-flagged and NEVER changed: a flag set on the create screen and never cleared emits
  // ZERO Flagged changelog entries, so reconstruction sees nothing — but the CURRENT flag is on. The
  // 6th arg (currentFlag, from issue.fields.flagged) recovers the creation->cap block. Without it the
  // item reads 0 blocked while showing as currently flagged.
  test('created-flagged with NO changelog events at all: currentFlag recovers the creation->now block', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const created = D(1, 2);            // created flagged on Jan2, never changed
    const noEvents = [];                // empty changelog — no flag history at all
    const withFlag = structuredClone(jiraFlagsToBlockedIntervals(noEvents, null, Date.UTC(2025, 0, 12), created, undefined, true));
    const withoutFlag = structuredClone(jiraFlagsToBlockedIntervals(noEvents, null, Date.UTC(2025, 0, 12), created, undefined, false));
    // Current flag ON + no events => synthesize creation(Jan2) -> now(Jan12) = 10 days, still open.
    assert.equal(withFlag.timesBlocked, 1);
    closeTo(withFlag.totalBlockedDays, 10, 5);
    assert.equal(withFlag.currentlyFlagged, true);
    // Current flag OFF + no events => genuinely never blocked; no synthesis (mutation that drops the
    // currentFlag guard would wrongly fabricate a block here => red).
    assert.equal(withoutFlag.timesBlocked, 0);
    closeTo(withoutFlag.totalBlockedDays, 0, 5);
  });

  test('blocked intervals: one add->remove pair = one interval of the right length', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const histories = [
      { created: D(1, 2), items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }] },
      { created: D(1, 5), items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: '' }] },
    ];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 10)));
    assert.equal(r.available, true);
    assert.equal(r.timesBlocked, 1);
    closeTo(r.totalBlockedDays, 3, 5); // Jan2 -> Jan5
    assert.equal(r.currentlyFlagged, false);
  });

  test('blocked intervals: two separate blocks count as two', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const histories = [
      { created: D(1, 2), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] },
      { created: D(1, 4), items: [{ fieldId: 'customfield_10021', toString: '' }] },
      { created: D(1, 8), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] },
      { created: D(1, 9), items: [{ fieldId: 'customfield_10021', toString: '' }] },
    ];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 20)));
    assert.equal(r.timesBlocked, 2);
    closeTo(r.totalBlockedDays, 3, 5); // 2 + 1
  });

  test('open block on a WIP item closes at now (still currently flagged)', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const histories = [{ created: D(1, 2), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] }];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 12)));
    assert.equal(r.timesBlocked, 1);
    closeTo(r.totalBlockedDays, 10, 5); // Jan2 -> now(Jan12)
    assert.equal(r.currentlyFlagged, true);
    // The capped interval carries the open mark (Blocker Clustering reads it rather than
    // inferring openness from position); a closed interval carries open: false.
    assert.equal(r.intervals[0].open, true);
  });

  test('a closed block is marked open:false even when the item is currently flagged again after completion', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const histories = [
      { created: D(1, 2), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] },
      { created: D(1, 5), items: [{ fieldId: 'customfield_10021', fromString: 'Impediment', toString: '' }] },
      // Re-flagged AFTER the Jan 10 completion: currentlyFlagged, but the span is clamped to zero and not recorded.
      { created: D(1, 20), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] },
    ];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, Date.UTC(2025, 0, 10), Date.UTC(2025, 0, 25)));
    assert.equal(r.currentlyFlagged, true);
    assert.equal(r.intervals.length, 1);
    assert.equal(r.intervals[0].open, false);   // closed by a flag remove: marked false, never left for position to decide
  });

  test('open block on a RESOLVED item is clamped at completion, never beyond (no overstate)', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    // flagged Jan3, never explicitly cleared; item completed Jan5; page opened Jan30
    const histories = [{ created: D(1, 3), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] }];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, Date.UTC(2025, 0, 5), Date.UTC(2025, 0, 30)));
    // Clamped at completion (Jan5), NOT now (Jan30): 2 days, not 27. Mutation that
    // drops the issueEnd clamp makes this ~27 -> red.
    closeTo(r.totalBlockedDays, 2, 5);
  });

  test('a flag toggled entirely AFTER completion adds no phantom episode', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    // Item completed Jan5; the flag is then toggled on/off on the done ticket (Jan10/Jan15).
    const histories = [
      { created: D(1, 10), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] },
      { created: D(1, 15), items: [{ fieldId: 'customfield_10021', toString: '' }] },
    ];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, Date.UTC(2025, 0, 5), Date.UTC(2025, 0, 30)));
    // The interval clamps to start>end and is dropped — no 0-duration phantom episode.
    // Without the end>openStart guard, timesBlocked would wrongly be 1.
    assert.equal(r.timesBlocked, 0);
    closeTo(r.totalBlockedDays, 0, 5);
  });

  test('tolerates unbalanced events: double-add is one block; remove-without-open is dropped', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const doubleAddH = [
      { created: D(1, 2), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] },
      { created: D(1, 3), items: [{ fieldId: 'customfield_10021', toString: 'Impediment' }] }, // redundant add
      { created: D(1, 5), items: [{ fieldId: 'customfield_10021', toString: '' }] },
    ];
    const danglingH = [{ created: D(1, 5), items: [{ fieldId: 'customfield_10021', toString: '' }] }]; // remove, no open
    const doubleAdd = structuredClone(jiraFlagsToBlockedIntervals(doubleAddH, null, Date.UTC(2025, 0, 20)));
    const danglingRemove = structuredClone(jiraFlagsToBlockedIntervals(danglingH, null, Date.UTC(2025, 0, 20)));
    assert.equal(doubleAdd.timesBlocked, 1);            // not 2 — the redundant add is ignored
    closeTo(doubleAdd.totalBlockedDays, 3, 5); // Jan2 -> Jan5
    assert.equal(danglingRemove.timesBlocked, 0);       // nothing to close
    closeTo(danglingRemove.totalBlockedDays, 0, 5);
  });

  // --- create-already-flagged guard ------------------------------------
  // Jira records NO "ON" changelog event for a flag set at issue creation, so the
  // first flag event for such an item is the CLEAR (from 'Impediment' -> ''). Without
  // a synthesized opening event the pairing loop drops it ("remove with no open
  // block"), losing the creation->first-clear blocked time. (Mike Bowler / JiraMetrics.)
  test('created-already-flagged: first event is a CLEAR -> synthesize an ON at creation', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    // The lone flag event is the clear; it carries the prior value (fromString 'Impediment').
    const histories = [
      { created: D(1, 5), items: [{ field: 'Flagged', fieldId: 'customfield_10021', from: '[10019]', fromString: 'Impediment', to: '', toString: '' }] },
    ];
    const created = D(1, 2); // issue created flagged on Jan2
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 10), created));
    // Block runs creation(Jan2) -> first clear(Jan5) = 3 days. Without the synthesis the
    // lone clear is dropped -> timesBlocked 0 -> red.
    assert.equal(r.timesBlocked, 1);
    closeTo(r.totalBlockedDays, 3, 5);
    assert.equal(r.currentlyFlagged, false);
  });

  test('created-flagged synthesis is precise: a lone clear with no prior-flagged signal, or no creation anchor, is NOT synthesized', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    // A clear that records NO prior flagged value (from absent) is genuine garbage,
    // not a created-flagged signal -> no synthesis even with a creation date.
    const noFrom = [{ created: D(1, 5), items: [{ fieldId: 'customfield_10021', toString: '' }] }];
    // With a real prior-flagged clear but the legacy 3-arg call (no creation anchor),
    // behaviour is unchanged: nothing to synthesize from.
    const withFrom = [{ created: D(1, 5), items: [{ fieldId: 'customfield_10021', from: '[10019]', fromString: 'Impediment', to: '', toString: '' }] }];
    const noFromInfo = structuredClone(jiraFlagsToBlockedIntervals(noFrom, null, Date.UTC(2025, 0, 10), D(1, 2)));
    const omittedCreation = structuredClone(jiraFlagsToBlockedIntervals(withFrom, null, Date.UTC(2025, 0, 10)));
    assert.equal(noFromInfo.timesBlocked, 0);       // no prior-flagged signal -> not created-flagged
    assert.equal(omittedCreation.timesBlocked, 0);  // legacy 3-arg call unchanged (no anchor)
  });

  test('created-flagged then later re-flagged: the synthesized block AND the real later block both count', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const histories = [
      { created: D(1, 5), items: [{ fieldId: 'customfield_10021', from: '[10019]', fromString: 'Impediment', to: '', toString: '' }] }, // clear the create-flag
      { created: D(1, 8), items: [{ fieldId: 'customfield_10021', from: null, fromString: null, to: '[10019]', toString: 'Impediment' }] }, // re-flag
      { created: D(1, 9), items: [{ fieldId: 'customfield_10021', from: '[10019]', fromString: 'Impediment', to: '', toString: '' }] }, // clear again
    ];
    const r = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 20), D(1, 2)));
    assert.equal(r.timesBlocked, 2);               // [Jan2->Jan5] + [Jan8->Jan9]
    closeTo(r.totalBlockedDays, 4, 5); // 3 + 1
  });

  test('matches the shape Jira returns, and a label-only flag item still matches', () => {
    // Jira's exact shape, with invented dates.
    const jiraH = [
      { created: '2026-02-03T09:00:00.000+0300', items: [{ field: 'Flagged', fieldId: 'customfield_10021', from: null, fromString: null, to: '[10019]', toString: 'Impediment' }] },
      { created: '2026-02-24T11:00:00.000+0300', items: [{ field: 'Flagged', fieldId: 'customfield_10021', from: '[10019]', fromString: 'Impediment', to: '', toString: '' }] },
    ];
    // A tenant that surfaces no fieldId but a 'Flag'/'Flagged' label must STILL match.
    const labelH = [
      { created: '2026-02-08T00:00:00.000Z', items: [{ field: 'Flag', toString: 'Impediment' }] },
      { created: '2026-02-10T00:00:00.000Z', items: [{ field: 'Flag', toString: '' }] },
    ];
    const flagged = structuredClone(jiraFlagsToBlockedIntervals(jiraH, null, Date.parse('2026-04-01T00:00:00Z')));
    const labelOnly = structuredClone(jiraFlagsToBlockedIntervals(labelH, null, Date.parse('2026-03-01T00:00:00Z')));
    assert.equal(flagged.timesBlocked, 1);
    assert.ok(flagged.totalBlockedDays > 21); // ~21.08 days
    assert.ok(flagged.totalBlockedDays < 22);
    assert.equal(flagged.currentlyFlagged, false);
    assert.equal(labelOnly.timesBlocked, 1);            // label-only match works (no fieldId)
    closeTo(labelOnly.totalBlockedDays, 2, 5);
  });

  // --- resolved tenant-specific Flagged id -------------
  // The blocked-time changelog filter keys on the RESOLVED Flagged field id (jiraIsFlagItem's
  // 5th-arg id, threaded from liveConnect.flagField), NOT a hardcoded default. A board where Flagged lives
  // at customfield_10300 AND whose changelog label is renamed/localized (not 'flag'-prefixed) must
  // still yield blocked-time, not zero.
  test('blocked intervals key on the RESOLVED flag field id, not the hardcoded default', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    // Re-provisioned id (customfield_10300) AND a localized label ('Markiert'): neither matches
    // the hardcoded customfield_10021 nor the /^flag/i label heuristic.
    const histories = [
      { created: D(1, 2), items: [{ field: 'Markiert', fieldId: 'customfield_10300', toString: 'Impediment' }] },
      { created: D(1, 5), items: [{ field: 'Markiert', fieldId: 'customfield_10300', toString: '' }] },
    ];
    // 5th arg = resolved flag field id
    const resolved = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 10), undefined, 'customfield_10300'));
    // no resolved id → default, which misses this tenant
    const defaultId = structuredClone(jiraFlagsToBlockedIntervals(histories, null, Date.UTC(2025, 0, 10)));
    // With the resolved id threaded, the block is recovered (Jan2 -> Jan5 = 3d).
    assert.equal(resolved.timesBlocked, 1);
    closeTo(resolved.totalBlockedDays, 3, 5);
    // Without it (a hardcoded-only path), the re-provisioned-id + localized-label item is
    // dropped -> zero. The silent zero this prevents; a mutation ignoring the 5th arg => red.
    assert.equal(defaultId.timesBlocked, 0);
    closeTo(defaultId.totalBlockedDays, 0, 5);
  });

  // Single-source binding: the SAME fixture is asserted from Rust (src-tauri/src/jira/changelog/tests.rs
  // flag_predicate_conforms_to_shared_fixture) against is_flag_item. Both runtimes must agree on
  // every case, or the predicate has drifted (a re-provisioned-flag-id tenant would silently
  // lose all blocker history if the two languages disagreed).
  test('flag predicate conforms to the shared fixture (Rust/JS single-source)', () => {
    const fixture = fixtureJson('flag_predicate_conformance.json');
    for (const c of fixture.cases) {
      assert.equal(jiraIsFlagItem(c.item, fixture.resolvedFlagField), c.isFlag, c.note);
    }
  });

  // --- jiraLinksToDependencies ----------------------------------------

  // Single-source binding with Rust flatten_issue_links: the SAME fixture drives both halves
  // (raw -> flattened in Rust, flattened -> dependencies here). Only an INWARD link whose
  // type's inward text is in the house allowlist is a dependency; a type NAME never decides,
  // because a tenant type named "Dependency" whose inward text reads in the blocker direction
  // would swap blocker and blocked (fixture case 3).
  test('issue links conform to the shared fixture: only inward blocking-type links become dependencies', () => {
    const fixture = fixtureJson('issue_links_conformance.json');
    const out = structuredClone(jiraLinksToDependencies(fixture.flattened));
    assert.deepEqual(out, fixture.dependencies);
  });

  test('issue links: a missing or non-array field is null (unavailable), an empty array is zero links', () => {
    const out = {
      absent: structuredClone(jiraLinksToDependencies(undefined)),
      nul: structuredClone(jiraLinksToDependencies(null)),
      string: structuredClone(jiraLinksToDependencies('nope')),
      empty: structuredClone(jiraLinksToDependencies([])),
      junk: structuredClone(jiraLinksToDependencies([null, 42, { direction: 'inward', inward: 'is blocked by' }, { direction: 'inward', inward: 'is blocked by', key: 'OK-1' }])),
    };
    assert.equal(out.absent, null);
    assert.equal(out.nul, null);
    assert.equal(out.string, null);
    assert.deepEqual(out.empty, { count: 0, dependsOn: [] });
    // Entries without a key are skipped; a missing summary is an empty string, never undefined.
    assert.deepEqual(out.junk, { count: 4, dependsOn: [{ key: 'OK-1', summary: '' }] });
  });

  // The cause-tag store keys on blockedEpisodeId(key, start). Both start sources are
  // Jira-owned and stable: a flag-on changelog timestamp, or the created date for the
  // create-already-flagged synthesis. Two reconstructions of the same history must agree.
  test('an episode id is identical across two reconstructions of the same history, including the create-already-flagged case', () => {
    const D = (m, d) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
    const createFlagged = [{ created: D(1, 5), items: [{ field: 'Flagged', fieldId: 'customfield_10021', fromString: 'Impediment', toString: '' }] }];
    const later = [{ created: D(1, 8), items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }] }];
    const id = (h, created) => {
      const b = structuredClone(jiraFlagsToBlockedIntervals(h, null, Date.UTC(2025, 0, 12), created));
      return b.intervals.map(iv => blockedEpisodeId('TEAM-1', iv.start));
    };
    const out = {
      synthA: id(createFlagged, D(1, 1)), synthB: id(createFlagged, D(1, 1)),
      laterA: id(later, D(1, 1)), laterB: id(later, D(1, 1)),
      createdMs: Date.UTC(2025, 0, 1), onMs: Date.UTC(2025, 0, 8),
    };
    assert.deepEqual(out.synthA, out.synthB);
    assert.deepEqual(out.synthA, [`TEAM-1@${out.createdMs}`]);
    assert.deepEqual(out.laterA, out.laterB);
    assert.deepEqual(out.laterA, [`TEAM-1@${out.onMs}`]);
  });

  // --- jiraChangelogToTransitions -------------------------------------------

  test('changelog->transitions keeps only status items, sorted, with author', () => {
    const histories = [
      { created: '2025-01-20T00:00:00Z', author: { displayName: 'Bob' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      { created: '2025-01-10T00:00:00Z', author: { displayName: 'Ann' }, items: [
        { field: 'status', fromString: 'To Do', toString: 'In Progress' },
        { field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }, // must be filtered out
        { field: 'assignee', toString: 'Ann' },                                     // must be filtered out
      ] },
    ];
    const t = structuredClone(jiraChangelogToTransitions(histories));
    assert.equal(t.length, 2);                          // 2 status items, the Flag + assignee dropped
    // sorted: Jan10 first
    assert.equal(t[0].from, 'To Do');
    assert.equal(t[0].to, 'In Progress');
    assert.equal(t[0].author, 'Ann');
    assert.equal(t[1].from, 'In Progress');
    assert.equal(t[1].to, 'Done');
    assert.equal(t[1].author, 'Bob');
  });

  // --- jiraIssueToCsvRow ----------------------------------------------------

  test('zero-transition issue emits a single blank-transition row', () => {
    const issue = { key: 'TEAM-9', fields: { status: 'To Do', created: '2025-01-01T00:00:00Z', flagged: false }, changelog: { histories: [] } };
    const rows = structuredClone(jiraIssueToCsvRow(issue));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]['Issue key'], 'TEAM-9');
    assert.equal(rows[0]['Status Transition.date'], '');               // blank -> buildTransitionRows yields empty timeline
    assert.equal(rows[0]['Custom field (Flagged)'], '');               // not flagged
  });

  // --- getBlockedTime -------------------------------------------------------

  test('getBlockedTime returns the blocked map only when present, else null', () => {
    const out = {
      withBlocked: structuredClone(getBlockedTime({ flow: { blocked: { available: true, totalBlockedDays: 5, timesBlocked: 2 } } })),
      noBlocked: structuredClone(getBlockedTime({ flow: {} })),
      noFlow: structuredClone(getBlockedTime({})),
    };
    assert.equal(out.withBlocked.totalBlockedDays, 5);
    assert.equal(out.withBlocked.timesBlocked, 2);
    assert.equal(out.noBlocked, null);
    assert.equal(out.noFlow, null);
  });

  test('issue->csv rows carry the transition columns AND make detectInputFormat route to transitions', () => {
    const issue = {
      key: 'TEAM-1',
      fields: { summary: 'S', issuetype: 'Story', status: 'Done', statusCategory: 'Done', priority: 'High', assignee: 'Ann', reporter: 'Bob', project: 'TEAM', labels: ['backend', 'api'], resolutiondate: '2025-01-20T00:00:00Z', created: '2025-01-01T00:00:00Z', flagged: true },
      changelog: { histories: [
        { created: '2025-01-10T00:00:00Z', author: { displayName: 'Ann' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
        { created: '2025-01-20T00:00:00Z', author: { displayName: 'Bob' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
      ] },
    };
    const rows = structuredClone(jiraIssueToCsvRow(issue));
    // Route detection keys on state.columns — prove the emitted column names are load-bearing.
    sandbox.state = { columns: JIRA_LIVE_COLUMNS };
    const detected = detectInputFormat();
    // Mutate a required column name off-contract -> must fall back to snapshot.
    sandbox.state.columns = JIRA_LIVE_COLUMNS.map(c => (c === 'Status Transition.from' ? 'transitionFrom' : c));
    const detectedAfterRename = detectInputFormat();
    assert.equal(rows.length, 2);                                     // one row per status transition
    assert.equal(rows[0]['Issue key'], 'TEAM-1');
    assert.equal(rows[0]['Custom field (Flagged)'], 'Impediment');    // current flag carried -> norm.flagged
    // Field parity with the CSV path (filters + Label breakdown + item detail).
    assert.equal(rows[0]['Priority'], 'High');
    assert.equal(rows[0]['Assignee'], 'Ann');
    assert.equal(rows[0]['Reporter'], 'Bob');
    assert.equal(rows[0]['Project key'], 'TEAM');
    assert.equal(rows[0]['Labels'], 'backend');                       // each label its own column...
    assert.equal(rows[0]['Labels_1'], 'api');                         // ...so collectMultiValue('Labels') -> ['backend','api']
    assert.equal(rows[0]['Status Transition.from'], 'To Do');
    assert.equal(rows[1]['Status Transition.to'], 'Done');
    assert.equal(detected, 'transitions');                            // the column bridge works
    assert.equal(detectedAfterRename, 'snapshot');                    // ...and is load-bearing
  });

  // --- jiraResolveFlagFieldId (match by NAME, not a hardcoded id) ---

  test('resolves the Flagged field id by type/untranslatedName/name, not a hardcoded id', () => {
    const FLAG_TYPE = 'com.atlassian.jira.plugin.system.customfieldtypes:flagged';
    const out = {
      // Tenant where Flagged is NOT customfield_10021: resolved by field TYPE (most portable).
      byType: jiraResolveFlagFieldId([
        { id: 'customfield_10001', name: 'Sprint', schema: { custom: 'x' } },
        { id: 'customfield_10300', name: 'Flagged', schema: { custom: FLAG_TYPE } },
      ]),
      // Renamed display name but English untranslatedName still 'Flagged'.
      byUntranslated: jiraResolveFlagFieldId([
        { id: 'customfield_10044', name: 'Bloqueado', untranslatedName: 'Flagged' },
      ]),
      // Last resort: plain display name.
      byName: jiraResolveFlagFieldId([{ id: 'customfield_10021', name: 'Flagged' }]),
      // No Flagged field present, or junk input → null (caller falls back to the default).
      none: jiraResolveFlagFieldId([{ id: 'customfield_10001', name: 'Sprint' }]),
      empty: jiraResolveFlagFieldId([]),
      notArray: jiraResolveFlagFieldId(null),
    };
    assert.equal(out.byType, 'customfield_10300');
    assert.equal(out.byUntranslated, 'customfield_10044');
    assert.equal(out.byName, 'customfield_10021');
    assert.equal(out.none, null);
    assert.equal(out.empty, null);
    assert.equal(out.notArray, null);
  });
});

// Board-config adapters: the live path seeds the TRUE board (ordered columns incl.
// empty, Jira categories) instead of inferring. These are PURE — no Tauri/network.
describe('Live-connect board-config adapters', () => {
  // --- jiraBoardConfigToShape -----------------------------------------------
  test('reshapes raw config → ordered columns (status NAMES) + a name→category map', () => {
    const raw = {
      configuration: { columnConfig: { columns: [
        { name: 'To Do', statuses: [{ id: '1' }] },
        { name: 'In Progress', statuses: [{ id: '2' }] },
        { name: 'Done', statuses: [{ id: '3' }, { id: '999' }] },   // 999 is unresolvable → dropped
        { name: 'Design', statuses: [{ id: '4' }] },                 // a real (currently empty) board column
      ] } },
      statuses: [
        { id: '10', name: 'Story', statuses: [
          { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
          { id: '2', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          { id: '3', name: 'Done', statusCategory: { key: 'done' } },
        ] },
        // a second issue type repeats id 1 (must dedupe), resolves the empty column's
        // status id 4, and carries id 5 'Triage' which is on NO board column.
        { id: '11', name: 'Bug', statuses: [
          { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
          { id: '4', name: 'Ready for Design', statusCategory: { key: 'new' } },
          { id: '5', name: 'Triage', statusCategory: { key: 'new' } },
        ] },
      ],
    };
    const shape = structuredClone(jiraBoardConfigToShape(raw));
    assert.deepEqual(shape.columns.map(c => c.name), ['To Do', 'In Progress', 'Done', 'Design']);
    assert.deepEqual(shape.columns[2].statusNames, ['Done']);          // 999 dropped (no resolvable name)
    assert.deepEqual(shape.columns[3].statusNames, ['Ready for Design']);   // empty column resolves its status
    assert.equal(shape.statusMeta['To Do'], 'todo');
    assert.equal(shape.statusMeta['In Progress'], 'active');
    assert.equal(shape.statusMeta['Done'], 'done');
    assert.equal(shape.statusMeta['Ready for Design'], 'todo');
    // 'Triage' is a project status on NO board column → MUST be excluded from statusMeta,
    // or it would seed a phantom empty "board column" for a status this board lacks.
    assert.equal('Triage' in shape.statusMeta, false);
  });

  // --- deriveBoardWorkflowDefinition ----------------------------------------
  test('a changelog-only status is interleaved at its visit-rank position, not appended after Done', () => {
    const columns = [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Progress', statusNames: ['In Progress'] },
      { name: 'Done', statusNames: ['Done'] },
    ];
    const nameCategory = { 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' };
    // 'Selected for Development' is a renamed/removed column: in issue history, not on the
    // current board. detected = board statuses PLUS the off-board status.
    const detected = ['To Do', 'In Progress', 'Done', 'Selected for Development'];
    // Changelog visit rank (lower = earlier): it historically sat BETWEEN To Do and In Progress.
    const rank = { 'To Do': 0, 'Selected for Development': 1, 'In Progress': 2, 'Done': 3 };
    const def = structuredClone(deriveBoardWorkflowDefinition(columns, nameCategory, detected, rank));
    const out = {
      order: def.stages.map(s => s.statuses[0]),
      partitions: validateWorkflowDefinition(def, detected),
      selIdx: def.stages.findIndex(s => s.statuses.includes('Selected for Development')),
      doneIdx: def.stages.findIndex(s => s.statuses.includes('Done')),
    };
    assert.equal(out.partitions, true);   // still an exact partition (no blanks, no inference fallback)
    // Interleaved at its true spot (after To Do, before In Progress), NOT appended after Done.
    assert.deepEqual(out.order, ['To Do', 'Selected for Development', 'In Progress', 'Done']);
    // The CFD-load-bearing invariant: the off-board status sits BEFORE Done in stage order
    // (the buggy append-after-Done would put it last → selIdx > doneIdx → flat band below Done).
    assert.ok(out.selIdx < out.doneIdx);
  });

  test('builds an exact partition: board order, empty columns kept, orphans appended', () => {
    const columns = [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Review', statusNames: ['Ready for Review', 'In Review'] },
      { name: 'Ready for Design', statusNames: ['Ready for Design'] },   // empty column (no issues)
      { name: 'Done', statusNames: ['Done'] },
    ];
    const nameCategory = { 'To Do': 'todo', 'Ready for Review': 'active', 'In Review': 'active', 'Ready for Design': 'todo', 'Done': 'done' };
    // detected = the board statuses (augmented) PLUS a retired status not on the board.
    const detected = ['To Do', 'Ready for Review', 'In Review', 'Ready for Design', 'Done', 'Legacy Status'];
    const def = structuredClone(deriveBoardWorkflowDefinition(columns, nameCategory, detected));
    const out = {
      order: def.stages.map(s => s.name),
      statuses: def.stages.map(s => s.statuses),
      partitions: validateWorkflowDefinition(def, detected),
      cats: deriveStatusCategoriesFromStages(def),
    };
    assert.equal(out.partitions, true);   // exact partition → no blanks, no inference fallback
    // 'Legacy Status' is an orphan with NO rank (no transitions passed). It's categorised
    // 'active' (fallback) and slotted at the END of its active phase window — after the active
    // "In Review" column, before the wait/done stages — NOT blindly appended after Done. A
    // non-done orphan must never land below Done (it would pin items in the CFD).
    assert.deepEqual(out.order, ['To Do', 'In Review', 'Legacy Status', 'Ready for Design', 'Done']);
    assert.deepEqual(out.statuses[1], ['Ready for Review', 'In Review']);   // merged column
    // Empty column kept in the partition (asserted by order/partitions above). Its board
    // category is To-Do, but it sits AFTER the active "In Review" column, so commitment-from-
    // order promotes it to 'wait' — an empty post-commitment queue is still post-commitment.
    assert.equal(out.cats['Ready for Design'], 'wait');
    assert.equal(out.cats['Legacy Status'], 'active');     // orphan (no column order) categorised via fallback, not promoted
  });

  test('a non-done orphan whose visit rank exceeds Done is still clamped BEFORE Done (category beats rank)', () => {
    const columns = [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Progress', statusNames: ['In Progress'] },
      { name: 'Done', statusNames: ['Done'] },
    ];
    const nameCategory = { 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' };
    const detected = ['To Do', 'In Progress', 'Done', 'Awaiting Sign-off'];
    // 'Awaiting Sign-off' falls to category 'active' (fallback). Its rank lands AFTER Done's
    // (a late-visited queue) — raw-rank ordering would push it BELOW Done; the category clamp
    // must keep a non-done status above Done so it can't pin items in the CFD.
    const rank = { 'To Do': 0, 'In Progress': 1, 'Done': 2, 'Awaiting Sign-off': 5 };
    const def = structuredClone(deriveBoardWorkflowDefinition(columns, nameCategory, detected, rank));
    const out = {
      order: def.stages.map(s => s.statuses[0]),
      partitions: validateWorkflowDefinition(def, detected),
      cats: deriveStatusCategoriesFromStages(def),
      orphanIdx: def.stages.findIndex(s => s.statuses.includes('Awaiting Sign-off')),
      doneIdx: def.stages.findIndex(s => s.statuses.includes('Done')),
    };
    assert.equal(out.partitions, true);
    assert.equal(out.cats['Awaiting Sign-off'], 'active');
    assert.ok(out.orphanIdx < out.doneIdx);   // clamped before Done despite the high rank
    assert.deepEqual(out.order, ['To Do', 'In Progress', 'Awaiting Sign-off', 'Done']);
  });

  test('a done-category orphan with a low rank stays in the done region (Done remains terminal)', () => {
    const columns = [
      { name: 'To Do', statusNames: ['To Do'] },
      { name: 'In Progress', statusNames: ['In Progress'] },
      { name: 'Done', statusNames: ['Done'] },
    ];
    const nameCategory = { 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' };
    const detected = ['To Do', 'In Progress', 'Done', 'Released'];
    // 'Released' falls to category 'done' (name fallback). A misleadingly LOW rank would, under
    // raw-rank ordering, drop it ABOVE the active stage; the clamp keeps it in the done region
    // (after the active stages), so the CFD's outcome bands stay after active work.
    const rank = { 'To Do': 0, 'Released': 1, 'In Progress': 2, 'Done': 3 };
    const def = structuredClone(deriveBoardWorkflowDefinition(columns, nameCategory, detected, rank));
    const out = {
      order: def.stages.map(s => s.statuses[0]),
      partitions: validateWorkflowDefinition(def, detected),
      cats: deriveStatusCategoriesFromStages(def),
      releasedIdx: def.stages.findIndex(s => s.statuses.includes('Released')),
      inProgIdx: def.stages.findIndex(s => s.statuses.includes('In Progress')),
    };
    assert.equal(out.partitions, true);
    assert.equal(out.cats['Released'], 'done');
    assert.ok(out.releasedIdx > out.inProgIdx);   // never lifted above the active stage
    assert.deepEqual(out.order, ['To Do', 'In Progress', 'Released', 'Done']);
  });

  test('a mixed-category column SPLITS per category (never collapses a status to done)', () => {
    const columns = [{ name: 'In Review', statusNames: ['Reviewing', 'Approved'] }];
    const nameCategory = { 'Reviewing': 'active', 'Approved': 'done' };   // mixed!
    const detected = ['Reviewing', 'Approved'];
    const def = structuredClone(deriveBoardWorkflowDefinition(columns, nameCategory, detected));
    const out = {
      nStages: def.stages.length,
      cats: deriveStatusCategoriesFromStages(def),
      partitions: validateWorkflowDefinition(def, detected),
    };
    assert.equal(out.partitions, true);
    assert.equal(out.nStages, 2);              // split, not one collapsed stage
    assert.equal(out.cats['Reviewing'], 'active');   // NOT recategorised to done
    assert.equal(out.cats['Approved'], 'done');
  });

  test('a status in two columns is kept in the first only (valid partition)', () => {
    const columns = [
      { name: 'Col A', statusNames: ['Shared', 'A-only'] },
      { name: 'Col B', statusNames: ['Shared', 'B-only'] },   // Shared duplicated
    ];
    const nameCategory = { 'Shared': 'active', 'A-only': 'active', 'B-only': 'active' };
    const detected = ['Shared', 'A-only', 'B-only'];
    const def = structuredClone(deriveBoardWorkflowDefinition(columns, nameCategory, detected));
    const colA = def.stages.find(s => s.name === 'Col A');
    const colB = def.stages.find(s => s.name === 'Col B');
    const out = {
      partitions: validateWorkflowDefinition(def, detected),
      aHasShared: colA.statuses.includes('Shared'),
      bHasShared: colB.statuses.includes('Shared'),
    };
    assert.equal(out.partitions, true);   // no status in two stages
    assert.equal(out.aHasShared, true);
    assert.equal(out.bHasShared, false);  // first column wins
  });
});
