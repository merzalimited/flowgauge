// The desktop timing run's interval (smoke.rs evaluates this with live_probe.js). It waits for the
// load guards to settle, times the load from its call to the second frame after it settles, then
// waits for every read the load started. Clock, sleep and frame are passed in, so the interval is
// tested without a page.

/**
 * @template T
 * @param {{isIdle: () => boolean, sleep: (ms: number) => Promise<unknown>,
 *   now: () => number, requestFrame: () => Promise<unknown>, load: () => Promise<T>,
 *   settleLimitMs: number, drainLimitMs: number}} options
 * @returns {Promise<{failure: 'busy'|'settle-timeout'}|{result: T, startedAt: number, settledAt: number, shownAt: number}>}
 */
async function settleAndTime({ isIdle, sleep, now, requestFrame, load, settleLimitMs, drainLimitMs }) {
  // Two idle readings 250 ms apart, so a load that hands over to a follow-up read is not taken as idle.
  const idleTwice = async (/** @type {number} */ limitMs) => {
    const deadline = now() + limitMs;
    for (let streak = 0; ;) {
      streak = isIdle() ? streak + 1 : 0;
      if (streak === 2) return true;
      if (now() >= deadline) return false;
      await sleep(250);
    }
  };
  if (!(await idleTwice(settleLimitMs))) return { failure: 'busy' };
  const startedAt = now();
  const result = await load();
  const settledAt = now();
  // The second frame after the load settles is the first one that shows what it rendered.
  await requestFrame();
  await requestFrame();
  const shownAt = now();
  if (!(await idleTwice(drainLimitMs))) return { failure: 'settle-timeout' };
  return { result, startedAt, settledAt, shownAt };
}
