import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { fromMarkdown } from 'mdast-util-from-markdown';

process.env.TZ = 'Europe/London';

const source = readFileSync(resolve('src/script/00-saved-github.js'), 'utf8');
const { githubRejoinedTimeline, githubProjectToSnapshot, githubStoredSource } = vm.runInNewContext(
  `${source}\n;({ githubRejoinedTimeline, githubProjectToSnapshot, githubStoredSource })`,
);

// Results cross the vm boundary, so each is cloned into this realm before it is compared.
const convert = (read) => structuredClone(githubProjectToSnapshot(read));

// ── GitHub Projects read (wiring: tests/github-projects.spec.ts) ──────────────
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
  const out = convert(readWith(r => {
    const issues = r.items.filter(i => i.issue).slice(0, 4);
    issues[0].issue.parentKey = 'flowgauge-labs/flow-metrics-dashboard#42';
    issues[1].issue.parentKey = 'other-org/other-repo#99';
    issues[2].issue.parentKey = null;
    delete issues[3].issue.parentKey;
    r.items = issues;
  }));
  assert.strictEqual(out.outcome, 'ok');
  for (const row of out.rawRows) {
    assert.strictEqual(row['Parent key'] || '', expected[row['Issue key']], row['Issue key']);
  }
  assert.ok(out.rawRows.length > 4, 'includes transition rows');
});

test('GitHub Project malformed parent keys refuse the read', () => {
  for (const value of [42, {}, '', '   ']) {
    const out = convert(readWith(r => { r.items[0].issue.parentKey = value; }));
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
    const out = convert(readWith(r => {
      const issue = r.items.find((i) => i.id === 'PVTI_addedclosed').issue;
      issue.state = issueState;
      if (issueState === 'OPEN') issue.stateReason = null;
    }));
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
  const out = convert(readWith(r => {
    const open = r.items.find((i) => i.id === 'PVTI_open');
    open.issue.statusEvents = [
      { createdAt: '2026-08-05T10:00:00Z', previousStatus: 'Ready', status: 'Review', wasAutomated: false },
      { createdAt: '2026-08-03T09:00:00Z', previousStatus: '', status: 'Ready', wasAutomated: false },
      { createdAt: '2026-08-05T10:00:00Z', previousStatus: 'Review', status: 'Building', wasAutomated: false },
    ];
    r.items = [open];
  }));
  assert.deepStrictEqual(out.rawRows.map(r => [r['Status Transition.from'], r['Status Transition.to'], r['Status Transition.date']]), [
    ['', 'Ready', '2026-08-03T09:00:00Z'],
    ['Ready', 'Review', '2026-08-05T10:00:00Z'],
    ['Review', 'Building', '2026-08-05T10:00:00Z'],
  ]);
});

test('an item that could match two excluded classes is counted once, in the higher class', () => {
  // A redacted card that still names PullRequest content, and a redacted card naming a draft:
  // inaccessible wins over both, so neither the pull-request nor the draft count moves.
  const out = convert(readWith(r => {
    r.items = [
      { id: 'PVTI_x', itemType: 'REDACTED', isArchived: false, contentType: 'PullRequest', status: null, issue: null },
      { id: 'PVTI_y', itemType: 'REDACTED', isArchived: false, contentType: 'DraftIssue', status: null, issue: null },
      { id: 'PVTI_z', itemType: 'PULL_REQUEST', isArchived: false, contentType: null, status: null, issue: null },
      r.items[4],
    ];
  }));

  assert.strictEqual(out.outcome, 'ok');
  assert.strictEqual(countOf(out, 'redacted'), 3);
  assert.strictEqual(countOf(out, 'pullRequests'), 0);
  assert.strictEqual(countOf(out, 'drafts'), 0);
  assert.strictEqual(countOf(out, 'unsupported'), 0);
  // Counted once each: three excluded plus the one supported issue is the whole inventory.
  assert.strictEqual(cards(out.rawRows).length, 1);
});

test('unrecognised content and unrecognised item types are counted as unsupported, not dropped', () => {
  const out = convert(readWith(r => {
    r.items = [
      { id: 'PVTI_x', itemType: 'DISCUSSION', isArchived: false, contentType: 'Discussion', status: 'Ready', issue: null },
      // A content type we do support carried by an item type we do not: still unsupported, never
      // quietly treated as an issue.
      { id: 'PVTI_y', itemType: 'SOMETHING_NEW', isArchived: false, contentType: 'Issue', status: 'Ready', issue: r.items[0].issue },
      r.items[4],
    ];
  }));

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
    const out = convert(read);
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
    const out = convert(readWith(r => {
      if (count === undefined) delete r.items[0].issue.subIssueCount; else r.items[0].issue.subIssueCount = count;
    }));
    assert.strictEqual(out.outcome, 'invalid', label);
    assert.strictEqual(out.reason, 'Issue I_a came back without a readable sub-issue count.', label);
    assert.deepStrictEqual(out.rawRows, [], label);
    assert.strictEqual(out.githubProject, null, label);
  }
});

