import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { loadPage, pageSource, usageReferenceEngineSource } from './page-source.mjs';
import { closeTo } from './test-numbers.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

process.env.TZ = 'Europe/London';

const { githubRejoinedTimeline, githubProjectToSnapshot, githubStoredSource } = loadPage(
  pageSource(['00-saved-github']), ['githubRejoinedTimeline', 'githubProjectToSnapshot', 'githubStoredSource'],
).page;

// Results cross the vm boundary, so each is cloned into this realm before it is compared.

// ── GitHub Projects read (wiring: tests/github-project*.spec.ts) ──────────────
// The independent oracle: fixtures/github-projects-current.json carries the whole
// GithubProjectRead one organisation Project load must produce, hand-derived from GitHub's
// published Project and Issue schemas (and NOT from this adapter). `expected` is that read —
// exactly what github_project_fetch hands the page — so these tests feed the adapter the same
// bytes the desktop transport does.
const FIXTURE = JSON.parse(readFileSync(resolve('fixtures/github-projects-current.json'), 'utf8'));
const READ = FIXTURE.expected;
const readWith = (edit) => { const r = JSON.parse(JSON.stringify(READ)); edit(r); return r; };

// One raw row per Status move, so a card's own fields are read off its first row.
const cards = (rows) =>
  rows.filter((r, i) => rows.findIndex(x => x['Issue key'] === r['Issue key']) === i);

const HISTORY = { addTimeStatusOnly: 1 };

const countOf = (out, kind) => out.githubProject.exclusions.find(e => e.kind === kind).count;
const missing = (out, field) => out.githubProject.missingFields.find(m => m.field === field);

test('GitHub Project parent keys survive every transition row', () => {
  const expected = {
    'flowgauge-labs/flow-metrics-dashboard#1220': 'flowgauge-labs/flow-metrics-dashboard#42',
    'flowgauge-labs/flow-metrics-dashboard#650': 'other-org/other-repo#99',
    'flowgauge-labs/flow-metrics-dashboard#1301': '',
    'flowgauge-labs/flow-metrics-dashboard#1302': '',
  };
  const out = structuredClone(githubProjectToSnapshot(readWith(r => {
    const issues = r.items.filter(i => i.issue).slice(0, 4);
    issues[0].issue.parentKey = 'flowgauge-labs/flow-metrics-dashboard#42';
    issues[1].issue.parentKey = 'other-org/other-repo#99';
    issues[2].issue.parentKey = null;
    delete issues[3].issue.parentKey;
    r.items = issues;
  })));
  assert.strictEqual(out.outcome, 'ok');
  for (const row of out.rawRows) {
    assert.strictEqual(row['Parent key'] || '', expected[row['Issue key']], row['Issue key']);
  }
  assert.ok(out.rawRows.length > 4, 'includes transition rows');
});

test('GitHub Project malformed parent keys refuse the read', () => {
  for (const value of [42, {}, '', '   ']) {
    const out = structuredClone(githubProjectToSnapshot(readWith(r => { r.items[0].issue.parentKey = value; })));
    assert.strictEqual(out.outcome, 'invalid', JSON.stringify(value));
    assert.notStrictEqual(out.reason, '', JSON.stringify(value));
    assert.deepStrictEqual(out.rawRows, []);
  }
});

test('continuation manuals link to the authoritative privacy disclosure', () => {
  for (const filename of ['ARCHITECTURE.md', 'GITHUB-CONTINUATION.md']) {
    const stack = [fromMarkdown(readFileSync(resolve('docs', filename), 'utf8'))];
    const links = [];
    while (stack.length) {
      const node = stack.pop();
      if (node.type === 'link') links.push(node.url);
      if ('children' in node) stack.push(...node.children);
    }
    assert.ok(links.includes('PRIVACY.md#copied-project-history'), `${filename} links to the privacy disclosure`);
    if (filename === 'ARCHITECTURE.md') {
      assert.ok(links.includes('GITHUB-CONTINUATION.md'), 'Architecture links to the continuation manual');
    }
  }
});

test('an issue that is not closed is never added after closing, whatever its close date', () => {
  // #1307 joined after its close date with no Status move. Only GitHub's own state says it is
  // closed: open, or a state GitHub never sends, it opened in its Status when it joined.
  for (const issueState of ['OPEN', 'ARCHIVED']) {
    const out = structuredClone(githubProjectToSnapshot(readWith(r => {
      const issue = r.items.find((i) => i.id === 'PVTI_addedclosed').issue;
      issue.state = issueState;
      if (issueState === 'OPEN') issue.stateReason = null;
    })));
    assert.strictEqual(out.githubProject.history.addedClosed, 0);
    assert.strictEqual(out.githubProject.history.addTimeStatusOnly, HISTORY.addTimeStatusOnly + 1);
    const rows = out.rawRows.filter(r => r['Issue key'] === 'flowgauge-labs/flow-metrics-dashboard#1307');
    assert.deepStrictEqual(rows.map(r => [r['Status Transition.from'], r['Status Transition.to'], r['Status Transition.date']]),
      [['', 'Shipped', '2026-08-09T09:00:00Z']]);
  }
});

// Each stay off the Project ends at its own removal: a removal in the same second as the current
// join still ends the stay before it, and an earlier rejoin with no removal on record closes its
// stay at that stay's last move, not only the latest rejoin.
test("a rejoin's stay off the Project ends at its own removal, for every rejoin", () => {
  const timeline = (moves, membership, joinedAt, status) =>
    structuredClone(githubRejoinedTimeline(
      moves.map(([from, to, at]) => ({ from, to, at })),
      membership.map(([kind, createdAt]) => ({ kind, createdAt })),
      joinedAt, status));
  const T0 = '2026-07-01T09:00:00Z', T1 = '2026-07-02T09:00:00Z', T2 = '2026-07-03T09:00:00Z';
  const T3 = '2026-07-04T09:00:00Z', T4 = '2026-07-05T09:00:00Z', T5 = '2026-07-06T09:00:00Z';
  const T6 = '2026-07-07T09:00:00Z';

  // (a) Removed and re-added in the same second: Building runs to that removal.
  assert.deepStrictEqual(timeline([['', 'Ready', T0], ['Ready', 'Building', T1]], [['removed', T2]], T2, 'Building'), {
    transitions: [
      { from: '', to: 'Ready', at: T0 },
      { from: 'Ready', to: 'Building', at: T1 },
      { from: 'Building', to: '', at: T2 },
      { from: '', to: 'Building', at: T2 },
    ],
    withoutRemoval: false,
  });

  // (b) Two rejoins, the first with no removal on record: that stay closes at its last move.
  assert.deepStrictEqual(timeline(
    [['', 'Ready', T0], ['Ready', 'Building', T1], ['Building', 'Review', T4]],
    [['added', T3], ['removed', T5]], T6, 'Review'), {
    transitions: [
      { from: '', to: 'Ready', at: T0 },
      { from: 'Ready', to: 'Building', at: T1 },
      { from: 'Building', to: '', at: T1 },
      { from: '', to: 'Building', at: T3 },
      { from: 'Building', to: 'Review', at: T4 },
      { from: 'Review', to: '', at: T5 },
      { from: '', to: 'Review', at: T6 },
    ],
    withoutRemoval: true,
  });

  // (c) One rejoin with its removal strictly between the last move and the join.
  assert.deepStrictEqual(timeline([['', 'Ready', T0], ['Ready', 'Building', T1]], [['removed', T2]], T3, 'Building'), {
    transitions: [
      { from: '', to: 'Ready', at: T0 },
      { from: 'Ready', to: 'Building', at: T1 },
      { from: 'Building', to: '', at: T2 },
      { from: '', to: 'Building', at: T3 },
    ],
    withoutRemoval: false,
  });

  // (d) An earlier rejoin's removal and add share an instant too, not just the current join A;
  // the add is listed before the removal in the input to prove order can't mask the bug.
  assert.deepStrictEqual(timeline(
    [['', 'Ready', T0], ['Ready', 'Building', T1], ['Building', 'Review', T4]],
    [['added', T2], ['removed', T2], ['removed', T5]], T6, 'Review'), {
    transitions: [
      { from: '', to: 'Ready', at: T0 },
      { from: 'Ready', to: 'Building', at: T1 },
      { from: 'Building', to: '', at: T2 },
      { from: '', to: 'Building', at: T2 },
      { from: 'Building', to: 'Review', at: T4 },
      { from: 'Review', to: '', at: T5 },
      { from: '', to: 'Review', at: T6 },
    ],
    withoutRemoval: false,
  });
});

test('Status moves are ordered by time, a tie keeping the order GitHub listed them', () => {
  // Out of order, with two moves at one instant: the earlier one sorts first, and the tie
  // keeps the timeline's own order rather than any order of the names.
  const out = structuredClone(githubProjectToSnapshot(readWith(r => {
    const open = r.items.find((i) => i.id === 'PVTI_open');
    open.issue.statusEvents = [
      { createdAt: '2026-08-05T10:00:00Z', previousStatus: 'Ready', status: 'Review', wasAutomated: false },
      { createdAt: '2026-08-03T09:00:00Z', previousStatus: '', status: 'Ready', wasAutomated: false },
      { createdAt: '2026-08-05T10:00:00Z', previousStatus: 'Review', status: 'Building', wasAutomated: false },
    ];
    r.items = [open];
  })));
  assert.deepStrictEqual(out.rawRows.map(r => [r['Status Transition.from'], r['Status Transition.to'], r['Status Transition.date']]), [
    ['', 'Ready', '2026-08-03T09:00:00Z'],
    ['Ready', 'Review', '2026-08-05T10:00:00Z'],
    ['Review', 'Building', '2026-08-05T10:00:00Z'],
  ]);
});

test('an item that could match two excluded classes is counted once, in the higher class', () => {
  // A redacted card that still names PullRequest content, and a redacted card naming a draft:
  // inaccessible wins over both, so neither the pull-request nor the draft count moves.
  const out = structuredClone(githubProjectToSnapshot(readWith(r => {
    r.items = [
      { id: 'PVTI_x', itemType: 'REDACTED', isArchived: false, contentType: 'PullRequest', status: null, issue: null },
      { id: 'PVTI_y', itemType: 'REDACTED', isArchived: false, contentType: 'DraftIssue', status: null, issue: null },
      { id: 'PVTI_z', itemType: 'PULL_REQUEST', isArchived: false, contentType: null, status: null, issue: null },
      r.items[4],
    ];
  })));

  assert.strictEqual(out.outcome, 'ok');
  assert.strictEqual(countOf(out, 'redacted'), 3);
  assert.strictEqual(countOf(out, 'pullRequests'), 0);
  assert.strictEqual(countOf(out, 'drafts'), 0);
  assert.strictEqual(countOf(out, 'unsupported'), 0);
  // Counted once each: three excluded plus the one supported issue is the whole inventory.
  assert.strictEqual(cards(out.rawRows).length, 1);
});

test('unrecognised content and unrecognised item types are counted as unsupported, not dropped', () => {
  const out = structuredClone(githubProjectToSnapshot(readWith(r => {
    r.items = [
      { id: 'PVTI_x', itemType: 'DISCUSSION', isArchived: false, contentType: 'Discussion', status: 'Ready', issue: null },
      // A content type we do support carried by an item type we do not: still unsupported, never
      // quietly treated as an issue.
      { id: 'PVTI_y', itemType: 'SOMETHING_NEW', isArchived: false, contentType: 'Issue', status: 'Ready', issue: r.items[0].issue },
      r.items[4],
    ];
  })));

  assert.strictEqual(out.outcome, 'ok');
  assert.strictEqual(countOf(out, 'unsupported'), 2);
  assert.strictEqual(countOf(out, 'redacted'), 0);
  assert.strictEqual(cards(out.rawRows).length, 1);
});

test('a malformed envelope fails the conversion rather than counting as an exclusion', () => {
  const cases = [
    ['no read at all', null],
    ['no project identifier', readWith(r => { r.projectId = ''; })],
    ['a Project number that is not a whole number', readWith(r => { r.number = 7.5; })],
    ['no item list', readWith(r => { r.items = 'lots'; })],
    ['an item with no identifier', readWith(r => { r.items[0].id = null; })],
    ['an isArchived flag that is not a boolean', readWith(r => { r.items[0].isArchived = 'yes'; })],
    // Issue content with nothing behind it is a broken envelope, NOT a redacted card: a
    // redacted card says so in its own type and carries no content type at all.
    ['Issue content carrying no issue', readWith(r => { r.items[0].issue = null; })],
    ['an issue with no repository', readWith(r => { r.items[0].issue.repository = ''; })],
    ['labels that are not text', readWith(r => { r.items[0].issue.labels = [{ name: 'bug' }]; })],
    ['two Status options sharing a name', readWith(r => { r.statusField.options[1].name = 'Ready'; })],
    // The Status history is untrusted too: a timeline built from a value GitHub could not have
    // returned would re-date the card's whole flow.
    ['an issue card with no joined date', readWith(r => { r.items[0].createdAt = null; })],
    ['Status moves that are not a list', readWith(r => { r.items[0].issue.statusEvents = 'moves'; })],
    ['a Status move on a day not in its month', readWith(r => { r.items[0].issue.statusEvents[0].createdAt = '2026-02-31T00:00:00Z'; })],
    ['a Status move with no previous Status', readWith(r => { delete r.items[0].issue.statusEvents[0].previousStatus; })],
    ['a Status move whose automation flag is not a boolean', readWith(r => { r.items[0].issue.statusEvents[0].wasAutomated = 'no'; })],
    ['a Project membership record that is not a list', readWith(r => { r.items[0].issue.membershipEvents = null; })],
    ['a membership event of an unknown kind', readWith(r => { r.items.find((i) => i.id === 'PVTI_rejoined').issue.membershipEvents[0].kind = 'archived'; })],
    ['a membership event on a day not in its month', readWith(r => { r.items.find((i) => i.id === 'PVTI_rejoined').issue.membershipEvents[1].createdAt = '2026-02-31T00:00:00Z'; })],
    ['a retired-name flag that is not a boolean', readWith(r => { r.items[0].renamedTail = 'yes'; })],
    ['an unrecorded-Status flag that is not a boolean', readWith(r => { r.items[0].unrecordedStatus = 'yes'; })],
    ['closing pull requests with an unreadable merge date', readWith(r => { r.items[0].issue.closingPrs = { mergedAt: 'soon', capped: false }; })],
    ['a pull request body forwarded as typed review evidence', readWith(r => {
      r.items.find((i) => i.issue?.number === 1303).issue.closingPrs.reviews[0].body = 'SENTINEL_PRIVATE_BODY';
    })],
    ['closing pull requests without the review inventory', readWith(r => {
      delete r.items.find((i) => i.issue?.number === 1303).issue.closingPrs.reviews;
    })],
    ['the same pull request id on conflicting issues', readWith(r => {
      r.items.find((i) => i.issue?.number === 1305).issue.closingPrs.reviews[0].id = 'PR_73';
    })],
    ['a read-level history total that is not a whole number', readWith(r => { r.foreignProjectEvents = -1; })],
  ];

  for (const [label, read] of cases) {
    const out = structuredClone(githubProjectToSnapshot(read));
    assert.strictEqual(out.outcome, 'invalid', label);
    assert.notStrictEqual(out.reason, '', label);
    assert.deepStrictEqual(out.rawRows, [], label);
    assert.strictEqual(out.githubProject, null, label);
  }
});

// GitHub's schema makes Issue.subIssuesSummary.total a non-null Int, so any other value is a
// broken read: taken as zero, a parent item would pass for a delivered one.
test('the GitHub read refuses an issue whose sub-issue count is not a whole number', () => {
  const cases = [['text', '2'], ['negative', -1], ['fractional', 1.5], ['absent', undefined]];
  for (const [label, count] of cases) {
    const out = structuredClone(githubProjectToSnapshot(readWith(r => {
      if (count === undefined) delete r.items[0].issue.subIssueCount; else r.items[0].issue.subIssueCount = count;
    })));
    assert.strictEqual(out.outcome, 'invalid', label);
    assert.strictEqual(out.reason, 'Issue I_a came back without a readable sub-issue count.', label);
    assert.deepStrictEqual(out.rawRows, [], label);
    assert.strictEqual(out.githubProject, null, label);
  }
});

test('a Project with nothing supported left carries the counts and a No supported issues outcome', () => {
  const out = structuredClone(githubProjectToSnapshot(readWith(r => { r.items = [r.items[1], r.items[2], r.items[3]]; })));

  assert.strictEqual(out.outcome, 'no-supported-issues');
  assert.ok(out.reason.includes('No supported issues'));
  assert.deepStrictEqual(out.rawRows, []);
  // The counts survive the empty outcome — that is the whole point of naming it.
  assert.deepStrictEqual(out.githubProject.exclusions, [
    { kind: 'redacted', count: 1, reason: 'inaccessible' },
    { kind: 'pullRequests', count: 1, reason: 'not the issue delivery unit' },
    { kind: 'drafts', count: 1, reason: 'not a repository issue' },
    { kind: 'unsupported', count: 0, reason: 'unrecognised content' },
  ]);
  assert.strictEqual(out.githubProject.id, 'PVT_kwDOAlpha');
});

// Six issues cloned from the fixture's first item: the native type against a label, a padded
// upper-case default label, a prefixed label, a label that names no type, two labels naming two
// types, and no labels at all. `extra` adds further untyped issues by their labels.
const typeRead = (extra = []) => readWith(r => {
  const base = r.items[0];
  const cases = [
    ['Feature', ['bug']], [null, ['BUG ']], [null, ['type:bug']], [null, ['work-item']], [null, ['bug', 'task']], [null, []],
    ...extra.map((labels) => [null, labels]),
  ];
  r.items = cases.map(([issueType, labels], i) => ({
    ...base, id: `PVTI_${i + 1}`, issue: { ...base.issue, id: `I_${i + 1}`, number: i + 1, issueType, labels },
  }));
});

test('the converter writes the native work item type only and notes no Issue Type gap', () => {
  const out = structuredClone(githubProjectToSnapshot(typeRead()));

  // Labels are left to normalise time: the cell is the source field, blank when GitHub has none.
  assert.deepStrictEqual(cards(out.rawRows).map(r => r['Issue Type']), ['Feature', '', '', '', '', '']);
  // Which untyped items labels place depends on the mapping in force, so the rows count them.
  assert.strictEqual(missing(out, 'Issue Type'), undefined);
});

test('duplicate identities fail the conversion', () => {
  const dupes = [
    ['two items sharing an item id', readWith(r => { r.items[4].id = r.items[0].id; })],
    ['two items carrying the same issue', readWith(r => { r.items[4].issue.id = r.items[0].issue.id; })],
    // Same repository, same number = the same issue key; two rows under one key would be
    // double-counted by every metric downstream.
    ['two issues sharing a repository-qualified key', readWith(r => { r.items[4].issue.number = r.items[0].issue.number; })],
    ['two Status options sharing an id', readWith(r => { r.statusField.options[1].id = 'o1'; })],
  ];

  for (const [label, read] of dupes) {
    const out = structuredClone(githubProjectToSnapshot(read));
    assert.strictEqual(out.outcome, 'invalid', label);
    assert.strictEqual(out.githubProject, null, label);
  }
});

