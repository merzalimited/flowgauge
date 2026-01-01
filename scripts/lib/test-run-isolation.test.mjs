// test-run-isolation.test.mjs: the per-run temporary folder guard, through its pure helpers and through real
// nested `node --test` runs that load it as their global setup.
//
// Recurring cost: eight nested `node --test` runs over one-test fixtures, about a second per suite run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRunProcesses, sweepInterruptedRuns } from './test-run-isolation.mjs';

const MODULE = fileURLToPath(new URL('./test-run-isolation.mjs', import.meta.url));
const NO_PROC = !existsSync('/proc') && 'the process check needs /proc';

const CLEAN_FIXTURE = "import { test } from 'node:test';\ntest('clean', () => {});\n";
const DETACHED_CHILD = "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })";

// Liveness from the kernel, never from the module under test. A killed child whose new parent has not
// reaped it yet is a zombie: it no longer runs, so it counts as dead.
function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

// A test-owned folder holding the fixtures and, apart from them, the folder the nested run takes as its
// system temporary folder.
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'run-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tmp = join(root, 'tmp');
  mkdirSync(tmp);
  mkdirSync(join(root, 'fixtures'));
  return { root, tmp };
}

function runnerArgs({ root }, name, source) {
  const file = join(root, 'fixtures', name);
  writeFileSync(file, source);
  return ['--test', '--test-reporter=tap', `--test-global-setup=${MODULE}`, file];
}

// A kept NODE_TEST_CONTEXT makes the nested runner skip its files, and a kept FLOWGAUGE_TEST_RUN would
// mark the nested run's processes as this run's own; kept cache variables would point the nested run's tool
// caches at the outer run's system temporary folder.
function runnerEnv({ tmp }) {
  const env = { ...process.env, TMPDIR: tmp };
  delete env.NODE_TEST_CONTEXT;
  delete env.FLOWGAUGE_TEST_RUN;
  delete env.NODE_COMPILE_CACHE;
  delete env.PWTEST_CACHE_DIR;
  return env;
}

