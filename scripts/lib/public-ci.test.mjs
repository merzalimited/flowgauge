// public-ci.test.mjs: .github/workflows/tests.yml is exactly the version whose safety rules were checked. Pull requests
// from forks run that file. After any edit to it, recheck every rule below, then record the fingerprint the test prints:
//   - it is the only workflow, and it runs on pull requests and merge queue groups alone (never
//     pull_request_target);
//   - every job runs on a GitHub-hosted machine, and the Rust and desktop jobs on Linux, Windows and macOS;
//   - the token only reads contents, checkout does not keep it, and no step reads a secret, a variable or the token;
//   - only checkout and setup-node are used, each pinned to a full commit, with no cache;
//   - every check stays, on every system it runs on now: page matches its source, lint, types, script tests and Rust
//     notices; Chromium tests of the minified page; Rust format, lint and tests; desktop builds with their page,
//     notices, bundle and clean-tree checks;
//   - no condition can skip a test or a build, and no failure is ignored;
//   - `test` always runs, for merge queue groups as well as pull requests, needs every other job, and keeps that name:
//     the ruleset on main requires it before a pull request joins the merge queue, and again on its group before it merges.
//
// Price tag: five tests that read two small files and start no process.
//
// Run: node --test scripts/lib/public-ci.test.mjs   (or `npm run test:scripts`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import yaml from 'js-yaml';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = join(REPO_ROOT, '.github/workflows');
const CHECKED = '486389d57b6a7b5c98df55c66bf6ee4d7ac76c3348ee4c4afcd0c5707ab769d1';

// Every test reads the workflow through this check, so none of them runs text that nobody has checked.
const checkedWorkflow = () => {
  const text = readFileSync(join(WORKFLOWS, 'tests.yml'), 'utf8').replaceAll('\r\n', '\n');
  assert.equal(createHash('sha256').update(text).digest('hex'), CHECKED,
    'tests.yml changed: recheck the rules at the top of public-ci.test.mjs, then record the new fingerprint');
  return yaml.load(text);
};

test('public CI: tests.yml is the only workflow and is the version whose rules were checked', () => {
  assert.deepEqual(readdirSync(WORKFLOWS), ['tests.yml']);
  checkedWorkflow();
});

test('public CI: the test check runs for every pull request and every merge queue group, and for no other event', () => {
  const { on, jobs } = checkedWorkflow();
  // An event with no filter covers every branch and path, and GitHub documents no other merge_group activity type.
  assert.deepEqual(on, { pull_request: null, merge_group: { types: ['checks_requested'] } },
    'tests.yml must run for every pull request and every merge queue group, and for nothing else');
  assert.equal(jobs.test.if, '${{ always() }}');
  assert.equal(jobs.test.name, undefined);
  // GitHub reports a matrix job once per variant, under names the ruleset on main does not require.
  assert.equal(jobs.test.strategy, undefined);
});

test('public CI: two pull requests, or two merge queue groups, never share a concurrency group', () => {
  const { concurrency, jobs } = checkedWorkflow();
  // A merge queue group has no pull request number, and GitHub documents the run ID as unique to each run.
  assert.deepEqual(concurrency, {
    group: 'tests-${{ github.event.pull_request.number || github.run_id }}',
    'cancel-in-progress': true,
  }, 'each pull request and each merge queue group needs a concurrency group of its own');
  assert.deepEqual(Object.keys(jobs).filter((name) => jobs[name].concurrency), []);
});

test('public CI: each page comparison pattern on the desktop machines selects one real test', () => {
  const run = checkedWorkflow().jobs.desktop.steps.map((step) => step.run ?? '').find((line) => line.includes('concat-identity.test.mjs'));
  const patterns = [...run.matchAll(/--test-name-pattern='([^']+)'/g)].map(([, pattern]) => new RegExp(pattern));
  const titles = [...readFileSync(join(REPO_ROOT, 'scripts/lib/concat-identity.test.mjs'), 'utf8').matchAll(/^test\('([^']+)'/gm)]
    .map(([, title]) => title);
  assert.deepEqual(patterns.map((pattern) => titles.filter((title) => pattern.test(title))), [
    ['source split: concat(src/*) matches the committed artifact'],
    ['source split: the build CLI writes the assembled bytes to its OUTFILE'],
  ]);
});

test('public CI: the test job passes only when every other job succeeded', () => {
  const { test: gate, ...others } = checkedWorkflow().jobs;
  assert.deepEqual([...gate.needs].sort(), Object.keys(others).sort());

  const exitFor = (results) => {
    let status;
    runInNewContext(gate.steps[0].run, { process: { env: { NEEDS: JSON.stringify(results) }, exit: (code) => { status = code; } } });
    return status;
  };
  const passed = Object.fromEntries(gate.needs.map((name) => [name, { result: 'success' }]));
  const { checks: _checks, ...oneMissing } = passed;
  assert.equal(exitFor(passed), 0);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(exitFor({ ...passed, checks: { result } }), 1, result);
  assert.equal(exitFor(oneMissing), 1);
});