// ── REVERT AND CI EVIDENCE ────────────────────────────────────────────────────────
// The oracle is the committed Rust serialisation (GithubProjectRead in src-tauri/src/github/project.rs,
// ClosingPrReview and RevertRecord in src-tauri/src/github/timelines.rs, CiEvidence and CiPermissions
// in src-tauri/src/github/checks.rs) and the fixture's
// `expected`, which the Rust harness asserts that read produces.
const reviewsOf = (read) => read.items.flatMap((i) => i.issue?.closingPrs?.reviews || []);
const reviewOf = (read, id) => reviewsOf(read).find(r => r.id === id);

test('a Project read carries each closing pull request’s reverts and CI evidence and the read’s permissions', () => {
  const out = structuredClone(githubProjectToSnapshot(READ));
  assert.strictEqual(out.outcome, 'ok');
  assert.deepStrictEqual(out.githubProject.ciPermissions, { checksMissing: [], actionsMissing: [], statusesMissing: [] });
  assert.strictEqual(out.githubProject.ciBudgetReset, null);
  const stored = out.rawRows.find(r => r['Issue key'].endsWith('#1303')).github.closingPrReviews;
  assert.deepStrictEqual(stored, [reviewOf(READ, 'PR_73')]);
  assert.deepStrictEqual(stored[0].reverts, [{ id: 'PR_120', number: 120, repository: 'flowgauge-labs/flow-metrics-dashboard', mergedAt: '2026-08-13T11:00:00Z' }]);
  assert.deepStrictEqual(stored[0].ci, { kind: 'counted', failedHeads: 1, green: true });

  // Every CI kind the read can carry, the unreadable permission list, and a budget reset.
  const kinds = [{ kind: 'nochecks' }, { kind: 'incomplete' }, { kind: 'incomplete', unplaceable: true }, { kind: 'forcepushednoactions' }, { kind: 'forcepushedotherreporter' }, { kind: 'capped' },
    { kind: 'unreadable' }, { kind: 'budgetexhausted', reset: '2026-08-21T11:00:00Z' }];
  for (const ci of kinds) {
    const read = readWith(r => {
      reviewOf(r, 'PR_110').ci = ci;
      r.ciPermissions = { unreadable: 'rate-limited reset=1787310000' };
      r.ciBudgetReset = '2026-08-21T11:00:00Z';
    });
    const kept = structuredClone(githubProjectToSnapshot(read));
    assert.strictEqual(kept.outcome, 'ok', ci.kind);
    assert.deepStrictEqual(kept.rawRows.find(r => r['Issue key'].endsWith('#1311')).github.closingPrReviews[0].ci, ci, ci.kind);
    assert.deepStrictEqual(kept.githubProject.ciPermissions, { unreadable: 'rate-limited reset=1787310000' }, ci.kind);
    assert.strictEqual(kept.githubProject.ciBudgetReset, '2026-08-21T11:00:00Z', ci.kind);
  }

  // A merged pull request GitHub refused a reference to has no reverts list, and is counted
  // among the cards the dashboard holds.
  const refused = structuredClone(githubProjectToSnapshot(readWith(r => { reviewOf(r, 'PR_73').reverts = null; r.unreadableRevertRefs = 1; })));
  assert.strictEqual(refused.outcome, 'ok');
  assert.strictEqual(refused.githubProject.history.unreadableRevertRefs, 1);

  // A merged pull request with more references than the read covers is marked on its own
  // record and counted in the read's total.
  const capped = structuredClone(githubProjectToSnapshot(readWith(r => { reviewOf(r, 'PR_110').revertsCapped = true; r.revertRefsCapped = 1; })));
  assert.strictEqual(capped.outcome, 'ok');
  assert.strictEqual(capped.rawRows.find(r => r['Issue key'].endsWith('#1311')).github.closingPrReviews[0].revertsCapped, true);
  assert.strictEqual(capped.githubProject.history.revertRefsCapped, 1);
});

describe('a read with hostile revert or CI evidence, permissions or budget reset is refused whole', () => {
  const onPr = (id, edit) => readWith(r => edit(reviewOf(r, id)));
  const cases = [
    ['reverts that are not a list', onPr('PR_73', p => { p.reverts = 'PR_120'; })],
    ['a revert carrying its title', onPr('PR_73', p => { p.reverts[0].title = 'Revert "Ship it"'; })],
    ['a revert without its merge', onPr('PR_73', p => { p.reverts[0].mergedAt = null; })],
    ['a revert counted twice', onPr('PR_73', p => { p.reverts.push({ ...p.reverts[0] }); })],
    ['a revert without a whole number', onPr('PR_73', p => { p.reverts[0].number = '120'; })],
    ['CI evidence without reverts', onPr('PR_73', p => { delete p.reverts; })],
    ['reverts without CI evidence', onPr('PR_73', p => { delete p.ci; })],
    ['a CI kind the read never sends', onPr('PR_73', p => { p.ci = { kind: 'passed' }; })],
    ['a prototype key as the CI kind', onPr('PR_73', p => { p.ci = { kind: '__proto__' }; })],
    ['a negative failed-head count', onPr('PR_73', p => { p.ci.failedHeads = -1; })],
    ['a fractional failed-head count', onPr('PR_73', p => { p.ci.failedHeads = 1.5; })],
    ['a green flag that is not a boolean', onPr('PR_73', p => { p.ci.green = 'true'; })],
    ['a counted verdict with no failed commit that never passed', onPr('PR_73', p => { p.ci = { kind: 'counted', failedHeads: 0, green: false }; })],
    ['a counted verdict with an extra key', onPr('PR_73', p => { p.ci.heads = ['c0ffee']; })],
    ['a counted verdict without its green flag', onPr('PR_73', p => { delete p.ci.green; })],
    ['a keyless kind with a field', onPr('PR_110', p => { p.ci = { kind: 'nochecks', reset: '2026-08-21T11:00:00Z' }; })],
    ['a force-push verdict hiding another app with a field', onPr('PR_110', p => { p.ci = { kind: 'forcepushedotherreporter', failedHeads: 1 }; })],
    ['an incomplete verdict whose unplaceable flag is false', onPr('PR_110', p => { p.ci = { kind: 'incomplete', unplaceable: false }; })],
    ['an incomplete verdict whose unplaceable flag is not a boolean', onPr('PR_110', p => { p.ci = { kind: 'incomplete', unplaceable: 'yes' }; })],
    ['a budget verdict without a reset', onPr('PR_110', p => { p.ci = { kind: 'budgetexhausted' }; })],
    ['a budget reset as a number', onPr('PR_110', p => { p.ci = { kind: 'budgetexhausted', reset: 1787310000 }; })],
    ['a budget reset with fractional seconds', onPr('PR_110', p => { p.ci = { kind: 'budgetexhausted', reset: '2026-08-21T11:00:00.000Z' }; })],
    ['CI evidence as a list', onPr('PR_110', p => { p.ci = [{ kind: 'nochecks' }]; })],
    ['CI evidence on an unmerged pull request', onPr('PR_80', p => { p.ci = { kind: 'nochecks' }; })],
    ['reverts of an unmerged pull request', onPr('PR_80', p => { p.reverts = null; })],
    ['reverts without their capped flag', onPr('PR_73', p => { delete p.revertsCapped; })],
    ['a capped flag that is not a boolean', onPr('PR_73', p => { p.revertsCapped = 'true'; })],
    ['a capped reference list on an unmerged pull request', onPr('PR_80', p => { p.revertsCapped = true; })],
    // One pull request closing two cards must carry the same evidence on both.
    ['one pull request with two verdicts', readWith(r => {
      const copy = { ...reviewOf(r, 'PR_73'), ci: { kind: 'nochecks' } };
      r.items[0].issue.closingPrs = { mergedAt: copy.mergedAt, capped: false, reviews: [copy] };
    })],
    ['no permission list', readWith(r => { delete r.ciPermissions; })],
    ['a permission list with an extra key', readWith(r => { r.ciPermissions.pullRequestsMissing = []; })],
    ['a permission list naming a hostile login', readWith(r => { r.ciPermissions.checksMissing = ['<img src=x>']; })],
    ['a permission list naming a login as a number', readWith(r => { r.ciPermissions.actionsMissing = [7]; })],
    ['a permission list naming a hostile statuses login', readWith(r => { r.ciPermissions.statusesMissing = ['<img src=x>']; })],
    ['a permission list whose statuses logins are a string', readWith(r => { r.ciPermissions.statusesMissing = 'flowgauge-labs'; })],
    ['a permission list in the shape read before commit statuses', readWith(r => { delete r.ciPermissions.statusesMissing; })],
    ['a permission list whose statuses logins are unknown', readWith(r => { r.ciPermissions.statusesMissing = null; })],
    ['a permission list that is half unreadable', readWith(r => { r.ciPermissions.unreadable = 'forbidden'; })],
    ['an unreadable permission list of an unknown kind', readWith(r => { r.ciPermissions = { unreadable: 'teapot' }; })],
    ['an unreadable permission list whose kind is a list', readWith(r => { r.ciPermissions = { unreadable: ['forbidden'] }; })],
    ['no budget reset', readWith(r => { delete r.ciBudgetReset; })],
    ['a budget reset on a day not in its month', readWith(r => { r.ciBudgetReset = '2026-02-31T00:00:00Z'; })],
    ['a budget reset as a number', readWith(r => { r.ciBudgetReset = 1787310000; })],
    ['no count of refused revert references', readWith(r => { delete r.unreadableRevertRefs; })],
    ['a negative count of capped revert references', readWith(r => { r.revertRefsCapped = -1; })],
  ];
  for (const [index, [label, read]] of cases.entries()) {
    test(`${index + 1}: ${label}`, () => {
      const out = structuredClone(githubProjectToSnapshot(read));
      assert.strictEqual(out.outcome, 'invalid', label);
      assert.notStrictEqual(out.reason, '', label);
      assert.deepStrictEqual(out.rawRows, [], label);
      assert.strictEqual(out.githubProject, null, label);
    });
  }

  // The positive control: the one pull request on two cards is accepted when both agree.
  test('positive control: one pull request on two cards agrees', () => {
    const agreeing = structuredClone(githubProjectToSnapshot(readWith(r => {
      const copy = reviewOf(r, 'PR_73');
      r.items[0].issue.closingPrs = { mergedAt: copy.mergedAt, capped: false, reviews: [copy] };
    })));
    assert.strictEqual(agreeing.outcome, 'ok');
  });
});

// Synthetic dates are fixed, not calculated by adapter helpers.
const CONTINUATION = JSON.parse(readFileSync(resolve('fixtures/github-project-continuation.json'), 'utf8'));
const continued = (read, attachment) => structuredClone(githubProjectToSnapshot(read, attachment));
const continuationMoves = (out, issueId) => out.rawRows.filter(row => row.github.issueId === issueId)
  .map(row => [row['Status Transition.from'], row['Status Transition.to'], row['Status Transition.date']]);
const ORIGINAL_DELIVERED_MOVES = [
  ['', 'Ready', '2026-09-01T00:00:00Z'],
  ['Ready', 'Active', '2026-09-03T00:00:00Z'],
  ['Active', 'Waiting', '2026-09-05T00:00:00Z'],
  ['Waiting', 'Done', '2026-09-11T00:00:00Z'],
];
const ORIGINAL_OPEN_MOVES = [
  ['', 'Ready', '2026-09-01T00:00:00Z'],
  ['Ready', 'Active', '2026-09-03T00:00:00Z'],
];

// Remove read-time stamps only when comparing two independent invocations of the ordinary adapter.
const withoutReadTime = out => {
  const copy = structuredClone(out);
  for (const row of copy.rawRows) delete row.github.blockedReadAt;
  return copy;
};


