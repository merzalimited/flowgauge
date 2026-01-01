// test-run-isolation.mjs: one private temporary folder per test suite run, as the global setup of
// `npm test` (Playwright), `npm run test:scripts` and `npm run test:tools` (`node --test`).
//
// Setup makes `fgt-<runner pid>-*` under the system temporary folder and points TMPDIR at it, so every
// test file and child process the run starts writes there and carries FLOWGAUGE_TEST_RUN=<folder> in its
// environment. Teardown fails the run on any entry a test left in the folder and on any process still
// carrying the marker, stops those processes, and always removes the folder. npm's Playwright scripts keep
// Playwright's transform cache under node_modules/.cache, out of the run folder. Tool caches that still land in it
// are not leftovers and are removed with it: Node's compile cache, which npm itself writes on start-up, Playwright's
// transform cache from a run that bypasses those scripts (a direct `npx playwright test`) and Chromium's scratch
// files.
//
// Hang rule: no timeout is added. A hung child keeps its test, and so the run, from finishing, so teardown
// never runs; the run ends only when interrupted, and the next run's setup stops that run's marked
// processes and removes its folder.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MARKER_VARIABLE = 'FLOWGAUGE_TEST_RUN';
const PROC_ROOT = '/proc';
const RUN_FOLDER_NAME = /^fgt-(\d+)-/;

// Tool scratch, matched by name prefix. It is removed with the run folder rather than failed.
const TOOL_SCRATCH = [
  // Node's compile cache: npm writes it on start-up and ESLint switches it on; pinning NODE_COMPILE_CACHE would
  // enable it for every Node process.
  'node-compile-cache',
  // Playwright's transform cache, written here by a run that bypasses the npm scripts (they keep it under
  // node_modules/.cache): rebuilt on every run, and removed with the run folder.
  'playwright-transform-cache',
  // Chromium's shared-memory scratch files: created and deleted constantly, and one survives a browser stopped
  // between.
  '.org.chromium.Chromium.',
];

/** @type {string | undefined} */
let runFolder;

/**
 * The processes under `procRoot` whose environment carries `marker` as the run marker, other than
 * `selfPid`. A process that exits or hides its environment while being read is skipped.
 * @param {string} procRoot
 * @param {string} marker
 * @param {number} selfPid
 * @returns {{ pid: number, command: string }[]}
 */
export function findRunProcesses(procRoot, marker, selfPid) {
  const entry = `${MARKER_VARIABLE}=${marker}`;
  const found = [];
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name) || Number(name) === selfPid) continue;
    try {
      if (!readFileSync(join(procRoot, name, 'environ'), 'utf8').split('\0').includes(entry)) continue;
      const command = readFileSync(join(procRoot, name, 'cmdline'), 'utf8').split('\0').join(' ').trim();
      found.push({ pid: Number(name), command });
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES'].includes(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')) throw error;
    }
  }
  return found;
}

/**
 * Sends SIGKILL to every process carrying `marker`, printing each, and returns them.
 * @param {string} marker
 * @param {string} reason
 */
function stopRunProcesses(marker, reason) {
  if (!existsSync(PROC_ROOT)) {
    console.log(`process check unavailable on ${process.platform}: no /proc`);
    return [];
  }
  const processes = findRunProcesses(PROC_ROOT, marker, process.pid);
  for (const { pid, command } of processes) {
    console.log(`test-run-isolation: stopping ${reason} process ${pid}: ${command}`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH') throw error;
    }
  }
  return processes;
}

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid belongs to a live process this user may not signal.
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH';
  }
}

/**
 * Stops the marked processes of, and removes, every `fgt-<pid>-*` folder under `root` whose runner is no longer
 * alive. Only folders owned by `uid` are touched, so another user's run is spared; with no `uid`, as on a
 * platform without `process.geteuid`, every such folder is swept.
 * @param {string} root
 * @param {number | undefined} uid
 */
export function sweepInterruptedRuns(root, uid) {
  for (const name of readdirSync(root)) {
    const match = RUN_FOLDER_NAME.exec(name);
    if (!match || isAlive(Number(match[1]))) continue;
    const folder = join(root, name);
    try {
      if (uid !== undefined && statSync(folder).uid !== uid) continue;
    } catch (error) {
      // Another run's sweep or teardown removed it between the listing and now.
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') continue;
      throw error;
    }
    stopRunProcesses(folder, 'interrupted run');
    rmSync(folder, { recursive: true, force: true });
  }
}

export function globalSetup() {
  const root = tmpdir();
  sweepInterruptedRuns(root, process.geteuid?.());
  // A short name: unix socket paths under the folder must stay within the 108-byte limit.
  runFolder = mkdtempSync(join(root, `fgt-${process.pid}-`));
  process.env.TMPDIR = runFolder;
  // Windows' os.tmpdir() reads TEMP and TMP, not TMPDIR.
  process.env.TEMP = runFolder;
  process.env.TMP = runFolder;
  process.env[MARKER_VARIABLE] = runFolder;
}

export function globalTeardown() {
  const folder = /** @type {string} */ (runFolder);
  const failures = [];
  try {
    const entries = readdirSync(folder).filter((name) => !TOOL_SCRATCH.some((prefix) => name.startsWith(prefix)));
    failures.push(...entries.map((name) => `left behind ${join(folder, name)}`));
    const processes = stopRunProcesses(folder, 'leftover');
    failures.push(...processes.map(({ pid, command }) => `still running ${pid}: ${command}`));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    const message = `test-run-isolation: the run left ${failures.length} thing(s) behind:\n${failures.map((f) => `  ${f}`).join('\n')}`;
    // `node --test` exits non-zero on a teardown throw without printing it.
    console.error(message);
    throw new Error(message);
  }
}

export default async () => {
  await globalSetup();
  return globalTeardown;
};
