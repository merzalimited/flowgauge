import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { loadPage } from './page-source.mjs';
import { loadUploadedPage } from './uploaded-page.mjs';

// new behaviour: fixtures/demo_usage_summary.json, the hosted demo's sample AI usage.

process.env.TZ = 'UTC';

const FIXTURE_PATH = resolve('fixtures/demo_usage_summary.json');
const fixture = () => JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const TOOLS = ['claude-code', 'codex', 'antigravity'];

// The answer for All tools and for each tool.
const answersOf = ({ summary }) => [['all', summary], ...summary.toolSummaries];

// The fixture's stored dates as the page takes them, moved by no weeks: `...Ms` fields as milliseconds, `resets` entries as
// seconds and `...At` fields as ISO instants, each stamp read as local time. Days stay as they are.
function dated(value, field = '') {
  if (field === 'resets') return value.map((stamp) => Date.parse(stamp) / 1000);
  if (field.endsWith('Ms') && value !== null) return Date.parse(value);
  if (field.endsWith('At') && value !== null) return new Date(value).toISOString();
  if (Array.isArray(value)) return value.map((entry) => dated(entry));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, dated(entry, key)]));
}

test('the sample usage fixture matches its generator', () => {
  const folder = mkdtempSync(join(tmpdir(), 'demo-usage-'));
  try {
    const out = join(folder, 'demo_usage_summary.json');
    execFileSync(process.execPath, [resolve('fixtures/generate-demo-usage.mjs'), out], { stdio: 'pipe' });
    assert.ok(readFileSync(out).equals(readFileSync(FIXTURE_PATH)),
      'fixtures/demo_usage_summary.json differs from a fresh run: regenerate it with node fixtures/generate-demo-usage.mjs');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the page decodes the sample usage and accepts its pull requests', () => {
  const page = loadUploadedPage(null);
  const stored = fixture();
  assert.equal(stored.schema, 1);
  // Parsed in the page's realm, as the page's own fetch would.
  const { extent, summary, pullRequests } = vm.runInContext('JSON', page).parse(JSON.stringify(dated(stored)));
  assert.ok(page.usagePullRequestReadValid(pullRequests, pullRequests.repository), 'the page accepts the pull request read');

  const all = vm.runInContext('USAGE_FILTER_ALL', page);
  const today = new Date(`${stored.asOf}T12:00:00`);
  const { query, inventory } = page.usageSummaryQuery({
    range: { preset: '30d', from: null }, runtime: all, repo: `github.com/${pullRequests.repository.nameWithOwner}`, branch: all,
    compare: { mode: 'off', from: null, to: null }, costDay: null, session: null, workItemStartType: all,
  }, { ...extent, revision: 1 }, today, { workItems: null, pullRequests });
  const decoded = page.usageReceiveToolSummaries(summary, { query, inventory, revision: 1, key: 'sample' });

  assert.deepEqual([...decoded.toolSummaries.keys()], TOOLS);
  const ids = new Set(pullRequests.pullRequests.map(({ id }) => id));
  for (const view of [decoded, ...decoded.toolSummaries.values()]) {
    assert.equal(view.figures.end.getTime(), new Date(`${stored.asOf}T00:00:00`).getTime(), 'the figures end on the as-of day');
    assert.ok(view.pullRequests.cohort.priced.every(({ pr }) => ids.has(pr?.id)), 'every priced pull request is one of the read');
  }
});

test('every sample pull request belongs to an item on the sample board', () => {
  const { Papa } = loadPage(`var window = globalThis;\n${readFileSync(resolve('vendor/papaparse.min.js'), 'utf8')}`, ['Papa']).page;
  const records = Papa.parse(readFileSync(resolve('fixtures/jira_demo_showcase.csv'), 'utf8'), { header: true, skipEmptyLines: true }).data;
  const { pullRequests } = fixture().pullRequests;
  assert.ok(pullRequests.some((pr) => pr.state === 'MERGED') && pullRequests.some((pr) => pr.state === 'OPEN'));

  for (const pr of pullRequests) {
    const key = pr.title.split(' ', 1)[0];
    const rows = records.filter((row) => row.Key === key);
    assert.ok(rows.length, `${pr.title} names an item of the board`);
    assert.equal(pr.title, `${key} ${rows[0].Summary}`);
    assert.equal(pr.headRefName, `${key}-work`);
    const started = rows.filter((row) => row['Status Transition.to'] === 'In Progress').map((row) => row['Status Transition.date']).sort()[0];
    // Stamps of one format compare as text.
    assert.ok(started && pr.createdAt >= started, `${key}: opened ${pr.createdAt}, in progress from ${started}`);
    if (pr.state === 'MERGED') {
      assert.equal(rows[0].Status, 'Done', key);
      assert.ok(pr.mergedAt <= rows[0].Resolved, `${key}: merged ${pr.mergedAt}, completed ${rows[0].Resolved}`);
    } else {
      assert.equal(rows[0].Status, 'Code Review', key);
    }
  }
});

test('every tool has enough priced pull requests and no Turn is unpriced', () => {
  const minimum = vm.runInContext('USAGE_PR_COST_MIN_PRICED', loadUploadedPage(null));
  const stored = fixture();
  const answers = answersOf(stored);
  assert.deepEqual(answers.map(([tool]) => tool), ['all', ...TOOLS]);

  for (const [tool, answer] of answers) {
    assert.ok(answer.pullRequests.cohort.priced.length >= minimum, `${tool}: ${answer.pullRequests.cohort.priced.length} priced pull requests`);
    assert.equal(answer.pullRequests.cohort.unpriced, 0, tool);
    assert.ok(answer.figures.total.turns > 0, tool);
    assert.equal(answer.figures.total.unpriced.count, 0, tool);
    assert.equal(answer.figures.total.outputUnrecorded, 0, tool);
  }

  // No list is longer than a page, and no paged list holds more than it shows.
  const checkLists = (value, at) => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) assert.ok(value.length <= 100, `${at} holds ${value.length} items`);
    else if ('items' in value) assert.equal(value.total, value.items.length, `${at} is cut to a page`);
    for (const [key, entry] of Object.entries(value)) checkLists(entry, `${at}.${key}`);
  };
  checkLists(stored, 'fixture');
});
