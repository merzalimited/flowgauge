// public-ci.test.mjs: the safety rules of .github/workflows/tests.yml. Pull requests from forks run that file, so it
// stays on GitHub-hosted machines, reads the repository only, holds no secret and reports one honest `test` result.
//
// Price tag: seven tests that parse one small file and start no process.
//
// Run: node --test scripts/lib/public-ci.test.mjs   (or `npm run test:scripts`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import yaml from 'js-yaml';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = join(REPO_ROOT, '.github/workflows');
const HOSTED = ['macos-latest', 'ubuntu-24.04', 'windows-latest'];

// Every value the workflow may read. A secret, a variable or the token is not on the list, however it is spelt.
const EXPRESSIONS = ['always()', 'github.event.pull_request.number', 'matrix.args', 'matrix.bundles', 'matrix.os', 'toJSON(needs)'];
const GATE = `const results = Object.values(JSON.parse(process.env.NEEDS));
process.exit(results.length === 4 && results.every((job) => job.result === 'success') ? 0 : 1);
`;

const text = () => readFileSync(join(WORKFLOWS, 'tests.yml'), 'utf8');
const workflow = () => yaml.load(text());
const stepsOf = (jobs) => Object.values(jobs).flatMap((job) => job.steps);
const machinesOf = (job) => {
  if (!job.strategy) return [job['runs-on']];
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  const { matrix } = job.strategy;
  assert.equal(Object.keys(matrix).length, 1, 'one plain list: a second key could add or exclude a machine');
  return matrix.os ?? matrix.include.map((row) => row.os);
};

test('public CI: tests.yml is the only workflow and runs on pull requests alone', () => {
  assert.deepEqual(readdirSync(WORKFLOWS), ['tests.yml']);
  assert.deepEqual(workflow().on, { pull_request: null });
});

test('public CI: every job runs on a named GitHub-hosted machine', () => {
  for (const [name, job] of Object.entries(workflow().jobs)) {
    for (const machine of machinesOf(job)) assert.ok(HOSTED.includes(machine), `${name} runs on ${machine}`);
  }
});

test('public CI: the token only reads contents, and no step keeps it or reads a secret', () => {
  const { permissions, jobs } = workflow();
  assert.deepEqual(permissions, { contents: 'read' });
  for (const job of Object.values(jobs)) assert.ok(!('permissions' in job));
  for (const step of stepsOf(jobs)) {
    if (step.uses?.startsWith('actions/checkout@')) assert.deepEqual(step.with, { 'persist-credentials': false });
  }
  const used = [...text().matchAll(/\$\{\{(.*?)\}\}/gs)].map(([, expression]) => expression.trim());
  assert.deepEqual([...new Set(used)].sort(), EXPRESSIONS);
});

test('public CI: only checkout and setup-node run, each pinned to a full commit, with no cache', () => {
  for (const { uses, with: inputs } of stepsOf(workflow().jobs)) {
    if (!uses) continue;
    assert.match(uses, /^actions\/(?:checkout|setup-node)@[0-9a-f]{40}$/);
    if (uses.startsWith('actions/setup-node@')) {
      assert.deepEqual(Object.keys(inputs).sort(), ['node-version', 'package-manager-cache']);
      assert.equal(inputs['package-manager-cache'], false);
    }
  }
});

test('public CI: Rust tests and desktop builds cover Linux, Windows and macOS', () => {
  const { rust, desktop } = workflow().jobs;
  for (const job of [rust, desktop]) {
    assert.deepEqual(machinesOf(job).sort(), HOSTED);
    for (const step of job.steps) {
      if (step.if) assert.match(step.run, /^(?:sudo apt-get update|cargo fmt --check)\n/, 'no other step may skip a system');
    }
  }
});

test('public CI: each page comparison pattern on the desktop machines selects one real test', () => {
  const run = workflow().jobs.desktop.steps.map((step) => step.run ?? '').find((line) => line.includes('concat-identity.test.mjs'));
  const patterns = [...run.matchAll(/--test-name-pattern='([^']+)'/g)].map(([, pattern]) => new RegExp(pattern));
  const titles = [...readFileSync(join(REPO_ROOT, 'scripts/lib/concat-identity.test.mjs'), 'utf8').matchAll(/^test\('([^']+)'/gm)]
    .map(([, title]) => title);
  assert.deepEqual(patterns.map((pattern) => titles.filter((title) => pattern.test(title))), [
    ['source split: concat(src/*) matches the committed artifact'],
    ['source split: the build CLI writes the assembled bytes to its OUTFILE'],
  ]);
});

test('public CI: the test job passes only when every other job succeeded', () => {
  const { test: gate, ...others } = workflow().jobs;
  assert.deepEqual([...gate.needs].sort(), Object.keys(others).sort());
  assert.equal(gate.name ?? 'test', 'test', 'the ruleset requires the check by the name `test`');
  assert.equal(gate.if, '${{ always() }}', 'GitHub counts a skipped required job as a pass');
  assert.doesNotMatch(text(), /continue-on-error/);
  assert.deepEqual(gate.steps, [{ shell: 'node {0}', env: { NEEDS: '${{ toJSON(needs) }}' }, run: GATE }]);

  const exitFor = (results) => {
    let status;
    runInNewContext(GATE, { process: { env: { NEEDS: JSON.stringify(results) }, exit: (code) => { status = code; } } });
    return status;
  };
  const passed = Object.fromEntries(gate.needs.map((name) => [name, { result: 'success' }]));
  const { checks: _checks, ...oneMissing } = passed;
  assert.equal(exitFor(passed), 0);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(exitFor({ ...passed, checks: { result } }), 1, result);
  assert.equal(exitFor(oneMissing), 1);
});
