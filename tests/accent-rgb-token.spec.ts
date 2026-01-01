import { test, expect, Page } from '@playwright/test';
import { figure, INDEX_HTML } from './_helpers';

// --accent-rgb tokenization.
//
// The brand-chrome accent tints were ~21 hardcoded rgba(108,145,194,α) literals.
// They now resolve through ONE token: `--accent-rgb: 108 145 194` consumed via
// `rgb(var(--accent-rgb) / α)`, so a future accent re-theme is a single edit.
//
// The load-bearing invariant is the SCOPE: the token covers brand chrome ONLY.
// The To-Do / Monte-Carlo data blue (--accent-4) coincides with the brand accent
// today but is a SEPARATE data-semantic knob (the :root comment says so). Sites
// that mirror the data palette — the storefront ghost-chart bars (.g-bar, whose
// siblings use --accent-2 / --warn) and the breakdown legend chip (.bd-legend-chip,
// bordered with --accent-4) — keep their own literals. These tests assert chrome
// FOLLOWS the token while those data-mirror sites do NOT, so a re-theme can never
// silently recolour the To-Do category.

test.describe('--accent-rgb token', () => {
  test('the token is defined as the brand-blue RGB channels', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const v = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim());
    expect(v).toBe('108 145 194');
  });

  test('brand chrome resolves through the token; data-mirror sites stay independent', async ({ page }) => {
    await page.goto(INDEX_HTML);
    // Storefront is the default (no persisted data): the body ambient glow (chrome,
    // tokenized) and the ghost-chart bars (data-mirror, NOT tokenized) are both present.
    await expect(page.locator('.empty-state-chart .g-bar')).toBeVisible();

    const snap = () => page.evaluate(() => {
      const bar = document.querySelector('.empty-state-chart .g-bar') as Element;
      // .bd-legend-chip is the OTHER data-mirror site (bordered with --accent-4); it
      // renders only under a label breakdown, so probe its plain-class CSS rule via a
      // throwaway element. It's the site most tempting to wrongly tokenize — it LOOKS
      // like chrome — so its scope guard matters most.
      const chip = document.createElement('div');
      chip.className = 'bd-legend-chip';
      document.body.appendChild(chip);
      const chipBg = getComputedStyle(chip).backgroundColor;
      chip.remove();
      return {
        bodyGlow: getComputedStyle(document.body).backgroundImage,
        ghostBar: getComputedStyle(bar).fill,
        chipBg,
        accent4: getComputedStyle(document.documentElement).getPropertyValue('--accent-4').trim(),
      };
    });

    const before = await snap();
    // The chrome glow is the brand blue; the data-mirror sites are the brand blue too
    // (today they coincide) — the mutation below is what proves they're driven separately.
    expect(before.bodyGlow).toMatch(figure('108, 145, 194'));
    expect(before.ghostBar).toMatch(figure('108, 145, 194'));
    expect(before.chipBg).toMatch(figure('108, 145, 194'));

    // Re-point ONLY the brand-accent token (inline on :root wins over the stylesheet).
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--accent-rgb', '255 0 0'));

    const after = await snap();
    // Chrome followed the token.
    expect(after.bodyGlow).toMatch(figure('255, 0, 0'));
    expect(after.bodyGlow).not.toContain('108, 145, 194');
    // BOTH data-mirror sites did NOT follow — the To-Do/MC blue is independent.
    expect(after.ghostBar).toBe(before.ghostBar);
    expect(after.ghostBar).toMatch(figure('108, 145, 194'));
    expect(after.chipBg).toBe(before.chipBg);
    expect(after.chipBg).toMatch(figure('108, 145, 194'));
    expect(after.accent4).toBe('#6c91c2');
  });
});
