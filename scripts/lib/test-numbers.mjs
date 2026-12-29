import assert from 'node:assert/strict';

// Numeric helpers shared by the Node tests.

/**
 * Passes when `actual` is a number within half a unit of the last of `digits` decimal places of `expected`.
 * @param {unknown} actual
 * @param {number} expected
 * @param {number} [digits]
 * @param {string} [message]
 */
export function closeTo(actual, expected, digits = 2, message) {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 0.5 * 10 ** -digits,
    message ?? `${actual} should be close to ${expected}`);
}

/**
 * A Park-Miller stream of numbers in [0, 1), to stand in for `Math.random`.
 * @param {number} seed
 */
export function seededRandom(seed) {
  let s = seed;
  return () => {
    s = (s * 48271) % 2147483647;
    return (s - 1) / 2147483646;
  };
}
