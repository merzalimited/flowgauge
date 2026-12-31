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

// new behaviour: a sample usage file the page cannot draw is refused as unreadable and forgotten.

// The hosted demo on its unshifted sample board, whose fetch serves `page.served`, counted in `page.fetches`.
function samplePage() {
  const page = loadUploadedPage(null);
  page.location.hostname = 'app.flowgauge.app';
  page.state.sampleWeeks = 0;
  page.AbortSignal = AbortSignal;
  page.served = fixture();
  page.fetches = 0;
  page.fetch = async () => {
    page.fetches++;
    // Parsed in the page's realm, as the page's own fetch would.
    const body = vm.runInContext('JSON', page).parse(JSON.stringify(page.served));
    return { ok: true, json: async () => body };
  };
  return page;
}

// Asks as the Usage view does: the extent, which it holds and picks the repository from, then the summary.
async function askAsView(page) {
  const extent = await page.usageSampleAnswer('usage_extent');
  page.state.usage.extent = extent;
  if (!page.state.usage.repoSeeded) page.usageSeedRepository(extent);
  return { extent, summary: await page.usageSampleAnswer('usage_summary') };
}

test('a sample usage file the page cannot draw is refused and fetched again', async (t) => {
  await t.test('the unchanged file is answered', async () => {
    const page = samplePage();
    const { extent, summary } = await askAsView(page);
    assert.deepEqual([...extent.runtimes], fixture().extent.runtimes);
    assert.deepEqual(Array.from(summary.toolSummaries, ([tool]) => tool), TOOLS);
    assert.equal(page.fetches, 1);
  });

  const extentDamage = {
    'no extent': (file) => { delete file.extent; },
    'an extent without its tools': (file) => { delete file.extent.runtimes; },
    'tools given as text and not a list': (file) => { file.extent.runtimes = 'codex'; },
  };
  const summaryDamage = {
    'no pull request figures for All tools': (file) => { file.summary.pullRequests = null; },
    'no pull request figures for one tool': (file) => { file.summary.toolSummaries[0][1].pullRequests = null; },
    'a priced pull request the file does not list': (file) => { file.summary.pullRequests.cohort.priced[0].id = 'PR_unknown'; },
    'an unmatched pull request the file does not list': (file) => {
      file.summary.pullRequests.scoped.unmatched.push({ id: 'PR_unknown', reason: 'no-turns' });
    },
  };
  const cases = [
    ...Object.entries(extentDamage).map(([name, damage]) => ({ name, damage, ask: (page) => page.usageSampleAnswer('usage_extent') })),
    ...Object.entries(summaryDamage).map(([name, damage]) => ({ name, damage, ask: askAsView })),
  ];
  for (const { name, damage, ask } of cases) {
    await t.test(name, async () => {
      const page = samplePage();
      damage(page.served);
      await assert.rejects(ask(page), { kind: 'sample-unreadable' });
      page.served = fixture();
      await askAsView(page);
      assert.equal(page.fetches, 2, 'the refused file is forgotten and fetched again');
    });
  }
});

test('a sample usage file whose parts disagree is refused and fetched again', async (t) => {
  await t.test('the unchanged file is answered', async () => {
    const page = samplePage();
    await askAsView(page);
    assert.equal(page.fetches, 1);
  });

  const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const codexOf = ({ summary }) => summary.toolSummaries.find(([tool]) => tool === 'codex');
  const extentDamage = {
    'an empty allowance entry': (file) => { file.extent.allowanceByRuntime = [null]; },
    'an allowance count that is not a number': (file) => { file.extent.allowanceByRuntime = [['codex', 'many']]; },
    'a tool name that is not text': (file) => { file.extent.runtimes[0] = null; },
    'a repository name that is not text': (file) => { file.extent.repositories[0] = null; },
  };
  const summaryDamage = {
    'two tools under one name': (file) => { codexOf(file)[0] = 'claude-code'; },
    'a tool without its figures': (file) => { file.summary.toolSummaries = file.summary.toolSummaries.filter(([tool]) => tool !== 'codex'); },
    'a last day the figures do not end on': (file) => { file.asOf = nextDay(file.asOf); },
    "one tool's figures for another period": (file) => {
      const { figures } = codexOf(file)[1];
      figures.start = nextDay(figures.start);
    },
  };
  const cases = [
    ...Object.entries(extentDamage).map(([name, damage]) => ({ name, damage, ask: (page) => page.usageSampleAnswer('usage_extent') })),
    ...Object.entries(summaryDamage).map(([name, damage]) => ({ name, damage, ask: askAsView })),
  ];
  for (const { name, damage, ask } of cases) {
    await t.test(name, async () => {
      const page = samplePage();
      damage(page.served);
      await assert.rejects(ask(page), { kind: 'sample-unreadable' });
      page.served = fixture();
      await askAsView(page);
      assert.equal(page.fetches, 2, 'the refused file is forgotten and fetched again');
    });
  }
});

test('a sample usage file with an answer that ends on another day is refused and fetched again', async (t) => {
  const dayBefore = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const endDamage = {
    'All tools': (file) => { file.summary.figures.end = dayBefore(file.summary.figures.end); },
    'one tool': (file) => {
      const [, codex] = file.summary.toolSummaries.find(([tool]) => tool === 'codex');
      codex.figures.end = dayBefore(codex.figures.end);
    },
  };
  for (const [name, damage] of Object.entries(endDamage)) {
    await t.test(name, async () => {
      const page = samplePage();
      damage(page.served);
      await assert.rejects(askAsView(page), { kind: 'sample-unreadable' });
      page.served = fixture();
      await askAsView(page);
      assert.equal(page.fetches, 2, 'the refused file is forgotten and fetched again');
    });
  }
});