test('closed-before-join conversion distinguishes later placement from recorded journeys', () => {
  const J = '2026-10-01T00:00:00Z', C = '2026-09-05T00:00:00Z', A = '2026-10-02T00:00:00Z';
  const empty = [['', '', '']];
  const placed = [['', 'Shipped', A]];
  const cases = [
    { label: 'blank to Shipped later', moves: placed, expected: empty, kind: 'addedClosed', resolved: C },
    { label: 'Ready to Shipped later', moves: [['Ready', 'Shipped', A]], expected: empty, kind: 'addedClosed', resolved: C },
    { label: 'later complete journey', moves: [['', 'Ready', A], ['Ready', 'Building', '2026-10-03T00:00:00Z'],
      ['Building', 'Shipped', '2026-10-04T00:00:00Z']], expected: empty, kind: 'addedClosed', resolved: C },
    { label: 'placement exactly at join', moves: [['', 'Shipped', J]], expected: empty, kind: 'addedClosed', resolved: C },
    { label: 'closure equals join', moves: placed, closedAt: J, expected: placed, kind: 'withHistory', resolved: J },
    { label: 'open with stale closure', moves: placed, state: 'OPEN', expected: placed, kind: 'withHistory', resolved: C, resolution: '' },
    { label: 'reclosed after placement', moves: placed, closedAt: '2026-10-05T00:00:00Z', expected: placed,
      kind: 'withHistory', resolved: '2026-10-05T00:00:00Z' },
    { label: 'malformed closure', moves: placed, closedAt: '2026-02-31T00:00:00Z', expected: placed,
      kind: 'withHistory', resolved: '', missingResolved: 1 },
    { label: 'later placement then cleared', moves: [...placed, ['Shipped', '', '2026-10-03T00:00:00Z']], status: null,
      expected: empty, kind: 'addedClosed', resolved: C, marker: true },
    { label: 'never placed', moves: [], status: null, expected: empty, kind: 'neverPlaced', resolved: C },
  ];
  const kinds = ['withHistory', 'addTimeStatusOnly', 'neverPlaced', 'addedClosed', 'statusUnrecorded'];
  const actual = cases.map(scenario => {
    const out = structuredClone(githubProjectToSnapshot(readWith(r => {
      const item = r.items.find(i => i.id === 'PVTI_addedclosed');
      item.createdAt = J;
      item.status = Object.hasOwn(scenario, 'status') ? scenario.status : 'Shipped';
      Object.assign(item.issue, { createdAt: '2026-09-01T00:00:00Z', closedAt: scenario.closedAt || C,
        state: scenario.state || 'CLOSED', stateReason: scenario.state === 'OPEN' ? null : 'COMPLETED',
        statusEvents: scenario.moves.map(([previousStatus, status, createdAt]) => ({ previousStatus, status, createdAt, wasAutomated: false })) });
      r.items = [item];
    })));
    const row = out.rawRows[0];
    return { label: scenario.label, outcome: out.outcome,
      moves: out.rawRows.map(r => [r['Status Transition.from'], r['Status Transition.to'], r['Status Transition.date']]),
      history: Object.fromEntries(kinds.map(kind => [kind, out.githubProject?.history[kind]])),
      resolved: row?.Resolved, resolution: row?.Resolution, marker: row?.github.addedClosed,
      missingResolved: missing(out, 'Resolved')?.count || 0 };
  });
  const expected = cases.map(scenario => ({ label: scenario.label, outcome: 'ok', moves: scenario.expected,
    history: Object.fromEntries(kinds.map(kind => [kind, kind === scenario.kind ? 1 : 0])),
    resolved: scenario.resolved, resolution: scenario.resolution ?? 'COMPLETED', marker: scenario.marker,
    missingResolved: scenario.missingResolved || 0 }));

  const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
  read.items = [read.items[1]];
  for (const side of [attachment.source, attachment.target]) {
    side.items = [side.items[1]];
    side.inventory = { totalCount: 1, readCount: 1, excludedCount: 0, complete: true };
    side.items[0].status = 'Done';
    Object.assign(side.items[0].issue, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-09-02T00:00:00Z' });
  }
  const original = attachment.source.items[0];
  original.createdAt = '2026-09-03T00:00:00Z';
  original.issue.membershipEvents[0].createdAt = original.createdAt;
  original.issue.statusEvents = [{ id: 'SYN_added_closed_move', projectId: attachment.source.projectId,
    previousStatus: '', status: 'Done', createdAt: '2026-09-04T00:00:00Z', wasAutomated: false }];
  original.coverage = { totalCount: 2, readCount: 2, retainedCount: 2, complete: true };
  attachment.target.items[0].issue.statusEvents[0].status = 'Done';
  const native = read.items[0];
  native.status = 'Active';
  native.unrecordedStatus = false;
  Object.assign(native.issue, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-09-02T00:00:00Z' });
  native.issue.statusEvents[0].status = 'Done';
  const out = continued(read, attachment);
  actual.push({ label: 'continued later placement with changed current Status', outcome: out.outcome, reason: out.reason,
    moves: continuationMoves(out, 'SYN_issue_2'), history: out.githubProject && {
      statusUnrecorded: out.githubProject.history.statusUnrecorded, addedClosed: out.githubProject.history.addedClosed,
    }, resolved: out.rawRows[0]?.Resolved });
  expected.push({ label: 'continued later placement with changed current Status', outcome: 'ok', reason: '', moves: empty,
    history: { statusUnrecorded: 1, addedClosed: 0 }, resolved: '2026-09-02T00:00:00Z' });
  assert.deepStrictEqual(actual, expected);
});

test('stored added-closed markers are true-only and consistent with empty Status history', () => {
  const baseline = structuredClone(githubProjectToSnapshot(READ));
  const stored = value => structuredClone(githubStoredSource(value));
  const cases = [{ label: 'unchanged fixture', value: baseline, refused: false }];
  for (const marker of [false, null, 'true', 1]) {
    const value = structuredClone(baseline);
    value.rawRows.find(r => r['Issue key'].endsWith('#1307')).github.addedClosed = marker;
    cases.push({ label: `invalid marker ${JSON.stringify(marker)}`, value, refused: true });
  }
  const genuine = structuredClone(baseline);
  for (const row of genuine.rawRows.filter(r => r['Issue key'].endsWith('#1303'))) row.github.addedClosed = true;
  cases.push({ label: 'true on a genuine journey', value: genuine, refused: true });
  const valid = structuredClone(baseline);
  const row = valid.rawRows.find(r => r['Issue key'].endsWith('#1307'));
  row.Status = '';
  row.github.addedClosed = true;
  cases.push({ label: 'valid cleared Status marker', value: valid, refused: false });
  for (const [label, field, cell] of [['marker without closure', 'Resolved', ''], ['marker with current Status', 'Status', 'Shipped']]) {
    const value = structuredClone(valid);
    value.rawRows.find(r => r['Issue key'].endsWith('#1307'))[field] = cell;
    cases.push({ label, value, refused: true });
  }
  const results = cases.map(({ label, value }) => {
    const out = stored(value);
    return { label, refused: out.project === null, cause: out.refusal.trim().length > 0 };
  });
  assert.deepStrictEqual(results, cases.map(({ label, refused }) => ({ label, refused, cause: refused })));
});

test('a stored Project whose budget-exhausted verdict has no CI budget reset is refused', () => {
  const reset = '2026-08-21T11:00:00Z';
  const baseline = structuredClone(githubProjectToSnapshot(READ));
  assert.ok('ciPermissions' in baseline.githubProject && 'ciBudgetReset' in baseline.githubProject, 'the baseline carries CI evidence');
  const withBudgetVerdict = (sourceReset) => {
    const value = structuredClone(baseline);
    // A pull request closing several cards carries the same verdict on every stored record of it.
    const records = value.rawRows.flatMap(row => row.github.closingPrReviews ?? []).filter(record => record.id === 'PR_110');
    assert.ok(records.length > 0, 'the fixture holds a stored record of PR_110');
    for (const record of records) record.ci = { kind: 'budgetexhausted', reset };
    value.githubProject.ciBudgetReset = sourceReset;
    return value;
  };
  const cases = [
    { label: 'unchanged baseline', value: baseline, refused: false },
    { label: 'budget verdict with no source reset', value: withBudgetVerdict(null), refused: true },
    { label: 'budget verdict with the source reset', value: withBudgetVerdict(reset), refused: false },
  ];
  const results = cases.map(({ label, value }) => {
    const out = structuredClone(githubStoredSource(value));
    return { label, refused: out.project === null, cause: out.refusal.trim().length > 0 };
  });
  assert.deepStrictEqual(results, cases.map(({ label, refused }) => ({ label, refused, cause: refused })));
});

test('continuation preserves original native dates and excludes copied setup', () => {
  const fixture = structuredClone(CONTINUATION);
  const before = structuredClone(fixture);
  const out = continued(fixture.nativeReplacement, fixture.attachment);
  assert.strictEqual(out.outcome, 'ok');
  assert.deepStrictEqual(continuationMoves(out, 'SYN_issue_1'), ORIGINAL_DELIVERED_MOVES,
    'creation September 1, commitment September 3, wait September 5 and first Done September 11, without copy setup');
  assert.deepStrictEqual(continuationMoves(out, 'SYN_issue_2'), ORIGINAL_OPEN_MOVES,
    'the open item retains September 3 commitment rather than October 28 copy age');
  const delivered = out.rawRows.find(row => row.github.issueId === 'SYN_issue_1');
  assert.strictEqual(delivered.Created, '2026-09-01T00:00:00Z');
  assert.strictEqual(delivered.Resolved, '2026-09-12T00:00:00Z', 'issue closure stays distinct from native Done');
  assert.strictEqual(delivered.github.isArchived, true, 'archived baseline issues remain present');
  assert.strictEqual(delivered.github.itemId, 'SYN_target_item_1', 'current identity stays the target item');
  assert.strictEqual(delivered.github.continuationSourceId, 'SYN_source_project');
  assert.strictEqual(out.githubProject.history.withHistory, 2);
  assert.strictEqual(out.githubProject.history.rejoined, 0, 'copy setup is not a real rejoin');
  assert.deepStrictEqual(fixture, before, 'composition does not mutate either input');
});

test('continuation accepts current membership subsets without erasing original evidence', () => {
  const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
  const original = structuredClone({ read, attachment });
  const subset = structuredClone(read);
  subset.items = [subset.items[1]];
  const subsetBefore = structuredClone(subset);
  const open = continued(subset, attachment);
  assert.strictEqual(open.outcome, 'ok');
  assert.deepStrictEqual([...new Set(open.rawRows.map(row => row.github.issueId))], ['SYN_issue_2']);
  assert.deepStrictEqual(continuationMoves(open, 'SYN_issue_2'), ORIGINAL_OPEN_MOVES);
  assert.strictEqual(open.githubProject.history.withHistory, 1);
  assert.deepStrictEqual(open.githubProject.continuation.targetEvidence.items.map(item => item.issue.id), ['SYN_issue_2']);
  assert.deepStrictEqual(open.githubProject.continuation.attachment, attachment);
  assert.deepStrictEqual(subset, subsetBefore);
  assert.deepStrictEqual({ read, attachment }, original);

  const archived = structuredClone(read);
  archived.items = [archived.items[0]];
  const delivered = continued(archived, attachment);
  assert.strictEqual(delivered.outcome, 'ok');
  assert.deepStrictEqual([...new Set(delivered.rawRows.map(row => row.github.issueId))], ['SYN_issue_1']);
  assert.deepStrictEqual(continuationMoves(delivered, 'SYN_issue_1'), ORIGINAL_DELIVERED_MOVES);
  assert.strictEqual(delivered.rawRows[0].Resolved, '2026-09-12T00:00:00Z');
  assert.strictEqual(delivered.rawRows[0].github.isArchived, true);

  const redacted = structuredClone(read);
  Object.assign(redacted.items[0], { itemType: 'REDACTED', contentType: null, issue: null });
  const excluded = continued(redacted, attachment);
  assert.strictEqual(excluded.outcome, 'ok');
  assert.strictEqual(countOf(excluded, 'redacted'), 1);
  assert.deepStrictEqual([...new Set(excluded.rawRows.map(row => row.github.issueId))], ['SYN_issue_2']);
  assert.deepStrictEqual(excluded.githubProject.continuation.targetEvidence.items.map(item => item.issue.id), ['SYN_issue_2']);
  assert.deepStrictEqual(excluded.githubProject.continuation.attachment, attachment);

  const empty = structuredClone(read);
  empty.items = [];
  const none = continued(empty, attachment);
  assert.strictEqual(none.outcome, 'no-supported-issues');
  assert.strictEqual(none.reason, 'No supported issues in this Project.');
  assert.deepStrictEqual(none.rawRows, []);
  assert.deepStrictEqual(none.githubProject.continuation.attachment, attachment);

  const rejoin = structuredClone(read);
  rejoin.items[0].id = 'SYN_target_item_1_rejoined';
  rejoin.items[0].createdAt = '2026-10-30T00:00:00Z';
  rejoin.items[0].issue.membershipEvents.push(
    { kind: 'removed', createdAt: '2026-10-29T00:00:00Z' },
    { kind: 'added', createdAt: '2026-10-30T00:00:00Z' },
  );
  const returned = continued(rejoin, attachment);
  assert.strictEqual(returned.outcome, 'ok');
  assert.deepStrictEqual(continuationMoves(returned, 'SYN_issue_1'), [
    ...ORIGINAL_DELIVERED_MOVES, ['Done', '', '2026-10-29T00:00:00Z'], ['', 'Done', '2026-10-30T00:00:00Z'],
  ]);
  assert.strictEqual(returned.githubProject.history.rejoined, 1);
  assert.strictEqual(returned.githubProject.history.rejoinedWithoutRemoval, 0);
  assert.deepStrictEqual(returned.githubProject.continuation.attachment, attachment);

  const altered = structuredClone(subset);
  altered.items[0].issue.statusEvents[0].createdAt = '2026-10-28T01:01:00Z';
  const invalid = continued(altered, attachment);
  assert.strictEqual(invalid.outcome, 'invalid');
  assert.match(invalid.reason, /captured setup prefix/);
  assert.deepStrictEqual(invalid.rawRows, []);
});

test('continuation retains genuine later moves and current rejoin boundaries', () => {
  const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
  const delivered = read.items[0];
  delivered.issue.statusEvents.push(
    { previousStatus: 'Done', status: 'Active', createdAt: '2026-10-29T00:00:00Z', wasAutomated: false },
    { previousStatus: 'Active', status: 'Done', createdAt: '2026-10-31T00:00:00Z', wasAutomated: false },
  );
  delivered.issue.closedAt = '2026-10-31T00:00:00Z';
  delivered.issue.updatedAt = '2026-10-31T00:00:00Z';
  const beforeRejoin = continued(read, attachment);
  assert.strictEqual(beforeRejoin.outcome, 'ok');
  assert.deepStrictEqual(continuationMoves(beforeRejoin, 'SYN_issue_1'), [
    ...ORIGINAL_DELIVERED_MOVES,
    ['Done', 'Active', '2026-10-29T00:00:00Z'],
    ['Active', 'Done', '2026-10-31T00:00:00Z'],
  ], 'real later reopen and Done stay after the original first Done');
  assert.deepStrictEqual(continuationMoves(beforeRejoin, 'SYN_issue_2'), ORIGINAL_OPEN_MOVES,
    'the source join remains effective until a real target re-add');

  const open = read.items[1];
  open.id = 'SYN_target_item_2_rejoined';
  open.createdAt = '2026-10-30T00:00:00Z';
  open.issue.membershipEvents.push(
    { kind: 'removed', createdAt: '2026-10-29T00:00:00Z' },
    { kind: 'added', createdAt: '2026-10-30T00:00:00Z' },
  );
  const rejoined = continued(read, attachment);
  assert.strictEqual(rejoined.outcome, 'ok');
  const expected = [
    ...ORIGINAL_OPEN_MOVES,
    ['Active', '', '2026-10-29T00:00:00Z'],
    ['', 'Active', '2026-10-30T00:00:00Z'],
  ];
  assert.deepStrictEqual(continuationMoves(rejoined, 'SYN_issue_2'), expected,
    'a genuine remove/re-add keeps the off-board gap instead of forcing either join forever');
  assert.strictEqual(rejoined.githubProject.history.rejoined, 1);
  assert.strictEqual(rejoined.githubProject.history.rejoinedWithoutRemoval, 0);
  const ordinaryRejoin = structuredClone(githubRejoinedTimeline([
    { from: '', to: 'Ready', at: '2026-09-01T00:00:00Z' },
    { from: 'Ready', to: 'Active', at: '2026-09-03T00:00:00Z' },
  ], [
    { kind: 'added', createdAt: '2026-09-01T00:00:00Z' },
    { kind: 'removed', createdAt: '2026-10-29T00:00:00Z' },
    { kind: 'added', createdAt: '2026-10-30T00:00:00Z' },
  ], '2026-10-30T00:00:00Z', 'Active'));
  assert.deepStrictEqual(ordinaryRejoin.transitions.map(move => [move.from, move.to, move.at]), expected);
  assert.strictEqual(ordinaryRejoin.withoutRemoval, false);
});

test('continuation preserves ordinary empty and retired history semantics', () => {
  const cases = [
    { label: 'complete empty Status history with membership', status: 'Active', membership: true,
      moves: [], expected: [['', 'Active', '2026-09-03T00:00:00Z']], kind: 'addTimeStatusOnly' },
    { label: 'complete empty all-event history', status: 'Active', membership: false,
      moves: [], expected: [['', 'Active', '2026-09-03T00:00:00Z']], kind: 'addTimeStatusOnly' },
    { label: 'added after closing', status: 'Done', membership: false, closedAt: '2026-09-02T00:00:00Z',
      moves: [], expected: [['', '', '']], kind: 'addedClosed' },
    { label: 'blank current Status', status: null, membership: false,
      moves: [], expected: [['', '', '']], kind: 'neverPlaced' },
    { label: 'ordinary unrecorded current Status', status: 'Active', membership: true, unrecorded: true,
      moves: [['', 'Ready', '2026-09-03T00:00:00Z']], expected: [['', '', '']], kind: 'statusUnrecorded' },
    { label: 'retired historical name away from tail', status: 'Active', membership: true,
      moves: [['', 'Retired review', '2026-09-03T00:00:00Z'], ['Retired review', 'Active', '2026-09-05T00:00:00Z']],
      expected: [['', 'Retired review', '2026-09-03T00:00:00Z'], ['Retired review', 'Active', '2026-09-05T00:00:00Z']], kind: 'withHistory' },
    { label: 'retired tail stays unmapped', status: 'Active', membership: true, renamed: true,
      moves: [['', 'Ready', '2026-09-03T00:00:00Z'], ['Ready', 'Retired review', '2026-09-05T00:00:00Z']],
      expected: [['', 'Ready', '2026-09-03T00:00:00Z'], ['Ready', 'Retired review', '2026-09-05T00:00:00Z']], kind: 'withHistory' },
  ];
  for (const scenario of cases) {
    const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
    read.items = [read.items[1]];
    for (const side of [attachment.source, attachment.target]) {
      side.items = [side.items[1]];
      side.inventory = { totalCount: 1, readCount: 1, excludedCount: 0, complete: true };
      side.items[0].status = scenario.status;
      side.items[0].issue.state = scenario.closedAt ? 'CLOSED' : 'OPEN';
      side.items[0].issue.stateReason = scenario.closedAt ? 'COMPLETED' : null;
      side.items[0].issue.closedAt = scenario.closedAt || null;
    }
    const sourceItem = attachment.source.items[0];
    sourceItem.createdAt = '2026-09-03T00:00:00Z';
    sourceItem.issue.statusEvents = scenario.moves.map(([previousStatus, status, createdAt], index) => ({
      id: `SYN_case_status_${index}`, projectId: attachment.source.projectId,
      createdAt, previousStatus, status, wasAutomated: false,
    }));
    sourceItem.issue.membershipEvents = scenario.membership ? [{
      id: 'SYN_case_added', projectId: attachment.source.projectId, kind: 'added', createdAt: '2026-09-03T00:00:00Z',
    }] : [];
    const retainedCount = sourceItem.issue.statusEvents.length + sourceItem.issue.membershipEvents.length;
    sourceItem.coverage = { totalCount: retainedCount, readCount: retainedCount, retainedCount, complete: true };
    const targetItem = attachment.target.items[0];
    targetItem.issue.statusEvents = scenario.status === null ? [] : [{
      id: 'SYN_case_copy', projectId: attachment.target.projectId, previousStatus: '',
      status: scenario.status, createdAt: '2026-10-28T01:00:00Z', wasAutomated: false,
    }];
    targetItem.coverage = { totalCount: targetItem.issue.statusEvents.length + 1,
      readCount: targetItem.issue.statusEvents.length + 1, retainedCount: targetItem.issue.statusEvents.length + 1, complete: true };
    const native = read.items[0];
    native.status = scenario.status;
    native.issue.state = sourceItem.issue.state;
    native.issue.stateReason = sourceItem.issue.stateReason;
    native.issue.closedAt = sourceItem.issue.closedAt;
    native.issue.statusEvents = targetItem.issue.statusEvents.map(({ createdAt, previousStatus, status, wasAutomated }) =>
      ({ createdAt, previousStatus, status, wasAutomated }));

    // This equivalent ordinary read is independently specified at the native interface.
    const equivalent = structuredClone(read);
    const original = equivalent.items[0];
    original.createdAt = '2026-09-03T00:00:00Z';
    original.renamedTail = !!scenario.renamed;
    original.unrecordedStatus = !!scenario.unrecorded;
    original.issue.statusEvents = scenario.moves.map(([previousStatus, status, createdAt]) =>
      ({ previousStatus, status, createdAt, wasAutomated: false }));
    original.issue.membershipEvents = scenario.membership ? [{ kind: 'added', createdAt: '2026-09-03T00:00:00Z' }] : [];
    const ordinary = structuredClone(githubProjectToSnapshot(equivalent));
    assert.strictEqual(ordinary.outcome, 'ok', scenario.label);
    assert.deepStrictEqual(continuationMoves(ordinary, 'SYN_issue_2'), scenario.expected, `${scenario.label}: literal ordinary oracle`);
    const out = continued(read, attachment);
    assert.strictEqual(out.outcome, 'ok', scenario.label);
    assert.deepStrictEqual(continuationMoves(out, 'SYN_issue_2'), scenario.expected, scenario.label);
    assert.deepStrictEqual(out.githubProject.history, ordinary.githubProject.history, `${scenario.label}: ordinary quality counts`);
    assert.strictEqual(out.rawRows[0].github.renamedTail, !!scenario.renamed, scenario.label);
    assert.strictEqual(out.rawRows[0].github.unrecordedStatus, !!scenario.unrecorded, scenario.label);
    assert.strictEqual(out.rawRows[0].Resolved, scenario.closedAt || '', `${scenario.label}: no invented Done`);
    assert.deepStrictEqual(withoutReadTime(continued(read)), withoutReadTime(structuredClone(githubProjectToSnapshot(read))), `${scenario.label}: no attachment unchanged`);
  }
});

test('continuation accepts a card that joined as a draft before its issue existed', () => {
  const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
  const source = attachment.source.items[1];
  source.createdAt = '2026-08-25T00:00:00Z';
  source.issue.membershipEvents[0].createdAt = '2026-08-25T00:00:00Z';
  source.issue.statusEvents.shift();
  source.coverage = { totalCount: 2, readCount: 2, retainedCount: 2, complete: true };
  const out = continued(read, attachment);
  assert.strictEqual(out.outcome, 'ok');
  assert.deepStrictEqual(continuationMoves(out, 'SYN_issue_2'), [
    ['', 'Ready', '2026-08-25T00:00:00Z'],
    ['Ready', 'Active', '2026-09-03T00:00:00Z'],
  ], 'the draft join opens the history; the issue created later changes neither move');
  const draftBorn = out.rawRows.find(row => row.github.issueId === 'SYN_issue_2');
  assert.strictEqual(draftBorn.Created, '2026-09-01T00:00:00Z', 'Created stays the issue creation date');
  assert.deepStrictEqual(continuationMoves(out, 'SYN_issue_1'), ORIGINAL_DELIVERED_MOVES);
  assert.strictEqual(out.githubProject.history.rejoined, 0);
});

test('continuation refuses contradictory or incomplete history without inventing dates', () => {
  const cases = [];
  const add = (label, edit) => {
    const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
    edit(read, attachment);
    cases.push({ label, read, attachment });
  };
  for (const [label, attachment] of [
    ['null attachment', null], ['array attachment', []], ['boolean attachment', true], ['numeric attachment', 1],
    ['malformed JSON is a string, not a parsed attachment', '{"format":'],
    ['serialized valid JSON is still not a parsed attachment', JSON.stringify(CONTINUATION.attachment)],
  ]) cases.push({ label, read: structuredClone(CONTINUATION.nativeReplacement), attachment });
  const edits = [
    ['unknown format', (_r, a) => { a.format = 'unrelated-history'; }],
    ['unsupported version', (_r, a) => { a.version = 2; }],
    ['unrelated target Project', (r) => { r.projectId = 'SYN_unrelated_project'; }],
    ['identical source and target Projects', (_r, a) => { a.source.projectId = a.target.projectId; }],
    ['invalid source owner kind', (_r, a) => { a.source.ownerKind = 'team'; }],
    ['target is not an organization Project', (_r, a) => { a.target.ownerKind = 'user'; }],
    ['source Project number is zero', (_r, a) => { a.source.number = 0; }],
    ['target Project number is zero', (r, a) => { r.number = 0; a.target.number = 0; }],
    ['fresh target owner mismatch', r => { r.owner = 'synthetic-other-team'; }],
    ['fresh target number mismatch', r => { r.number = 23; }],
    ['target field identity changed', r => { r.statusField.id = 'SYN_other_field'; }],
    ['unsupported Status field', (_r, a) => { a.source.statusField.name = 'Priority'; }],
    ['unsupported option type', (_r, a) => { a.source.statusField.options[0].name = null; }],
    ['blank option name', (_r, a) => { a.source.statusField.options[0].name = ' '; }],
    ['duplicate option identity', (_r, a) => { a.source.statusField.options[1].id = a.source.statusField.options[0].id; }],
    ['duplicate option name', (_r, a) => { a.source.statusField.options[1].name = a.source.statusField.options[0].name; }],
    ['captured option order mismatch', (_r, a) => { a.source.statusField.options.reverse(); }],
    ['fresh target option renamed', r => { r.statusField.options[0].name = 'Queued'; }],
    ['fresh target option deleted', r => { r.statusField.options.pop(); }],
    ['fresh target options reordered', r => { r.statusField.options.reverse(); }],
    ['fresh target option identity changed', r => { r.statusField.options[0].id = 'SYN_other_option'; }],
    ['captured issue identity mismatch', (_r, a) => { a.source.items[0].issue.id = 'SYN_other_issue'; }],
    ['captured repository identity mismatch', (_r, a) => { a.source.items[0].issue.repositoryId = 'SYN_other_repository'; }],
    ['captured immutable creation mismatch', (_r, a) => { a.source.items[0].issue.createdAt = '2026-08-31T00:00:00Z'; }],
    ['fresh immutable creation mismatch', r => { r.items[0].issue.createdAt = '2026-08-31T00:00:00Z'; }],
    ['fresh repository identity mismatch', r => { r.items[0].issue.repositoryId = 'SYN_other_repository'; }],
    ['captured current Status mismatch', (_r, a) => { a.source.items[0].status = 'Active'; }],
    ['captured archive flag mismatch', (_r, a) => { a.source.items[0].isArchived = false; }],
    ['incomplete source inventory', (_r, a) => { a.source.inventory.complete = false; }],
    ['incomplete target inventory', (_r, a) => { a.target.inventory.complete = false; }],
    ['contradictory inventory total', (_r, a) => { a.source.inventory.totalCount++; }],
    ['contradictory excluded count', (_r, a) => { a.target.inventory.excludedCount++; }],
    ['fractional inventory count', (_r, a) => { a.source.inventory.readCount = 2.5; }],
    ['incomplete source timeline', (_r, a) => { a.source.items[0].coverage.complete = false; }],
    ['incomplete target timeline', (_r, a) => { a.target.items[0].coverage.complete = false; }],
    ['timeline total differs from read count', (_r, a) => { a.source.items[0].coverage.totalCount++; }],
    ['retained event count contradicts arrays', (_r, a) => { a.source.items[0].coverage.retainedCount--; }],
    ['negative timeline count', (_r, a) => { a.source.items[0].coverage.readCount = -1; }],
    ['repeated issue identity', (_r, a) => { a.source.items[1].issue.id = a.source.items[0].issue.id; }],
    ['repeated item identity', (_r, a) => { a.source.items[1].id = a.source.items[0].id; }],
    ['repeated native event identity across items', (_r, a) => { a.source.items[1].issue.statusEvents[0].id = a.source.items[0].issue.statusEvents[0].id; }],
    ['repeated native event identity across event kinds', (_r, a) => { a.source.items[0].issue.membershipEvents[0].id = a.source.items[0].issue.statusEvents[0].id; }],
    ['foreign Status event', (_r, a) => { a.source.items[0].issue.statusEvents[0].projectId = a.target.projectId; }],
    ['foreign membership event', (_r, a) => { a.source.items[0].issue.membershipEvents[0].projectId = a.target.projectId; }],
    ['invalid calendar boundary', (_r, a) => { a.boundaryAt = '2026-02-31T00:00:00Z'; }],
    ['non-native instant precision', (_r, a) => { a.boundaryAt = '2026-10-28T02:00:00.000Z'; }],
    ['capture before boundary', (_r, a) => { a.capturedAt = '2026-10-27T00:00:00Z'; }],
    ['future source Status event', (_r, a) => { a.source.items[0].issue.statusEvents[3].createdAt = '2026-10-29T00:00:00Z'; }],
    ['future source membership event', (_r, a) => { a.source.items[0].issue.membershipEvents[0].createdAt = '2026-10-29T00:00:00Z'; }],
    ['source Status event before issue creation', (_r, a) => { a.source.items[0].issue.statusEvents[0].createdAt = '2026-08-31T00:00:00Z'; }],
    ['source removal before issue creation', (_r, a) => {
      Object.assign(a.source.items[0].issue.membershipEvents[0], { kind: 'removed', createdAt: '2026-08-31T00:00:00Z' });
    }],
    ['baseline source join after boundary', (_r, a) => { a.source.items[0].createdAt = '2026-10-29T00:00:00Z'; }],
    ['baseline target join after boundary', (_r, a) => { a.target.items[0].createdAt = '2026-10-29T00:00:00Z'; }],
    ['changed captured target prefix', r => { r.items[0].issue.statusEvents[0].createdAt = '2026-10-28T01:00:01Z'; }],
    ['missing captured target prefix', r => { r.items[0].issue.statusEvents = []; }],
    ['missing captured target membership', r => { r.items[0].issue.membershipEvents = []; }],
    ['invalid source title type', (_r, a) => { a.source.title = { text: 'Synthetic source' }; }],
    ['invalid target title type', (_r, a) => { a.target.title = null; }],
    ['late unrecorded replacement Status would discard proven September 11 Done', r => {
      r.items[0].status = 'Active';
      r.items[0].unrecordedStatus = true;
    }],
  ];
  for (const [label, edit] of edits) add(label, edit);
  for (const [label, object] of [
    ['top-level', a => a], ['Project', a => a.source], ['Status field', a => a.source.statusField],
    ['Status option', a => a.source.statusField.options[0]], ['inventory', a => a.source.inventory],
    ['item', a => a.source.items[0]], ['issue', a => a.source.items[0].issue],
    ['coverage', a => a.source.items[0].coverage], ['Status event', a => a.source.items[0].issue.statusEvents[0]],
    ['membership event', a => a.source.items[0].issue.membershipEvents[0]],
  ]) add(`extra ${label} key`, (_r, a) => { object(a).unexpected = 'not accepted'; });
  for (const [label, joinedAt] of [
    ['unknown old target item', '2026-10-28T00:00:00Z'],
    ['unknown target join tied with boundary is setup', '2026-10-28T02:00:00Z'],
  ]) add(label, r => {
    const item = structuredClone(r.items[1]);
    item.id = 'SYN_unknown_item';
    item.issue.id = 'SYN_unknown_issue';
    item.issue.number = 3;
    item.createdAt = joinedAt;
    item.issue.statusEvents = [];
    item.issue.membershipEvents = [];
    r.items.push(item);
  });
  add('changed equal-time target prefix order', (r, a) => {
    const first = a.target.items[0].issue.statusEvents[0];
    first.status = 'Ready';
    const second = { ...first, id: 'SYN_target_tied_active', previousStatus: 'Ready', status: 'Active' };
    const third = { ...first, id: 'SYN_target_tied_done', previousStatus: 'Active', status: 'Done' };
    a.target.items[0].issue.statusEvents.push(second, third);
    a.target.items[0].coverage = { totalCount: 4, readCount: 4, retainedCount: 4, complete: true };
    r.items[0].issue.statusEvents = [second, first, third].map(({ createdAt, previousStatus, status, wasAutomated }) =>
      ({ createdAt, previousStatus, status, wasAutomated }));
  });
  add('complete-empty history still refuses a target setup join after its cutoff', (r, a) => {
    a.boundaryAt = '2026-10-27T00:00:00Z';
    a.source.items = [a.source.items[1]];
    a.target.items = [a.target.items[1]];
    r.items = [r.items[1]];
    for (const side of [a.source, a.target]) {
      side.inventory = { totalCount: 1, readCount: 1, excludedCount: 0, complete: true };
      side.items[0].issue.statusEvents = [];
      side.items[0].issue.membershipEvents = [];
      side.items[0].coverage = { totalCount: 0, readCount: 0, retainedCount: 0, complete: true };
    }
    a.source.items[0].createdAt = '2026-09-03T00:00:00Z';
    r.items[0].issue.statusEvents = [];
    r.items[0].issue.membershipEvents = [];
  });

  const results = cases.map(({ label, read, attachment }) => ({ label, out: continued(read, attachment) }));
  assert.deepStrictEqual(results.map(({ label, out }) => [label, out.outcome]),
    cases.map(({ label }) => [label, 'invalid']), 'every contradiction refuses the entire conversion');
  for (const { label, out } of results) {
    assert.strictEqual(typeof out.reason, 'string', label);
    assert.notStrictEqual(out.reason.trim(), '', label);
    assert.deepStrictEqual(out.rawRows, [], `${label}: no partial replacement rows`);
    assert.deepStrictEqual(out.columns, [], label);
    assert.strictEqual(out.githubProject, null, label);
    if (label.startsWith('late unrecorded')) {
      assert.match(out.reason, /status/i, label);
      assert.match(out.reason, /history|timeline|record/i, label);
    }
  }
});

test('continuation refuses non scalar native evidence before retaining it', () => {
  const results = [];
  for (const [field, missingField] of [['state', 'State'], ['stateReason', 'Resolution'], ['closedAt', 'Resolved']]) {
    for (const [shape, value] of [['object', {}], ['array', []]]) {
      const label = `${field}: ${shape}`;
      const { nativeReplacement: read, attachment } = structuredClone(CONTINUATION);
      read.items[1].issue[field] = value;
      const ordinary = structuredClone(githubProjectToSnapshot(read));
      assert.strictEqual(ordinary.outcome, 'ok', `${label}: ordinary reader remains available`);
      assert.deepStrictEqual(ordinary.githubProject.missingFields.map(entry => [entry.field, entry.count]),
        [[missingField, 1]], `${label}: fixed ordinary missing-data count`);
      const row = ordinary.rawRows.find(candidate => candidate.github.issueId === 'SYN_issue_2');
      if (field === 'state') assert.strictEqual(row.github.state, null, label);
      if (field === 'stateReason') assert.strictEqual(row.github.stateReason, null, label);
      if (field === 'closedAt') assert.strictEqual(row.Resolved, '', label);
      results.push({ label, out: continued(read, attachment) });
    }
  }
  assert.deepStrictEqual(results.map(({ label, out }) => [label, out.outcome]), [
    ['state: object', 'invalid'], ['state: array', 'invalid'],
    ['stateReason: object', 'invalid'], ['stateReason: array', 'invalid'],
    ['closedAt: object', 'invalid'], ['closedAt: array', 'invalid'],
  ], 'continuation refuses non-scalar evidence instead of retaining it or sanitizing ordinary missing-data facts');
  for (const { label, out } of results) {
    assert.strictEqual(typeof out.reason, 'string', label);
    assert.notStrictEqual(out.reason.trim(), '', label);
    assert.deepStrictEqual(out.rawRows, [], `${label}: no partial rows`);
    assert.strictEqual(out.githubProject, null, `${label}: no retained provenance`);
  }
});

// ── Moved from the browser specs ─────────────────────────────────────────────
// (browser halves: tests/github-project*.spec.ts and tests/github-repository-model.spec.ts)
// These run the whole page's pieces. Where a block once ran in the browser, `evaluate` hands it copies and
// copies its answer back into this realm.
const freshPage = (names) => loadPage('', names, loadUploadedPage(null)).page;
const evaluate = (body, input) => structuredClone(body(structuredClone(input)));
const convert = (read) => structuredClone(githubProjectToSnapshot(structuredClone(read)));
const PROJECT_URL = 'https://github.com/orgs/flowgauge-labs/projects/7';
// The Project read through the page's own source mapping and commit, which leaves `state` as a finished load does.
function loadProject(read, names) {
  const page = freshPage(['state', 'GITHUB_SOURCE', 'commitDataset', 'applyFilters', ...names]);
  const mapped = page.GITHUB_SOURCE.map(structuredClone(read), { projectRef: PROJECT_URL }, false, { kind: 'absent' });
  assert.equal(page.commitDataset({ ...mapped.dataset, fresh: true }).ok, true);
  page.applyFilters();
  return page;
}
// Every field `expected` names must be equal; other fields are ignored.
const assertHolds = (actual, expected, message) =>
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, actual?.[key]])), expected, message);
// A card's GitHub fields, its read time checked for type only.
const sansReadTime = ({ blockedReadAt, ...rest }) => { assert.equal(typeof blockedReadAt, 'string'); return rest; };

