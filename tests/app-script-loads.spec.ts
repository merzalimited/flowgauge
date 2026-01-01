import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Whole-app smoke tripwire. The dashboard is ONE ~10k-line classic inline <script>, so a
// SINGLE parse error anywhere in it (e.g. a duplicate top-level `const`) aborts the ENTIRE
// script before any statement runs — `state` and every renderer are never declared and the
// dashboard renders blank. Every other spec then fails the same opaque way ("state is not
// defined"), which buries the root cause.
//
// That exact regression shipped on main: two parallel sessions sharing one working
// tree concatenated the SUSPICIOUS-CATEGORY NUDGE section twice, producing a duplicate
// `const SUSPICIOUS_INFLIGHT_NAME` → SyntaxError → the whole app dead. It went unnoticed
// because the full suite was never run on the merged tree. This test is the cheap, FAST,
// FIRST-to-fail guard for that whole class: load the page, assert no uncaught error fired,
// and assert the app's top-level bindings actually got declared.
//
// Mutation-proof: reintroduce ANY syntax error in the inline script (or a duplicate
// top-level const/function) → `pageErrors` is non-empty AND the bindings read 'undefined'
// → this test goes red immediately, naming the parse error.

test.describe('App inline script loads cleanly (no parse error takes down the whole app)', () => {
  test('the page raises no uncaught error and declares its top-level bindings', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(INDEX_HTML, { waitUntil: 'load' });

    // A SyntaxError in the inline classic script surfaces as an uncaught page error.
    expect(pageErrors, `uncaught page error(s):\n${pageErrors.join('\n')}`).toEqual([]);

    // The app's top-level lexical bindings exist — i.e. the inline script ran to completion
    // rather than aborting partway. They're `const`/`function` at script top level (not
    // window properties), so probe via eval in the page's global scope, exactly the way the
    // rest of the suite reaches `state`/`computeAbandonedSignals`/etc.
    const defined = await page.evaluate(() => {
      const probe = (name: string) => {
        try { return typeof eval(name); } catch { return 'undefined'; }
      };
      return {
        state: probe('state'),
        refresh: probe('refresh'),
        renderKPIs: probe('renderKPIs'),
        renderAdvisoryBanners: probe('renderAdvisoryBanners'),
      };
    });
    expect(defined.state, 'state should be a declared object').toBe('object');
    expect(defined.refresh, 'refresh() should be declared').toBe('function');
    expect(defined.renderKPIs, 'renderKPIs() should be declared').toBe('function');
    expect(defined.renderAdvisoryBanners, 'renderAdvisoryBanners() should be declared')
      .toBe('function');
  });
});
