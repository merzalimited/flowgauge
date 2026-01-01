// mangle-toplevel.mjs — pure parse for the MANGLE_TOPLEVEL env var, split out of
// build-demo.mjs so it's unit-testable (that script runs the build as a side effect of
// being imported, which a test can't afford to trigger).
//
// Explicit allow-list, not a bare truthy check: `!!process.env.MANGLE_TOPLEVEL` would treat
// MANGLE_TOPLEVEL=0 or MANGLE_TOPLEVEL=false as enabled too (any non-empty string is truthy),
// silently mangling top-level globals and breaking the Playwright suite's by-name evals.
/** @param {string | undefined} envVal */
export function shouldMangleToplevel(envVal) {
  return ['1', 'true'].includes(String(envVal).toLowerCase());
}