// The nine current-state columns a Project read wrote, then the Jira transition contract's four.
const LEGACY_COLUMNS = ['Issue key', 'Summary', 'Issue Type', 'Status', 'Resolution', 'Created', 'Resolved', 'Updated', 'Labels'];
const GITHUB_COLUMNS = [...LEGACY_COLUMNS, 'Parent key',
  'Status Transition.from', 'Status Transition.to', 'Status Transition.date', 'Status Transition.authorDisplayName'];
// The seventeen ISSUE items of the fixture read, in item order; the other three are excluded.
const READ_KEYS = [1220, 650, 1301, 1302, 1303, 1304, 1305, 1306, 1307, 1308, 1309, 1310, 1311, 1312, 1314, 1315, 1316]
  .map(n => `flowgauge-labs/flow-metrics-dashboard#${n}`);

// Each fixture card's Status timeline, hand-derived from its item createdAt (A) and its own
// Project's Status events by the timeline rule, never by running the adapter: a card whose
// first move does not start blank opens in that move's previous Status at A; a first move
// that starts blank IS the opening; a card whose history predates A rejoined, so its opening
// is stamped at its first move, it leaves at its removal from this Project (or, with none on
// record, at its last move before A) and it re-enters at A; no event and a Status opens at A;
// no Status, or closed before it joined, or a current Status GitHub has no record of reaching,
// has no timeline at all.
const TIMELINES = {
  1220: [['', 'Ready', '2026-07-06T10:00:00Z'], ['Ready', 'Review', '2026-07-10T09:00:00Z'], ['Review', 'Building', '2026-07-12T09:00:00Z']],
  650: [['', 'Ready', '2026-08-01T08:05:00Z'], ['Ready', 'Shipped', '2026-08-20T17:30:05Z']],
  1301: [['', 'Ready', '2026-08-03T09:00:00Z'], ['Ready', 'Building', '2026-08-05T10:00:00Z']],
  1302: [['', 'Ready', '2026-08-04T09:00:00Z']],
  1303: [['', 'Ready', '2026-08-05T09:00:00Z'], ['Ready', 'Building', '2026-08-06T09:00:00Z'], ['Building', 'Shipped', '2026-08-10T15:00:00Z'],
    ['Shipped', 'Building', '2026-08-11T09:00:00Z'], ['Building', 'Shipped', '2026-08-14T16:00:00Z']],
  1304: [['', 'Ready', '2026-08-06T09:00:00Z'], ['Ready', 'Building', '2026-08-08T09:00:00Z']],
  1305: [['', 'Ready', '2026-08-07T09:00:00Z'], ['Ready', 'Building', '2026-08-08T09:00:00Z'], ['', 'Building', '2026-08-09T09:00:00Z'],
    ['Building', 'Shipped', '2026-08-12T09:00:00Z']],
  1306: [['', 'Ready', '2026-07-01T09:00:00Z'], ['Ready', 'Building', '2026-07-01T09:00:00Z'], ['Building', '', '2026-07-03T09:00:00Z'],
    ['', 'Ready', '2026-08-08T09:00:00Z']],
  1307: [],
  1308: [['', 'Ready', '2026-08-10T09:00:00Z'], ['Ready', 'Shipped', '2026-08-12T10:00:03Z']],
  1309: [['', 'Ready', '2026-08-11T09:00:00Z'], ['Ready', 'Review', '2026-08-12T09:00:00Z'], ['Review', 'Building', '2026-08-13T09:00:00Z'],
    ['Building', 'Shipped', '2026-08-15T09:00:00Z']],
  1310: [],
  1311: [['', 'Ready', '2026-08-13T09:00:00Z'], ['Ready', 'Review', '2026-08-14T09:00:00Z'], ['Review', 'Building', '2026-08-15T09:00:00Z'],
    ['Building', 'Done (old)', '2026-08-17T11:00:00Z']],
  1312: [['', 'Ready', '2026-08-14T09:00:00Z'], ['Ready', 'Building', '2026-08-15T09:00:00Z'], ['Building', 'Shipped', '2026-08-19T11:00:00Z']],
  1314: [['', 'Ready', '2026-07-02T09:00:00Z'], ['Ready', 'Building', '2026-07-02T09:00:00Z'], ['Building', '', '2026-07-02T09:00:00Z'],
    ['', 'Ready', '2026-08-16T09:00:00Z']],
  1315: [],
  1316: [],
};
// The fixture's history counts, tallied by hand from the seventeen issue items and the read's
// own totals: twelve cards with a recorded move, #1302 held one Status since it joined, #1310
// never had one, #1307 joined after it closed, #1306 and #1314 rejoined (#1314 with no removal
// on record), #1305 had its Status cleared and set again, #1311 ends on a retired name, #1315
// and #1316 have no record of reaching their Status (their recorded moves end in Building), #650 and #1308
// each carry one automated move. #1306's removal from another Project is no move. No merged
// closing pull request had a reference GitHub refused, and none had more than the read covers.
const READ_HISTORY = {
  withHistory: 12, addTimeStatusOnly: 1, neverPlaced: 1, addedClosed: 1, rejoined: 2, rejoinedWithoutRemoval: 1,
  statusCleared: 1, renamedTail: 1, statusUnrecorded: 2, automatedMoves: 2, foreignProjectEvents: 2, unreadableClosingPrs: 1, closingPrsCapped: 1,
  unreadableRevertRefs: 0, revertRefsCapped: 0,
};

// The read as it stands once card history is read: each closing record with its legacy keys alone, and none of
// the revert counts, CI permissions or budget reset that the merged pull request and CI reads add.
const LEGACY_RECORD_KEYS = ['id', 'number', 'repository', 'mergedAt', 'review'];
const coreRead = (read) => {
  const core = structuredClone(read);
  for (const key of ['unreadableRevertRefs', 'revertRefsCapped', 'ciPermissions', 'ciBudgetReset']) delete core[key];
  for (const item of core.items) {
    for (const record of item.issue?.closingPrs?.reviews ?? []) {
      for (const key of ['reverts', 'revertsCapped', 'ci']) delete record[key];
    }
  }
  return core;
};

const CANCELLATION_READ = readWith(r => {
  const base = r.items.find((i) => i.issue?.number === 1301);
  const card = (n, state, stateReason, labels, status = 'Shipped') => {
    const item = JSON.parse(JSON.stringify(base));
    item.id = `PVTI_policy_${n}`;
    Object.assign(item.issue, { id: `I_policy_${n}`, number: n, state, stateReason, labels,
      labelEvents: [], closingPrs: { mergedAt: null, capped: false, reviews: [] },
      closedAt: state === 'CLOSED' ? '2026-08-12T09:00:00Z' : null,
      updatedAt: '2026-08-12T09:00:00Z' });
    item.status = status;
    if (status === 'Shipped') item.issue.statusEvents.push({
      createdAt: '2026-08-07T09:00:00Z', previousStatus: 'Building', status: 'Shipped', wasAutomated: false });
    return item;
  };
  const discarded = JSON.parse(JSON.stringify(r.items.find((i) => i.issue?.number === 1307)));
  discarded.id = 'PVTI_policy_1808';
  Object.assign(discarded.issue, { id: 'I_policy_1808', number: 1808, stateReason: 'DUPLICATE', labels: [],
    labelEvents: [], closingPrs: { mergedAt: null, capped: false, reviews: [] } });
  r.items = [
    card(1801, 'CLOSED', 'DUPLICATE', ['wontfix', 'invalid']),
    card(1802, 'CLOSED', 'COMPLETED', ['invalid', 'wontfix']),
    card(1803, 'CLOSED', 'COMPLETED', ['  InVaLiD  ']),
    card(1804, 'CLOSED', 'COMPLETED', ['duplicate']),
    card(1805, 'OPEN', null, ['duplicate', 'wontfix', 'invalid'], 'Building'),
    card(1806, 'OPEN', null, ['wontfix']),
    card(1807, 'CLOSED', 'COMPLETED', ['team:wontfix', 'invalidated', 'wontfix,invalid']),
    discarded,
    card(1809, 'CLOSED', null, []),
    card(1810, 'CLOSED', 'NOT_PLANNED', ['wontfix', 'invalid']),
    card(1811, 'CLOSED', 'COMPLETED', []),
  ];
});

