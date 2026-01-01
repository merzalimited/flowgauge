// smoke-live-timing.test.mjs — the live timing run's interval. settleAndTime waits for the load guards
// to settle, starts the load, and times it from the load call to the
// second frame after it settles, then waits for every read the load started. The file is a page
// script with no exports, so each test evaluates its text in a fresh context; the fakes below are
// the clock, sleep and frame boundary, each resolving in a microtask.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const SOURCE = new URL('../../src-tauri/src/smoke/settle_and_time.js', import.meta.url);

const loadSettleAndTime = () => runInNewContext(readFileSync(SOURCE, 'utf8') + '\nsettleAndTime', {});

// A clock at 1000 that only sleep (by its argument) and a frame (by 16) advance.
function fakeTime() {
  const time = { clock: 1000, now: () => time.clock,
    sleep: (/** @type {number} */ ms) => { time.clock += ms; return Promise.resolve(); },
    requestFrame: () => { time.clock += 16; return Promise.resolve(); } };
  return time;
}

// The returned object is built in the evaluated context, whose prototypes differ from this one's.
const plain = (/** @type {unknown} */ value) => structuredClone(value);

test('settleAndTime times from the load call to the second frame after it settles', async () => {
  const settleAndTime = loadSettleAndTime();
  const time = fakeTime();
  /** @type {number[]} */
  const loadCalledAt = [];
  const returned = await settleAndTime({ ...time, isIdle: () => true,
    load: () => { loadCalledAt.push(time.clock); time.clock += 500; return Promise.resolve({ ok: true }); },
    settleLimitMs: 120000, drainLimitMs: 600000 });
  // One 250 ms sleep between the two idle readings: the load starts at 1250, settles at 1750, and
  // the second frame after it is 1750 + 16 + 16.
  assert.deepEqual(plain(returned), { result: { ok: true }, startedAt: 1250, settledAt: 1750, shownAt: 1782 });
  assert.deepEqual(loadCalledAt, [1250]);
});

test('settleAndTime returns only after the reads drain', async () => {
  const settleAndTime = loadSettleAndTime();
  const time = fakeTime();
  /** @type {(string | boolean)[]} */
  const events = [];
  let loaded = false;
  let idleReadsAfterLoad = 0;
  const sleep = (/** @type {number} */ ms) => { events.push('sleep'); return time.sleep(ms); };
  const returned = await settleAndTime({ ...time, sleep,
    isIdle: () => {
      const idle = !loaded || ++idleReadsAfterLoad > 2;
      events.push(idle);
      return idle;
    },
    load: () => { events.push('load'); loaded = true; return Promise.resolve({ ok: true }); },
    settleLimitMs: 120000, drainLimitMs: 600000 }).then((/** @type {unknown} */ value) => { events.push('returned'); return value; });
  assert.equal(events.filter(event => event === 'load').length, 1);
  assert.deepEqual(events.slice(events.indexOf('load') + 1).filter(event => event !== 'sleep'),
    [false, false, true, true, 'returned'], 'the result returns only after two idle readings in a row after the load');
  assert.deepEqual(plain(returned).result, { ok: true });
});

test('settleAndTime fails as busy and as settle-timeout at its limits', async () => {
  const settleAndTime = loadSettleAndTime();

  const busyTime = fakeTime();
  let busyLoads = 0;
  const busy = await settleAndTime({ ...busyTime, isIdle: () => false,
    load: () => { busyLoads++; return Promise.resolve({ ok: true }); }, settleLimitMs: 1000, drainLimitMs: 2000 });
  assert.deepEqual(plain(busy), { failure: 'busy' });
  assert.equal(busyLoads, 0);
  assert.ok(busyTime.clock >= 1000 + 1000, `busy only after the settle limit, at ${busyTime.clock}`);

  const drainTime = fakeTime();
  /** @type {number[]} */
  const drainLoadsAt = [];
  let loaded = false;
  const timedOut = await settleAndTime({ ...drainTime, isIdle: () => !loaded,
    load: () => { drainLoadsAt.push(drainTime.clock); loaded = true; return Promise.resolve({ ok: true }); },
    settleLimitMs: 1000, drainLimitMs: 2000 });
  assert.deepEqual(plain(timedOut), { failure: 'settle-timeout' });
  assert.equal(drainLoadsAt.length, 1);
  assert.ok(drainTime.clock >= drainLoadsAt[0] + 2000, `settle-timeout only after the drain limit, at ${drainTime.clock}`);
});