test('a Project with nothing supported left carries the counts and a No supported issues outcome', () => {
  const out = convert(readWith(r => { r.items = [r.items[1], r.items[2], r.items[3]]; }));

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
  const out = convert(typeRead());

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
    const out = convert(read);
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
  const out = convert(READ);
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
    const kept = convert(read);
    assert.strictEqual(kept.outcome, 'ok', ci.kind);
    assert.deepStrictEqual(kept.rawRows.find(r => r['Issue key'].endsWith('#1311')).github.closingPrReviews[0].ci, ci, ci.kind);
    assert.deepStrictEqual(kept.githubProject.ciPermissions, { unreadable: 'rate-limited reset=1787310000' }, ci.kind);
    assert.strictEqual(kept.githubProject.ciBudgetReset, '2026-08-21T11:00:00Z', ci.kind);
  }

  // A merged pull request GitHub refused a reference to has no reverts list, and is counted
  // among the cards the dashboard holds.
  const refused = convert(readWith(r => { reviewOf(r, 'PR_73').reverts = null; r.unreadableRevertRefs = 1; }));
  assert.strictEqual(refused.outcome, 'ok');
  assert.strictEqual(refused.githubProject.history.unreadableRevertRefs, 1);

  // A merged pull request with more references than the read covers is marked on its own
  // record and counted in the read's total.
  const capped = convert(readWith(r => { reviewOf(r, 'PR_110').revertsCapped = true; r.revertRefsCapped = 1; }));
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
      const out = convert(read);
      assert.strictEqual(out.outcome, 'invalid', label);
      assert.notStrictEqual(out.reason, '', label);
      assert.deepStrictEqual(out.rawRows, [], label);
      assert.strictEqual(out.githubProject, null, label);
    });
  }

  // The positive control: the one pull request on two cards is accepted when both agree.
  test('positive control: one pull request on two cards agrees', () => {
    const agreeing = convert(readWith(r => {
      const copy = reviewOf(r, 'PR_73');
      r.items[0].issue.closingPrs = { mergedAt: copy.mergedAt, capped: false, reviews: [copy] };
    }));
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
    const out = convert(readWith(r => {
      const item = r.items.find(i => i.id === 'PVTI_addedclosed');
      item.createdAt = J;
      item.status = Object.hasOwn(scenario, 'status') ? scenario.status : 'Shipped';
      Object.assign(item.issue, { createdAt: '2026-09-01T00:00:00Z', closedAt: scenario.closedAt || C,
        state: scenario.state || 'CLOSED', stateReason: scenario.state === 'OPEN' ? null : 'COMPLETED',
        statusEvents: scenario.moves.map(([previousStatus, status, createdAt]) => ({ previousStatus, status, createdAt, wasAutomated: false })) });
      r.items = [item];
    }));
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
  const baseline = convert(READ);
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
  const baseline = convert(READ);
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
    const ordinary = convert(equivalent);
    assert.strictEqual(ordinary.outcome, 'ok', scenario.label);
    assert.deepStrictEqual(continuationMoves(ordinary, 'SYN_issue_2'), scenario.expected, `${scenario.label}: literal ordinary oracle`);
    const out = continued(read, attachment);
    assert.strictEqual(out.outcome, 'ok', scenario.label);
    assert.deepStrictEqual(continuationMoves(out, 'SYN_issue_2'), scenario.expected, scenario.label);
    assert.deepStrictEqual(out.githubProject.history, ordinary.githubProject.history, `${scenario.label}: ordinary quality counts`);
    assert.strictEqual(out.rawRows[0].github.renamedTail, !!scenario.renamed, scenario.label);
    assert.strictEqual(out.rawRows[0].github.unrecordedStatus, !!scenario.unrecorded, scenario.label);
    assert.strictEqual(out.rawRows[0].Resolved, scenario.closedAt || '', `${scenario.label}: no invented Done`);
    assert.deepStrictEqual(withoutReadTime(continued(read)), withoutReadTime(convert(read)), `${scenario.label}: no attachment unchanged`);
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
      const ordinary = convert(read);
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