// #1307 joined the board after it closed as completed, with no Status move. Two clones of it
// closed for other reasons: #1317 as not planned, #1318 as a duplicate. The card's rule is the
// oracle: completed is delivered; both not planned and duplicate are discarded.
const addedClosedClone = (r, n, reason, suffix) => {
  const item = JSON.parse(JSON.stringify(r.items.find((i) => i.id === 'PVTI_addedclosed')));
  item.id = `PVTI_addedclosed_${suffix}`;
  item.issue.id = `I_${suffix}`;
  item.issue.number = n;
  item.issue.stateReason = reason;
  return item;
};
const ADDED_CLOSED_REASONS_READ = readWith(r => {
  r.items.push(addedClosedClone(r, 1317, 'NOT_PLANNED', 'np'), addedClosedClone(r, 1318, 'DUPLICATE', 'dup'));
});

// ── A CANCELLED CARD IS DATED AT ITS CLOSE ─────────────────────────────────────────
// GitHub states the cancellation instant itself: a not-planned card's close date. A move into
// the Done-mapped Shipped column before that close is no delivery, so it never dates the card.
// Hand-built from #1301: #1321 moves Ready, Building, then Shipped (abandoned); #1322 moves
// Ready then Shipped (discarded). Each reaches Shipped days before its hand-written closedAt.
const CANCELLED_IN_DONE_READ = readWith(r => {
  const base = r.items.find((i) => i.issue?.number === 1301);
  const move = (at, from, to) =>
    ({ createdAt: at, previousStatus: from, status: to, wasAutomated: false });
  const cancelled = (n, closedAt, statusEvents) => ({
    ...base, id: `PVTI_${n}`, status: 'Shipped',
    issue: { ...base.issue, id: `I_${n}`, number: n, state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt, statusEvents } });
  r.items.push(
    cancelled(1321, '2026-08-12T09:00:00Z', [...base.issue.statusEvents, move('2026-08-07T09:00:00Z', 'Building', 'Shipped')]),
    cancelled(1322, '2026-08-11T09:00:00Z', [base.issue.statusEvents[0], move('2026-08-06T09:00:00Z', 'Ready', 'Shipped')]));
});

const REPOSITORY_FIXTURE = JSON.parse(readFileSync(resolve('fixtures/github-repository-current.json'), 'utf8'));
const REPOSITORY_READ = REPOSITORY_FIXTURE.metricRead;
const ENGINEERING_FIXTURE = JSON.parse(readFileSync(resolve('fixtures/github-engineering-flow.json'), 'utf8'));
const ENGINEERING = ENGINEERING_FIXTURE.answer;

// existing behaviour
test('the Project read becomes rows, columns and counted exclusions', () => {
  const out = convert(readWith(r => { r.items[0].issue.parentKey = 'external/roadmap#9001'; }));

  assert.equal(out.outcome, 'ok');
  assert.deepEqual(out.columns, GITHUB_COLUMNS);
  // Status history arrives as Status transitions only: nothing claims a Jira status category
  // or a [CHART] Time in Status the read does not carry.
  assert.deepEqual(out.columns.filter(c => /Status Category|Time in Status/.test(c)), []);

  // The ISSUE items only, keyed by the repository-qualified number, repository identity retained.
  const perCard = cards(out.rawRows);
  assert.deepEqual(perCard.map(r => r['Issue key']), READ_KEYS);

  // Every excluded class counted with its reason — including the class nothing matched.
  assert.deepEqual(out.githubProject.exclusions, [
    { kind: 'redacted', count: 1, reason: 'inaccessible' },
    { kind: 'pullRequests', count: 1, reason: 'not the issue delivery unit' },
    { kind: 'drafts', count: 1, reason: 'not a repository issue' },
    { kind: 'unsupported', count: 0, reason: 'unrecognised content' },
  ]);

  assertHolds(out.githubProject, {
    id: 'PVT_kwDOAlpha', owner: 'flowgauge-labs', number: 7, title: 'Delivery', statusFieldId: 'PVTSSF_status',
  });
  assert.deepEqual(out.githubProject.statusOptions, [
    { id: 'o1', name: 'Ready' }, { id: 'o2', name: 'Building' }, { id: 'o4', name: 'Review' }, { id: 'o3', name: 'Shipped' },
  ]);

  // Created→Created, Closed→Resolved, updatedAt→Updated, Status→Status, stateReason→Resolution,
  // native issueType→Issue Type, labels→one column each (the multi-value convention).
  assertHolds(perCard[0], {
    'Summary': 'Ship the connector', 'Issue Type': 'Feature', 'Status': 'Building', 'Resolution': '',
    'Created': '2026-07-05T09:00:00Z', 'Resolved': '', 'Updated': '2026-09-01T10:00:00Z',
    'Labels': 'bug', 'Labels_1': 'area:ingest', 'Labels_2': 'ready-for-review',
  });
  assertHolds(perCard[1], {
    'Summary': 'Abandoned spike', 'Issue Type': '', 'Status': 'Shipped', 'Resolution': 'NOT_PLANNED',
    'Created': '2026-08-01T08:00:00Z', 'Resolved': '2026-08-20T17:30:00Z', 'Updated': '2026-08-20T17:30:00Z',
  });
  const GITHUB_A = {
    issueId: 'I_a', itemId: 'PVTI_a', repositoryId: 'R_a', state: 'OPEN', stateReason: null, isArchived: false,
    closingPrMergedAt: null, closingPrReviews: [], closingPrsUnreadable: false, closingPrsCapped: false, renamedTail: false,
    unrecordedStatus: false, subIssueCount: 0, labelEvents: [],
  };
  assert.deepEqual(sansReadTime(perCard[0].github), GITHUB_A);
  assert.deepEqual(sansReadTime(perCard[1].github), {
    issueId: 'I_e', itemId: 'PVTI_e', repositoryId: 'R_a', state: 'CLOSED', stateReason: 'NOT_PLANNED', isArchived: true,
    closingPrMergedAt: null, closingPrReviews: [], closingPrsUnreadable: false, closingPrsCapped: false, renamedTail: false,
    unrecordedStatus: false, subIssueCount: 0, labelEvents: [],
  });
  // The closing pull requests, the retired-name tail and the unrecorded Status, as the read reported them.
  const githubOf = (n) => perCard[READ_KEYS.indexOf(`flowgauge-labs/flow-metrics-dashboard#${n}`)].github;
  assertHolds(githubOf(1303), { closingPrMergedAt: '2026-08-10T15:40:00Z', closingPrsUnreadable: false, closingPrsCapped: false });
  assertHolds(githubOf(1308), { closingPrMergedAt: null, closingPrsUnreadable: false, closingPrsCapped: true });
  assertHolds(githubOf(1311), { closingPrMergedAt: '2026-08-17T10:30:00Z', renamedTail: true });
  assertHolds(githubOf(1312), { closingPrMergedAt: null, closingPrsUnreadable: true, closingPrsCapped: false });
  assertHolds(githubOf(1315), { unrecordedStatus: true, renamedTail: false });
  // Every row of one card carries the same card: its fields never vary move by move.
  out.rawRows.forEach(r => {
    const first = perCard.find(c => c['Issue key'] === r['Issue key']);
    assert.deepEqual(r.github, first.github);
    assert.equal(r['Resolved'], first['Resolved']);
  });
  // A closed issue always stops its clock: its close reason, or CLOSED when it has none.
  assert.deepEqual(perCard.map(r => r['Resolution']), [
    '', 'NOT_PLANNED', '', '', 'COMPLETED', '', 'COMPLETED', '', 'COMPLETED', 'DUPLICATE', '', 'NOT_PLANNED', 'COMPLETED', 'COMPLETED', '', 'COMPLETED', '',
  ]);
  // The converter writes the native type only; an untyped item is placed, or disclosed as
  // unplaced, from the rows after normalise.
  assert.equal(missing(out, 'Issue Type'), undefined);

  // …and all of it survives the ONE existing ingest seam: no second parser, no invented history.
  const { state, normalizeRows } = freshPage(['state', 'normalizeRows']);
  const normalized = evaluate((c) => {
    state.rawRows = c.rawRows; state.columns = c.columns; state.csvParseErrors = [];
    normalizeRows();
    return {
      format: state.inputFormat,
      rows: state.rows.map(r => ({
        key: r.key, summary: r.summary, type: r.type, status: r.status, resolution: r.resolution,
        created: r.created ? r.created.toISOString() : null,
        resolved: r.resolved ? r.resolved.toISOString() : null,
        labels: r.labels, github: r.github, parentKey: r.parentKey,
        hasFlow: !!r.flow,
      })),
    };
  }, { rawRows: out.rawRows, columns: out.columns });

  assert.equal(normalized.format, 'transitions');
  assert.equal(normalized.rows.length, 17);
  assertHolds(normalized.rows[0], {
    key: 'flowgauge-labs/flow-metrics-dashboard#1220', summary: 'Ship the connector', type: 'Feature',
    status: 'Building', resolution: '', created: '2026-07-05T09:00:00.000Z', resolved: null,
    labels: ['bug', 'area:ingest', 'ready-for-review'],
    parentKey: 'external/roadmap#9001',
  });
  assert.deepEqual(sansReadTime(normalized.rows[0].github), GITHUB_A);
  assert.deepEqual(normalized.rows.slice(1).map(r => r.parentKey), Array(16).fill(null));
  assertHolds(normalized.rows[1], {
    key: 'flowgauge-labs/flow-metrics-dashboard#650', resolution: 'NOT_PLANNED',
    resolved: '2026-08-20T17:30:00.000Z',
  });
  assertHolds(normalized.rows[1].github, { issueId: 'I_e', state: 'CLOSED', stateReason: 'NOT_PLANNED', isArchived: true });
  // Every card gets a flow built from its Status timeline.
  normalized.rows.forEach(r => assert.equal(r.hasFlow, true));
});