function runGuarded(space, name, source) {
  const run = spawnSync(process.execPath, runnerArgs(space, name, source), { encoding: 'utf8', env: runnerEnv(space) });
  const output = `${run.stdout}${run.stderr}`;
  assert.match(output, /^# tests 1$/m, `the fixture did not run:\n${output}`);
  assert.match(output, /^# pass 1$/m, `the fixture did not pass:\n${output}`);
  return { status: run.status, output };
}

function killIfAlive(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

test('findRunProcesses returns only other marked processes and skips unreadable or vanished entries', (t) => {
  const procRoot = mkdtempSync(join(tmpdir(), 'run-guard-proc-'));
  t.after(() => {
    chmodSync(join(procRoot, '300', 'environ'), 0o600);
    rmSync(procRoot, { recursive: true, force: true });
  });
  const marker = 'run-folder-a';
  const fakeProcess = (pid, environ, cmdline) => {
    mkdirSync(join(procRoot, pid));
    if (environ !== undefined) writeFileSync(join(procRoot, pid, 'environ'), environ);
    if (cmdline !== undefined) writeFileSync(join(procRoot, pid, 'cmdline'), cmdline);
  };
  fakeProcess('100', `PATH=/bin\0FLOWGAUGE_TEST_RUN=${marker}\0`, 'node\0child.mjs\0');
  fakeProcess('200', 'PATH=/bin\0FLOWGAUGE_TEST_RUN=run-folder-b\0', 'node\0other.mjs\0');
  fakeProcess('300', 'PATH=/bin\0', 'node\0hidden.mjs\0');
  chmodSync(join(procRoot, '300', 'environ'), 0);
  fakeProcess('400');
  fakeProcess('500', `FLOWGAUGE_TEST_RUN=${marker}\0`, 'node\0runner.mjs\0');
  mkdirSync(join(procRoot, 'self'));

  assert.deepEqual(findRunProcesses(procRoot, marker, 500), [{ pid: 100, command: 'node child.mjs' }]);
});

test('a clean run exits 0 and leaves the temporary folder empty', (t) => {
  const space = workspace(t);
  const { status, output } = runGuarded(space, 'clean.test.mjs', CLEAN_FIXTURE);
  assert.equal(status, 0, output);
  assert.deepEqual(readdirSync(space.tmp), []);
});

test('a run that leaves a folder in its temporary folder fails naming it and removes it', (t) => {
  const space = workspace(t);
  const { status, output } = runGuarded(space, 'stray-folder.test.mjs', [
    "import { test } from 'node:test';",
    "import { mkdtempSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import { join } from 'node:path';",
    "test('leaves a folder', () => { mkdtempSync(join(tmpdir(), 'stray-')); });",
  ].join('\n'));
  assert.notEqual(status, 0, output);
  assert.match(output, /left behind .*[\\/]fgt-\d+-\w+[\\/]stray-\w+/);
  assert.deepEqual(readdirSync(space.tmp), []);
});

test('a run that leaves a folder named like a former shared workflow test leftover fails naming it and removes it', (t) => {
  const space = workspace(t);
  const { status, output } = runGuarded(space, 'former-shared-folder.test.mjs', [
    "import { test } from 'node:test';",
    "import { mkdtempSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import { join } from 'node:path';",
    "test('leaves a folder', () => { mkdtempSync(join(tmpdir(), 'workflow filter-')); });",
  ].join('\n'));
  assert.notEqual(status, 0, output);
  assert.match(output, /left behind .*[\\/]fgt-\d+-\w+[\\/]workflow filter-\w+/);
  assert.deepEqual(readdirSync(space.tmp), []);
});

test('a run that leaves a process running fails naming its pid and stops it', { skip: NO_PROC }, (t) => {
  const space = workspace(t);
  const { status, output } = runGuarded(space, 'stray-process.test.mjs', [
    "import { test } from 'node:test';",
    "import { spawn } from 'node:child_process';",
    `test('leaves a child running', () => { const child = ${DETACHED_CHILD}; child.unref(); console.log(\`stray child \${child.pid}\`); });`,
  ].join('\n'));
  const pid = Number(/stray child (\d+)/.exec(output)?.[1]);
  assert.ok(pid, output);
  t.after(() => killIfAlive(pid));
  assert.notEqual(status, 0, output);
  assert.match(output, new RegExp(`still running ${pid}: `));
  assert.equal(isAlive(pid), false, `child ${pid} still runs`);
});

test('a run whose tools write their caches passes and removes them with the run folder', (t) => {
  const space = workspace(t);
  const { status, output } = runGuarded(space, 'caches.test.mjs', [
    "import { test } from 'node:test';",
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import { join } from 'node:path';",
    "test('writes the tool caches', () => {",
    "  console.log(`PWTEST_CACHE_DIR ${process.env.PWTEST_CACHE_DIR ?? 'unset'}`);",
    "  const compile = process.env.NODE_COMPILE_CACHE ?? join(tmpdir(), 'node-compile-cache');",
    "  const playwright = process.env.PWTEST_CACHE_DIR ?? join(tmpdir(), process.platform === 'win32' ? 'playwright-transform-cache' : `playwright-transform-cache-${process.geteuid()}`);",
    "  for (const dir of [compile, playwright]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'entry'), 'x'); }",
    '});',
  ].join('\n'));
  assert.equal(status, 0, output);
  assert.match(output, /PWTEST_CACHE_DIR unset/, 'setup must not set PWTEST_CACHE_DIR');
  assert.deepEqual(readdirSync(space.tmp), [], `the run left entries in ${space.tmp}`);
});

test('after setup TEMP and TMP as well as TMPDIR point at the run folder', (t) => {
  const space = workspace(t);
  const { output } = runGuarded(space, 'temp-variables.test.mjs', [
    "import { test } from 'node:test';",
    "import { spawnSync } from 'node:child_process';",
    "test('reports the temporary folder variables', () => {",
    "  const child = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify([process.env.TMPDIR, process.env.TEMP, process.env.TMP]))'], { encoding: 'utf8' });",
    "  console.log(`CHILD_TEMP ${child.stdout.trim()}`);",
    '});',
  ].join('\n'));
  const [tmpdirValue, temp, tmp] = JSON.parse(/CHILD_TEMP (\[.*\])/.exec(output)?.[1] ?? 'null');
  assert.match(tmpdirValue, /\/fgt-\d+-\w+$/);
  assert.equal(temp, tmpdirValue, 'TEMP is not the run folder');
  assert.equal(tmp, tmpdirValue, 'TMP is not the run folder');
});

test('the interrupted-run sweep leaves alone a folder another user owns and removes one the current user owns', { skip: !process.geteuid && 'needs process.geteuid' }, (t) => {
  assert.equal(typeof sweepInterruptedRuns, 'function', 'the module exports no sweepInterruptedRuns(root, uid)');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const root = mkdtempSync(join(tmpdir(), 'run-guard-sweep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, `fgt-${deadPid}-abc123`);
  mkdirSync(folder);
  const uid = process.geteuid();

  sweepInterruptedRuns(root, uid + 1);
  assert.ok(existsSync(folder), 'a folder not owned by the given user was removed');

  sweepInterruptedRuns(root, uid);
  assert.equal(existsSync(folder), false, 'a folder owned by the given user was left');
});

test('the interrupted-run sweep survives a run folder that vanishes before its owner is read', { skip: !process.geteuid && 'needs process.geteuid' }, (t) => {
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const root = mkdtempSync(join(tmpdir(), 'run-guard-vanish-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A dangling link answers the directory listing but not the ownership lookup, as a folder removed in between does.
  symlinkSync(join(root, 'gone'), join(root, `fgt-${deadPid}-abc123`));
  assert.doesNotThrow(() => sweepInterruptedRuns(root, process.geteuid()));
});

test('npm test starts Playwright without writing its own caches to the temporary folder', { skip: process.platform === 'win32' && 'the npm scripts use POSIX shell syntax' }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'run-guard-cold-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  delete env.PWTEST_CACHE_DIR;
  delete env.NODE_COMPILE_CACHE;
  const { status, stdout, stderr } = spawnSync('npm', ['test', '--', '--list'], { cwd: join(fileURLToPath(new URL('.', import.meta.url)), '..', '..'), env, encoding: 'utf8' });
  assert.equal(status, 0, `${stdout}${stderr}`);
  // npm itself writes Node's compile cache here on start-up, before any script runs, so it is not ours to prevent.
  const written = readdirSync(tmp).filter((name) => name !== 'node-compile-cache');
  assert.deepEqual(written, [], `Playwright wrote ${written.join(', ')} to ${tmp}`);
});

test('a run where the browser leaves its own scratch files passes and removes them', (t) => {
  const space = workspace(t);
  const { status, output } = runGuarded(space, 'chromium-scratch.test.mjs', [
    "import { test } from 'node:test';",
    "import { writeFileSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import { join } from 'node:path';",
    "test('leaves browser scratch files', () => {",
    "  for (const name of ['.org.chromium.Chromium.aB3dE6', '.org.chromium.Chromium.Zy9xW8']) writeFileSync(join(tmpdir(), name), 'x');",
    '});',
  ].join('\n'));
  assert.equal(status, 0, output);
  assert.deepEqual(readdirSync(space.tmp).filter((name) => name.startsWith('fgt-') || name.startsWith('.org.chromium.Chromium.')), []);
});

test('the next run stops an interrupted run processes and removes its folder', { skip: NO_PROC }, async (t) => {
  const space = workspace(t);
  const runner = spawn(process.execPath, runnerArgs(space, 'hang.test.mjs', [
    "import { test } from 'node:test';",
    "import { spawn } from 'node:child_process';",
    `test('hangs', async () => { const child = ${DETACHED_CHILD}; child.unref(); console.log(\`hung child \${child.pid} fixture \${process.pid}\`); await new Promise(() => setInterval(() => {}, 1000)); });`,
  ].join('\n')), { env: runnerEnv(space) });
  const exited = once(runner, 'exit');
  let output = '';
  const [childPid, fixturePid] = await new Promise((resolve, reject) => {
    runner.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /hung child (\d+) fixture (\d+)/.exec(output);
      if (match) resolve([Number(match[1]), Number(match[2])]);
    });
    exited.then(() => reject(new Error(`the runner exited before the fixture printed its pids:\n${output}`)));
  });
  t.after(() => [childPid, fixturePid].forEach(killIfAlive));
  runner.kill('SIGKILL');
  await exited;

  assert.equal(isAlive(childPid), true, `child ${childPid} died with its runner`);
  const runFolder = `fgt-${runner.pid}-`;
  assert.ok(readdirSync(space.tmp).some((name) => name.startsWith(runFolder)), `no ${runFolder} folder in ${space.tmp}`);

  const { status, output: nextOutput } = runGuarded(space, 'clean.test.mjs', CLEAN_FIXTURE);
  assert.equal(status, 0, nextOutput);
  assert.equal(isAlive(childPid), false, `child ${childPid} still runs`);
  assert.deepEqual(readdirSync(space.tmp).filter((name) => name.startsWith(runFolder)), []);
});