// existing behaviour
test("each card's timeline is its own Project Status moves, never its labels", () => {
  const out = convert(READ);

  // The raw rows: one per move, in time order, never an author; a card with no timeline is one
  // row with all four transition cells blank.
  const emitted = {};
  for (const r of out.rawRows) {
    const n = Number(r['Issue key'].replace(/^.*#/, ''));
    emitted[n] = emitted[n] || [];
    assert.equal(r['Status Transition.authorDisplayName'], '');
    if (r['Status Transition.date'] === '') {
      assert.deepEqual([r['Status Transition.from'], r['Status Transition.to']], ['', '']);
      assert.equal(out.rawRows.filter(x => x['Issue key'] === r['Issue key']).length, 1);
      continue;
    }
    emitted[n].push([r['Status Transition.from'], r['Status Transition.to'], r['Status Transition.date']]);
  }
  assert.deepEqual(emitted, TIMELINES);

  const { state, normalizeRows } = freshPage(['state', 'normalizeRows']);
  const rows = evaluate((c) => {
    state.rawRows = c.rawRows; state.columns = c.columns; state.csvParseErrors = [];
    normalizeRows();
    return {
      format: state.inputFormat,
      rows: state.rows.map(r => ({
        n: Number(r.key.replace(/^.*#/, '')),
        status: r.status,
        transitions: r.transitions.map(t => [t.from, t.to, t.at, t.author]),
        commitmentTs: r.flow.commitmentTs,
        lastStage: r.flow.intervals.length ? r.flow.intervals[r.flow.intervals.length - 1].status : null,
      })),
    };
  }, { rawRows: out.rawRows, columns: out.columns });

  // They enter through the ONE ingest seam as Jira-shaped transition history.
  assert.equal(rows.format, 'transitions');
  assert.deepEqual(Object.fromEntries(rows.rows.map(r => [r.n, r.transitions])), Object.fromEntries(
    Object.entries(TIMELINES).map(([n, list]) => [n, list.map(([from, to, at]) => [from, to, Date.parse(at), ''])])));
  const card = (n) => rows.rows.find(r => r.n === n);
  // #1301 carries an `in-progress` label; its timeline names Status options and nothing else.
  assert.ok(!card(1301).transitions.flat().includes('in-progress'));
  // #1305's blank-previous move to Building is a restore, not a new start: it committed when
  // it first left Ready.
  assert.equal(card(1305).commitmentTs, Date.parse('2026-08-08T09:00:00Z'));
  // #1306 rejoined: it committed at its first recorded move, and it now sits in the Status the
  // item holds, not in the one its old history ended on.
  assert.equal(card(1306).commitmentTs, Date.parse('2026-07-01T09:00:00Z'));
  assert.equal(card(1306).status, 'Ready');
  assert.equal(card(1306).lastStage, 'Ready');

  // The adapter-time counts ride the Project, not the rows.
  assert.deepEqual(out.githubProject.history, READ_HISTORY);
});

// existing behaviour
test('an item with no native type takes the one type its labels name when the Project is normalised', () => {
  const { state, isBug } = loadProject(typeRead([['constructor'], ['toString']]), ['isBug']);

  const got = evaluate(() => {
    const byNumber = new Map(state.rows.map((r) => [Number(r.key.split('#')[1]), r]));
    return {
      types: [1, 2, 3, 4, 5, 6, 7, 8].map(n => byNumber.get(n).type),
      prefixedIsBug: isBug(byNumber.get(3)),
    };
  });
  // Native wins; `BUG ` and `type:bug` place as Bug; no named type, two types, no labels, and the
  // inherited-property names all stay unplaced.
  assert.deepEqual(got.types, ['Feature', 'Bug', 'Bug', '', '', '', '', '']);
  assert.equal(got.prefixedIsBug, true);
});

// existing behaviour
test('label-to-type rules follow the default table, the type: and kind/ prefixes and the user mapping first', () => {
  const { state, githubLabelTypeOf, githubTypeFromLabelsWithConfig, dashboardGithubLabelConfig, mapImportedIssueRows, dashboardIssueImportContext } = freshPage([
    'state', 'githubLabelTypeOf', 'githubTypeFromLabelsWithConfig', 'dashboardGithubLabelConfig', 'mapImportedIssueRows', 'dashboardIssueImportContext']);
  const got = evaluate(() => {
    const labels = ['bug', 'task', 'feature', 'enhancement', 'epic', 'Bug', 'type:enhancement', 'type:docs', 'kind/cleanup',
      'type:UX debt', 'type:', 'type:  bug', 'kind:bug', 'area:ingest', 'work-item', 'question', '__proto__', 'constructor',
      'story', 'user story', 'User Story', 'type:user story', 'kind/STORY', 'chore', 'improvement', 'documentation'];
    const one = (l, m) => githubLabelTypeOf(l, m);
    const typesForLabels = (labels, mapping) =>
      githubTypeFromLabelsWithConfig(labels, dashboardGithubLabelConfig(mapping));
    const mapping = new Map([['work-item', 'Epic'], ['task', ''], ['bug', 'Defect']]);
    return {
      defaults: labels.map(l => [l, one(l, null)]),
      sets: [['bug', 'type:bug'], ['bug', 'task'], ['Bug', 'area:ingest'], ['bug', 'documentation'], ['story', 'user story']]
        .map(ls => typesForLabels(ls, null)),
      mapped: [
        typesForLabels(['work-item'], new Map([['work-item', 'Epic']])),
        typesForLabels(['task'], new Map([['task', '']])),
        typesForLabels(['bug'], new Map([['bug', 'Defect']])),
        typesForLabels(['documentation'], new Map([['documentation', '']])),
        typesForLabels(['story'], new Map([['story', 'Requirement']])),
      ],
      hostileMapped: ['__proto__', 'constructor', 'toString'].map(l => one(l, mapping)),
      precedence: ([
        [['enhancement', 'type:task'], null], [['type:task', 'enhancement'], null],
        [['enhancement', 'type:epic'], null], [['type:epic', 'enhancement'], null],
        [['bug', 'kind/task'], null], [['kind/task', 'bug'], null],
        [[' ENHANCEMENT ', ' TYPE: Task '], null],
        [['enhancement', 'type:task', 'kind/task'], null],
        [['enhancement', 'type:task', 'kind/epic'], null],
        [['documentation', 'type:task'], null], [['bug', 'documentation'], null],
        [['bug', 'task'], null], [['bug', 'enhancement'], null],
        [['bug'], null], [['enhancement'], null], [['documentation'], null],
        [['enhancement', 'type:task'], [['enhancement', 'Feature']]],
        [['enhancement', 'type:task'], [['enhancement', 'Task']]],
        [['enhancement', 'type:task'], [['enhancement', '']]],
        [['bug', 'kind/task'], [['bug', 'Defect']]],
        [['enhancement', 'type:task'], [['type:task', '']]],
        [['enhancement', 'type:task'], [['type:task', 'Epic']]],
        [['enhancement', 'type:'], null], [['bug', 'type:(none)'], null],
        [['enhancement', 'type:task', 'custom'], [['custom', 'Epic']]],
        [['enhancement', 'type:task'], [['unrelated', 'Epic']]],
      ])
        .map(([ls, entries]) => typesForLabels(ls, entries ? new Map(entries) : null)),
      native: ['Task', 'Bug', 'Feature'].map(type => {
        state.githubLabelTypes = { map: new Map([['enhancement', 'Feature']]) }; // the import reads only the map
        return mapImportedIssueRows([{ 'Issue Type': type, Labels: 'enhancement', Labels_1: 'type:epic', github: {} }],
          { ...dashboardIssueImportContext(), inputFormat: 'snapshot' })[0].type;
      }),
    };
  });
  // Pairs, not an object literal: a `__proto__` key there would set the prototype, not a key.
  assert.deepEqual(got.defaults, [
    ['bug', 'Bug'], ['task', 'Task'], ['feature', 'Feature'], ['enhancement', 'Feature'], ['epic', 'Epic'], ['Bug', 'Bug'],
    ['type:enhancement', 'Feature'], ['type:docs', 'Docs'], ['kind/cleanup', 'Cleanup'], ['type:UX debt', 'UX debt'],
    ['type:', ''], ['type:  bug', 'Bug'], ['kind:bug', ''], ['area:ingest', ''], ['work-item', ''], ['question', ''],
    ['__proto__', ''], ['constructor', ''],
    ['story', 'Story'], ['user story', 'Story'], ['User Story', 'Story'], ['type:user story', 'Story'], ['kind/STORY', 'Story'],
    ['chore', 'Chore'], ['improvement', 'Improvement'], ['documentation', 'Documentation'],
  ]);
  // Exactly one named type places; two different ones do not; a non-type label is ignored; two
  // labels naming the same type place.
  assert.deepEqual(got.sets, ['Bug', '', 'Bug', '', 'Story']);
  // The mapping places a new label, unplaces a default one, and beats the default.
  assert.deepEqual(got.mapped, ['Epic', '', 'Defect', '', 'Requirement']);
  assert.deepEqual(got.hostileMapped, ['', '', '']);
  assert.deepEqual(got.precedence, [
    'Task', 'Task', 'Epic', 'Epic', 'Task', 'Task', 'Task', 'Task', '',
    '', '', '', '', 'Bug', 'Feature', 'Documentation', '', 'Task', 'Task', '',
    'Feature', 'Epic', 'Feature', 'Bug', '', 'Task',
  ]);
  assert.deepEqual(got.native, ['Task', 'Bug', 'Feature']);
});

// existing behaviour
test('missing and invalid dates stay unavailable and are counted per field', () => {
  const out = convert(readWith(r => {
    const base = r.items[0];
    const issue = (n, patch) => ({ ...base.issue, id: `I_${n}`, number: n, ...patch });
    r.items = [
      { ...base, id: 'PVTI_1', issue: issue(1, { createdAt: null, updatedAt: '' }) },
      // A date-shaped string that is not a real date must not be re-rolled into a nearby day.
      { ...base, id: 'PVTI_2', issue: issue(2, { createdAt: '2026-02-31T00:00:00Z' }) },
      // Closed with no close reason: both the date and the reason are disclosed.
      { ...base, id: 'PVTI_3', issue: issue(3, { state: 'CLOSED', stateReason: null, closedAt: null }) },
      // An OPEN issue has no closed date by definition — that is not a missing field.
      { ...base, id: 'PVTI_4', issue: issue(4, { state: 'OPEN', closedAt: null }) },
      // A state and a close reason we cannot read are disclosed; neither may read as delivered.
      { ...base, id: 'PVTI_5', issue: issue(5, { state: 'ARCHIVED', stateReason: 'MOVED' }) },
    ];
  }));

  const perCard = cards(out.rawRows);
  assert.deepEqual(perCard.map(r => r['Created']), ['', '', '2026-07-05T09:00:00Z', '2026-07-05T09:00:00Z', '2026-07-05T09:00:00Z']);
  assert.deepEqual(perCard.map(r => r['Resolved']), ['', '', '', '', '']);
  // A closed issue with no close reason still stops its clock, as CLOSED; nothing else does.
  assert.deepEqual(perCard.map(r => r['Resolution']), ['', '', 'CLOSED', '', '']);
  assertHolds(missing(out, 'Created'), { count: 2 });
  assertHolds(missing(out, 'Updated'), { count: 1 });
  assertHolds(missing(out, 'Resolved'), { count: 1 });
  assertHolds(missing(out, 'State'), { count: 1 });
  assertHolds(missing(out, 'Resolution'), { count: 2 });
  assert.equal(out.githubProject.missingFields.every(m => m.count > 0 && m.reason !== ''), true);
  // Unreadable state and reason become nothing, never a delivered-looking value.
  assertHolds(perCard[4].github, { state: null, stateReason: null });

  // An unavailable date stays unavailable through the ingest seam too.
  const { state, normalizeRows } = freshPage(['state', 'normalizeRows']);
  const created = evaluate((c) => {
    state.rawRows = c.rawRows; state.columns = c.columns; state.csvParseErrors = [];
    normalizeRows();
    return state.rows.map(r => (r.created ? r.created.toISOString() : null));
  }, { rawRows: out.rawRows, columns: out.columns });
  assert.equal(created[0], null);
  assert.equal(created[1], null);
});

// existing behaviour
test('hostile names pass through as plain data and poison nothing', () => {
  const HTML_TITLE = '<img src=x onerror="alert(1)"> & <b>bold</b>';
  // One page reads, converts and normalizes, so the prototypes checked below are the ones the adapter ran against.
  const { githubProjectToSnapshot, state, normalizeRows, Object: PageObject, JSON: PageJSON, probe } =
    freshPage(['githubProjectToSnapshot', 'state', 'normalizeRows', 'Object', 'JSON', 'probe: {}']);
  const read = readWith(r => {
    r.title = HTML_TITLE;
    r.statusField.options = [{ id: 'o1', name: '__proto__' }, { id: 'o2', name: 'constructor' }];
    r.items = [{
      ...r.items[0],
      status: '__proto__',
      issue: { ...r.items[0].issue, title: HTML_TITLE, issueType: null, labels: ['__proto__', 'constructor', 'toString'] },
    }];
  });
  const out = structuredClone(githubProjectToSnapshot(PageJSON.parse(JSON.stringify(read))));

  assert.equal(out.outcome, 'ok');
  // Verbatim strings: the adapter returns data, so nothing here is escaped, stripped, or
  // turned into markup — and nothing is executed.
  assert.equal(out.githubProject.title, HTML_TITLE);
  assert.equal(out.rawRows[0]['Summary'], HTML_TITLE);
  assert.equal(out.rawRows[0]['Status'], '__proto__');
  assert.deepEqual(out.githubProject.statusOptions, [{ id: 'o1', name: '__proto__' }, { id: 'o2', name: 'constructor' }]);
  assert.equal(out.rawRows[0]['Labels'], '__proto__');
  // `constructor` is not a bug/task/feature match, and no inherited property may become one.
  assert.equal(out.rawRows[0]['Issue Type'], '');

  // Nothing on the page's own prototypes moved, and the labels survive the multi-value seam.
  const after = evaluate((c) => {
    state.rawRows = c.rawRows; state.columns = c.columns; state.csvParseErrors = [];
    normalizeRows();
    return {
      labels: state.rows[0].labels,
      status: state.rows[0].status,
      prototypePolluted: PageObject.getPrototypeOf(probe) !== PageObject.prototype
        || 'o1' in probe || 'Ready' in probe || probe.constructor !== PageObject,
    };
  }, { rawRows: out.rawRows, columns: out.columns });
  assert.equal(after.prototypePolluted, false);
  assert.deepEqual(after.labels, ['__proto__', 'constructor', 'toString']);
  assert.equal(after.status, '__proto__');
});

// existing behaviour
test('a not-planned card is dated at its close, not its Done move', () => {
  const { state, getCompletionDate, classifyCancelled, isCompleted } = loadProject(CANCELLED_IN_DONE_READ,
    ['getCompletionDate', 'classifyCancelled', 'isCompleted']);
  const answers = evaluate(() => Object.fromEntries([1321, 1322].map((k) => {
    const row = state.rows.find(r => r.key === `flowgauge-labs/flow-metrics-dashboard#${k}`);
    return [k, { at: getCompletionDate(row).toISOString(), class: classifyCancelled(row), completed: isCompleted(row) }];
  })));
  assert.deepEqual(answers, {
    1321: { at: '2026-08-12T09:00:00.000Z', class: 'abandoned', completed: false },
    1322: { at: '2026-08-11T09:00:00.000Z', class: 'discarded', completed: false },
  });
});

// existing behaviour
test('a core Project answer converts with its merged pull requests owed', () => {
  const out = convert(coreRead(READ));
  assert.equal(out.outcome, 'ok', out.reason);
  assert.equal(out.githubProject.mergedNotRead, true);
  assert.ok(!Object.keys(out.githubProject).includes('ciPermissions'));
  assert.ok(!Object.keys(out.githubProject).includes('ciBudgetReset'));
  assert.deepEqual(out.githubProject.history, Object.fromEntries(Object.entries(READ_HISTORY)
    .filter(([key]) => !['unreadableRevertRefs', 'revertRefsCapped'].includes(key))));
  assert.deepEqual([...new Set(out.rawRows.flatMap(row => row.github.closingPrReviews || []).flatMap((record) => Object.keys(record)))], LEGACY_RECORD_KEYS);
  // A core answer carrying one of the later reads' keys is a shape neither read gives.
  const mixed = convert({ ...coreRead(READ), ciBudgetReset: null });
  assert.equal(mixed.outcome, 'invalid');
  assert.match(mixed.reason, /\S/);
});

// existing behaviour
test('parent-item recognition preserves metadata coercion', () => {
  const { state, isExcludedContainer, TypeError } = freshPage(['state', 'isExcludedContainer', 'TypeError']);
  const result = evaluate(() => {
    state.excludeContainers = true;
    const metadata = [
      {}, { subIssueCount: null }, { subIssueCount: 0 }, { subIssueCount: -1 },
      { subIssueCount: 1 }, { subIssueCount: '2' }, { subIssueCount: 1n },
      Object.create({ subIssueCount: 1 }),
    ];
    // The metadata is off-type on purpose: this test pins how the parent check coerces each shape.
    const excluded = metadata.map(github => isExcludedContainer({ type: 'Story', github }));
    let symbolThrowsTypeError = false;
    try {
      isExcludedContainer({ type: 'Story', github: { subIssueCount: Symbol('count') } });
    } catch (error) {
      symbolThrowsTypeError = error instanceof TypeError;
    }
    return { excluded, symbolThrowsTypeError };
  });
  assert.deepEqual(result.excluded, [false, false, false, false, true, true, true, true]);
  assert.equal(result.symbolThrowsTypeError, true);
});

// existing behaviour
test('combined repository reads keep qualified identities and reject conflicting provenance', () => {
  const context = loadUploadedPage(null);
  const { usageReferenceEngine } = loadPage(usageReferenceEngineSource(), ['usageReferenceEngine'], context).page;
  const { githubRepositoriesToSnapshot, githubRepositoryToSnapshot, commitDataset, applyFilters, state, getCompletionDate,
    getCompleted, getLeadTimeSeries, qualityReviewRows, usageSummaryQuery, USAGE_FILTER_ALL, GITHUB_SOURCE } = loadPage('', [
    'githubRepositoriesToSnapshot', 'githubRepositoryToSnapshot', 'commitDataset', 'applyFilters', 'state', 'getCompletionDate', 'getCompleted', 'getLeadTimeSeries', 'qualityReviewRows', 'usageSummaryQuery', 'USAGE_FILTER_ALL', 'GITHUB_SOURCE'], context).page;
  // Independent ledger: A#1 and B#1 are different issues, each delivered five days after filing; C is empty.
  const reads = ['a', 'b', 'c'].map((name, i) => {
    const read = structuredClone(REPOSITORY_READ);
    read.repository = { ...read.repository, id: `R_${name}`, nameWithOwner: `ledger/${name}` };
    read.issues = i === 2 ? [] : [{ ...structuredClone(REPOSITORY_READ.issues[0]), id: `I_${name}`, number: 1,
      repositoryId: `R_${name}`, repository: `ledger/${name}`,
      title: '<img src=x onerror="window.__injected=true">', labels: i === 0 ? ['a', 'b', 'c'] : [] }];
    return read;
  });
  const usageText = readFileSync(resolve('fixtures/usage-view/work-items.jsonl'), 'utf8');
  const result = evaluate(({ reads, usageText, project }) => {
    const mapped = githubRepositoriesToSnapshot({ reads });
    const outcome = commitDataset({ rawRows: mapped.rawRows, columns: mapped.columns,
      githubRepository: mapped.githubRepository, githubProject: null, liveBoardConfig: null, liveActive: false,
      csvParseErrors: [], currentCsvText: null, currentCsvName: 'Combined ledger', fresh: true });
    applyFilters();
    const items = state.rows.map((r) => ({ key: r.key, completionDate: getCompletionDate(r), delivered: true }));
    const [header, first] = usageText.split('\n');
    const store = [header, ...['a', 'b'].map((name, i) => JSON.stringify({ ...JSON.parse(first), turnId: `ledger-${i}`, repository: `github.com/ledger/${name}`, branch: 'job/1' }))].join('\n') + '\n';
    const engine = usageReferenceEngine();
    const selection = { range: { preset: 'all', from: null }, runtime: USAGE_FILTER_ALL, repo: USAGE_FILTER_ALL, branch: USAGE_FILTER_ALL,
      compare: { mode: 'off', from: null, to: null }, costDay: null, session: null, workItemStartType: USAGE_FILTER_ALL };
    const { query } = usageSummaryQuery(selection, engine.extent(store), new Date('2026-09-01T00:00:00Z'), { workItems: { source: 'github', items }, pullRequests: null });
    const joined = engine.summary(query, store).workItems;
    const rejects = {};
    const cases = [
      ['extra envelope', p => { p.token = 'secret'; }],
      ['one member', p => { p.reads.pop(); p.reads.pop(); }],
      ['too many members', p => { p.reads = Array(101).fill(p.reads[0]); }],
      ['duplicate repository', p => { p.reads[1].repository.id = p.reads[0].repository.id; }],
      ['duplicate name', p => { p.reads[1].repository.nameWithOwner = 'LEDGER/A'; }],
      ['different read time', p => { p.reads[1].readAt = '2026-09-02T00:00:00Z'; }],
      ['different permissions', p => { p.reads[1].ciPermissions.checksMissing = ['ledger']; }],
      ['duplicate issue identity', p => { p.reads[1].issues[0].id = p.reads[0].issues[0].id; }],
      ['foreign issue', p => { p.reads[1].issues[0].repositoryId = 'R_unknown'; }],
      ['conflicting review', p => { p.reads[1].issues[0].closingPrs.reviews[0].review = { kind: 'recorded', rounds: 99 }; }],
      ['corrupt evidence', p => { delete p.reads[1].issues[0].closingPrs.reviews[0].ci; }],
      ['hostile repository', p => { p.reads[1].repository.nameWithOwner = '<img src=x>/bad'; }],
    ];
    for (const [name, corrupt] of cases) {
      const payload = structuredClone({ reads }); corrupt(payload);
      const refused = githubRepositoriesToSnapshot(payload);
      rejects[name] = refused.outcome === 'invalid' && !!refused.reason && refused.rawRows.length === 0 && refused.githubRepository === null;
    }
    const qualityLimits = [{ repositoryId: 'R_b', reason: 'request-cap', stages: ['ci'], reset: null, retryAfterSeconds: null }];
    const limited = githubRepositoriesToSnapshot({ reads, qualityLimits });
    const limitRejects = {};
    const limitCases = [
      ['empty limits', p => { p.qualityLimits = []; }],
      ['missing limits', p => { p.qualityLimits = undefined; }],
      ['null limits', p => { p.qualityLimits = null; }],
      ['unknown limit key', p => { p.qualityLimits[0].body = 'private'; }],
      ['foreign limit', p => { p.qualityLimits[0].repositoryId = 'R_foreign'; }],
      ['duplicate limit', p => { p.qualityLimits.push(p.qualityLimits[0]); }],
      ['out of order', p => { p.qualityLimits.push({ ...p.qualityLimits[0], repositoryId: 'R_a' }); }],
      ['unknown reason', p => { p.qualityLimits[0].reason = 'future'; }],
      ['unknown stage', p => { p.qualityLimits[0].stages = ['future']; }],
      ['empty stages', p => { p.qualityLimits[0].stages = []; }],
      ['missing stage value', p => { p.qualityLimits[0].stages = Array(1); }],
      ['nonarray stages', p => { p.qualityLimits[0].stages = 'ci'; }],
      ['duplicate stages', p => { p.qualityLimits[0].stages = ['ci', 'ci']; }],
      ['stage order', p => { p.qualityLimits[0].stages = ['ci', 'pull-details']; }],
      ['missing reset', p => { delete p.qualityLimits[0].reset; }],
      ['bad reset', p => { p.qualityLimits[0].reason = 'rate-limit'; p.qualityLimits[0].reset = '2026-02-31T00:00:00Z'; }],
      ['noncanonical reset', p => { p.qualityLimits[0].reason = 'rate-limit'; p.qualityLimits[0].reset = '2026-09-01T01:00:00+00:00'; }],
      ['cap reset', p => { p.qualityLimits[0].reset = '2026-09-01T01:00:00Z'; }],
      ['cap retry', p => { p.qualityLimits[0].retryAfterSeconds = 0; }],
      ['unreadable reset', p => { p.qualityLimits[0].reason = 'budget-unreadable'; p.qualityLimits[0].reset = '2026-09-01T01:00:00Z'; }],
      ['reserve retry', p => { p.qualityLimits[0].reason = 'reserve'; p.qualityLimits[0].retryAfterSeconds = 5; }],
      ['unsafe retry', p => { p.qualityLimits[0].reason = 'rate-limit'; p.qualityLimits[0].retryAfterSeconds = Number.MAX_SAFE_INTEGER + 1; }],
      ['negative retry', p => { p.qualityLimits[0].reason = 'rate-limit'; p.qualityLimits[0].retryAfterSeconds = -1; }],
      ['fractional retry', p => { p.qualityLimits[0].reason = 'rate-limit'; p.qualityLimits[0].retryAfterSeconds = 1.5; }],
      ['text retry', p => { p.qualityLimits[0].reason = 'rate-limit'; p.qualityLimits[0].retryAfterSeconds = '1'; }],
      ['incoherent stop', p => { p.qualityLimits.push({ ...p.qualityLimits[0], repositoryId: 'R_c', reason: 'reserve' }); }],
      ['permissions fake grants', p => { p.qualityLimits[0].stages = ['permissions']; }],
      ['finished merged inventory', p => { p.qualityLimits[0].stages = ['merged-pulls']; }],
      ['budget summary without stage', p => { p.reads[1].mergedPullRequests = { kind: 'unavailable', reason: 'budget' }; }],
    ];
    for (const [name, corrupt] of limitCases) {
      const payload = structuredClone({ reads, qualityLimits }); corrupt(payload);
      limitRejects[name] = githubRepositoriesToSnapshot(payload).outcome === 'invalid';
    }
    const stopped = structuredClone({ reads, qualityLimits });
    stopped.reads.forEach((r) => {
      r.ciPermissions = { unreadable: 'repository-budget-stopped' };
      r.mergedPullRequests = { kind: 'unavailable', reason: 'budget' };
      r.issues.forEach((issue) => issue.closingPrs.reviews.forEach((pr) => { pr.reverts = null; pr.ci = null; }));
    });
    stopped.qualityLimits = stopped.reads.map((r) => ({ repositoryId: r.repository.id, reason: 'request-cap',
      stages: ['permissions', 'merged-pulls', ...(r.issues.length ? ['pull-details', 'ci'] : [])], reset: null, retryAfterSeconds: null }));
    const permissionStops = ['request-cap', 'reserve', 'rate-limit', 'budget-unreadable'].map(reason => {
      const p = structuredClone(stopped);
      p.qualityLimits.forEach((l) => { l.reason = reason; l.reset = ['reserve', 'rate-limit'].includes(reason) ? '2026-09-01T01:00:00Z' : null;
        l.retryAfterSeconds = reason === 'rate-limit' ? 30 : null; });
      return { payload: p, mapped: githubRepositoriesToSnapshot(p) };
    });
    const pairingCases = [
      ['missing member limit', p => { p.qualityLimits.pop(); }],
      ['missing permissions stage', p => { p.qualityLimits[1].stages.shift(); }],
      ['mixed permissions', p => { p.reads[1].ciPermissions = { checksMissing: [], actionsMissing: [], statusesMissing: [] }; }],
      ['fake grant lists', p => { p.reads.forEach((r) => { r.ciPermissions = { checksMissing: [], actionsMissing: [], statusesMissing: [] }; }); }],
      ['ordinary unreadable', p => { p.reads.forEach((r) => { r.ciPermissions = { unreadable: 'network-error' }; }); }],
      ['mismatched reason', p => { p.qualityLimits[1].reason = 'reserve'; }],
      ['mismatched timing', p => { p.qualityLimits.forEach((l) => { l.reason = 'rate-limit'; }); p.qualityLimits[1].reset = '2026-09-01T01:00:00Z'; }],
      ['no limits for sentinel', p => { delete p.qualityLimits; }],
    ];
    for (const [name, corrupt] of pairingCases) {
      const p = structuredClone(stopped); corrupt(p);
      limitRejects[name] = githubRepositoriesToSnapshot(p).outcome === 'invalid';
    }
    const legacyCapped = githubRepositoriesToSnapshot({ reads: reads.map((r, i) => i === 1
      ? { ...r, mergedPullRequests: { kind: 'read', readCount: 10, totalCount: 11, unlinkedCount: 1, capped: true } } : r) });
    const singleStopped = githubRepositoryToSnapshot(stopped.reads[0]);
    // Only what the refusal answers with: a mapped load can also carry functions, which do not copy across realms.
    const { refusal: projectRefusal, dataset: projectDataset } = GITHUB_SOURCE.map({ ...project, ciPermissions: { unreadable: 'repository-budget-stopped' } });
    const projectStopped = { refusal: projectRefusal, dataset: projectDataset };
    const summaries = [
      { kind: 'read', readCount: 100, totalCount: 250, unlinkedCount: 3, capped: true },
      { kind: 'unavailable', reason: 'budget' },
      { kind: 'unavailable', reason: 'read-failed' },
    ].map(summary => ({ summary,
      mapped: githubRepositoriesToSnapshot({ reads: reads.map((r, i) => i === 1 ? { ...r, mergedPullRequests: summary } : r),
        ...(summary.reason === 'read-failed' ? {} : { qualityLimits: [{ ...qualityLimits[0], stages: ['merged-pulls'] }] }) }),
      single: githubRepositoryToSnapshot({ ...reads[0], mergedPullRequests: summary }) }));
    const empty = githubRepositoriesToSnapshot({ reads: reads.map((r) => ({ ...r, issues: [] })) });
    return { mapped, outcome, keys: state.rows.map((r) => r.key), delivered: getCompleted().length,
      lead: getLeadTimeSeries().series.map((v) => v.value), joined: joined.joined,
      joinedKeys: joined.perItem.map(([key]) => key), reviews: qualityReviewRows(state.rows, state.dateRange).entries.length,
      rejects, limited, qualityLimits, limitRejects, permissionStops, singleStopped, projectStopped, summaries, legacyCapped, empty: { outcome: empty.outcome, reason: empty.reason } };
  }, { reads, usageText, project: READ });
  for (const [name, rejected] of Object.entries(result.limitRejects)) assert.equal(rejected, true, name);
  for (const { payload, mapped } of result.permissionStops) {
    assert.equal(mapped.outcome, 'ok');
    assert.deepEqual(mapped.githubRepository.qualityLimits, payload.qualityLimits);
    assert.deepEqual(mapped.githubRepository.ciPermissions, { unreadable: 'repository-budget-stopped' });
    assert.equal(mapped.githubRepository.repositories.every((r) => JSON.stringify(r.ciPermissions) === JSON.stringify({ unreadable: 'repository-budget-stopped' })), true);
  }
  assert.equal(result.legacyCapped.outcome, 'ok');
  assert.equal(result.legacyCapped.githubRepository.qualityLimits, undefined);
  assert.deepEqual(result.legacyCapped.githubRepository.repositories[1].mergedPullRequests, { kind: 'read', readCount: 10, totalCount: 11, unlinkedCount: 1, capped: true });
  assert.equal(result.singleStopped.outcome, 'invalid');
  assert.ok(result.projectStopped.refusal);
  assert.equal(result.projectStopped.dataset, undefined);
  for (const summary of result.summaries) {
    assert.equal(summary.mapped.outcome, 'ok');
    assert.deepEqual(summary.mapped.githubRepository.repositories[1].mergedPullRequests, summary.summary);
    if (summary.summary.kind === 'unavailable') assert.equal(summary.single.outcome, 'invalid');
  }
  assert.equal(result.limited.outcome, 'ok');
  assert.deepEqual(result.limited.githubRepository.qualityLimits, result.qualityLimits);
  assert.equal(result.mapped.outcome, 'ok');
  assert.equal(result.outcome.ok, true);
  assert.deepEqual(result.keys, ['ledger/a#1', 'ledger/b#1']);
  assert.equal(result.delivered, 2);
  assert.deepEqual(result.lead, [5, 5]);
  assert.equal(result.joined, 2);
  assert.deepEqual(result.joinedKeys, ['ledger/a#1', 'ledger/b#1']);
  assert.equal(result.reviews, 1);
  assert.deepEqual(result.mapped.columns, ['Issue key', 'Summary', 'Issue Type', 'Status', 'Resolution', 'Created', 'Resolved', 'Updated', 'Labels', 'Labels_1', 'Labels_2']);
  assert.deepEqual(result.mapped.githubRepository, { kind: 'repositories', repositoryCount: 3, repositories: reads.map(read => ({
    id: read.repository.id, installationId: read.repository.installationId, nameWithOwner: read.repository.nameWithOwner,
    readAt: read.readAt, issueCount: read.issues.length, ciPermissions: read.ciPermissions,
    ciBudgetReset: read.ciBudgetReset, mergedPullRequests: read.mergedPullRequests })), readAt: REPOSITORY_READ.readAt,
    issueCount: 2, ciPermissions: REPOSITORY_READ.ciPermissions, ciBudgetReset: null });
  assert.deepEqual(Object.values(result.rejects), Array(12).fill(true));
  assert.equal(result.empty.outcome, 'no-supported-issues');
  assert.ok(result.empty.reason.includes('No issues'));
});

// existing behaviour
test('stored engineering flow evidence refuses hostile values by name', () => {
  const { GITHUB_REPOSITORY_SOURCE, githubStoredSource, githubBindEngineeringFlow, githubRepositoryMembers } = freshPage(['GITHUB_REPOSITORY_SOURCE', 'githubStoredSource', 'githubBindEngineeringFlow', 'githubRepositoryMembers']);
  const evidence = 'its stored pull request and deployment evidence';
  const rebuild = ' Load the repository again from GitHub to rebuild it.';
  const bound = 'GitHub returned pull request and deployment evidence for different repositories from the selected repositories. Load the repository again.';
  const cases = [
    ['extra key', `${evidence} has fields other than the ones a review read writes.${rebuild}`],
    ['non-instant', `${evidence} holds a date that is not a valid instant.${rebuild}`],
    ['unknown enum', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['unsafe number', `${evidence} holds a pull request number that is not a positive whole number.${rebuild}`],
    ['duplicate pull request', `${evidence} lists the same pull request twice.${rebuild}`],
    ['foreign repository id', `${evidence} names a different repository.${rebuild}`],
    ['more than 200 pull requests', `${evidence} holds more than 200 pull requests.${rebuild}`],
    ['state and dates disagree', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['ready before created', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['ready after the read', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['first response before created', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['first response after the read', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['closed after the read', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
    ['created after the read', `${evidence} holds a state or evidence value a review read never writes.${rebuild}`],
  ];
  const result = evaluate(({ read, flow, names }) => {
    const { repositoryId, ...valid } = flow[0];
    const dataset = GITHUB_REPOSITORY_SOURCE.map(read).dataset;
    const stored = (change) => {
      const evidence = structuredClone(valid);
      change(evidence);
      const live = { rawRows: structuredClone(dataset.rawRows), columns: dataset.columns, githubProject: null,
        liveBoardConfig: null, githubRepository: { ...structuredClone(dataset.githubRepository), engineeringFlow: evidence } };
      const checked = githubStoredSource(live);
      return { refusal: checked.refusal, flow: (checked.repository)?.engineeringFlow ?? null };
    };
    const changes = {
      'extra key': e => { e.reviews.pullRequests[0].author = 'octocat'; },
      'non-instant': e => { e.reviews.pullRequests[0].createdAt = '2026-02-31T09:00:00Z'; },
      'unknown enum': e => { e.reviews.pullRequests[0].state = 'FUTURE'; },
      'unsafe number': e => { e.reviews.pullRequests[0].number = Number.MAX_SAFE_INTEGER + 1; },
      'duplicate pull request': e => { e.reviews.pullRequests.push(structuredClone(e.reviews.pullRequests[0])); },
      'foreign repository id': e => { e.repositoryId = 'R_FOREIGN'; },
      'more than 200 pull requests': e => {
        const oldest = e.reviews.pullRequests[2];
        e.reviews.pullRequests.push(...Array.from({ length: 198 }, (_, i) => ({ ...oldest, id: `PR_MANY_${i}`, number: 100 + i })));
      },
      'state and dates disagree': e => { e.reviews.pullRequests[2].closedAt = null; },
      'ready before created': e => { e.reviews.pullRequests[1].readyAt = '2026-08-01T12:00:00Z'; },
      'ready after the read': e => { e.reviews.pullRequests[1].readyAt = '2026-09-02T00:00:00Z'; },
      'first response before created': e => { e.reviews.pullRequests[1].firstResponseAt = '2026-08-09T09:00:00Z'; },
      'first response after the read': e => { e.reviews.pullRequests[1].firstResponseAt = '2026-09-02T00:00:00Z'; },
      'closed after the read': e => { e.reviews.pullRequests[2].closedAt = '2026-09-02T00:00:00Z'; },
      'created after the read': e => { e.reviews.pullRequests[0].createdAt = '2026-09-02T00:00:00Z'; },
    };
    const refused = names.map((name) => ({ name, ...stored(changes[name]) }));
    const bind = (entries) => {
      const source = GITHUB_REPOSITORY_SOURCE.map(structuredClone(read)).dataset.githubRepository;
      return { refusal: githubBindEngineeringFlow(githubRepositoryMembers(source), entries, 'repository'), source };
    };
    const draftResponse = stored(e => { e.reviews.pullRequests[1].firstResponseAt = '2026-08-10T10:00:00Z'; });
    return { valid: stored(() => {}), refused, validFlow: valid, draftResponse,
      foreign: bind([{ ...flow[0], repositoryId: 'R_FOREIGN' }]).refusal, missing: bind([]).refusal,
      bound: bind(structuredClone(flow)).source.engineeringFlow };
  }, { read: REPOSITORY_READ, flow: ENGINEERING, names: cases.map(([name]) => name) });
  assert.deepEqual(result.valid, { refusal: '', flow: result.validFlow });
  // A first response between opening and ready is the "responded to while a draft" case, and stays legal.
  assert.equal(result.draftResponse.refusal, '');
  assert.equal((result.draftResponse.flow).reviews.pullRequests[1].firstResponseAt, '2026-08-10T10:00:00Z');
  for (const [index, [name, refusal]] of cases.entries()) {
    assert.deepEqual(result.refused[index], { name, refusal, flow: null }, name);
  }
  assert.equal(result.foreign, bound);
  assert.equal(result.missing, bound);
  assert.deepEqual(result.bound, result.validFlow);
});

// existing behaviour
test('review rounds bind from a live read, refuse malformed values by name and stay optional on a stored pull', () => {
  const { GITHUB_REPOSITORY_SOURCE, githubStoredSource, githubBindEngineeringFlow, githubRepositoryMembers } = freshPage(['GITHUB_REPOSITORY_SOURCE', 'githubStoredSource', 'githubBindEngineeringFlow', 'githubRepositoryMembers']);
  const evidence = 'its stored pull request and deployment evidence';
  const rebuild = ' Load the repository again from GitHub to rebuild it.';
  const fields = `${evidence} has fields other than the ones a review read writes.${rebuild}`;
  const value = `${evidence} holds a state or evidence value a review read never writes.${rebuild}`;
  // Each case breaks one rule on a pull request that meets every other: the answer's first pull request has no
  // first response and counts 0 rounds, its second was first answered on 11 August and counts 1.
  const cases = [
    ['review rounds extra key', fields],
    ['rounds -1', value],
    ['rounds 31', value],
    ['rounds 1.5', value],
    ['unknown reason', value],
    ['counted 2 with no first response', value],
    ['reviews-capped evidence with counted rounds', value],
    ['unknown reviews-capped on a read pull with a first response', value],
    ['unknown reviews-capped with matching evidence and a first response', value],
    ['unknown reviews-capped on a read pull with no first response', value],
  ];
  // Every form the desktop read writes: counted 0, 1 and 2, and each reason a count is unknown.
  const live = { repositoryId: 'R_REPOSITORY', readAt: '2026-09-01T00:00:00Z', reviews: { status: 'read', capped: false,
    oldestCreatedAt: '2026-07-01T09:00:00Z', pullRequests: ENGINEERING_FIXTURE.clockCases.expected.map((c) => c.pullRequest) },
    changes: ENGINEERING[0].changes };
  const result = evaluate(({ read, flow, live, names }) => {
    const { repositoryId, ...valid } = flow[0];
    const dataset = GITHUB_REPOSITORY_SOURCE.map(read).dataset;
    const stored = (change) => {
      const evidence = structuredClone(valid);
      change(evidence);
      const saved = { rawRows: structuredClone(dataset.rawRows), columns: dataset.columns, githubProject: null,
        liveBoardConfig: null, githubRepository: { ...structuredClone(dataset.githubRepository), engineeringFlow: evidence } };
      const checked = githubStoredSource(saved);
      return { refusal: checked.refusal, flow: (checked.repository)?.engineeringFlow ?? null };
    };
    const changes = {
      'review rounds extra key': e => { e.reviews.pullRequests[1].reviewRounds.oid = 'feedfacefeedfacefeedfacefeedfacefeedface'; },
      'rounds -1': e => { e.reviews.pullRequests[0].reviewRounds.rounds = -1; },
      'rounds 31': e => { e.reviews.pullRequests[1].reviewRounds.rounds = 31; },
      'rounds 1.5': e => { e.reviews.pullRequests[1].reviewRounds.rounds = 1.5; },
      'unknown reason': e => { e.reviews.pullRequests[0].reviewRounds = { kind: 'unknown', reason: 'future' }; },
      'counted 2 with no first response': e => { e.reviews.pullRequests[0].reviewRounds.rounds = 2; },
      'reviews-capped evidence with counted rounds': e => { e.reviews.pullRequests[0].evidence = 'reviews-capped'; },
      'unknown reviews-capped on a read pull with a first response': e => { e.reviews.pullRequests[1].reviewRounds = { kind: 'unknown', reason: 'reviews-capped' }; },
      'unknown reviews-capped with matching evidence and a first response': e => { e.reviews.pullRequests[1].evidence = 'reviews-capped'; e.reviews.pullRequests[1].reviewRounds = { kind: 'unknown', reason: 'reviews-capped' }; },
      'unknown reviews-capped on a read pull with no first response': e => { e.reviews.pullRequests[0].reviewRounds = { kind: 'unknown', reason: 'reviews-capped' }; },
    };
    const bind = (entries) => {
      const source = GITHUB_REPOSITORY_SOURCE.map(structuredClone(read)).dataset.githubRepository;
      return { refusal: githubBindEngineeringFlow(githubRepositoryMembers(source), entries, 'repository'), flow: source.engineeringFlow ?? null };
    };
    const entries = [structuredClone(live)];
    const bound = bind(entries);
    const without = structuredClone(flow);
    without[0].reviews.pullRequests.forEach((pull) => { delete pull.reviewRounds; });
    const unread = (e) => { e.reviews.pullRequests.forEach((pull) => { delete pull.reviewRounds; }); };
    const older = structuredClone(valid);
    unread(older);
    return { bound, liveWithout: bind(without).refusal,
      // The bound counts are copies, so a later change to the read's answer never reaches them.
      copied: (bound.flow)?.reviews.pullRequests.every((pull, i) => pull.reviewRounds !== entries[0].reviews.pullRequests[i].reviewRounds) ?? null,
      refused: names.map((name) => ({ name, ...stored(changes[name]) })), older: stored(unread), olderFlow: older,
      limit: stored(e => { e.reviews.pullRequests[1].reviewRounds.rounds = 30; }) };
  }, { read: REPOSITORY_READ, flow: ENGINEERING, live, names: cases.map(([name]) => name) });
  const { repositoryId, ...boundFlow } = live;
  assert.deepEqual(result.bound, { refusal: '', flow: boundFlow });
  assert.equal(result.copied, true);
  assert.equal(result.liveWithout, 'GitHub’s pull request and deployment evidence has fields other than the ones a review read writes. Load the repository again.');
  assert.deepEqual(result.refused, cases.map(([name, refusal]) => ({ name, refusal, flow: null })));
  // A Snapshot saved before review rounds were counted still loads, and gains no count.
  assert.deepEqual(result.older, { refusal: '', flow: result.olderFlow });
  // Thirty, the most reviews the read takes, is the highest count a pull request can have.
  assert.equal(result.limit.refusal, '');
  assert.deepEqual((result.limit.flow).reviews.pullRequests[1].reviewRounds, { kind: 'counted', rounds: 30 });
});

// existing behaviour
test('a pull request id repeated in two repositories counts only the record\'s own repository', () => {
  const { githubRepositoriesToSnapshot, githubBindEngineeringFlow, githubRepositoryMembers, qualityReviewRounds } = freshPage(['githubRepositoriesToSnapshot', 'githubBindEngineeringFlow', 'githubRepositoryMembers', 'qualityReviewRounds']);
  // A damaged combined Snapshot: team/a read PR_FLOW_11 with 1 round, team/b read the same id with 3.
  const flows = ['a', 'b'].map((name, i) => {
    const flow = structuredClone(ENGINEERING[0]);
    flow.repositoryId = `R_${name}`;
    flow.reviews.pullRequests.find((pull) => pull.id === 'PR_FLOW_11').reviewRounds = { kind: 'counted', rounds: i === 0 ? 1 : 3 };
    return flow;
  });
  const reads = ['a', 'b'].map(name => {
    const read = structuredClone(REPOSITORY_READ);
    read.repository = { ...read.repository, id: `R_${name}`, nameWithOwner: `team/${name}` };
    read.issues = [];
    return read;
  });
  const result = evaluate(({ reads, flows }) => {
    const source = githubRepositoriesToSnapshot({ reads }).githubRepository;
    const refusal = githubBindEngineeringFlow(githubRepositoryMembers(source), flows, 'repository');
    const members = githubRepositoryMembers(source);
    const rounds = (repository) => qualityReviewRounds({ id: 'PR_FLOW_11', number: 11, repository, mergedAt: null, review: { kind: 'missing' } }, members);
    return { refusal, a: rounds('team/a'), b: rounds('team/b'), upper: rounds('TEAM/B') };
  }, { reads, flows });
  assert.equal(result.refusal, '');
  assert.deepEqual(result.a, { source: 'github', rounds: 1, reviewed: true, lineIgnored: false });
  assert.deepEqual(result.b, { source: 'github', rounds: 3, reviewed: true, lineIgnored: false });
  assert.deepEqual(result.upper, result.b);
});

// existing behaviour
test('a review line in the open form is admitted as the line kind and its copies must agree', () => {
  const { GITHUB_REPOSITORY_SOURCE, githubStoredSource } = freshPage(['GITHUB_REPOSITORY_SOURCE', 'githubStoredSource']);
  const unreadable = 'GitHub returned unreadable closing pull requests. Reload the repository. Your current dataset is unchanged.';
  const result = evaluate(({ read }) => {
    // PR_501 closes issues #1 and #61, so the read carries two records of it that must agree.
    const withReview = (first, second = first) => {
      const copy = structuredClone(read);
      const records = copy.issues.flatMap((issue) => issue.closingPrs?.reviews ?? []).filter((r) => r.id === 'PR_501');
      records[0].review = first;
      records[1].review = second;
      return copy;
    };
    const mapped = GITHUB_REPOSITORY_SOURCE.map(withReview({ kind: 'line', rounds: 0 }));
    const reviews = mapped.dataset?.rawRows.flatMap((row) => row.github.closingPrReviews ?? [])
      .filter((r) => r.id === 'PR_501').map((r) => r.review) ?? null;
    const reopened = mapped.dataset ? githubStoredSource({ rawRows: structuredClone(mapped.dataset.rawRows), columns: mapped.dataset.columns,
      githubProject: null, liveBoardConfig: null, githubRepository: structuredClone(mapped.dataset.githubRepository) }).refusal : null;
    const malformed = {
      'rounds -1': [{ kind: 'line', rounds: -1 }],
      'rounds 1.5': [{ kind: 'line', rounds: 1.5 }],
      'no rounds': [{ kind: 'line' }],
      'extra key': [{ kind: 'line', rounds: 0, fields: 9 }],
      'copies disagree': [{ kind: 'line', rounds: 0 }, { kind: 'line', rounds: 3 }],
    };
    const refused = Object.entries(malformed).map(([name, [first, second]]) =>
      ({ name, refusal: GITHUB_REPOSITORY_SOURCE.map(withReview(first, second)).refusal ?? '' }));
    return { refusal: mapped.refusal ?? '', reviews, reopened, refused };
  }, { read: REPOSITORY_READ });
  assert.equal(result.refusal, '');
  assert.deepEqual(result.reviews, [{ kind: 'line', rounds: 0 }, { kind: 'line', rounds: 0 }]);
  assert.equal(result.reopened, '');
  assert.deepEqual(result.refused, ['rounds -1', 'rounds 1.5', 'no rounds', 'extra key', 'copies disagree']
    .map(name => ({ name, refusal: unreadable })));
});

// existing behaviour
test('stored change evidence refuses hostile values by name', () => {
  const { GITHUB_REPOSITORY_SOURCE, githubStoredSource } = freshPage(['GITHUB_REPOSITORY_SOURCE', 'githubStoredSource']);
  const head = 'its stored pull request and deployment evidence';
  const rebuild = ' Load the repository again from GitHub to rebuild it.';
  const fields = 'has fields other than the ones a deployment read writes';
  const state = 'holds a state or evidence value a deployment read never writes';
  const date = 'holds a date that is not a valid instant';
  const cases = [
    ['changes extra key', fields],
    ['deployments extra key', fields],
    ['pulls extra key', fields],
    ['merge extra key', fields],
    ['unavailable without deploymentsMissing', fields],
    ['unknown status', state],
    ['changes read date not an instant', date],
    ['merge date not an instant', date],
    ['committer date not an instant', date],
    ['oldest deployment not an instant', date],
    ['unavailable reset not an instant', date],
    ['unsafe merge number', 'holds a pull request number that is not a positive whole number'],
    ['duplicate merge number', 'lists the same pull request twice'],
    ['more than 300 merged pull requests', 'holds more than 300 merged pull requests'],
    ['unknown trace', state],
    ['unknown commits value', state],
    ['awaiting merge dated after the read', state],
    ['untraced merge dated after the read', state],
    ['deployed before merged', state],
    ['deployed after the read', state],
    ['untraced with a deployment date', state],
    ['traced without a deployment date', state],
    ['traced without commits', state],
    ['commits on an untraced merge', state],
    ['read commits without times', state],
    ['times without read commits', state],
    ['more than 249 commit times', 'holds more commits for one pull request than a read keeps'],
    ['commits read for more than 100 pull requests', 'reads commits for more than 100 pull requests'],
    ['merge before the oldest pull request', state],
    ['outside history without capped deployments', state],
    ['outside history at the oldest deployment', state],
    ['traced merge before a capped oldest deployment', state],
    ['traced merge with no production deployment', state],
    ['production above read', state],
    ['deployments read above 300', state],
    ['statuses capped above production', state],
    ['statuses-capped trace without capped statuses', state],
    ['deployments oldest missing', state],
    ['deployments capped not a boolean', state],
    ['pulls oldest missing', state],
    ['reset under a non-budget reason', state],
    ['unknown unavailable reason', state],
    ['deploymentsMissing under a non-permission reason', state],
    ['permission without an account', state],
    ['permission naming two accounts', state],
    ['account that is not a login', 'names an account that is not a GitHub login'],
    ['production deployment extra key', fields],
    ['production deployments not an array', fields],
    ['production deployments shorter than production', state],
    ['production deployments longer than production', state],
    ['production deployment date not an instant', date],
    ['production deployment capped flag not a boolean', state],
    ['capped production deployment with a date', state],
    ['production deployment succeeded after the read', state],
    ['production deployment succeeded before the oldest deployment', state],
    ['capped production deployments differ from statuses capped', state],
  ];
  const result = evaluate(({ read, flow, names }) => {
    const { repositoryId, ...valid } = flow[0];
    const dataset = GITHUB_REPOSITORY_SOURCE.map(read).dataset;
    const stored = (change) => {
      const evidence = structuredClone(valid);
      change(evidence);
      const live = { rawRows: structuredClone(dataset.rawRows), columns: dataset.columns, githubProject: null,
        liveBoardConfig: null, githubRepository: { ...structuredClone(dataset.githubRepository), engineeringFlow: evidence } };
      const checked = githubStoredSource(live);
      return { refusal: checked.refusal, evidence, flow: (checked.repository)?.engineeringFlow ?? null };
    };
    const unavailable = (reason, reset, deploymentsMissing) =>
      ({ status: 'unavailable', reason, reset, deploymentsMissing });
    const extra = (count, extension) => Array.from({ length: count }, (_, i) => ({
      number: 100 + i, mergedAt: '2026-08-21T09:00:00Z', trace: 'untraced', deployedAt: null, commits: null, committedAt: [], ...extension(i) }));
    const tracedExtra = (count) => extra(count, () => ({ mergedAt: '2026-08-18T12:00:00Z', trace: 'traced',
      deployedAt: '2026-08-20T10:05:00Z', commits: 'capped' }));
    const changes = {
      'changes extra key': e => { e.changes.author = 'octocat'; },
      'deployments extra key': e => { e.changes.deployments.environment = 'production'; },
      'pulls extra key': e => { e.changes.pulls.title = 'secret'; },
      'merge extra key': e => { e.changes.merges[0].sha = 'abc'; },
      'unavailable without deploymentsMissing': e => { e.changes = { status: 'unavailable', reason: 'budget', reset: null }; },
      'unknown status': e => { e.changes.status = 'partial'; },
      'changes read date not an instant': e => { e.changes.readAt = '2026-02-31T09:00:00Z'; },
      'merge date not an instant': e => { e.changes.merges[2].mergedAt = '2026-08-12 09:00'; },
      'committer date not an instant': e => { e.changes.merges[1].committedAt[0] = '2026-08-16 08:00'; },
      'oldest deployment not an instant': e => { e.changes.deployments.oldestCreatedAt = 'yesterday'; },
      'unavailable reset not an instant': e => { e.changes = unavailable('budget', 'soon', []); },
      'unsafe merge number': e => { e.changes.merges[0].number = Number.MAX_SAFE_INTEGER + 1; },
      'duplicate merge number': e => { e.changes.merges.push(structuredClone(e.changes.merges[2])); },
      'more than 300 merged pull requests': e => { e.changes.merges.push(...extra(297, () => ({}))); },
      'unknown trace': e => { e.changes.merges[2].trace = 'lost'; },
      'unknown commits value': e => { e.changes.merges[1].commits = 'partial'; },
      'awaiting merge dated after the read': e => { e.changes.merges[0].mergedAt = '2026-09-02T00:00:00Z'; },
      'untraced merge dated after the read': e => { e.changes.merges[2].mergedAt = '2026-09-02T00:00:00Z'; },
      'deployed before merged': e => { e.changes.merges[1].deployedAt = '2026-08-18T11:00:00Z'; },
      'deployed after the read': e => { e.changes.merges[1].deployedAt = '2026-09-02T00:00:00Z'; },
      'untraced with a deployment date': e => { e.changes.merges[2].deployedAt = '2026-08-20T10:05:00Z'; },
      'traced without a deployment date': e => { e.changes.merges[1].deployedAt = null; },
      'traced without commits': e => { e.changes.merges[1].commits = null; e.changes.merges[1].committedAt = []; },
      'commits on an untraced merge': e => { e.changes.merges[2].commits = 'not-read'; },
      'read commits without times': e => { e.changes.merges[1].committedAt = []; },
      'times without read commits': e => { e.changes.merges[1].commits = 'capped'; },
      'more than 249 commit times': e => { e.changes.merges[1].committedAt = Array(250).fill('2026-08-16T08:00:00Z'); },
      'commits read for more than 100 pull requests': e => { e.changes.merges.push(...tracedExtra(99)); },
      'merge before the oldest pull request': e => { e.changes.merges[3].mergedAt = '2026-08-05T08:00:00Z'; },
      'outside history without capped deployments': e => { e.changes.merges[2].trace = 'outside-history'; },
      'outside history at the oldest deployment': e => {
        e.changes.deployments.capped = true;
        Object.assign(e.changes.merges[2], { trace: 'outside-history', mergedAt: '2026-08-06T10:00:00Z' });
      },
      'traced merge before a capped oldest deployment': e => {
        e.changes.deployments.capped = true;
        e.changes.deployments.read = 300;
      },
      'traced merge with no production deployment': e => { e.changes.deployments.production = 0; },
      'production above read': e => { e.changes.deployments.production = 5; },
      'deployments read above 300': e => { e.changes.deployments.read = 301; },
      'statuses capped above production': e => { e.changes.deployments.statusesCapped = 4; },
      'statuses-capped trace without capped statuses': e => { e.changes.merges[2].trace = 'statuses-capped'; },
      'deployments oldest missing': e => { e.changes.deployments.oldestCreatedAt = null; },
      'deployments capped not a boolean': e => { e.changes.deployments.capped = 'no'; },
      'pulls oldest missing': e => { e.changes.pulls.oldestCreatedAt = null; },
      'reset under a non-budget reason': e => { e.changes = unavailable('access', '2026-09-01T01:00:00Z', []); },
      'unknown unavailable reason': e => { e.changes = unavailable('blocked', null, []); },
      'deploymentsMissing under a non-permission reason': e => { e.changes = unavailable('access', null, ['octocat']); },
      'permission without an account': e => { e.changes = unavailable('permission', null, []); },
      'permission naming two accounts': e => { e.changes = unavailable('permission', null, ['octocat', 'hubot']); },
      'account that is not a login': e => { e.changes = unavailable('permission', null, ['not a login!']); },
      'production deployment extra key': e => { e.changes.productionDeployments[0].environment = 'production'; },
      'production deployments not an array': e => { e.changes.productionDeployments = 'none'; },
      'production deployments shorter than production': e => { e.changes.productionDeployments.pop(); },
      'production deployments longer than production': e => { e.changes.productionDeployments.push({ succeededAt: null, statusesCapped: false }); },
      'production deployment date not an instant': e => { e.changes.productionDeployments[0].succeededAt = '2026-08-20 10:05'; },
      'production deployment capped flag not a boolean': e => { e.changes.productionDeployments[1].statusesCapped = 'no'; },
      'capped production deployment with a date': e => {
        e.changes.deployments.statusesCapped = 1;
        e.changes.productionDeployments[0].statusesCapped = true;
      },
      'production deployment succeeded after the read': e => { e.changes.productionDeployments[0].succeededAt = '2026-09-02T00:00:00Z'; },
      'production deployment succeeded before the oldest deployment': e => { e.changes.productionDeployments[2].succeededAt = '2026-08-06T09:00:00Z'; },
      'capped production deployments differ from statuses capped': e => { e.changes.productionDeployments[1].statusesCapped = true; },
    };
    const admitted = {
      'the fixture answer': () => {},
      'permission naming one account': e => { e.changes = unavailable('permission', null, ['Octo-Team']); },
      'budget with its reset': e => { e.changes = unavailable('budget', '2026-09-01T01:00:00Z', []); },
      'read-failed': e => { e.changes = unavailable('read-failed', null, []); },
      'exactly 300 merged pull requests': e => { e.changes.merges.push(...extra(296, () => ({}))); },
      'commits read for exactly 100 pull requests': e => { e.changes.merges.push(...tracedExtra(98)); },
      'exactly 249 commit times': e => { e.changes.merges[1].committedAt = Array(249).fill('2026-08-16T08:00:00Z'); },
      'deployed at the merge instant': e => { e.changes.merges[1].deployedAt = e.changes.merges[1].mergedAt; },
      'outside history before the oldest deployment': e => {
        e.changes.deployments.capped = true;
        Object.assign(e.changes.merges[2], { trace: 'outside-history', mergedAt: '2026-08-06T09:00:00Z' });
        Object.assign(e.changes.merges[3], { trace: 'outside-history', deployedAt: null, commits: null, committedAt: [] });
      },
      'statuses-capped with a capped status': e => {
        e.changes.deployments.statusesCapped = 1;
        e.changes.productionDeployments[1] = { succeededAt: null, statusesCapped: true };
        e.changes.merges[2].trace = 'statuses-capped';
      },
      'an older Snapshot without production deployments': e => { delete e.changes.productionDeployments; },
      'no deployments and no pull requests': e => {
        e.changes.deployments = { read: 0, capped: false, oldestCreatedAt: null, production: 0, statusesCapped: 0 };
        e.changes.productionDeployments = [];
        e.changes.pulls = { read: 0, capped: false, oldestCreatedAt: null };
        e.changes.merges = [];
      },
    };
    return {
      refused: names.map((name) => ({ name, ...stored(changes[name]) })),
      admitted: Object.entries(admitted).map(([name, change]) => ({ name, ...stored(change) })),
    };
  }, { read: REPOSITORY_READ, flow: ENGINEERING, names: cases.map(([name]) => name) });
  for (const [index, [name, reason]] of cases.entries()) {
    assertHolds(result.refused[index], { name, refusal: `${head} ${reason}.${rebuild}`, flow: null }, name);
  }
  for (const entry of result.admitted) {
    assert.equal(entry.refusal, '', entry.name);
    assert.deepEqual(entry.flow, entry.evidence, entry.name);
  }
});

// existing behaviour
test("a card's time off the Project is held in no Status and counts as waiting in Cycle Time: calculation", () => {
  const { computeFlowFromTransitions } = freshPage(['computeFlowFromTransitions']);
  // A delivered rejoin through the same flow engine: committed into Building on 07-02, removed
  // on 07-04, back in Building on 08-09 and Done on 08-12. By hand: Cycle Time 07-02 → 08-12 is
  // 41 days; Active Time is 2 days before the removal plus 3 after the re-add, 5 days; the 36 days
  // off the Project are the waiting, and Flow Efficiency is 5 / 41.
  const delivered = evaluate(() => {
    const catOf = (s) => (({ Ready: 'todo', Building: 'active', Done: 'done' })[s]);
    const f = computeFlowFromTransitions([
      { from: '', to: 'Ready', at: '2026-07-01T09:00:00Z' },
      { from: 'Ready', to: 'Building', at: '2026-07-02T09:00:00Z' },
      { from: 'Building', to: '', at: '2026-07-04T09:00:00Z' },
      { from: '', to: 'Building', at: '2026-08-09T09:00:00Z' },
      { from: 'Building', to: 'Done', at: '2026-08-12T09:00:00Z' },
    ], {
      created: '2026-07-01T09:00:00Z', end: '2026-08-12T09:00:00Z', now: '2026-08-12T09:00:00Z',
      catOf: catOf, currentStatus: 'Done', // the map names its categories as plain strings
    });
    return { cycleMs: f.cycleMs, activeMs: f.activeMs, flowEfficiency: f.flowEfficiency };
  });
  const DAY_MS = 86_400_000;
  assert.equal(delivered.cycleMs, 41 * DAY_MS);
  assert.equal(delivered.activeMs, 5 * DAY_MS);
  assert.equal(delivered.cycleMs - delivered.activeMs, 36 * DAY_MS);
  closeTo(delivered.flowEfficiency, 5 / 41, 10);
});

// existing behaviour
test('GitHub cancellation follows the approved close-reason and label precedence: calculation', () => {
  const { state, isCancelled } = loadProject(CANCELLATION_READ, ['isCancelled']);
  const matrix = evaluate(() => {
    const base = state.rows[0];
    return [
      { github: { state: 'OPEN', stateReason: 'NOT_PLANNED' }, labels: ['wontfix'] },
      { github: { state: null, stateReason: 'COMPLETED' }, labels: ['wontfix'] },
      { github: { state: 'CLOSED', stateReason: null }, labels: ['wontfix'] },
      { github: { state: 'CLOSED', stateReason: 'REOPENED' }, labels: ['invalid'] },
      { github: null, labels: ['wontfix'], resolution: '' },
    ].map(patch => isCancelled({ ...base, ...patch })); // github: null stands for a row with no GitHub source
  });
  assert.deepEqual(matrix, [true, false, true, true, false]);
});

// existing behaviour
test('a not-planned or duplicate issue added to the board after closing is never described as delivered: calculation', () => {
  const { state, isDiscarded, isAbandoned, isCompleted, isCancelled } = loadProject(ADDED_CLOSED_REASONS_READ,
    ['isDiscarded', 'isAbandoned', 'isCompleted', 'isCancelled']);
  assert.deepEqual(evaluate(() => {
    const row = (n) => state.rows.find((r) => r.key.endsWith(`#${n}`));
    return {
      1317: { discarded: isDiscarded(row(1317)), abandoned: isAbandoned(row(1317)) },
      1318: { completed: isCompleted(row(1318)), cancelled: isCancelled(row(1318)) },
    };
  }), {
    1317: { discarded: true, abandoned: false },
    1318: { completed: false, cancelled: true },
  });
});
